// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The tools that read a table's rows on Infino Cloud (find, read, table_card,
// validate), end to end: the built server spawned over stdio against a local
// stand-in for the service, so the tool list and each call are checked as a
// client sees them and as the service receives them. The binding's own hosted
// transport is never reached here (nothing calls a binding tool). Requires
// `npm run build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const PLATFORM_TOOLS = ["infino_find", "infino_read", "infino_table_card", "infino_validate", "infino_cite"];

// --- the stand-in service ---------------------------------------------------------

/** A table of documents cut into passages: `path` names a document, `chunk`
 * numbers its passages, `content` holds a passage. */
const DOCS_SCHEMA = [
  { name: "content", type: "large_utf8" },
  { name: "path", type: "large_utf8" },
  { name: "title", type: "large_utf8" },
  { name: "chunk", type: "i32" },
];
const DOCS_CARD = {
  table: "docs",
  rows: 3,
  text_column: "content",
  schema: [
    { name: "content", index: "fts", count: 3 },
    { name: "path", index: "scalar", count: 2 },
    { name: "title", index: "scalar", count: 3 },
    { name: "chunk", index: "scalar", count: 3 },
  ],
};
const DOCS_LOAD = { state: "succeeded", request: { table: "docs", chunk: { column: "content" } } };

/** A table of records with full text and no path column: no documents. */
const TICKETS_SCHEMA = [
  { name: "ticket_id", type: "utf8" },
  { name: "body", type: "large_utf8" },
];

/** A table with no full-text column at all. */
const ACCOUNTS_SCHEMA = [
  { name: "account_id", type: "i64" },
  { name: "kind", type: "utf8" },
];

const SCHEMAS = { docs: DOCS_SCHEMA, tickets: TICKETS_SCHEMA, accounts: ACCOUNTS_SCHEMA };

/** The rows `query_sql` answers a statement with: a find's matches with the
 * table-wide total beside each, a read's first rows by path, then its
 * passages by id. */
function rowsFor(query) {
  // 2,500 rows hold "clause": the page the statement's LIMIT and OFFSET name.
  if (query.includes("token_match('docs', 'content', 'clause'")) {
    const [, limit, offset = "0"] = /LIMIT (\d+)(?: OFFSET (\d+))?$/.exec(query);
    const from = Number(offset);
    const to = Math.min(from + Number(limit), 2_500);
    return Array.from({ length: Math.max(0, to - from) }, (_, i) => ({
      __infino_total: 2_500,
      _id: from + i,
      content: "clause",
    }));
  }
  if (query.includes("token_match('docs'")) {
    return [
      {
        __infino_total: 2,
        _id: 7,
        content: "the indemnity cap is twelve months of fees",
        title: "msa",
        chunk: 1,
      },
      {
        __infino_total: 2,
        _id: 9,
        content: "no indemnity for consequential loss",
        title: "sow",
        chunk: 0,
        path: "b",
      },
    ];
  }
  if (query.includes("token_match('tickets'")) return [{ __infino_total: 1, ticket_id: "T-1", body: "x" }];
  if (query.includes('"path" IN (')) {
    return [
      { __infino_id: "100", content: "MASTER SERVICES AGREEMENT\n1. Scope", path: "msa.docx", title: "msa" },
    ];
  }
  if (query.includes("BETWEEN")) {
    return [
      { __infino_id: "102", chunk: 0, content: "another document" },
      { __infino_id: "101", chunk: 1, content: "2. Fees\n3. Term" },
    ];
  }
  return [];
}

/** A stand-in for the service: answers the features route with `features`
 * (an object, or a status number for a bare failure) and the routes the
 * tools read through, and records what it was asked. `state.dropped` names
 * tables whose statements it answers as not found. */
