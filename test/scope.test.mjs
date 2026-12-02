// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// INFINO_MCP_SCOPE, end to end: the built server spawned over stdio against a
// local stand-in for an Infino Cloud account holding two databases, so what
// the `database` scope offers a client, and where a call that names another
// database anyway ends up, are checked as the client and the service see
// them. Requires `npm run build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn as spawnProcess } from "node:child_process";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

const DOCS = [
  { name: "body", type: "large_utf8" },
  { name: "path", type: "large_utf8" },
];
const SEARCH = "SELECT path FROM bm25_search('docs', 'body', 'indemnity', 10)";

/** A stand-in for the service with the account's features on. `catalog` is
 * the connected database and `archive` another of the account's; both hold a
 * `docs` table. Every request is recorded with the database its URL names. */
async function standIn() {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://stand-in");
      const path = url.pathname.replace(/^\/v1\//, "");
      const account = path === "account/features" || path === "databases";
      const [route, database] = account ? [path, undefined] : path.split("/");
      const binding = /arrow/.test(req.headers.accept ?? "");
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ route, database, binding });
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (route === "account/features") return send(200, { agent_apis: true });
      if (route === "databases") return send(200, { databases: [{ name: "catalog" }, { name: "archive" }] });
      if (database !== "catalog" && database !== "archive") return send(404, { error: "no such database" });
      if (route === "list_tables") return send(200, ["docs"]);
      if (binding) return send(400, { error: "the stand-in does not speak Arrow" });
      if (route === "schema") return send(200, DOCS);
      if (route === "table_card") return send(404, { error: "no lean card for the table" });
      if (route === "join_keys") return send(200, { joins: [] });
      if (route === "query_sql") {
        let rows = [{ served_by: database }];
        if (body.query.includes("token_match("))
          rows = [{ __infino_total: 1, _id: 7, body: `held in ${database}` }];
        return send(200, body.validate || body.rerank ? { rows, validation: { valid: true } } : rows);
      }
      if (route === "hybrid_search" || route === "bm25_search") {
        return send(200, [{ _id: 1, served_by: database, score: 0.9 }]);
      }
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => server.close());
  return { seen, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

async function serve(env) {
  const svc = await standIn();
  const client = new Client({ name: "scope", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, INFINO_MCP_URI: svc.uri, INFINO_API_KEY: "inf_test", ...env },
    stderr: "pipe",
  });
  const log = { stderr: "" };
  transport.stderr.on("data", (chunk) => (log.stderr += chunk));
  await client.connect(transport);
  after(() => client.close());
  /** One tool call, and the databases the service was asked about by it. */
  const call = async (name, args) => {
    const before = svc.seen.length;
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    const databases = [...new Set(svc.seen.slice(before).map((r) => r.database))];
    return { ok: !result.isError, text, body: result.isError ? null : JSON.parse(text), databases };
  };
  return { client, svc, call, log };
}

test("with the database scope no tool takes `database` and the account's databases are not listed", async () => {
  const wide = await serve({});
  const held = await serve({ INFINO_MCP_SCOPE: "database" });
  const wideTools = (await wide.client.listTools()).tools;
  const heldTools = (await held.client.listTools()).tools;

  // What the scope takes away is the listing tool, and nothing else.
  assert.deepEqual(
    heldTools.map((t) => t.name),
    wideTools.map((t) => t.name).filter((name) => name !== "infino_list_databases"),
  );
  assert.ok(wideTools.some((t) => "database" in (t.inputSchema.properties ?? {})));
  for (const tool of heldTools) {
    assert.ok(!("database" in (tool.inputSchema.properties ?? {})), tool.name);
    assert.doesNotMatch(tool.description, /`database`|infino_list_databases/, tool.name);
  }
  // Every other argument of every tool is as it is in the account scope.
  for (const tool of heldTools) {
    const rest = { ...wideTools.find((t) => t.name === tool.name).inputSchema.properties };
    delete rest.database;
    // infino_sql's `table` names the table of another database, so it goes with `database`.
    if (tool.name === "infino_sql") delete rest.table;
    assert.deepEqual(tool.inputSchema.properties ?? {}, rest, tool.name);
  }
  assert.equal(held.client.getInstructions(), wide.client.getInstructions());
  assert.match(held.log.stderr, /scope: database/);
  assert.match(wide.log.stderr, /scope: account/);
});

