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

/** A document longer than one page of a read (400 lines). */
const LONG_DOCUMENT = Array.from({ length: 450 }, (_, i) => `line ${i + 1}`).join("\n");

/** A stand-in for the service: every route is answered from the database its
 * URL names, and what was asked is recorded with that database. A request of
 * the binding (it asks for Arrow) is recorded as `binding` and, past the
 * table listing, refused. */
async function standIn(features) {
  const seen = [];
  /** The databases registered since the stand-in started. */
  const created = new Set();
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
      if (route === "databases" && req.method === "POST") {
        // Registering a database: one the account holds answers 409, and
        // `forbidden` is a name this key may not register.
        if (body.name === "forbidden") return send(403, { error: "this key may not create databases" });
        if (LISTED.some((d) => d.name === body.name) || created.has(body.name)) {
          return send(409, { error: `database ${body.name} already exists` });
        }
        created.add(body.name);
        return send(201, { name: body.name });
      }
      if (route === "databases") return send(200, { databases: LISTED });
      if (database === "cold") return send(503, { error: "the database is starting" });
      const held = ACCOUNT[database] ?? (created.has(database) ? { tables: {} } : undefined);
      if (!held) return send(404, { error: `database ${database} is not registered for this account` });
      if (route === "list_tables") return send(200, Object.keys(held.tables));
      if (binding) return send(400, { error: "the stand-in does not speak Arrow" });
      if (route === "hydrate") {
        // A load, its record and its cancel, answered from the database named.
        if (req.method === "POST") {
          return body.dry_run
            ? send(200, { admissible: true, checked_in: database })
            : send(202, { job: `${body.table}-1`, state: "pending", loads_into: database });
        }
        // No load made the tables the database already holds.
        if (held.tables[query.table]) return send(404, { error: "no hydrate job for the table" });
        return req.method === "DELETE"
          ? send(202, { job: `${query.table}-1`, state: "cancelling", in: database })
          : send(200, { job: `${query.table}-1`, state: "running", in: database });
      }
      if (route === "schema") {
        const fields = held.tables[body.table_name];
        return fields ? send(200, fields) : send(404, { error: `table ${body.table_name} not found` });
      }
      if (route === "table_card") {
        // Several tables' cards, as the service's loop renders them for a
        // question; a shape's read (a card at a tier, as stored) finds none.
        if (query.tables !== undefined) {
          const tables = query.tables.split(",");
          return send(200, {
            cards: JSON.stringify(Object.fromEntries(tables.map((table) => [table, { table }]))),
            shown: tables,
            listed: [],
          });
        }
        // A card laid out or looked up is served for `docs` alone.
        if (query.table !== "docs" || (query.pattern === undefined && query.whole === undefined)) {
          return send(404, { error: `no lean card for table ${query.table}: it has not been optimized yet` });
        }
        return send(200, { card: { table: query.table, served_by: database, schema: [{ name: "path" }] } });
      }
      if (route === "join_keys") {
        return send(200, { joins: [{ from_table: "events", to_table: "visitors", predicate: held.key }] });
      }
      if (route === "query_sql") {
        let rows = [{ served_by: database }];
        const text = held.tables.docs.find((f) => f.type === "large_utf8").name;
        if (body.query.includes("token_match(")) {
          rows = [{ __infino_total: 1, _id: 7, [text]: `held in ${database}` }];
        }
        // A read: one long document's first row, and no passage after it.
        if (body.query.includes('"path" IN (')) {
          rows = [{ __infino_id: "100", [text]: LONG_DOCUMENT, path: "a.md" }];
        }
        if (body.query.includes("BETWEEN")) rows = [];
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

async function serve(features, env = {}) {
  const svc = await standIn(features);
  const client = new Client({ name: "account-databases", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...process.env, INFINO_MCP_URI: svc.uri, INFINO_API_KEY: "inf_test", ...env },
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
  // With infino_describe_columns offered, no listing of every table is offered beside it,
  // and the listing of the databases sends the model to describe_columns, not to a tool it lacks.
  assert.ok(!tools.some((t) => t.name === "infino_list_tables"));
  assert.doesNotMatch(listing.description, /infino_list_tables/);
  assert.match(listing.description, /infino_describe_columns with the question/);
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

// --- the `database` argument ---------------------------------------------------------

const DATABASE_TOOLS = [
  "infino_hybrid_search",
  "infino_sql",
  "infino_describe_columns",
  "infino_join_keys",
  "infino_find",
  "infino_read",
  "infino_table_card",
  "infino_validate",
  "infino_cite",
];
const JOIN = "SELECT * FROM events e JOIN visitors v ON e.visitor_id = v.id";
const SEARCH = "SELECT path FROM bm25_search('docs', 'body', 'indemnity', 10)";

/** What a call asked of the service, without the fields no assertion reads. */
const asked = (sent) =>
  sent.map(({ route, database, binding, body }) => ({ route, database, binding, body }));

test("the read tools take an optional database on an account with the features on, and only there", async () => {
  const on = await serve(ON);
  const tools = (await on.client.listTools()).tools;
  for (const name of DATABASE_TOOLS) {
    const tool = tools.find((t) => t.name === name);
    assert.equal(tool.inputSchema.properties.database?.type, "string", name);
    assert.equal(tool.inputSchema.properties.database.minLength, 1, name);
    assert.ok(!(tool.inputSchema.required ?? []).includes("database"), name);
    assert.match(tool.description, /`database`/, name);
  }
  // A load may go into another database of the account, so the three load tools take one too.
  // No other tool does: the writes and the binding's reads act on the connected database.
  for (const tool of tools.filter(
    (t) =>
      !DATABASE_TOOLS.includes(t.name) &&
      t.name !== "infino_list_databases" &&
      !t.name.startsWith("infino_hydrate"),
  )) {
    assert.ok(!("database" in (tool.inputSchema.properties ?? {})), tool.name);
  }

  const off = await serve(OFF);
  for (const tool of (await off.client.listTools()).tools) {
    assert.ok(!("database" in (tool.inputSchema.properties ?? {})), tool.name);
    assert.doesNotMatch(tool.description, /`database`|infino_list_databases/, tool.name);
  }
  // One sent anyway is ignored: the statement goes where it always went.
  const sent = await off.call("infino_sql", { query: SEARCH, database: "archive" });
  assert.ok(sent.ok, sent.text);
  assert.deepEqual(sent.routes, ["query_sql/catalog"]);
  assert.ok(!("database" in sent.body));
  assert.ok(!off.svc.seen.some((r) => r.database === "archive"));
});

test("without database, sql, find and join_keys ask what they ask on main, and naming the connected database is the same", async () => {
  const { call } = await serve(ON);
  for (const extra of [{}, { database: "catalog" }]) {
    // A plain read is checked against the main text column of the table it
    // reads, on the connected database: the tables are listed through the
    // binding, and the statement goes to the service with the check.
    const plain = await call("infino_sql", { query: "SELECT * FROM docs", ...extra });
    assert.ok(
      plain.sent.every((r) => r.database === "catalog"),
      JSON.stringify(asked(plain.sent)),
    );
    assert.deepEqual(
      plain.sent.filter((r) => r.route === "query_sql").map((r) => [r.binding, r.body.validate]),
      [[false, { table_name: "docs", field_name: "content" }]],
    );
    assert.deepEqual(plain.body.validation, { valid: true });

    // A checked read goes to the service once, with the check and nothing else.
    const checked = await call("infino_sql", { query: SEARCH, ...extra });
    assert.deepEqual(asked(checked.sent.filter((r) => r.route !== "list_tables")), [
      {
        route: "query_sql",
        database: "catalog",
        binding: false,
        body: { query: SEARCH, validate: { table_name: "docs", field_name: "body" } },
      },
    ]);
    assert.deepEqual(Object.keys(checked.body), ["rows", "validation", "took_ms"]);

    const keys = await call("infino_join_keys", { tables: ["events", "visitors"], ...extra });
    assert.deepEqual(asked(keys.sent), [
      { route: "join_keys", database: "catalog", binding: false, body: { tables: ["events", "visitors"] } },
    ]);
    assert.deepEqual(keys.body, {
      joins: [{ from_table: "events", to_table: "visitors", predicate: "events.visitor_id = visitors.id" }],
    });
  }

  const found = await call("infino_find", { table: "docs", query: "indemnity", limit: 5 });
  // The table's shape was read for the plain read's check above, and is kept.
  assert.deepEqual(found.routes, ["query_sql/catalog"]);
  assert.deepEqual(found.sent.at(-1).body, {
    query:
      'SELECT COUNT(*) OVER () AS __infino_total, "_id", "content", "path", "chunk" ' +
      "FROM token_match('docs', 'content', 'indemnity', 'and') ORDER BY _id LIMIT 5",
  });
  assert.deepEqual(Object.keys(found.body), ["query", "table", "column", "key", "matches", "total"]);
  const again = await call("infino_find", {
    table: "docs",
    query: "indemnity",
    limit: 5,
    database: "catalog",
  });
  assert.deepEqual(again.routes, ["query_sql/catalog"]);
  assert.deepEqual(again.body, found.body);
});

test("find, read, table_card and validate with a database read that database, by its own table shapes", async () => {
  const { call } = await serve(ON);
  const found = await call("infino_find", {
    table: "docs",
    query: "indemnity",
    limit: 5,
    database: "archive",
  });
  assert.ok(found.ok, found.text);
  assert.deepEqual(found.routes, [
    "schema/archive",
    "table_card/archive",
    "hydrate/archive",
    "query_sql/archive",
  ]);
  assert.ok(found.sent.every((r) => !r.binding));
  // The other database's `docs` is searched by its own text column.
  assert.match(
    found.sent.at(-1).body.query,
    /FROM token_match\('docs', 'body', 'indemnity', 'and'\) ORDER BY _id LIMIT 5$/,
  );
  assert.equal(found.body.database, "archive");
  assert.equal(found.body.column, "body");
  assert.equal(found.body.key, "note_id");
  assert.deepEqual(found.body.matches, [{ body: "held in archive" }]);

  // The connected database's `docs` keeps its own shape beside it: two
  // tables of one name, two shapes, each read once.
  const here = await call("infino_find", { table: "docs", query: "indemnity", limit: 5 });
  assert.deepEqual(here.routes, [
    "schema/catalog",
    "table_card/catalog",
    "hydrate/catalog",
    "query_sql/catalog",
  ]);
  assert.match(here.sent.at(-1).body.query, /token_match\('docs', 'content', /);
  assert.ok(!("database" in here.body));
  assert.deepEqual(here.body.matches, [{ _id: 7, content: "held in catalog" }]);
  const there = await call("infino_find", { table: "docs", query: "cap", database: "archive" });
  assert.deepEqual(there.routes, ["query_sql/archive"]);
  assert.match(there.sent[0].body.query, /token_match\('docs', 'body', /);

  // A read pages a long document, and the calls for the rest name the database.
  const read = await call("infino_read", { table: "docs", paths: ["a.md"], database: "archive" });
  assert.ok(read.ok, read.text);
  // The shape is kept: the read is its statements alone, every one to that database.
  assert.deepEqual([...new Set(read.routes)], ["query_sql/archive"]);
  assert.equal(read.body.database, "archive");
  assert.equal(read.body.files[0].to, 400);
  assert.deepEqual(read.body.next, [{ table: "docs", database: "archive", paths: ["a.md"], from: 401 }]);
  const rest = await call("infino_read", read.body.next[0]);
  assert.deepEqual([...new Set(rest.routes)], ["query_sql/archive"]);
  assert.match(rest.body.files[0].lines, /^401: line 401\n/);
  assert.ok(!("next" in rest.body));

  const card = await call("infino_table_card", { table: "docs", database: "archive" });
  assert.deepEqual(card.routes, ["table_card/archive"]);
  assert.equal(card.body.served_by, "archive");

  const verdict = await call("infino_validate", {
    table: "docs",
    question: "what caps the indemnity?",
    statement: SEARCH,
    rows: [],
    database: "archive",
  });
  assert.deepEqual(verdict.routes, ["validate/archive"]);
  assert.equal(verdict.sent[0].body.field_name, "body");
  assert.deepEqual(verdict.body, { valid: true, served_by: "archive" });
});

test("describe_columns with a question and no table asks for the tables' cards", async () => {
  const { client, call, svc } = await serve(ON);
  const tool = (await client.listTools()).tools.find((t) => t.name === "infino_describe_columns");
  assert.deepEqual(tool.inputSchema.required ?? [], []);
  assert.doesNotMatch(tool.inputSchema.properties.table.description, /across the database/);
  const cards = await call("infino_describe_columns", { question: "who visited last week?" });
  assert.ok(cards.ok, cards.text);
  assert.deepEqual(cards.routes, ["list_tables/catalog", "table_card/catalog"]);
  const asked = cards.sent.find((r) => r.route === "table_card");
  assert.deepEqual(asked.query, {
    tables: "docs,events,visitors",
    tier: "enriched",
    question: "who visited last week?",
  });
  assert.deepEqual(cards.body, {
    question: "who visited last week?",
    cards: {
      docs: { table: "docs" },
      events: { table: "events" },
      visitors: { table: "visitors" },
    },
  });
  // Neither a table nor a question is still refused before anything is sent.
  const before = svc.seen.length;
  for (const args of [{}, { question: "   " }]) {
    const refused = await call("infino_describe_columns", args);
    assert.ok(!refused.ok);
    assert.equal(
      refused.text,
      "describe_columns needs `table`, or `question` (what you need the columns for)",
    );
    assert.deepEqual(refused.routes, []);
  }
  assert.equal(svc.seen.length, before, "a call the handler refused reached the service");
});

test("describe_columns with tables ranks only the tables they name or match", async () => {
  const { client, call, svc } = await serve(ON);
  const tool = (await client.listTools()).tools.find((t) => t.name === "infino_describe_columns");
  assert.equal(tool.inputSchema.properties.tables.type, "array");
  // A pattern and a name together: only the tables they reach are ranked, case ignored.
  const scoped = await call("infino_describe_columns", {
    question: "who visited last week?",
    tables: ["V*", "events"],
  });
  assert.ok(scoped.ok, scoped.text);
  assert.deepEqual(scoped.routes, ["list_tables/catalog", "table_card/catalog"]);
  assert.deepEqual(scoped.sent.find((r) => r.route === "table_card").query, {
    tables: "events,visitors",
    tier: "enriched",
    question: "who visited last week?",
  });
  assert.deepEqual(Object.keys(scoped.body.cards), ["events", "visitors"]);
  // Another database's tables are scoped there.
  const there = await call("infino_describe_columns", {
    question: "which notes?",
    tables: ["d*"],
    database: "archive",
  });
  assert.ok(there.ok, there.text);
  assert.deepEqual(there.routes.slice(0, 1), ["list_tables/archive"]);
  // A table made since the kept listing is found: the list is read again
  // before an entry is refused.
  ACCOUNT.catalog.tables.sessions = [{ name: "visitor_id", type: "utf8" }];
  try {
    const made = await call("infino_describe_columns", {
      question: "how long are sessions?",
      tables: ["sessions", "events"],
    });
    assert.ok(made.ok, made.text);
    assert.deepEqual(made.routes, ["list_tables/catalog", "table_card/catalog"]);
    assert.equal(made.sent.find((r) => r.route === "table_card").query.tables, "events,sessions");
  } finally {
    delete ACCOUNT.catalog.tables.sessions;
  }
  // An entry that matches no table, read again, is named, and no card is asked for.
  const none = await call("infino_describe_columns", {
    question: "who visited?",
    tables: ["visitors", "prod_*"],
  });
  assert.ok(!none.ok);
  assert.equal(none.text, "describe_columns: no table matches `prod_*`");
  assert.deepEqual(none.routes, ["list_tables/catalog"]);
  // `tables` with `table`, or without a question, is refused before anything is sent.
  const seen = svc.seen.length;
  const both = await call("infino_describe_columns", { question: "q", table: "docs", tables: ["docs"] });
  assert.ok(!both.ok);
  assert.match(both.text, /`table` or `tables`, not both/);
  const bare = await call("infino_describe_columns", { tables: ["docs"] });
  assert.ok(!bare.ok);
  assert.match(bare.text, /needs `question` with `tables`/);
  assert.equal(svc.seen.length, seen, "a call the handler refused reached the service");
});

test("describe_columns and join_keys with a database ask that database", async () => {
  const { call } = await serve(ON);
  const columns = await call("infino_describe_columns", { table: "docs", pattern: "*", database: "archive" });
  assert.ok(columns.ok, columns.text);
  assert.deepEqual(columns.routes, [
    "table_card/archive",
    "schema/archive",
    "table_card/archive",
    "hydrate/archive",
  ]);
  assert.deepEqual(columns.sent[0].query, { table: "docs", tier: "enriched", pattern: "*" });
  assert.deepEqual(columns.body, {
    table: "docs",
    database: "archive",
    pattern: "*",
    matched: 1,
    listed: 1,
    columns: [{ name: "path" }],
    key_column: "note_id",
    link_column: null,
    cite:
      "Cite no row by an id: its note_id or _id looks a row up and never goes in the answer as a reference - " +
      "answer with the rows' own values.",
  });
  // A table with no card there is answered from that database's schema, over the service's own route.
  const bare = await call("infino_describe_columns", { table: "events", pattern: "*", database: "archive" });
  assert.deepEqual(bare.routes, [
    "table_card/archive",
    "table_card/archive",
    "schema/archive",
    "schema/archive",
    "table_card/archive",
    "hydrate/archive",
  ]);
  assert.ok(bare.sent.every((r) => !r.binding));
  assert.deepEqual(bare.body, {
    table: "events",
    database: "archive",
    pattern: "*",
    matched: 1,
    listed: 1,
    columns: [{ name: "person", type: "utf8" }],
    card: false,
    key_column: "_id",
    link_column: null,
    cite:
      "Cite no row by an id: its _id looks a row up and never goes in the answer as a reference - " +
      "answer with the rows' own values.",
  });

  const keys = await call("infino_join_keys", { tables: ["events", "visitors"], database: "archive" });
  assert.deepEqual(asked(keys.sent), [
    { route: "join_keys", database: "archive", binding: false, body: { tables: ["events", "visitors"] } },
  ]);
  assert.deepEqual(keys.body, {
    database: "archive",
    joins: [{ from_table: "events", to_table: "visitors", predicate: "events.person = visitors.email" }],
  });
});

test("sql with a database runs a read over the service's routes on that database", async () => {
  const { call } = await serve(ON);
  const plain = await call("infino_sql", { query: "SELECT * FROM docs", database: "archive" });
  assert.ok(plain.ok, plain.text);
  // The tables there, the shape of the one it reads, then the read, checked
  // against that table's main text column.
  assert.deepEqual(
    asked(plain.sent).map(({ route, database, binding }) => [route, database, binding]),
    [
      ["list_tables", "archive", false],
      ["schema", "archive", false],
      ["table_card", "archive", false],
      ["hydrate", "archive", false],
      ["query_sql", "archive", false],
    ],
  );
  assert.deepEqual(plain.sent.at(-1).body, {
    query: "SELECT * FROM docs",
    validate: { table_name: "docs", field_name: "body" },
  });
  assert.deepEqual(plain.body, {
    database: "archive",
    rows: [{ served_by: "archive" }],
    validation: { valid: true },
    took_ms: plain.body.took_ms,
  });

  // A text search is checked there, and ordered for its question, in one request.
  const question = "what caps the indemnity?";
  const checked = await call("infino_sql", { query: SEARCH, question, database: "archive" });
  assert.ok(checked.ok, checked.text);
  assert.deepEqual(asked(checked.sent), [
    {
      route: "query_sql",
      database: "archive",
      binding: false,
      body: {
        query: SEARCH,
        validate: { table_name: "docs", field_name: "body", question },
        rerank: { question },
      },
    },
  ]);
  assert.equal(checked.body.database, "archive");
  assert.deepEqual(checked.body.validation, { valid: true });
});

test("sql with a database refuses a write, and expand, before anything is sent", async () => {
  const { call } = await serve(ON);
  for (const [query, word] of [
    ["INSERT INTO docs VALUES ('x')", "INSERT"],
    ["DELETE FROM docs WHERE path = 'a.md'", "DELETE"],
    ["DROP TABLE docs", "DROP"],
    ["CREATE TABLE copy AS SELECT * FROM docs", "CREATE"],
    ["WITH gone AS (SELECT 1) INSERT INTO docs SELECT * FROM gone", "INSERT"],
    ["SELECT * INTO copy FROM docs", "INTO"],
    ["/* SELECT */ UPDATE docs SET path = 'b.md'", "UPDATE"],
  ]) {
    const refused = await call("infino_sql", { query, database: "archive" });
    assert.ok(!refused.ok, query);
    assert.match(refused.text, /^sql refused: with `database` only a read runs/, query);
    assert.ok(refused.text.includes(`names ${word}.`), `${query}: ${refused.text}`);
    assert.match(refused.text, /leave `database` out/, query);
    assert.deepEqual(refused.routes, [], `${query}: nothing was sent`);
  }
  // A write's word inside quoted text is not a write.
  const quoted = await call("infino_sql", {
    query: "SELECT * FROM docs WHERE body = 'insert into the record'",
    database: "archive",
  });
  assert.ok(quoted.ok, quoted.text);
  assert.equal(quoted.sent.at(-1).database, "archive");

  const expanded = await call("infino_sql", {
    query: "SELECT * FROM docs",
    expand: true,
    database: "archive",
  });
  assert.ok(!expanded.ok);
  assert.match(expanded.text, /`expand` .* does not go with `database`/);
  assert.deepEqual(expanded.routes, []);
});

test("a catalog read over another database is sent to the tools that read that database", async () => {
  const { call } = await serve(ON);
  const query = "SELECT table_name FROM information_schema.tables";
  const there = await call("infino_sql", { query, database: "archive" });
  assert.ok(!there.ok);
  assert.match(there.text, /^sql refused: this statement reads information_schema/);
  assert.match(there.text, /tables of archive with infino_list_databases and `database`/);
  assert.match(there.text, /infino_describe_columns with `database`/);
  assert.doesNotMatch(there.text, /infino_list_tables|infino_describe_table\b/);
  assert.deepEqual(there.routes, [], "nothing was sent");

  for (const extra of [{}, { database: "catalog" }]) {
    const here = await call("infino_sql", { query, ...extra });
    assert.ok(!here.ok);
    assert.match(
      here.text,
      /Call infino_describe_columns with your question for the cards of the tables it needs, then with a table for its columns/,
    );
    assert.doesNotMatch(here.text, /infino_describe_table\b/);
    assert.deepEqual(here.routes, []);
  }
});

test("a join is checked against the keys of the database it runs on, and the keys asked are kept by database", async () => {
  const { call } = await serve(ON);
  // On the connected database the statement joins on its key and runs.
  const here = await call("infino_sql", { query: JOIN });
  assert.ok(here.routes.includes("join_keys/catalog"));
  assert.ok(!here.routes.some((r) => r.endsWith("/archive")));
  assert.ok(
    here.sent.some((r) => r.route === "query_sql" && r.database === "catalog"),
    "it ran",
  );

  // On the other database the same tables join on another key: the read
  // runs, and its result names that key.
  const there = await call("infino_sql", { query: JOIN, database: "archive" });
  assert.ok(there.ok, there.text);
  assert.match(there.text, /on columns infino_join_keys did not find/);
  assert.match(there.text, /events\.person = visitors\.email/);
  assert.deepEqual(there.routes.slice(0, 2), ["list_tables/archive", "join_keys/archive"]);
  assert.ok(there.routes.includes("query_sql/archive"), "it ran");

  // Written on that database's key, it runs there.
  const keyed = await call("infino_sql", {
    query: "SELECT * FROM events e JOIN visitors v ON e.person = v.email",
    database: "archive",
  });
  assert.ok(keyed.ok, keyed.text);
  // Neither the table names, the keys nor the table's shape (read when the
  // read off the key ran) are asked for again: only the statement runs.
  assert.deepEqual(keyed.routes, ["query_sql/archive"]);
  const again = await call("infino_sql", { query: JOIN });
  assert.ok(!again.routes.some((r) => r.startsWith("join_keys")));
  const offKey = await call("infino_sql", { query: JOIN, database: "archive" });
  assert.ok(offKey.ok, offKey.text);
  assert.match(offKey.text, /events\.person = visitors\.email/);
  assert.ok(!offKey.routes.some((r) => r.startsWith("join_keys")));
});

test("hybrid search with a question and a database is run by the service on that database", async () => {
  const { call } = await serve(ON);
  const question = "what caps the indemnity?";
  const hits = await call("infino_hybrid_search", {
    table: "docs",
    query: "indemnity cap",
    k: 3,
    question,
    database: "archive",
  });
  assert.ok(hits.ok, hits.text);
  // The other database's shape, read for a search (it has no vector column
  // to check), then the search by keywords.
  assert.deepEqual(hits.routes, [
    "schema/archive",
    "table_card/archive",
    "hydrate/archive",
    "bm25_search/archive",
  ]);
  assert.ok(hits.sent.every((r) => !r.binding));
  assert.equal(hits.sent.at(-1).body.table_name, "docs");
  assert.equal(hits.body.database, "archive");
  assert.equal(hits.body.ranking, "keyword");
  assert.deepEqual(hits.body.results, [{ _id: 1, served_by: "archive", score: 0.9 }]);

  // Without a question the search runs in the binding, which reaches the
  // connected database alone; the graph is the connected database's too.
  const unasked = await call("infino_hybrid_search", {
    table: "docs",
    query: "indemnity",
    database: "archive",
  });
  assert.ok(!unasked.ok);
  assert.match(unasked.text, /'database' goes with 'question'/);
  assert.deepEqual(unasked.routes, []);
  const expanded = await call("infino_hybrid_search", {
    table: "docs",
    query: "indemnity",
    question,
    expand: true,
    database: "archive",
  });
  assert.ok(!expanded.ok);
  assert.match(expanded.text, /'expand' .* does not go with 'database'/);
  assert.deepEqual(expanded.routes, []);
});

test("a database the account does not have is refused in the service's words, on every tool", async () => {
  const { call } = await serve(ON);
  const words = /database nowhere is not registered for this account/;
  for (const [name, args] of [
    ["infino_find", { table: "docs", query: "x" }],
    ["infino_read", { table: "docs", paths: ["a.md"] }],
    ["infino_table_card", { table: "docs" }],
    ["infino_validate", { table: "docs", question: "q", statement: "s", rows: [] }],
    ["infino_describe_columns", { table: "docs", pattern: "*" }],
    ["infino_sql", { query: "SELECT * FROM docs" }],
    ["infino_hybrid_search", { table: "docs", query: "x", question: "q" }],
  ]) {
    const missing = await call(name, { ...args, database: "nowhere" });
    assert.ok(!missing.ok, `${name}: ${missing.text}`);
    assert.match(missing.text, words, name);
    assert.ok(
      missing.sent.every((r) => r.database === "nowhere"),
      name,
    );
  }
  // join_keys answers a 404 as it does for a table with no card: no keys, and the service's words in the note.
  const keys = await call("infino_join_keys", { tables: ["events", "visitors"], database: "nowhere" });
  assert.match(keys.text, words);
  assert.equal(keys.body.card, false);
});

// --- a load into another database ------------------------------------------------------

const LOAD_TOOLS = ["infino_hydrate", "infino_hydrate_status", "infino_hydrate_cancel"];
const LOAD = { table: "exports", kind: "bucket", bucket: "acme-exports" };
const REQUEST = {
  table: "exports",
  source: { kind: "bucket", bucket: "acme-exports", prefix: "" },
  format: "auto",
};

test("the load tools take an optional database in the account scope, and in no narrower one", async () => {
  const offered = async (env) => {
    const { client } = await serve(ON, env);
    return new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  };
  const wide = await offered({});
  for (const name of LOAD_TOOLS) {
    const { properties, required } = wide.get(name).inputSchema;
    assert.equal(properties.database?.type, "string", name);
    assert.equal(properties.database.minLength, 1, name);
    assert.ok(!required.includes("database"), name);
  }
  assert.match(wide.get("infino_hydrate").description, /With `database`, the load goes into that database/);

  // Held to the connected database: no `database`, in the schema or the text.
  const held = await offered({ INFINO_MCP_SCOPE: "database" });
  for (const name of LOAD_TOOLS) {
    assert.ok(!("database" in held.get(name).inputSchema.properties), name);
    assert.doesNotMatch(held.get(name).description, /`database`/, name);
  }
  // Read-only mode removes the load and its cancel, whatever the scope. The status stays (below).
  const reader = await offered({ INFINO_MCP_READ_ONLY: "1" });
  for (const name of ["infino_hydrate", "infino_hydrate_cancel"])
    assert.ok(!reader.has(name), `${name} offered read-only`);
  // And an account without the features is offered none of it.
  const { client } = await serve(OFF);
  const plain = (await client.listTools()).tools.map((t) => t.name);
  for (const name of LOAD_TOOLS) assert.ok(!plain.includes(name), name);
});

test("read-only mode keeps the status of a load, with `database` in the account scope alone", async () => {
  const { client, call } = await serve(ON, { INFINO_MCP_READ_ONLY: "1" });
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  const status = tools.get("infino_hydrate_status");
  assert.ok(status, "the status of a load is not offered read-only");
  assert.equal(status.annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(status.inputSchema.properties), ["table", "database"]);
  assert.deepEqual(status.inputSchema.required, ["table"]);
  // It does not send the model to a tool that is not offered.
  for (const [name, tool] of tools) assert.doesNotMatch(tool.description, /infino_hydrate\b/, name);
  assert.doesNotMatch(client.getInstructions(), /infino_hydrate\b|infino_hydrate_cancel/);

  const there = await call("infino_hydrate_status", { table: "exports", database: "archive" });
  assert.deepEqual(there.routes, ["hydrate/archive"]);
  assert.equal(there.sent[0].method, "GET");
  assert.deepEqual(there.body, { database: "archive", job: "exports-1", state: "running", in: "archive" });
  const here = await call("infino_hydrate_status", { table: "exports" });
  assert.deepEqual(here.routes, ["hydrate/catalog"]);
  assert.deepEqual(here.body, { job: "exports-1", state: "running", in: "catalog" });

  // Held to the connected database it takes no `database`, and one sent anyway is dropped.
  const held = await serve(ON, { INFINO_MCP_READ_ONLY: "1", INFINO_MCP_SCOPE: "database" });
  const narrow = (await held.client.listTools()).tools.find((t) => t.name === "infino_hydrate_status");
  assert.deepEqual(Object.keys(narrow.inputSchema.properties), ["table"]);
  const dropped = await held.call("infino_hydrate_status", { table: "exports", database: "archive" });
  assert.deepEqual(dropped.routes, ["hydrate/catalog"]);
});

test("a database sent to a load in the database scope is dropped, and the connected database loaded", async () => {
  const { call } = await serve(ON, { INFINO_MCP_SCOPE: "database" });
  const loaded = await call("infino_hydrate", { ...LOAD, database: "archive" });
  assert.ok(loaded.ok, loaded.text);
  assert.deepEqual(loaded.routes, ["hydrate/catalog"]);
  assert.ok(!("database" in loaded.body));
});

test("a load into a database the account holds goes to that database, and status and cancel follow it there", async () => {
  const { call } = await serve(ON);
  const loaded = await call("infino_hydrate", { ...LOAD, database: "archive" });
  assert.ok(loaded.ok, loaded.text);
  // The database is registered if new (it is not: 409), then the load is posted to it.
  assert.deepEqual(loaded.routes, ["databases", "hydrate/archive"]);
  assert.equal(loaded.sent[0].method, "POST");
  assert.deepEqual(loaded.sent[0].body, { name: "archive" });
  assert.deepEqual(loaded.sent[1].body, REQUEST, "`database` is not part of the service's request");
  const { took_ms, follow, ...answer } = loaded.body;
  assert.deepEqual(answer, {
    database: "archive",
    registered: false,
    request: REQUEST,
    job: "exports-1",
    state: "pending",
    loads_into: "archive",
  });
  assert.equal(typeof took_ms, "number");
  assert.match(follow, /infino_hydrate_status with the table and the database follows it/);

  const status = await call("infino_hydrate_status", { table: "exports", database: "archive" });
  assert.deepEqual(status.routes, ["hydrate/archive"]);
  assert.equal(status.sent[0].method, "GET");
  assert.deepEqual(status.body, { database: "archive", job: "exports-1", state: "running", in: "archive" });

  const cancelled = await call("infino_hydrate_cancel", { table: "exports", database: "archive" });
  assert.deepEqual(cancelled.routes, ["hydrate/archive"]);
  assert.equal(cancelled.sent[0].method, "DELETE");
  assert.deepEqual(cancelled.body, {
    database: "archive",
    table: "exports",
    cancelling: { job: "exports-1", state: "cancelling", in: "archive" },
  });

  // Without `database`, and naming the connected one, each acts on the connected database as before.
  for (const database of [undefined, "catalog"]) {
    const here = await call("infino_hydrate", { ...LOAD, ...(database ? { database } : {}) });
    assert.deepEqual(here.routes, ["hydrate/catalog"], "nothing is registered for the connected database");
    assert.ok(!("database" in here.body) && !("registered" in here.body));
    assert.match(here.body.follow, /infino_hydrate_status with the table follows it/);
    const record = await call("infino_hydrate_status", {
      table: "exports",
      ...(database ? { database } : {}),
    });
    assert.deepEqual(record.routes, ["hydrate/catalog"]);
    assert.deepEqual(record.body, { job: "exports-1", state: "running", in: "catalog" });
  }
});

test("a load into a database the account does not hold registers it first, and a dry run registers nothing", async () => {
  const { call } = await serve(ON);
  // A dry run asks whether the account holds it, says it would be registered, and sends no load.
  const dry = await call("infino_hydrate", { ...LOAD, database: "fresh", dry_run: true });
  assert.ok(dry.ok, dry.text);
  assert.deepEqual(dry.routes, ["databases"]);
  assert.equal(dry.sent[0].method, "GET");
  assert.deepEqual(dry.body, {
    dry_run: true,
    database: "fresh",
    database_note:
      "fresh is not a database of this account yet; a run that is not a dry run registers it first",
    request: { ...REQUEST, dry_run: true },
  });
  // A dry run into one it holds is checked by the service there, with nothing registered.
  const checked = await call("infino_hydrate", { ...LOAD, database: "archive", dry_run: true });
  assert.deepEqual(checked.routes, ["databases", "hydrate/archive"]);
  assert.equal(checked.sent[0].method, "GET");
  assert.equal(checked.body.database, "archive");
  assert.equal(checked.body.checked_in, "archive");
  assert.ok(!("database_note" in checked.body) && !("registered" in checked.body));

  // The load itself registers the database, then loads into it.
  const loaded = await call("infino_hydrate", { ...LOAD, database: "fresh" });
  assert.ok(loaded.ok, loaded.text);
  assert.deepEqual(
    loaded.sent.map((r) => [r.method, r.route, r.database]),
    [
      ["POST", "databases", undefined],
      ["POST", "hydrate", "fresh"],
    ],
  );
  assert.equal(loaded.body.registered, true);
  assert.equal(loaded.body.loads_into, "fresh");
  // Loaded again, it is there already.
  const again = await call("infino_hydrate", { ...LOAD, database: "fresh", if_exists: "append" });
  assert.equal(again.body.registered, false);
});

test("a database that cannot be registered fails the load, and nothing is loaded", async () => {
  const { call } = await serve(ON);
  const refused = await call("infino_hydrate", { ...LOAD, database: "forbidden" });
  assert.ok(!refused.ok);
  assert.match(refused.text, /^hydrate failed: .*this key may not create databases/);
  assert.deepEqual(refused.routes, ["databases"], "a load was sent after the registration failed");
  // A bad source is refused before anything is registered.
  const sourceless = await call("infino_hydrate", { table: "exports", kind: "bucket", database: "fresh" });
  assert.equal(sourceless.text, "hydrate failed: a bucket source names the bucket");
  assert.deepEqual(sourceless.routes, []);
  // Status and cancel of a database the account does not hold keep the service's words.
  for (const name of ["infino_hydrate_status", "infino_hydrate_cancel"]) {
    const missing = await call(name, { table: "exports", database: "nowhere" });
    assert.ok(!missing.ok, name);
    assert.match(missing.text, /database nowhere is not registered for this account/, name);
  }
});

// --- infino_sql: the table a statement is about ------------------------------------------

/** A statement with no text search: it is checked against the table it names. */
const PLAIN = "SELECT note_id FROM docs LIMIT 5";

test("infino_sql takes `table` beside `database`: the table its rows are checked against", async () => {
  const { call, client } = await serve(ON);
  const sql = (await client.listTools()).tools.find((t) => t.name === "infino_sql");
  assert.equal(sql.inputSchema.properties.table.type, "string");
  assert.ok(!(sql.inputSchema.required ?? []).includes("table"));
  assert.match(sql.inputSchema.properties.table.description, /^Only with `database`: /);
  const checks = (made) => made.sent.filter((r) => r.route === "query_sql").map((r) => r.body.validate);

  // Absent, a statement with no text search is checked against the main text
  // column of the first table it names.
  const first = await call("infino_sql", { query: PLAIN, database: "archive" });
  assert.ok(first.ok, first.text);
  assert.deepEqual(checks(first), [{ table_name: "docs", field_name: "body" }]);
  assert.deepEqual(first.body.validation, { valid: true });

  // With it, the rows are checked against that table's main full-text column, in that database.
  const question = "which notes cap the indemnity?";
  const checked = await call("infino_sql", { query: PLAIN, database: "archive", table: "docs", question });
  assert.ok(checked.ok, checked.text);
  assert.ok(
    checked.sent.every((r) => r.database === "archive"),
    "the connected database was asked",
  );
  assert.deepEqual(checks(checked), [{ table_name: "docs", field_name: "body", question }]);
  assert.equal(checked.body.database, "archive");
  assert.deepEqual(checked.body.validation, { valid: true });

  // Absent, the statement's own text search names the table and column; named, the table's main column.
  const pathSearch = "SELECT path FROM bm25_search('docs', 'path', 'indemnity', 10)";
  const own = await call("infino_sql", { query: pathSearch, database: "archive" });
  assert.deepEqual(checks(own), [{ table_name: "docs", field_name: "path" }]);
  const named = await call("infino_sql", { query: pathSearch, database: "archive", table: "docs" });
  assert.deepEqual(checks(named), [{ table_name: "docs", field_name: "body" }]);

  // A table with no full-text column leaves the check to the statement's own search.
  const flat = await call("infino_sql", { query: pathSearch, database: "archive", table: "events" });
  assert.ok(flat.ok, flat.text);
  assert.deepEqual(checks(flat), [{ table_name: "docs", field_name: "path" }]);
});

test("infino_sql refuses `table` without `database`, and a table the database does not hold", async () => {
  const { call } = await serve(ON);
  const alone = await call("infino_sql", { query: "SELECT * FROM docs", table: "docs" });
  assert.ok(!alone.ok);
  assert.match(alone.text, /^sql refused: `table` goes with `database`, .*Nothing was sent or run\./);
  assert.deepEqual(alone.routes, []);
  // Every statement of a batch is refused the same way.
  const batch = await call("infino_sql", { queries: ["SELECT 1", "SELECT 2"], table: "docs" });
  for (const one of batch.body.results) assert.match(one.error, /^sql refused: `table` goes with `database`/);
  assert.deepEqual(batch.routes, []);

  // The database's tables are listed afresh before a table is said not to be there.
  const missing = await call("infino_sql", { query: PLAIN, database: "archive", table: "nope" });
  assert.ok(!missing.ok);
  assert.equal(
    missing.text,
    "sql: archive has no table nope; its tables are docs, events, visitors. Nothing was run.",
  );
  assert.deepEqual([...new Set(missing.routes)], ["list_tables/archive"]);
  const nowhere = await call("infino_sql", { query: PLAIN, database: "nowhere", table: "docs" });
  assert.match(nowhere.text, /database nowhere is not registered for this account/);
});

test("`table` is offered on infino_sql only where `database` is", async () => {
  for (const [why, env] of [["the database scope", { INFINO_MCP_SCOPE: "database" }]]) {
    const { client } = await serve(ON, env);
    const sql = (await client.listTools()).tools.find((t) => t.name === "infino_sql");
    assert.ok(!("table" in sql.inputSchema.properties), why);
  }
  const { client, call } = await serve(OFF);
  const sql = (await client.listTools()).tools.find((t) => t.name === "infino_sql");
  assert.ok(!("table" in sql.inputSchema.properties), "an account without the features");
  // One sent anyway there is dropped with the rest the schema does not name.
  const sent = await call("infino_sql", { query: SEARCH, table: "docs" });
  assert.ok(sent.ok, sent.text);
  assert.deepEqual(sent.routes, ["query_sql/catalog"]);
});