async function standIn(features) {
  const seen = [];
  const state = { dropped: new Set() };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://stand-in");
      const route = url.pathname.replace(/^\/v1\//, "").replace(/\/catalog$/, "");
      const sent = body ? JSON.parse(body) : null;
      seen.push({ method: req.method, route, query: Object.fromEntries(url.searchParams), body: sent });
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (route === "account/features") {
        return typeof features === "number" ? send(features, { error: "no" }) : send(200, features);
      }
      if (route === "schema") {
        const fields = SCHEMAS[sent.table_name];
        return fields ? send(200, fields) : send(404, { error: `table ${sent.table_name} not found` });
      }
      if (route === "table_card") {
        const table = url.searchParams.get("table");
        return table === "docs"
          ? send(200, { card: DOCS_CARD })
          : send(404, { error: `no lean card for table ${table}: it has not been optimized yet` });
      }
      if (route === "hydrate") {
        return url.searchParams.get("table") === "docs"
          ? send(200, DOCS_LOAD)
          : send(404, { error: "no hydrate job for the table" });
      }
      if (route === "query_sql") {
        const dropped = [...state.dropped].find((table) => sent.query.includes(table));
        if (dropped) return send(404, { error: `table ${dropped} not found` });
        return send(200, rowsFor(sent.query));
      }
      if (route === "validate") {
        if (sent.table_name === "tickets") {
          return send(403, { error: "validation is switched off for this account by its administrator" });
        }
        return send(200, { valid: false, reason: "no rows", absent: ["zebra"] });
      }
      if (route === "sub_agent") {
        const calls = sent.calls ?? [];
        return send(200, { facts: calls.map((c, i) => ({ row: { call: i, tool: c.tool } })) });
      }
      if (route === "cite") {
        return send(200, { answer: sent.answer, citations: 1, held: 0, unheld: ["https://x.example/1"] });
      }
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, state, server, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

async function serve(features, env = {}) {
  const svc = await standIn(features);
  const client = new Client({ name: "platform-tools", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: {
        ...process.env,
        INFINO_MCP_URI: svc.uri,
        INFINO_API_KEY: "inf_test",
        ...env,
      },
      stderr: "ignore",
    }),
  );
  after(async () => {
    await client.close();
    svc.server.close();
  });
  /** One tool call: whether it succeeded, its text, and the service routes it reached. */
  const call = async (name, args) => {
    const before = svc.seen.length;
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    return { ok: !result.isError, text, routes: svc.seen.slice(before).map((r) => r.route) };
  };
  return { client, svc, call };
}

// --- when the tools are offered ---------------------------------------------------------

test("an account with the features on is offered the five tools, read-only, after the others", async () => {
  const { client } = await serve({ agent_apis: true });
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  assert.deepEqual(names.slice(-PLATFORM_TOOLS.length), PLATFORM_TOOLS);
  assert.ok(names.includes("infino_describe_columns"));
  assert.ok(names.includes("infino_sql"), "the binding's tools are still there");
  for (const tool of tools.filter((t) => PLATFORM_TOOLS.includes(t.name))) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    assert.equal(tool.annotations.destructiveHint, false, tool.name);
    assert.equal(tool.annotations.openWorldHint, true, tool.name);
    assert.ok(tool.inputSchema.required.includes("table"), `${tool.name} names its table`);
  }
});

for (const [why, features] of [
  ["the account has the features switched off", { agent_apis: false }],
  ["the service has no features route (404)", 404],
  ["the features check is refused (403)", 403],
]) {
  test(`none of the five tools is offered when ${why}`, async () => {
    const { client } = await serve(features);
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const tool of PLATFORM_TOOLS) assert.ok(!names.includes(tool), `${tool} offered when ${why}`);
    assert.ok(names.includes("infino_sql"), "the server still serves the binding's tools");
  });
}

// --- the calls ----------------------------------------------------------------------------

test("find reads the table's shape once, then matches every word in its text column", async () => {
  const { svc, call } = await serve({ agent_apis: true });
  const found = await call("infino_find", { table: "docs", query: 'indemnity -cap "fees"', limit: 1 });
  assert.ok(found.ok, found.text);
  // The shape: the schema, the lean card, the record of the load. Then the statement.
  assert.deepEqual(found.routes, ["schema", "table_card", "hydrate", "query_sql"]);
  const [schema, card, load, statement] = svc.seen.slice(-4);
  assert.deepEqual(schema.body, { table_name: "docs" });
  assert.deepEqual(card.query, { table: "docs", tier: "lean" });
  assert.deepEqual(load.query, { table: "docs" });
  assert.deepEqual(statement.body, {
    query:
      'SELECT COUNT(*) OVER () AS __infino_total, "_id", "content", "path", "title", "chunk" ' +
      "FROM token_match('docs', 'content', 'indemnity  cap  fees ', 'and') ORDER BY _id LIMIT 1",
  });
  assert.deepEqual(JSON.parse(found.text), {
    query: 'indemnity -cap "fees"',
    table: "docs",
    column: "content",
    key: "_id",
    // A row as a hit: its key, its scalars, then its text.
    matches: [{ _id: 7, title: "msa", chunk: 1, content: "the indemnity cap is twelve months of fees" }],
    total: 2,
    truncated: true,
    next_skip: 1,
  });

  // The shape is kept: a second call over the table is the statement alone,
  // and a question asks the service's grader to order the matches.
  const again = await call("infino_find", { table: "docs", query: "indemnity", question: "what is capped?" });
  assert.ok(again.ok, again.text);
  assert.deepEqual(again.routes, ["query_sql"]);
  assert.deepEqual(svc.seen.at(-1).body.rerank, { question: "what is capped?", k: 500 });
  assert.equal(JSON.parse(again.text).matches.length, 2);
});

