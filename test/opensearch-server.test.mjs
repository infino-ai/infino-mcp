// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The built server pointed at an OpenSearch cluster (INFINO_MCP_URI=
// opensearch+http://127.0.0.1:<port>), spawned over stdio as an MCP client
// spawns it, against a stand-in for the Infino plugin's routes. Checks that
// the read tools are served over the plugin as the person, that nothing that
// writes is offered, and that a refusal by OpenSearch security reaches the
// agent as one; that a search with no column reads the field the plugin
// marks full-text, and asks for one rather than search a keyword field when
// none is marked; and that OpenSearch credentials beside another address stop
// the server. No engine catalog is opened and no model is loaded.
// Requires `npm run build` first (the pretest script handles that).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const AUTH = `Basic ${Buffer.from("alice:pw").toString("base64")}`;

/** Every request the stand-in plugin took: route, credential, body. */
const seen = [];

// Each index as the plugin describes it: keyword fields are `utf8`, ahead of
// the text field. `logs` marks its text field by type (`large_utf8`),
// `events` by `full_text: true`, and `plain` marks none.
const COLUMNS = {
  logs: [
    { name: "service", type: "utf8", nullable: true },
    { name: "message", type: "large_utf8", nullable: true },
  ],
  events: [
    { name: "host", type: "utf8", nullable: true },
    { name: "body", type: "utf8", nullable: true, full_text: true },
  ],
  plain: [
    { name: "host", type: "utf8", nullable: true },
    { name: "message", type: "utf8", nullable: true },
  ],
};

/** The plugin's answers, by route; `payroll` is an index alice's role may not read. */
function answer(op, body) {
  if (body?.table_name === "payroll" || /payroll/.test(body?.query ?? "")) {
    return [
      403,
      {
        error: {
          type: "security_exception",
          reason: "no permissions for [indices:data/read/infino/api] and User [name=alice, backend_roles=[]]",
        },
        status: 403,
      },
    ];
  }
  switch (op) {
    case "list_tables":
      return [200, Object.keys(COLUMNS)];
    case "schema":
      return [200, COLUMNS[body.table_name] ?? []];
    case "bm25_search":
      return [200, [{ message: "disk full on node-3", score: 2.5 }]];
    case "count":
      return [200, { count: 12 }];
    case "query_sql":
      return [200, [{ n: 12 }]];
    default:
      return [
        400,
        { error: { type: "illegal_argument_exception", reason: `[infino] [${op}] not scripted` } },
      ];
  }
}

let cluster;
let client;
let stderr = "";

before(async () => {
  cluster = http.createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      const op = /^\/_plugins\/_infino\/v1\/([a-z0-9_]+)\/[^/]+$/.exec(req.url ?? "")?.[1] ?? "?";
      const body = text ? JSON.parse(text) : null;
      seen.push({ url: req.url, op, authorization: req.headers.authorization, body });
      const [status, out] = answer(op, body);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  cluster.listen(0, "127.0.0.1");
  await once(cluster, "listening");
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("INFINO_")) delete env[name];
  client = new Client({ name: "opensearch-test", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: {
      ...env,
      INFINO_MCP_URI: `opensearch+http://127.0.0.1:${cluster.address().port}`,
      INFINO_OPENSEARCH_USER: "alice",
      INFINO_OPENSEARCH_PASSWORD: "pw",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => (stderr += chunk));
  await client.connect(transport);
});

after(async () => {
  await client.close();
  cluster.close();
});

const text = (result) => result.content.map((c) => c.text).join("\n");
const call = async (name, args = {}) => client.callTool({ name, arguments: args });

test("the server is read-only and offers the read tools", async () => {
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const name of [
    "infino_list_tables",
    "infino_describe_table",
    "infino_keyword_search",
    "infino_semantic_search",
    "infino_hybrid_search",
    "infino_token_match",
    "infino_exact_match",
    "infino_count",
    "infino_sql",
  ]) {
    assert.ok(names.includes(name), `${name} is offered`);
  }
  for (const name of [
    "infino_create_table",
    "infino_drop_table",
    "infino_add_documents",
    "infino_update_documents",
    "infino_delete_documents",
    "infino_create_database",
    "infino_hydrate",
    "infino_find",
    "infino_read",
    "infino_table_card",
    "infino_validate",
    "infino_ask",
    "infino_list_databases",
    "infino_page",
  ]) {
    assert.ok(!names.includes(name), `${name} is not offered`);
  }
  assert.match(stderr, /mode: opensearch, as alice/);
  assert.match(stderr, /read-only: on/);
});

