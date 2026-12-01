// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The account's other databases on Infino Cloud, end to end: the built server
// spawned over stdio against a local stand-in for a service holding several
// databases, so the listing tool and the `database` argument of the read
// tools are checked as a client sees them and as the service receives them.
// Requires `npm run build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const ON = { agent_apis: true };
const OFF = { agent_apis: false };

// --- the stand-in service ---------------------------------------------------------

/** The account: `catalog` is the database the server is connected to,
 * `archive` another of the account's. Both hold a `docs` table, of different
 * shapes, and an `events` and a `visitors` table that join on different keys. */
const ACCOUNT = {
  catalog: {
    tables: {
      docs: [
        { name: "content", type: "large_utf8" },
        { name: "path", type: "large_utf8" },
        { name: "chunk", type: "i32" },
      ],
      events: [{ name: "visitor_id", type: "utf8" }],
      visitors: [{ name: "id", type: "utf8" }],
    },
    key: "events.visitor_id = visitors.id",
  },
  archive: {
    tables: {
      docs: [
        { name: "note_id", type: "utf8" },
        { name: "body", type: "large_utf8" },
        { name: "path", type: "large_utf8" },
        { name: "chunk", type: "i32" },
      ],
      events: [{ name: "person", type: "utf8" }],
      visitors: [{ name: "email", type: "utf8" }],
    },
    key: "events.person = visitors.email",
  },
};

/** The account's databases as the service lists them: `cold` is registered
 * and still starting, so its routes answer 503. */
const LISTED = [
  { name: "catalog", state: "registered" },
  { name: "archive", state: "registered" },
  { name: "cold", state: "registered" },
];

/** A stand-in for the service: every route is answered from the database its
 * URL names, and what was asked is recorded with that database. A request of
 * the binding (it asks for Arrow) is recorded as `binding` and, past the
 * table listing, refused. */
async function standIn(features) {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://stand-in");
      const path = url.pathname.replace(/^\/v1\//, "");
      const account = path === "account/features" || path === "databases";
      const [route, name] = account ? [path, undefined] : path.split("/");
      const database = name === undefined ? undefined : decodeURIComponent(name);
      const binding = /arrow/.test(req.headers.accept ?? "");
      const body = raw ? JSON.parse(raw) : null;
      const query = Object.fromEntries(url.searchParams);
      seen.push({ method: req.method, route, database, binding, query, body });
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (route === "account/features") return send(200, features);
      if (route === "databases") return send(200, { databases: LISTED });
      if (database === "cold") return send(503, { error: "the database is starting" });
      const held = ACCOUNT[database];
      if (!held) return send(404, { error: `database ${database} is not registered for this account` });
      if (route === "list_tables") return send(200, Object.keys(held.tables));
      if (binding) return send(400, { error: "the stand-in does not speak Arrow" });
      if (route === "schema") {
        const fields = held.tables[body.table_name];
        return fields ? send(200, fields) : send(404, { error: `table ${body.table_name} not found` });
      }
      if (route === "table_card") {
        if (query.pattern === undefined && query.whole === undefined) {
          return send(404, { error: `no lean card for table ${query.table}: it has not been optimized yet` });
        }
        return send(200, { card: { table: query.table, database, schema: [{ name: "path" }] }, matched: 1 });
      }
      if (route === "join_keys") {
        return send(200, { joins: [{ from_table: "events", to_table: "visitors", predicate: held.key }] });
      }
      if (route === "query_sql") {
        const rows = [{ served_by: database }];
        return send(200, body.validate || body.rerank ? { rows, validation: { valid: true } } : rows);
      }
      if (route === "validate") return send(200, { valid: true, served_by: database });
      if (route === "vector_search") return send(200, []);
      if (route === "hybrid_search" || route === "bm25_search") {
        return send(200, [{ _id: 1, served_by: database, score: 0.9 }]);
      }
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, server, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

async function serve(features) {
  const svc = await standIn(features);
  const client = new Client({ name: "account-databases", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...process.env, INFINO_MCP_URI: svc.uri, INFINO_API_KEY: "inf_test" },
      stderr: "ignore",
    }),
  );
  after(async () => {
    await client.close();
    svc.server.close();
  });
  /** One tool call: whether it succeeded, its text and parsed body, and the
   * requests it made of the service, each as `<route>/<database>`. */
  const call = async (name, args) => {
    const before = svc.seen.length;
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    const ok = !result.isError;
    const sent = svc.seen.slice(before);
    const routes = sent.map((r) => (r.database === undefined ? r.route : `${r.route}/${r.database}`));
    return { ok, text, body: ok ? JSON.parse(text) : null, sent, routes };
  };
  return { client, svc, call };
}