test("find without a question pages through every match, past the grader's pool, fetching only `limit` rows", async () => {
  const { svc, call } = await serve({ agent_apis: true });
  const seen = [];
  let skip = 0;
  // Pages of 300 cross the 1,000 rows a grader orders, and reach the last match.
  for (let page = 0; page < 9 && skip !== undefined; page++) {
    const found = await call("infino_find", { table: "docs", query: "clause", limit: 300, skip });
    assert.ok(found.ok, found.text);
    const statement = svc.seen.at(-1).body;
    assert.ok(!("rerank" in statement), "no grader is asked without a question");
    assert.match(statement.query, new RegExp(`LIMIT 300${skip > 0 ? ` OFFSET ${skip}` : ""}$`));
    const body = JSON.parse(found.text);
    assert.ok(!("pages_end" in body), `skip ${skip}: no end of a grader's order without a question`);
    assert.equal(body.matches.length, Math.min(300, 2_500 - skip), `skip ${skip}: a full page`);
    seen.push(...body.matches.map((m) => m._id));
    skip = body.next_skip;
  }
  assert.equal(skip, undefined, "the last page gives no next_skip");
  assert.deepEqual(
    seen,
    Array.from({ length: 2_500 }, (_, i) => i),
    "every match once, in order",
  );
});

test("find over a table with no full-text column says so, and a table without a card is read from its schema", async () => {
  const { call } = await serve({ agent_apis: true });
  const none = await call("infino_find", { table: "accounts", query: "gold" });
  assert.ok(!none.ok);
  assert.match(none.text, /^find failed: no column of accounts is full-text indexed/);
  assert.ok(!none.routes.includes("query_sql"), "no statement was sent");
  const uncarded = await call("infino_find", { table: "tickets", query: "refund" });
  assert.ok(uncarded.ok, uncarded.text);
  assert.equal(JSON.parse(uncarded.text).column, "body");
  assert.equal(JSON.parse(uncarded.text).key, "ticket_id");
});

test("read joins a document's passages in order and numbers its lines", async () => {
  const { svc, call } = await serve({ agent_apis: true });
  const read = await call("infino_read", { table: "docs", paths: ["msa.docx", "o'neil.docx"] });
  assert.ok(read.ok, read.text);
  assert.deepEqual(read.routes, ["schema", "table_card", "hydrate", "query_sql", "query_sql"]);
  const [heads, passages] = svc.seen.slice(-2).map((r) => r.body.query);
  assert.equal(
    heads,
    'SELECT CAST(_id AS VARCHAR) AS "__infino_id", "content", "path", "title", "chunk" FROM docs ' +
      `WHERE "path" IN ('msa.docx', 'o''neil.docx') AND "chunk" = 0`,
  );
  assert.equal(
    passages,
    'SELECT CAST(_id AS VARCHAR) AS "__infino_id", "chunk", "content" FROM docs WHERE (_id BETWEEN \'101\' AND \'356\')',
  );
  assert.deepEqual(JSON.parse(read.text), {
    table: "docs",
    files: [
      {
        path: "msa.docx",
        from: 1,
        to: 4,
        lines: "1: MASTER SERVICES AGREEMENT\n2: 1. Scope\n3: 2. Fees\n4: 3. Term",
        total: 4,
      },
      { path: "o'neil.docx", error: "not in docs" },
    ],
  });

  // Ranges, as lists or as the JSON text of lists; a page cut short names the next call.
  const ranged = await call("infino_read", {
    table: "docs",
    paths: ["msa.docx"],
    from: "[1, 4]",
    to: [1, 4],
  });
  assert.ok(ranged.ok, ranged.text);
  assert.equal(JSON.parse(ranged.text).files[0].lines, "1: MASTER SERVICES AGREEMENT\n--\n4: 3. Term");
  const unpaired = await call("infino_read", { table: "docs", paths: ["msa.docx"], from: [1, 4], to: 2 });
  assert.ok(!unpaired.ok);
  assert.match(unpaired.text, /^read failed: several ranges are lists of the same length/);
  assert.deepEqual(unpaired.routes, [], "nothing reached the service");
});