test("a database sent anyway reaches only the connected database", async () => {
  const { call, svc } = await serve({ INFINO_MCP_SCOPE: "database" });
  const other = { database: "archive" };

  const sql = await call("infino_sql", { query: SEARCH, ...other });
  assert.ok(sql.ok, sql.text);
  assert.deepEqual(sql.databases, ["catalog"]);
  assert.deepEqual(sql.body.rows, [{ served_by: "catalog" }]);
  assert.ok(!("database" in sql.body));

  const found = await call("infino_find", { table: "docs", query: "indemnity", ...other });
  assert.ok(found.ok, found.text);
  assert.deepEqual(found.databases, ["catalog"]);
  assert.ok(!("database" in found.body));
  assert.match(JSON.stringify(found.body), /held in catalog/);

  const searched = await call("infino_hybrid_search", {
    table: "docs",
    query: "indemnity",
    question: "what does the indemnity clause say?",
    ...other,
  });
  assert.ok(searched.ok, searched.text);
  assert.deepEqual(searched.databases, ["catalog"]);

  const keys = await call("infino_join_keys", { tables: ["docs", "docs"], ...other });
  assert.ok(keys.ok, keys.text);
  assert.deepEqual(keys.databases, ["catalog"]);

  // infino_table_card is offered only when asked for (INFINO_MCP_API_TOOLS).
  const cards = await serve({ INFINO_MCP_SCOPE: "database", INFINO_MCP_API_TOOLS: "1" });
  const card = await cards.call("infino_table_card", { table: "docs", ...other });
  assert.deepEqual(card.databases, ["catalog"]);
  assert.ok(!cards.svc.seen.some((r) => r.route === "databases" || r.database === "archive"));

  // The tool that lists the account is not there to call.
  const listed = svc.seen.length;
  const refused = await call("infino_list_databases", {}).catch((err) => ({ ok: false, text: String(err) }));
  assert.ok(!refused.ok);
  assert.equal(svc.seen.length, listed);

  // Nothing, at startup or since, was asked of the account or its other database.
  assert.ok(!svc.seen.some((r) => r.route === "databases" || r.database === "archive"));
});

test("the same calls in the account scope do reach the other database", async () => {
  const { call } = await serve({ INFINO_MCP_SCOPE: " Account " });
  const sql = await call("infino_sql", { query: SEARCH, database: "archive" });
  assert.ok(sql.ok, sql.text);
  assert.deepEqual(sql.databases, ["archive"]);
  assert.equal(sql.body.database, "archive");
});

test("a value that names no scope stops the server at startup and says why", async () => {
  // No client: the server must exit before it serves anything.
  const child = spawnProcess(process.execPath, [SERVER], {
    env: { ...process.env, INFINO_MCP_URI: "memory://", INFINO_MCP_SCOPE: "databse" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 1);
  assert.match(stderr, /INFINO_MCP_SCOPE=databse is not a scope: set it to one of account, database/);
  assert.doesNotMatch(stderr, /ready on stdio/);
  assert.equal(stdout, "");
});

test("a blank scope is the account scope, and the setting changes nothing on a local catalog", async () => {
  const surface = async (env) => {
    const client = new Client({ name: "scope-local", version: "0.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: { ...process.env, INFINO_MCP_URI: "memory://", ...env },
        stderr: "ignore",
      }),
    );
    try {
      return { instructions: client.getInstructions(), tools: (await client.listTools()).tools };
    } finally {
      await client.close();
    }
  };
  const plain = await surface({});
  assert.deepEqual(await surface({ INFINO_MCP_SCOPE: "" }), plain);
  assert.deepEqual(await surface({ INFINO_MCP_SCOPE: "database" }), plain);
});

test("the scope holds every query of a batch: a database sent with queries reaches only the connected one", async () => {
  const { call, svc } = await serve({ INFINO_MCP_SCOPE: "database" });
  const other = { database: "archive" };

  const sql = await call("infino_sql", { queries: [SEARCH, SEARCH.replace("10)", "20)")], ...other });
  assert.ok(sql.ok, sql.text);
  assert.deepEqual(sql.databases, ["catalog"]);
  assert.equal(sql.body.results.length, 2);
  for (const entry of sql.body.results) {
    assert.deepEqual(entry.rows, [{ served_by: "catalog" }]);
    assert.ok(!("database" in entry));
  }

  const found = await call("infino_find", { table: "docs", queries: ["indemnity", "fees"], ...other });
  assert.ok(found.ok, found.text);
  assert.deepEqual(found.databases, ["catalog"]);
  for (const entry of found.body.results) assert.match(JSON.stringify(entry), /held in catalog/);

  const searched = await call("infino_hybrid_search", {
    table: "docs",
    queries: ["indemnity", "fees"],
    question: "what does the indemnity clause say?",
    ...other,
  });
  assert.ok(searched.ok, searched.text);
  assert.deepEqual(searched.databases, ["catalog"]);
  assert.equal(searched.body.results.length, 2);
  assert.ok(!svc.seen.some((r) => r.database === "archive"));
});

test("in the account scope every query of a batch reaches the database named", async () => {
  const { call } = await serve({});
  const sql = await call("infino_sql", { queries: [SEARCH, "DELETE FROM docs"], database: "archive" });
  assert.ok(sql.ok, sql.text);
  assert.deepEqual(sql.databases, ["archive"]);
  assert.equal(sql.body.results[0].database, "archive");
  assert.match(sql.body.results[1].error, /sql refused/);
});