// --- infino_list_databases ----------------------------------------------------------

test("the listing tool is offered, read-only, on an account with the features on, and nowhere else", async () => {
  const on = await serve(ON);
  const tools = (await on.client.listTools()).tools;
  const listing = tools.find((t) => t.name === "infino_list_databases");
  assert.ok(listing, "offered with the features on");
  assert.equal(listing.annotations.readOnlyHint, true);
  assert.equal(listing.annotations.destructiveHint, false);
  assert.deepEqual(Object.keys(listing.inputSchema.properties), ["database", "table"]);
  assert.deepEqual(listing.inputSchema.required ?? [], []);
  // The listing of the connected database is as it was.
  const tables = tools.find((t) => t.name === "infino_list_tables");
  assert.deepEqual(tables.inputSchema.properties, {});
  // Nothing was asked about the account's other databases at startup.
  assert.ok(!on.svc.seen.some((r) => r.route === "databases" || r.database === "archive"));

  const off = await serve(OFF);
  const names = (await off.client.listTools()).tools.map((t) => t.name);
  assert.ok(!names.includes("infino_list_databases"));
  assert.ok(names.includes("infino_list_tables"));
});

test("with no argument, it lists the account's databases with their tables and names the connected one", async () => {
  const { call } = await serve(ON);
  const listed = await call("infino_list_databases", {});
  assert.ok(listed.ok, listed.text);
  assert.deepEqual([...listed.routes].sort(), [
    "databases",
    "list_tables/archive",
    "list_tables/catalog",
    "list_tables/cold",
  ]);
  assert.ok(listed.sent.every((r) => !r.binding));
  assert.equal(listed.body.connected, "catalog");
  assert.match(listed.body.service, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(listed.body.databases.slice(0, 2), [
    { name: "catalog", state: "registered", tables: ["docs", "events", "visitors"] },
    { name: "archive", state: "registered", tables: ["docs", "events", "visitors"] },
  ]);
  // A database that is starting is said to be, beside the others.
  const cold = listed.body.databases[2];
  assert.equal(cold.name, "cold");
  assert.match(cold.tables, /^not listed: .*the database is starting/);
});

test("with a database it lists that database's tables, and with a table the table's shape there", async () => {
  const { call } = await serve(ON);
  const tables = await call("infino_list_databases", { database: "archive" });
  assert.deepEqual(tables.routes, ["list_tables/archive"]);
  assert.deepEqual(tables.body, { database: "archive", tables: ["docs", "events", "visitors"] });

  const shape = await call("infino_list_databases", { database: "archive", table: "docs" });
  assert.ok(shape.ok, shape.text);
  assert.deepEqual(shape.routes, ["schema/archive", "table_card/archive", "hydrate/archive"]);
  assert.equal(shape.body.database, "archive");
  assert.equal(shape.body.table, "docs");
  assert.deepEqual(
    shape.body.columns.map((c) => c.name),
    ["note_id", "body", "path", "chunk"],
  );
  assert.equal(shape.body.primary_text, "body");
  // No card: the text columns are read off the schema's types, and said to be.
  assert.deepEqual(shape.body.text_columns, ["body", "path"]);
  assert.equal(shape.body.text_columns_inferred, true);
  assert.equal(shape.body.vector_column, null);
  assert.match(shape.body.how, /infino_sql with database "archive"/);
  assert.ok(!("card" in shape.body), "the card is infino_table_card's to give");

  // A table named alone is one of the connected database.
  const here = await call("infino_list_databases", { table: "docs" });
  assert.deepEqual(here.routes, ["schema/catalog", "table_card/catalog", "hydrate/catalog"]);
  assert.equal(here.body.database, "catalog");
  assert.equal(here.body.primary_text, "content");
});

test("a database the account does not have fails in the service's words", async () => {
  const { call } = await serve(ON);
  const missing = await call("infino_list_databases", { database: "nowhere" });
  assert.ok(!missing.ok);
  assert.match(missing.text, /^list_databases failed: .*database nowhere is not registered for this account/);
  const table = await call("infino_list_databases", { database: "nowhere", table: "docs" });
  assert.ok(!table.ok);
  assert.match(table.text, /database nowhere is not registered for this account/);
});