test("read over a table with no document column says so clearly, and sends no statement", async () => {
  const { call } = await serve({ agent_apis: true });
  const read = await call("infino_read", { table: "tickets", paths: ["T-1"] });
  assert.ok(!read.ok);
  assert.equal(
    read.text,
    "read failed: tickets has no document column (a text column named path, or ending in _path, beside a " +
      "full-text column), so it holds no documents to read; read its rows with infino_sql by ticket_id",
  );
  assert.ok(!read.routes.includes("query_sql"));
});

test("table_card asks for the card at the tier named, laid out within the default budget or the one given", async () => {
  const { svc, call } = await serve({ agent_apis: true });
  const card = await call("infino_table_card", { table: "docs", tier: "enriched" });
  assert.ok(card.ok, card.text);
  assert.deepEqual(card.routes, ["table_card"]);
  assert.equal(svc.seen.at(-1).method, "GET");
  assert.deepEqual(svc.seen.at(-1).query, { table: "docs", tier: "enriched", whole: "200", families: "20" });
  assert.deepEqual(JSON.parse(card.text), DOCS_CARD, "the card itself, without the record around it");

  await call("infino_table_card", { table: "docs", whole: 30, families: 5 });
  assert.deepEqual(svc.seen.at(-1).query, { table: "docs", whole: "30", families: "5" });

  const none = await call("infino_table_card", { table: "tickets" });
  assert.ok(!none.ok);
  assert.match(
    none.text,
    /^table_card failed: table_card: the service answered 404: no lean card for table tickets/,
  );
});

test("validate sends the statement and rows against the table's text column and returns the verdict", async () => {
  const { svc, call } = await serve({ agent_apis: true });
  const args = {
    table: "docs",
    question: "which contracts mention a zebra?",
    statement: "SELECT title FROM token_match('docs', 'content', 'zebra', 'and')",
    rows: [],
  };
  const verdict = await call("infino_validate", args);
  assert.ok(verdict.ok, verdict.text);
  assert.equal(verdict.routes.at(-1), "validate");
  assert.equal(svc.seen.at(-1).method, "POST");
  assert.deepEqual(svc.seen.at(-1).body, {
    table_name: "docs",
    field_name: "content",
    statement: args.statement,
    rows: [],
    question: args.question,
  });
  assert.deepEqual(JSON.parse(verdict.text), { valid: false, reason: "no rows", absent: ["zebra"] });

  const noText = await call("infino_validate", { ...args, table: "accounts" });
  assert.ok(!noText.ok);
  assert.match(noText.text, /^validate failed: no column of accounts is full-text indexed/);
  assert.ok(!noText.routes.includes("validate"));
});

test("cite sends the draft against the table's text column and returns what the service found", async () => {
  const { svc, call } = await serve({ agent_apis: true });
  const answer = "The cap is twelve months ([msa](https://x.example/1)).";
  const checked = await call("infino_cite", { table: "docs", answer, question: "what is the cap?" });
  assert.ok(checked.ok, checked.text);
  assert.equal(checked.routes.at(-1), "cite");
  assert.equal(svc.seen.at(-1).method, "POST");
  assert.deepEqual(svc.seen.at(-1).body, {
    table_name: "docs",
    field_name: "content",
    answer,
    question: "what is the cap?",
  });
  assert.deepEqual(JSON.parse(checked.text).unheld, ["https://x.example/1"]);

  const noText = await call("infino_cite", { table: "accounts", answer });
  assert.ok(!noText.ok);
  assert.match(noText.text, /^cite failed: no column of accounts is full-text indexed/);
  assert.ok(!noText.routes.includes("cite"));
});

test("a refusal keeps the service's words, on every tool", async () => {
  const { call } = await serve({ agent_apis: true });
  const refused = await call("infino_validate", {
    table: "tickets",
    question: "q",
    statement: "SELECT 1",
    rows: [{ a: 1 }],
  });
  assert.ok(!refused.ok);
  assert.equal(
    refused.text,
    "validate failed: validate: the service answered 403: validation is switched off for this account by its administrator",
  );
  const unknown = await call("infino_find", { table: "nowhere", query: "x" });
  assert.ok(!unknown.ok);
  assert.equal(unknown.text, "find failed: schema: the service answered 404: table nowhere not found");
  const unread = await call("infino_read", { table: "nowhere", paths: ["a"] });
  assert.equal(unread.text, "read failed: schema: the service answered 404: table nowhere not found");
});

