// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// `queries`, several queries in one call, end to end: the built server
// spawned over stdio, on a local catalog (where the ranked searches and
// infino_sql take it) and against a local stand-in for an Infino Cloud account
// with the agent tools on (where infino_find does too), so the argument and
// the result are checked as a client sees them. A call with `query` alone
// must return what it always has. Requires `npm run build` first (the
// pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const SEARCHES = ["infino_semantic_search", "infino_keyword_search", "infino_hybrid_search"];
const BATCHING = [...SEARCHES, "infino_sql", "infino_find"];
const NEITHER = "give query, or queries for several at once";

/** The built server over stdio with `env`. A call the schema refuses comes
 * back as a failed call, however the client reports it. */
async function spawn(env) {
  const client = new Client({ name: "query-batches", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...process.env, ...env },
      stderr: "ignore",
    }),
  );
  after(() => client.close());
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args }).then(
      (r) => r,
      (err) => ({ isError: true, content: [{ text: String(err) }] }),
    );
    const text = result.content[0].text;
    return { ok: !result.isError, text, body: result.isError ? null : JSON.parse(text) };
  };
  return { client, call };
}

const untimed = (body) => ({ ...body, took_ms: undefined });

// --- a local catalog: the searches and SQL take queries there too -------------------

test("on a local catalog the searches and SQL take queries, and a call with query alone is as it was", async () => {
  const dir = mkdtempSync(join(tmpdir(), "infino-mcp-batches-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const { client, call } = await spawn({ INFINO_MCP_URI: dir });
  const { tools } = await client.listTools();
  const batching = [...SEARCHES, "infino_sql"];
  for (const tool of tools) {
    const offered = batching.includes(tool.name);
    assert.equal("queries" in (tool.inputSchema.properties ?? {}), offered, tool.name);
    assert.equal(/`queries`/.test(tool.description), offered, tool.name);
  }
  // Either argument may carry the call, so the schema requires neither.
  for (const name of batching) {
    const { required = [], properties } = tools.find((t) => t.name === name).inputSchema;
    assert.ok(!required.includes("query") && !required.includes("queries"), name);
    assert.equal(properties.queries.maxItems, 16, name);
  }
  // No size budget is offered here, so the argument says nothing of one.
  const sqlTool = tools.find((t) => t.name === "infino_sql");
  assert.doesNotMatch(sqlTool.inputSchema.properties.queries.description, /budget/);

  const made = await call("infino_create_table", {
    table: "notes",
    columns: { id: "utf8", body: "large_utf8" },
  });
  assert.ok(made.ok, made.text);
  const added = await call("infino_add_documents", {
    table: "notes",
    documents: [
      { id: "a", body: "the first note about indemnity" },
      { id: "b", body: "the second note about fees" },
    ],
  });
  assert.ok(added.ok, added.text);

  const alone = await call("infino_keyword_search", { table: "notes", query: "indemnity" });
  assert.ok(alone.ok, alone.text);
  const keys = ["table", "column", "query", "score_kind", "results", "took_ms"];
  assert.deepEqual(Object.keys(alone.body), keys);
  // With `queries`, each runs as it would alone and comes back under its
  // query, in order; `query` is then not read.
  const sent = await call("infino_keyword_search", {
    table: "notes",
    query: "ignored",
    queries: ["indemnity", "fees"],
  });
  assert.ok(sent.ok, sent.text);
  assert.deepEqual(Object.keys(sent.body), ["results", "took_ms"]);
  assert.deepEqual(
    sent.body.results.map((r) => r.query),
    ["indemnity", "fees"],
  );
  assert.deepEqual(untimed(sent.body.results[0]), untimed(alone.body));
  assert.match(sent.body.results[1].results[0].body, /second note about fees/);

  const one = await call("infino_sql", { query: "SELECT COUNT(*) AS n FROM notes" });
  assert.deepEqual(Object.keys(one.body), ["rows", "took_ms"]);
  assert.equal(Number(one.body.rows[0].n), 2);
  // Several statements: reads only, a write among them refused beside the others.
  const counted = await call("infino_sql", {
    queries: ["SELECT COUNT(*) AS n FROM notes", "DELETE FROM notes", "SELECT nope FROM notes"],
  });
  assert.ok(counted.ok, counted.text);
  const [read, write, broken] = counted.body.results;
  assert.equal(Number(read.rows[0].n), 2);
  assert.match(write.error, /^sql refused: `queries` runs reads only/);
  assert.match(broken.error, /^sql failed: /);
  assert.equal(
    Number((await call("infino_sql", { query: "SELECT COUNT(*) AS n FROM notes" })).body.rows[0].n),
    2,
  );

  // Neither argument, or an empty list and no query: refused, saying so.
  for (const args of [{ table: "notes" }, { table: "notes", queries: [] }]) {
    const refused = await call("infino_keyword_search", args);
    assert.ok(!refused.ok);
    assert.equal(refused.text, `keyword_search: ${NEITHER}`);
  }
});

// --- an Infino Cloud account with the agent tools on ---------------------------------

const DOCS = [
  { name: "body", type: "large_utf8" },
  { name: "path", type: "large_utf8" },
  { name: "permalink", type: "large_utf8" },
];
// A table whose vector column the service filled, so a semantic batch can be
// one ask too; `docs` stays without one for the keyword fallbacks.
const VECTOR_DOCS = "vector_docs";
const VECTOR_SCHEMA = [...DOCS, { name: "embedding", type: "embedding", source: ["body"] }];
const search = (terms) => `SELECT path FROM bm25_search('docs', 'body', '${terms}', 10)`;
const WIDE = "x".repeat(5_000);

/** A stand-in for the service with the account's features on. It answers the
 * routes the server's own client reads through; a request of the binding's
 * (it asks for Arrow) is answered 400. A statement naming `broken` is
 * refused, one naming `wide` returns three long rows, and a search answers
 * with the query it was sent. */
async function standIn() {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://stand-in");
      const route = url.pathname.replace(/^\/v1\//, "").replace(/\/catalog$/, "");
      const binding = /arrow/.test(req.headers.accept ?? "");
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ route, binding, body });
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (route === "account/features") return send(200, { agent_apis: true });
      if (route === "list_tables") return send(200, ["docs", VECTOR_DOCS]);
      if (binding) return send(400, { error: "the stand-in does not speak Arrow" });
      if (route === "schema") {
        return send(200, body.table_name === VECTOR_DOCS ? VECTOR_SCHEMA : DOCS);
      }
      if (route === "join_keys") return send(200, { joins: [] });
      // The sub-agent answers with a fact per call it was given.
      if (route === "sub_agent") {
        const calls = body.calls ?? [];
        return send(200, {
          facts: calls.map((c, i) => ({ row: { call: i, tool: c.tool } })),
          coverage: { rows_total: calls.length },
        });
      }
      if (route === "query_sql") {
        if (body.query.includes("broken")) return send(400, { error: "no such column: broken" });
        let rows = [{ ran: body.query }];
        if (body.query.includes("wide")) rows = [1, 2, 3].map((n) => ({ n, body: WIDE }));
        if (body.query.includes("token_match(")) rows = [{ __infino_total: 1, _id: 7, body: body.query }];
        return send(200, body.validate || body.rerank ? { rows, validation: { valid: true } } : rows);
      }
      // The shape check for a column the service embeds queries for.
      if (route === "vector_search") return send(200, [{ _id: 1, score: 0.26 }]);
      if (route === "hybrid_search" || route === "bm25_search") {
        return send(200, [{ _id: 1, body: `about ${body.query_text ?? body.query}`, score: 0.9 }]);
      }
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => server.close());
  return { seen, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

async function serve(env = {}) {
  const svc = await standIn();
  const { client, call } = await spawn({ INFINO_MCP_URI: svc.uri, INFINO_API_KEY: "inf_test", ...env });
  /** One call, and the statements and searches it sent the service. */
  const sending = async (name, args) => {
    const before = svc.seen.length;
    const result = await call(name, args);
    const sent = svc.seen.slice(before).filter((r) => !r.binding && r.route !== "schema");
    return { ...result, sent };
  };
  return { client, call: sending };
}

test("with the agent tools on, the searches, sql and find take up to sixteen queries, and query is optional", async () => {
  const { client } = await serve();
  const { tools } = await client.listTools();
  for (const name of BATCHING) {
    const tool = tools.find((t) => t.name === name);
    const schema = tool.inputSchema;
    assert.equal(schema.properties.queries.type, "array", name);
    assert.equal(schema.properties.queries.maxItems, 16, name);
    assert.equal(schema.properties.queries.items.minLength, 1, name);
    assert.ok(!(schema.required ?? []).includes("query"), name);
    assert.ok(!(schema.required ?? []).includes("queries"), name);
    assert.ok("query" in schema.properties, name);
    assert.match(tool.description, /at once: pass `queries`\./, name);
  }
  for (const tool of tools.filter((t) => !BATCHING.includes(t.name))) {
    assert.ok(!("queries" in (tool.inputSchema.properties ?? {})), tool.name);
  }
});

test("a SQL batch with the question is one ask: the statements run together and are graded once", async () => {
  const { call } = await serve();
  const queries = [search("fees"), search("broken"), search("indemnity")];
  const batch = await call("infino_sql", { queries, question: "what is capped?" });
  assert.ok(batch.ok, batch.text);
  assert.deepEqual(batch.body.queries, queries);
  assert.equal(batch.body.facts.length, 3);
  assert.equal(typeof batch.body.took_ms, "number");
  // No statement went alone: the one ask carries them all, and the question.
  assert.deepEqual(
    batch.sent.filter((r) => r.route === "query_sql"),
    [],
  );
  const asks = batch.sent.filter((r) => r.route === "sub_agent");
  assert.equal(asks.length, 1);
  assert.equal(asks[0].body.question, "what is capped?");
  assert.deepEqual(
    asks[0].body.calls,
    queries.map((sql) => ({ tool: "query_sql", args: { sql } })),
  );
});

test("a search batch asked for links is still one ask, naming the link column as its projection", async () => {
  const { call } = await serve();
  for (const [tool, extra] of [
    ["infino_hybrid_search", { question: "what does the indemnity clause say?" }],
    ["infino_keyword_search", {}],
    ["infino_semantic_search", { table: VECTOR_DOCS }],
  ]) {
    const batch = await call(tool, { table: "docs", queries: ["fees", "indemnity"], links: true, ...extra });
    assert.ok(batch.ok, batch.text);
    assert.deepEqual(batch.body.queries, ["fees", "indemnity"]);
    // No search per query: links rides on the one ask.
    assert.deepEqual(
      batch.sent.filter((r) => ["bm25_search", "hybrid_search"].includes(r.route)),
      [],
    );
    const asks = batch.sent.filter((r) => r.route === "sub_agent");
    assert.equal(asks.length, 1);
    assert.ok(asks[0].body.projection.includes("permalink"), JSON.stringify(asks[0].body.projection));
    assert.ok(!asks[0].body.projection.includes("_id"));
    assert.equal(asks[0].body.calls.length, 2);
  }
  // Without links the ask names no projection.
  const plain = await call("infino_keyword_search", { table: "docs", queries: ["fees", "indemnity"] });
  assert.ok(!("projection" in plain.sent.find((r) => r.route === "sub_agent").body));
});

test("a SQL batch with no question is one ask with none: the rows come back as the statements returned", async () => {
  const { call } = await serve();
  const queries = [search("fees"), search("indemnity")];
  const batch = await call("infino_sql", { queries });
  assert.ok(batch.ok, batch.text);
  assert.deepEqual(batch.body.queries, queries);
  assert.deepEqual(
    batch.sent.filter((r) => r.route === "query_sql"),
    [],
  );
  const asks = batch.sent.filter((r) => r.route === "sub_agent");
  assert.equal(asks.length, 1);
  // No question is made up for queries that came with none.
  assert.ok(!("question" in asks[0].body), JSON.stringify(asks[0].body));
  assert.deepEqual(
    asks[0].body.calls,
    queries.map((sql) => ({ tool: "query_sql", args: { sql } })),
  );
});

test("with both, queries is what runs; an empty queries leaves query to run alone; neither is refused", async () => {
  const { call } = await serve();
  const both = await call("infino_sql", { query: search("indemnity"), queries: [search("fees")] });
  assert.ok(both.ok, both.text);
  assert.deepEqual(
    both.body.results.map((r) => r.query),
    [search("fees")],
  );
  assert.deepEqual(
    both.sent.filter((r) => r.route === "query_sql").map((r) => r.body.query),
    [search("fees")],
  );
  const empty = await call("infino_sql", { query: search("indemnity"), queries: [] });
  assert.ok(empty.ok, empty.text);
  assert.deepEqual(empty.body.rows, [{ ran: search("indemnity") }]);

  for (const [name, tool, args] of [
    ["infino_sql", "sql", {}],
    ["infino_keyword_search", "keyword_search", { table: "docs" }],
    ["infino_semantic_search", "semantic_search", { table: "docs" }],
    ["infino_hybrid_search", "hybrid_search", { table: "docs", queries: [] }],
    ["infino_find", "find", { table: "docs" }],
  ]) {
    const neither = await call(name, args);
    assert.ok(!neither.ok, name);
    assert.equal(neither.text, `${tool}: ${NEITHER}`);
    assert.deepEqual(neither.sent, [], name);
  }
});

test("a batch past sixteen, or holding an empty string, is refused by the schema and nothing runs", async () => {
  const { call } = await serve();
  const sixteen = Array.from({ length: 16 }, (_, i) => search(`word${i}`));
  const full = await call("infino_sql", { queries: sixteen });
  assert.ok(full.ok, full.text);
  assert.equal(full.body.queries.length, 16);
  for (const queries of [
    [...sixteen, search("more")],
    [search("fees"), ""],
  ]) {
    const refused = await call("infino_sql", { queries });
    assert.ok(!refused.ok);
    assert.deepEqual(refused.sent, []);
  }
  const words = Array.from({ length: 17 }, (_, i) => `word${i}`);
  for (const name of [...SEARCHES, "infino_find"]) {
    const refused = await call(name, { table: "docs", queries: words });
    assert.ok(!refused.ok, name);
    assert.deepEqual(refused.sent, [], name);
  }
});

test("a write inside a SQL batch is refused and not sent; alone it is passed on as before", async () => {
  const { call } = await serve();
  const queries = [
    search("fees"),
    "DELETE FROM docs WHERE path = 'a'",
    "WITH t AS (SELECT 1) INSERT INTO docs SELECT * FROM t",
  ];
  const batch = await call("infino_sql", { queries });
  assert.ok(batch.ok, batch.text);
  const [read, deleted, inserted] = batch.body.results;
  assert.deepEqual(read.rows, [{ ran: queries[0] }]);
  assert.equal(
    deleted.error,
    "sql refused: `queries` runs reads only (a SELECT, or a WITH that only selects), and this statement " +
      "names DELETE. Send a statement that writes alone, as `query`. Nothing was sent or run.",
  );
  assert.ok(inserted.error.includes("names INSERT."), inserted.error);
  assert.deepEqual(
    batch.sent.filter((r) => r.route === "query_sql").map((r) => r.body.query),
    [queries[0]],
  );
  // Alone, the statement is not this server's to refuse: it goes to the
  // binding, whose answer here is the stand-in's.
  const alone = await call("infino_sql", { query: queries[1] });
  assert.doesNotMatch(alone.text, /sql refused/);
  assert.match(alone.text, /^sql failed: /);
});

test("read-only mode refuses a write inside a batch as it refuses one alone, and the reads still run", async () => {
  const { call } = await serve({ INFINO_MCP_READ_ONLY: "1" });
  const alone = await call("infino_sql", { query: "DROP TABLE docs" });
  assert.ok(!alone.ok);
  assert.match(alone.text, /sql refused: this server is read-only/);
  assert.deepEqual(alone.sent, []);

  const queries = ["DROP TABLE docs", search("fees"), "/* a read */ UPDATE docs SET body = 'x'"];
  const batch = await call("infino_sql", { queries });
  assert.ok(batch.ok, batch.text);
  const [dropped, read, updated] = batch.body.results;
  // The refusal a single statement gets, word for word.
  assert.equal(dropped.error, alone.text);
  assert.match(updated.error, /sql refused: this server is read-only/);
  assert.ok(updated.error.includes("names UPDATE."), updated.error);
  assert.match(updated.error, /Nothing was sent or run/);
  assert.deepEqual(read.rows, [{ ran: queries[1] }]);
  assert.deepEqual(
    batch.sent.filter((r) => r.route === "query_sql").map((r) => r.body.query),
    [queries[1]],
  );
});

test("the statements of a batch share the one size budget", async () => {
  const { call } = await serve();
  const wide = "SELECT n, body FROM bm25_search('docs', 'body', 'wide', 10)";
  // Alone, three rows of 5,000 characters fit the budget whole.
  const alone = await call("infino_sql", { query: wide });
  assert.ok(alone.ok, alone.text);
  assert.ok(!("hint" in alone.body));
  assert.ok(alone.body.rows.every((row) => row.body === WIDE));
  // A batch run one statement at a time (here for the write in it, which is
  // refused) shares the budget: the third row keeps its short cells.
  const batch = await call("infino_sql", { queries: [wide, `${wide} -- again`, "DELETE FROM docs"] });
  assert.ok(batch.ok, batch.text);
  for (const entry of batch.body.results.slice(0, 2)) {
    assert.match(entry.hint, /\d of 3 rows carry their keys and short cells only/);
    assert.deepEqual(entry.rows[2], { n: 3 });
  }
});

test("a hybrid search batch with the question is one ask; a refused one reports each query", async () => {
  const { call } = await serve();
  const question = "what does the indemnity clause say?";
  const batch = await call("infino_hybrid_search", {
    table: "docs",
    queries: ["fees", "indemnity"],
    k: 3,
    question,
  });
  assert.ok(batch.ok, batch.text);
  assert.deepEqual(batch.body.queries, ["fees", "indemnity"]);
  // One ask and no search per query: the service runs each query's search
  // together, merges the hits and grades them once.
  assert.deepEqual(
    batch.sent.filter((r) => ["bm25_search", "hybrid_search"].includes(r.route)),
    [],
  );
  const asks = batch.sent.filter((r) => r.route === "sub_agent");
  assert.equal(asks.length, 1);
  assert.deepEqual([asks[0].body.question, asks[0].body.k], [question, 3]);
  // docs has no vector column, so each query is a keyword search.
  assert.deepEqual(asks[0].body.calls, [
    { tool: "bm25_search", args: { table: "docs", query: "fees" } },
    { tool: "bm25_search", args: { table: "docs", query: "indemnity" } },
  ]);

  // A refusal that holds for the call holds for each of its queries.
  const refused = await call("infino_hybrid_search", {
    table: "docs",
    queries: ["fees", "term"],
    expand: true,
  });
  assert.ok(refused.ok, refused.text);
  for (const entry of refused.body.results) {
    assert.deepEqual(Object.keys(entry), ["query", "error"]);
    assert.equal(
      entry.error,
      "hybrid_search: 'expand' goes with 'question'; pass the question, or drop 'expand'.",
    );
  }

  // A keyword batch is one ask too, graded once for the queries.
  const keyword = await call("infino_keyword_search", {
    table: "docs",
    queries: ["fees", "indemnity"],
    k: 4,
  });
  assert.ok(keyword.ok, keyword.text);
  assert.deepEqual(keyword.body.queries, ["fees", "indemnity"]);
  const keywordAsk = keyword.sent.find((r) => r.route === "sub_agent");
  // The keyword tool takes no question, and none is made up.
  assert.ok(!("question" in keywordAsk.body));
  assert.equal(keywordAsk.body.k, 4);
  assert.deepEqual(keywordAsk.body.calls, [
    { tool: "bm25_search", args: { table: "docs", query: "fees" } },
    { tool: "bm25_search", args: { table: "docs", query: "indemnity" } },
  ]);

  // docs has no vector column the service fills, so a semantic batch runs
  // in the binding one query at a time, and fails here (the stand-in does
  // not answer it): each query carries its own failure, in the tool's words.
  const failed = await call("infino_semantic_search", { table: "docs", queries: ["fees", "indemnity"] });
  assert.ok(failed.ok, failed.text);
  assert.deepEqual(
    failed.body.results.map((r) => r.query),
    ["fees", "indemnity"],
  );
  for (const entry of failed.body.results)
    assert.ok(entry.error.startsWith("semantic_search failed: "), entry.error);
  assert.ok(!failed.sent.some((r) => r.route === "sub_agent"));
});