test("the tools read the cluster through the plugin, as the person", async () => {
  const before = seen.length;
  const listed = JSON.parse(text(await call("infino_list_tables")));
  assert.deepEqual(listed.tables, ["logs", "events", "plain"]);
  const described = JSON.parse(text(await call("infino_describe_table", { table: "logs" })));
  assert.deepEqual(described.columns, [
    { name: "service", type: "Utf8" },
    { name: "message", type: "LargeUtf8" },
  ]);
  // No column named: the full-text column is picked from the columns' types.
  const found = JSON.parse(text(await call("infino_keyword_search", { table: "logs", query: "disk" })));
  assert.equal(found.column, "message");
  assert.deepEqual(found.results, [{ message: "disk full on node-3", score: 2.5 }]);
  const counted = await call("infino_count", { table: "logs", query: "disk", column: "message" });
  assert.match(text(counted), /12/);
  const rows = JSON.parse(text(await call("infino_sql", { query: "SELECT count(*) AS n FROM logs" })));
  assert.deepEqual(rows.rows, [{ n: 12 }]);

  const made = seen.slice(before);
  assert.ok(made.length >= 5);
  for (const r of made) {
    assert.equal(r.authorization, AUTH);
    assert.match(r.url, /^\/_plugins\/_infino\/v1\/[a-z0-9_]+\/default$/);
  }
  const search = made.find((r) => r.op === "bm25_search");
  assert.deepEqual(search.body, {
    table_name: "logs",
    field_name: "message",
    query: "disk",
    k: 10,
    mode: "Or",
    projection: ["message", "_id", "score"],
  });
});

test("a statement that writes is refused before it reaches the cluster", async () => {
  const before = seen.length;
  const result = await call("infino_sql", { query: "DELETE FROM logs WHERE true" });
  assert.equal(result.isError, true);
  assert.equal(seen.length, before);
});

test("an index the person's role does not allow is refused as such", async () => {
  const result = await call("infino_keyword_search", {
    table: "payroll",
    query: "salary",
    column: "message",
  });
  assert.equal(result.isError, true);
  const said = text(result);
  assert.match(said, /OpenSearch security does not allow alice indices:data\/read\/infino\/api on payroll/);
  assert.match(said, /Nothing was read/);
  assert.doesNotMatch(said, /API key/);
});

test("a search with no column reads the field the plugin marks full-text, either way it marks it", async () => {
  for (const [table, column] of [
    ["logs", "message"],
    ["events", "body"],
  ]) {
    const before = seen.length;
    const found = JSON.parse(text(await call("infino_keyword_search", { table, query: "disk" })));
    assert.equal(found.column, column, table);
    const search = seen.slice(before).find((r) => r.op === "bm25_search");
    assert.equal(search.body.field_name, column, table);
  }
});

test("with no field marked full-text, a search asks for the column rather than read a keyword field", async () => {
  for (const [tool, args] of [
    ["infino_keyword_search", { query: "disk" }],
    ["infino_token_match", { query: "disk" }],
    ["infino_count", { query: "disk" }],
  ]) {
    const before = seen.length;
    const result = await call(tool, { table: "plain", ...args });
    assert.equal(result.isError, true, tool);
    const said = text(result);
    assert.match(said, /does not say which field of 'plain' is full-text/, tool);
    assert.match(said, /pass 'column'/, tool);
    assert.match(said, /its string fields: host, message/, tool);
    assert.doesNotMatch(said, /recreate the table/, tool);
    assert.deepEqual(
      seen.slice(before).map((r) => r.op),
      ["schema"],
      `${tool} searched nothing`,
    );
  }
  // Named, the column is searched.
  const named = JSON.parse(
    text(await call("infino_keyword_search", { table: "plain", query: "disk", column: "message" })),
  );
  assert.equal(named.column, "message");
});

test("OpenSearch credentials beside an address that is not an OpenSearch one stop the server", () => {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("INFINO_")) delete env[name];
  const run = spawnSync(process.execPath, [SERVER], {
    env: { ...env, INFINO_MCP_URI: "memory://", INFINO_OPENSEARCH_TOKEN: "tok" },
    input: "",
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(run.status, 1);
  assert.match(
    run.stderr,
    /INFINO_OPENSEARCH_TOKEN is set, but INFINO_MCP_URI \(memory:\/\/\) is not an OpenSearch/,
  );
  assert.match(run.stderr, /The server did not start/);
  assert.doesNotMatch(run.stderr, /tok\b/);
});