test("a table the service no longer finds is forgotten, and read afresh on the next call", async () => {
  const { svc, call } = await serve({ agent_apis: true });
  assert.deepEqual((await call("infino_find", { table: "tickets", query: "refund" })).routes, [
    "schema",
    "table_card",
    "hydrate",
    "query_sql",
  ]);
  svc.state.dropped.add("tickets");
  const gone = await call("infino_find", { table: "tickets", query: "refund" });
  assert.ok(!gone.ok);
  assert.equal(gone.text, "find failed: query_sql: the service answered 404: table tickets not found");
  assert.deepEqual(gone.routes, ["query_sql"], "the remembered shape was used");
  svc.state.dropped.clear();
  const back = await call("infino_find", { table: "tickets", query: "refund" });
  assert.ok(back.ok, back.text);
  assert.deepEqual(back.routes, ["schema", "table_card", "hydrate", "query_sql"], "the shape was read again");
});

test("find with queries runs each string, shares the other arguments, and reports a failed one beside the rest", async () => {
  const { svc, call } = await serve({ agent_apis: true });
  const alone = await call("infino_find", { table: "docs", query: "indemnity", limit: 1 });
  assert.ok(alone.ok, alone.text);

  const queries = ["indemnity", "two\nlines", "fees"];
  const batch = await call("infino_find", { table: "docs", queries, limit: 1, question: "what is capped?" });
  assert.ok(batch.ok, batch.text);
  const body = JSON.parse(batch.text);
  assert.deepEqual(Object.keys(body), ["results", "took_ms"]);
  assert.deepEqual(
    body.results.map((r) => r.query),
    queries,
  );
  // Each entry is the result the string returns alone.
  assert.deepEqual(body.results[0], JSON.parse(alone.text));
  assert.deepEqual(body.results[1], {
    query: "two\nlines",
    error: "find failed: find matches a single string: the query must not contain a newline",
  });
  assert.equal(body.results[2].total, 2);
  assert.equal(body.results[2].matches.length, 1);
  // One statement per string that could run, each carrying the question.
  assert.deepEqual(batch.routes, ["query_sql", "query_sql"]);
  for (const sent of svc.seen.slice(-2))
    assert.deepEqual(sent.body.rerank, { question: "what is capped?", k: 1 });

  const neither = await call("infino_find", { table: "docs" });
  assert.ok(!neither.ok);
  assert.equal(neither.text, "find: give query, or queries for several at once");
  assert.deepEqual(neither.routes, []);

  // A table the batch cannot be run over fails each string, not the call.
  const none = await call("infino_find", { table: "accounts", queries: ["gold", "silver"] });
  assert.ok(none.ok, none.text);
  for (const entry of JSON.parse(none.text).results)
    assert.match(entry.error, /^find failed: no column of accounts/);
});

test("a batch of finds is one ask, graded once for the question or the strings", async () => {
  const { svc, call } = await serve({ agent_apis: true });
  const batch = await call("infino_find", {
    table: "docs",
    queries: ["indemnity", "fees"],
    limit: 2,
    question: "what is capped?",
  });
  assert.ok(batch.ok, batch.text);
  const body = JSON.parse(batch.text);
  assert.deepEqual(body.queries, ["indemnity", "fees"]);
  assert.equal(body.facts.length, 2);
  // No statement per string: the one ask carries both finds, the question and the limit.
  assert.ok(!batch.routes.includes("query_sql"), batch.routes.join(","));
  const ask = svc.seen.filter((r) => r.route === "sub_agent").at(-1);
  assert.deepEqual([ask.body.question, ask.body.k], ["what is capped?", 2]);
  assert.deepEqual(ask.body.calls, [
    { tool: "find", args: { table: "docs", literal: "indemnity" } },
    { tool: "find", args: { table: "docs", literal: "fees" } },
  ]);

  // Without the question the strings are what the merged matches are graded for.
  const plain = await call("infino_find", { table: "docs", queries: ["indemnity", "fees"], limit: 2 });
  assert.ok(plain.ok, plain.text);
  assert.deepEqual(JSON.parse(plain.text).queries, ["indemnity", "fees"]);
  assert.equal(svc.seen.filter((r) => r.route === "sub_agent").at(-1).body.question, "indemnity; fees");
});
