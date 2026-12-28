// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What infino_sql and infino_hybrid_search add on an Infino Cloud account
// with the agent tools on, end to end: the built server spawned over stdio
// against a local stand-in for the service. For infino_sql: a read ordered
// by the service's grader for its question; always, the size budget and the
// verdict's facts folded into the rows; with `expand`, the rows the
// service's graph links to a result. For infino_hybrid_search: the search
// run by the service when a question is given, expanded when asked. And
// what stays as it was: a call with the arguments the tools always took, a
// write, and every call on an account without the agent tools.
//
// The binding's own hosted transport asks for Arrow, which the stand-in does
// not speak: a request that carries that Accept header is the binding's, is
// recorded as such and answered 400, so a test can tell which path a call
// took without the rows it would have returned.
// Requires `npm run build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { NO_CONNECTED } from "../dist/platform/graph-expand.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const ON = { agent_apis: true };
const OFF = { agent_apis: false };

/** `docs` has a vector column the service fills; `notes` has one it does not
 * (the stand-in refuses to embed a query for it). */
const SCHEMAS = {
  docs: [
    { name: "id", type: "utf8" },
    { name: "content", type: "large_utf8" },
    { name: "embedding", type: "embedding", source: ["content"] },
  ],
  notes: [
    { name: "id", type: "utf8" },
    { name: "body", type: "large_utf8" },
    { name: "vec", type: "vector", dim: 16 },
  ],
};

/** A stand-in for the service. `script` answers the routes a test cares
 * about, each a function of the request's body returning `[status, body]`:
 * `sql` (query_sql), `graph` (graph_expand), `search` (hybrid_search and
 * bm25_search), `schema` (schema; undefined answers from SCHEMAS). Absent, query_sql answers one row with a verdict, the graph
 * reaches nothing, and a search returns two hits. */
async function standIn(features, script = {}) {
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
      if (route === "account/features") return send(200, features);
      if (route === "list_tables") return send(200, ["docs", "notes"]);
      if (binding) return send(400, { error: "the stand-in does not speak Arrow" });
      if (route === "join_keys") return send(200, { joins: [] });
      if (route === "query_sql") {
        return send(...(script.sql?.(body) ?? [200, { rows: [{ id: "a" }], validation: { valid: true } }]));
      }
      if (route === "graph_expand")
        return send(...(script.graph?.(body) ?? [200, { connected: [], seeds: 0 }]));
      if (route === "schema") {
        const scripted = script.schema?.(body);
        if (scripted) return send(...scripted);
        const fields = SCHEMAS[body.table_name];
        return fields ? send(200, fields) : send(404, { error: `table ${body.table_name} not found` });
      }
      if (route === "vector_search") {
        return body.table_name === "docs"
          ? send(200, [])
          : send(400, { error: `the service does not embed queries for ${body.field_name}` });
      }
      if (route === "hybrid_search" || route === "bm25_search") {
        return send(
          ...(script.search?.(body) ?? [
            200,
            [
              { _id: 1, content: "first", score: 0.9 },
              { _id: 2, content: "second", score: 0.8 },
            ],
          ]),
        );
      }
      // No card, no record of a load: the schema alone describes a table.
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, server, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

async function serve(features, script) {
  const svc = await standIn(features, script);
  const client = new Client({ name: "cloud-read-extras", version: "0.0.0" });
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
   * requests it made of the service. */
  const call = async (name, args) => {
    const before = svc.seen.length;
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    const ok = !result.isError;
    return { ok, text, body: ok ? JSON.parse(text) : null, sent: svc.seen.slice(before) };
  };
  return { client, svc, call };
}

const to = (sent, route) => sent.filter((r) => r.route === route);
const SEARCH = "SELECT id, content FROM bm25_search('docs', 'content', 'indemnity', 10)";
const VALIDATE = { table_name: "docs", field_name: "content" };

// --- infino_sql: what an account with the agent tools on gains --------------------

test("with a question, the grader's order is asked for in the call that checks the rows", async () => {
  const { call } = await serve(ON, {
    sql: () => [
      200,
      {
        rows: [{ id: "b" }, { id: "a" }],
        validation: { valid: true, check: "anchors" },
        rerank: { graded: 2, over_pool: 3 },
      },
    ],
  });
  const question = "what caps the indemnity?";
  const result = await call("infino_sql", { query: SEARCH, question });
  assert.ok(result.ok, result.text);
  const reads = to(result.sent, "query_sql");
  assert.equal(reads.length, 1, "one request carries the statement, the check and the order");
  assert.equal(reads[0].binding, false);
  assert.deepEqual(reads[0].body, {
    query: SEARCH,
    validate: { ...VALIDATE, question },
    rerank: { question },
  });
  // The rows keep the order the service returned them in.
  assert.deepEqual(result.body.rows, [{ id: "b" }, { id: "a" }]);
  assert.deepEqual(result.body.validation, { valid: true, check: "anchors" });
  assert.match(result.body.over_pool, /^3 more rows were found past the service's rerank pool/);
  assert.match(result.body.over_pool, /is not reranked and returns every row it finds$/);
});

test("a service that offers no rerank is asked again without one, and the check still travels", async () => {
  const { call } = await serve(ON, {
    sql: (body) =>
      body.rerank
        ? [400, { error: "unknown field `rerank`" }]
        : [200, { rows: [{ id: "a" }], validation: { valid: true } }],
  });
  const question = "what caps the indemnity?";
  const first = await call("infino_sql", { query: SEARCH, question });
  assert.ok(first.ok, first.text);
  assert.deepEqual(
    to(first.sent, "query_sql").map((r) => r.body),
    [
      { query: SEARCH, validate: { ...VALIDATE, question }, rerank: { question } },
      { query: SEARCH, validate: { ...VALIDATE, question } },
    ],
  );
  assert.deepEqual(Object.keys(first.body), ["rows", "validation", "took_ms"]);
  // The refusal is remembered: the next read does not ask.
  const second = await call("infino_sql", { query: SEARCH, question });
  assert.equal(to(second.sent, "query_sql").length, 1);
  assert.ok(!("rerank" in to(second.sent, "query_sql")[0].body));
});

test("a statement with no text search is checked against its table's text column, and ordered for its question", async () => {
  const { call } = await serve(ON, { sql: () => [200, { rows: [{ id: "b" }, { id: "a" }] }] });
  const query = "SELECT id FROM docs WHERE id <> 'z'";
  const result = await call("infino_sql", { query, question: "which documents matter?" });
  assert.ok(result.ok, result.text);
  assert.deepEqual(to(result.sent, "query_sql")[0].body, {
    query,
    validate: { table_name: "docs", field_name: "content", question: "which documents matter?" },
    rerank: { question: "which documents matter?" },
  });
  // The rows were checked, so the verdict the service gave (none here) is reported.
  assert.deepEqual(Object.keys(result.body), ["rows", "validation", "took_ms"]);
  assert.deepEqual(result.body.rows, [{ id: "b" }, { id: "a" }]);
});

test("when the ordered read of such a statement fails, the statement runs as it always has", async () => {
  const { call } = await serve(ON, { sql: () => [500, { error: "grader unavailable" }] });
  const result = await call("infino_sql", { query: "SELECT id FROM docs", question: "which?" });
  const reads = to(result.sent, "query_sql");
  assert.deepEqual(
    reads.map((r) => r.binding),
    [false, true],
    "the ordered read, then the binding's own",
  );
  // The stand-in cannot answer the binding, whose failure is reported as before.
  assert.ok(!result.ok);
  assert.match(result.text, /^sql failed: /);
});

test("the verdict's facts about a ranked aggregate's groups are folded into the rows", async () => {
  const query =
    "SELECT id, count(*) AS n FROM bm25_search('docs', 'content', 'indemnity', 300) GROUP BY id ORDER BY n DESC";
  const { call } = await serve(ON, {
    sql: () => [
      200,
      {
        rows: [
          { id: "a", n: 12 },
          { id: "b", n: 4 },
        ],
        validation: {
          valid: true,
          check: "aggregate",
          group_column: "id",
          groups: [{ value: "a", file_lines: 900, term_lines: { indemnity: 31 } }],
          note: "what the two columns measure",
        },
      },
    ],
  });
  const result = await call("infino_sql", { query });
  assert.ok(result.ok, result.text);
  assert.deepEqual(to(result.sent, "graph_expand"), [], "a budget asks nothing more of the service");
  assert.deepEqual(result.body.rows, [
    { id: "a", n: 12, file_lines: 900, term_lines: { indemnity: 31 } },
    { id: "b", n: 4 },
  ]);
  assert.deepEqual(result.body.validation, {
    valid: true,
    check: "aggregate",
    group_column: "id",
    note: "what the two columns measure",
  });
});

test("a wide result keeps every row within the budget, and says what was cut", async () => {
  const rows = Array.from({ length: 4 }, (_, i) => ({ id: `d${i}`, content: "x".repeat(13_000) }));
  const { call } = await serve(ON, { sql: () => [200, { rows, validation: { valid: true } }] });
  const result = await call("infino_sql", { query: SEARCH });
  assert.deepEqual(Object.keys(result.body ?? {}), ["rows", "hint", "validation", "took_ms"]);
  assert.ok(result.ok, result.text);
  assert.equal(result.body.rows.length, 4);
  assert.match(result.body.rows[0].content, /\[cut: 1000 more characters\]$/);
  // One cut cell and its row take half the budget and a little more; the
  // rows after it keep their short cells.
  assert.deepEqual(result.body.rows.slice(1), [{ id: "d1" }, { id: "d2" }, { id: "d3" }]);
  assert.match(result.body.hint, /3 of 4 rows carry their keys and short cells only/);
  assert.match(result.body.hint, /4 long text cells were cut at 12000 characters/);
  assert.ok(result.text.length < 40_000, "the result fits what a client shows inline");
});

test("rows past the budget say how to read the rest: never by OFFSET when the grader ordered them", async () => {
  const rows = Array.from({ length: 3_000 }, (_, i) => ({ id: `d${i}`, content: `row ${i}` }));
  const { call } = await serve(ON, {
    sql: (body) => [
      200,
      { rows, validation: { valid: true }, ...(body.rerank ? { rerank: { graded: 1000 } } : {}) },
    ],
  });
  const graded = await call("infino_sql", { query: SEARCH, question: "what caps the indemnity?" });
  assert.ok(graded.ok, graded.text);
  assert.ok(graded.body.rows.length > 0 && graded.body.rows.length < 3_000);
  assert.match(
    graded.body.more,
    /the service's grader gave them for the question, which OFFSET does not page/,
  );
  // The same statement unordered by the grader has no ORDER BY of its own to page by.
  const plain = await call("infino_sql", { query: SEARCH });
  assert.ok(plain.ok, plain.text);
  assert.match(plain.body.more, /has no ORDER BY, so its rows have no stable order to page by OFFSET/);
  const ordered = await call("infino_sql", { query: `${SEARCH} ORDER BY id LIMIT 3000` });
  const shown = ordered.body.rows.length;
  assert.match(ordered.body.more, new RegExp(`LIMIT ${3_000 - shown} OFFSET ${shown},`));
});

test("a GROUP BY over a ranked search's small k is not refused here: the statement is sent", async () => {
  // The refusal of the shape is the service's own, made where it checks the rows.
  const refusal = "GROUP BY over bm25_search with a k under 300 ranks a share";
  const { call } = await serve(ON, { sql: () => [400, { error: refusal }] });
  const query = "SELECT id, count(*) FROM bm25_search('docs', 'content', 'indemnity', 10) GROUP BY id";
  const result = await call("infino_sql", { query });
  assert.deepEqual(
    to(result.sent, "query_sql").map((r) => r.body),
    [{ query, validate: VALIDATE }],
  );
  assert.ok(!result.ok);
  assert.match(result.text, /^sql failed: .*ranks a share/);
  assert.doesNotMatch(result.text, /sql refused/);
  // A search by meaning names no text column of its own: it is checked
  // against its table's main text column, as any read is; refused here, it
  // then goes to the binding as written, as it always has.
  const byMeaning = await call("infino_sql", {
    query: "SELECT id, count(*) FROM vector_search('docs', 'embedding', '0.1,0.2', 20) GROUP BY id",
  });
  assert.deepEqual(
    byMeaning.sent.map((r) => [r.route, r.binding]),
    [
      ["schema", false],
      ["table_card", false],
      ["hydrate", false],
      ["query_sql", false],
      ["query_sql", true],
    ],
  );
});

test("with expand, the rows the graph links to a read over one table come back beside it, each once", async () => {
  const linked = { table: "notes", rows: [{ _id: "90", id: "n1", body: "see the indemnity clause" }] };
  const fact = { subject: "the cap", relation: "is", object: "twelve months of fees", via: "row" };
  const { call } = await serve(ON, {
    sql: () => [200, { rows: [{ _id: "7", id: "a" }], validation: { valid: true } }],
    graph: () => [200, { connected: [linked], facts: [fact], seeds: 1 }],
  });
  const first = await call("infino_sql", { query: SEARCH, expand: true });
  assert.ok(first.ok, first.text);
  assert.deepEqual(
    first.sent.filter((r) => r.route !== "list_tables").map((r) => r.route),
    ["query_sql", "graph_expand"],
    "the statement, then the one extra request",
  );
  assert.deepEqual(to(first.sent, "graph_expand")[0].body, {
    table_name: "docs",
    rows: [{ _id: "7", id: "a" }],
    statement: SEARCH,
  });
  assert.deepEqual(Object.keys(first.body), ["rows", "connected", "validation", "took_ms"]);
  assert.equal(first.body.connected.seeds, 1);
  assert.deepEqual(first.body.connected.tables, [linked]);
  assert.deepEqual(first.body.connected.facts, [fact]);
  // The same rows again: walked from and shown already, so nothing is added.
  // The statement's words are still handed over, with no row to walk from.
  const second = await call("infino_sql", { query: SEARCH, expand: true });
  assert.deepEqual(to(second.sent, "graph_expand")[0].body.rows, []);
  // And the result says why it carries no `connected`.
  assert.deepEqual(Object.keys(second.body), ["rows", "graph", "validation", "took_ms"]);
  assert.equal(second.body.graph, NO_CONNECTED.shownBefore);
  // Without expand, or with it false, the graph is not asked at all, and
  // nothing is said of it.
  for (const args of [{ query: SEARCH }, { query: SEARCH, expand: false }]) {
    const plain = await call("infino_sql", args);
    assert.deepEqual(
      plain.sent.map((r) => r.route),
      ["query_sql"],
    );
    assert.deepEqual(Object.keys(plain.body), ["rows", "validation", "took_ms"]);
  }
});

test("a statement over two tables, or one calling a graph function, is not expanded", async () => {
  const { call } = await serve(ON);
  for (const query of [
    "SELECT d.id FROM docs d JOIN notes n ON n.id = d.id",
    "SELECT * FROM graph_walk('notes', 'docs', [1], 1, 5)",
  ]) {
    const result = await call("infino_sql", { query, question: "which?", expand: true });
    assert.ok(result.ok, result.text);
    assert.equal(to(result.sent, "graph_expand").length, 0, query);
    assert.equal(result.body.graph, NO_CONNECTED.notOneTable, query);
    assert.ok(!("connected" in result.body), query);
  }
});

test("a service with no graph route is asked once, and the result says the graph is not there", async () => {
  const { call } = await serve(ON, { graph: () => [404, { error: "no route" }] });
  const first = await call("infino_sql", { query: SEARCH, expand: true });
  assert.ok(first.ok, first.text);
  assert.equal(to(first.sent, "graph_expand").length, 1);
  assert.deepEqual(first.body, {
    rows: [{ id: "a" }],
    graph: NO_CONNECTED.unavailable,
    validation: { valid: true },
    took_ms: first.body.took_ms,
  });
  const second = await call("infino_sql", { query: SEARCH, expand: true });
  assert.equal(to(second.sent, "graph_expand").length, 0, "not asked again this session");
  assert.deepEqual(Object.keys(second.body), ["rows", "graph", "validation", "took_ms"]);
  assert.equal(second.body.graph, NO_CONNECTED.unavailable);
});

test("with expand and nothing connected, `graph` says why in one sentence, and only then", async () => {
  // What the service answers where the deployment builds no graph: its note
  // names a setting of the service, which the model is not shown.
  const note = "this deployment builds no knowledge graph (optimizer_settings.graph)";
  const none = await serve(ON, { graph: () => [200, { connected: [], seeds: 0, note }] });
  for (const asked of [1, 0]) {
    const result = await none.call("infino_sql", { query: SEARCH, expand: true });
    assert.ok(result.ok, result.text);
    assert.equal(to(result.sent, "graph_expand").length, asked, "asked once a session");
    assert.deepEqual(Object.keys(result.body), ["rows", "graph", "validation", "took_ms"]);
    assert.equal(
      result.body.graph,
      "No `connected` section: the service builds no graph for this deployment.",
    );
    assert.doesNotMatch(result.text, /optimizer_settings|knowledge graph/);
  }
  // Not asked for, nothing is said, on the statement or the search.
  const plain = await none.call("infino_sql", { query: SEARCH });
  assert.deepEqual(Object.keys(plain.body), ["rows", "validation", "took_ms"]);
  const search = { table: "docs", query: "indemnity cap", question: "what caps it?" };
  const unasked = await none.call("infino_hybrid_search", search);
  assert.ok(unasked.ok, unasked.text);
  assert.ok(!("graph" in unasked.body) && !("connected" in unasked.body));
  // The search with a question says it the same way.
  const searched = await none.call("infino_hybrid_search", { ...search, expand: true });
  assert.ok(searched.ok, searched.text);
  assert.deepEqual(Object.keys(searched.body), [
    "table",
    "query",
    "score_kind",
    "ranking",
    "results",
    "graph",
    "took_ms",
  ]);
  assert.equal(searched.body.graph, NO_CONNECTED.noGraph);

  // The other reasons: rows the graph cannot start from, and a request that failed.
  const seedless = await serve(ON);
  assert.equal(
    (await seedless.call("infino_sql", { query: SEARCH, expand: true })).body.graph,
    "No `connected` section: the graph holds nothing to start from for these rows.",
  );
  const failing = await serve(ON, { graph: () => [500, { error: "the graph is rebuilding" }] });
  for (const asked of [1, 0]) {
    const result = await failing.call("infino_sql", { query: SEARCH, expand: true });
    assert.equal(to(result.sent, "graph_expand").length, asked, "paused after a failure");
    assert.equal(
      result.body.graph,
      "No `connected` section: the graph request failed, so the result stands without it.",
    );
  }

  // Something connected: `connected`, and no `graph`.
  // A row of its own for each call: one shown once is not shown again.
  const linked = (body) => ({ table: "notes", rows: [{ _id: `${90 + body.rows.length}`, id: "n1" }] });
  const some = await serve(ON, { graph: (body) => [200, { connected: [linked(body)], seeds: 1 }] });
  for (const result of [
    await some.call("infino_sql", { query: SEARCH, expand: true }),
    await some.call("infino_hybrid_search", { ...search, expand: true }),
  ]) {
    assert.ok(result.ok, result.text);
    assert.equal(result.body.connected.tables.length, 1);
    assert.ok(!("graph" in result.body), result.text);
  }
});

// --- infino_sql: what stays as it was ---------------------------------------------

test("with the arguments it always took, a checked read sends what it did, held to the budget", async () => {
  // A result past the cell cap and the budget, a verdict carrying group facts,
  // and a graph with rows to add, which only `expand` asks for.
  const wide = [
    { id: "a", n: 1, content: "x".repeat(13_000) },
    { id: "b", n: 2, content: "y".repeat(13_000) },
    { id: "c", n: 3, content: "z".repeat(13_000) },
  ];
  const validation = { valid: true, group_column: "id", groups: [{ value: "a", file_lines: 900 }] };
  const { call } = await serve(ON, {
    sql: () => [200, { rows: wide, validation }],
    graph: () => [200, { connected: [{ table: "notes", rows: [{ _id: "90" }] }], seeds: 1 }],
  });
  const result = await call("infino_sql", { query: SEARCH });
  assert.ok(result.ok, result.text);
  // The tables listed for the join check, then the one checked statement:
  // the requests this call has always made on such an account.
  assert.deepEqual(
    result.sent.map((r) => [r.route, r.binding]),
    [
      ["list_tables", true],
      ["query_sql", false],
    ],
  );
  assert.deepEqual(to(result.sent, "query_sql")[0].body, { query: SEARCH, validate: VALIDATE });
  assert.deepEqual(Object.keys(result.body), ["rows", "hint", "validation", "took_ms"]);
  assert.match(result.body.rows[0].content, /\[cut: 1000 more characters\]$/, "a long cell is cut");
  assert.deepEqual(result.body.rows[0].file_lines, 900, "the verdict's group facts move onto the rows");
  assert.ok(!("groups" in result.body.validation));
  assert.ok(result.text.length < 50_000, "under the size an agent client keeps in a file");
});

test("a write goes to the binding as before: not refused, not ordered, not expanded", async () => {
  const { call } = await serve(ON);
  const result = await call("infino_sql", {
    query: "DELETE FROM docs WHERE id IN (SELECT id FROM bm25_search('docs','content','x',5) GROUP BY id)",
    question: "which rows go?",
  });
  assert.deepEqual(
    result.sent.filter((r) => r.route !== "list_tables").map((r) => [r.route, r.binding]),
    [["query_sql", true]],
  );
  assert.match(result.text, /^sql failed: /);
});

test("an account without the agent tools gets none of it: the check alone, the rows as they came", async () => {
  const wide = [
    { id: "a", n: 1, content: "x".repeat(13_000) },
    { id: "b", n: 2, content: "y".repeat(13_000) },
    { id: "c", n: 3, content: "z".repeat(13_000) },
  ];
  const validation = { valid: true, group_column: "id", groups: [{ value: "a", file_lines: 900 }] };
  const { call, client } = await serve(OFF, {
    sql: () => [200, { rows: wide, validation, rerank: { over_pool: 3 } }],
  });
  const question = "what caps the indemnity?";
  const result = await call("infino_sql", { query: SEARCH, question });
  assert.ok(result.ok, result.text);
  assert.deepEqual(
    result.sent.map((r) => [r.route, r.body]),
    [["query_sql", { query: SEARCH, validate: { ...VALIDATE, question } }]],
    "no order asked for, no graph",
  );
  assert.deepEqual(result.body, { rows: wide, validation, took_ms: result.body.took_ms });
  // The small-k aggregate reaches the service, whose own refusal it is there.
  const grouped = await call("infino_sql", {
    query: "SELECT id, count(*) FROM bm25_search('docs', 'content', 'indemnity', 10) GROUP BY id",
  });
  assert.equal(to(grouped.sent, "query_sql").length, 1);
  // And the tools' text says nothing of what the account does not have.
  const { tools } = await client.listTools();
  const sql = tools.find((t) => t.name === "infino_sql");
  assert.doesNotMatch(sql.description, /grader|over_pool|connected|file_lines/);
  assert.doesNotMatch(sql.inputSchema.properties.question.description, /grader/);
  // `queries` is offered on every connection; the rest is the plain account's.
  assert.deepEqual(Object.keys(sql.inputSchema.properties), ["query", "queries", "embed", "question"]);
  assert.doesNotMatch(sql.inputSchema.properties.queries.description, /budget/);
  // Several statements in one call: each is checked as it is alone, and comes back under its query.
  const batch = await call("infino_sql", { queries: [SEARCH, SEARCH], question });
  assert.ok(batch.ok, batch.text);
  assert.deepEqual(
    batch.sent.map((r) => [r.route, r.body]),
    Array(2).fill(["query_sql", { query: SEARCH, validate: { ...VALIDATE, question } }]),
  );
  // Two statements share the result budget: each keeps the rows that fit, and says the OFFSET for the rest.
  for (const one of batch.body.results) {
    assert.deepEqual(one.rows, wide.slice(0, one.rows.length));
    assert.deepEqual(one.validation, validation);
    assert.match(one.more, new RegExp(`^${3 - one.rows.length} of 3 rows were left out`));
  }
  assert.ok(batch.text.length < 50_000, "under the size an agent client keeps in a file");
  // Arguments the account is not offered change nothing when sent anyway.
  const extras = await call("infino_sql", { query: SEARCH, expand: true });
  assert.deepEqual(
    extras.sent.map((r) => r.route),
    ["query_sql"],
  );
  assert.deepEqual(extras.body, { rows: wide, validation, took_ms: extras.body.took_ms });
  const hybrid = tools.find((t) => t.name === "infino_hybrid_search");
  assert.ok(!("question" in hybrid.inputSchema.properties));
  assert.ok(!("expand" in hybrid.inputSchema.properties));
  assert.doesNotMatch(hybrid.description, /question/);
});

// --- infino_hybrid_search ---------------------------------------------------------

test("a reranked search shows the grader's score, never the search's own", async () => {
  const ranked = [
    { _id: 2, content: "second", score: 5.7 },
    { _id: 1, content: "first", score: 9.4 },
  ];
  const args = { table: "docs", query: "indemnity", question: "what caps the indemnity?" };
  const search = async (rerank) => {
    const { call } = await serve(ON, { search: () => [200, { rows: ranked, rerank }] });
    const result = await call("infino_hybrid_search", args);
    assert.ok(result.ok, result.text);
    return result.body.results;
  };
  // The best row had the lower search score: the one shown follows the order.
  assert.deepEqual(await search({ scored: 2, scores: [91, 12] }), [
    { _id: 2, content: "second", score: 91 },
    { _id: 1, content: "first", score: 12 },
  ]);
  // A row with no grade, or a service that sends none: no score at all.
  assert.deepEqual(await search({ scored: 2, scores: [91, null] }), [
    { _id: 2, content: "second", score: 91 },
    { _id: 1, content: "first" },
  ]);
  assert.deepEqual(await search({ scored: 2 }), [
    { _id: 2, content: "second" },
    { _id: 1, content: "first" },
  ]);
});

test("with a question, the service runs the search and its grader orders the hits", async () => {
  const linked = { table: "notes", rows: [{ _id: "90", id: "n1" }] };
  const { call, client } = await serve(ON, { graph: () => [200, { connected: [linked], seeds: 2 }] });
  const hybrid = (await client.listTools()).tools.find((t) => t.name === "infino_hybrid_search");
  assert.equal(hybrid.inputSchema.properties.question.type, "string");
  assert.ok(!hybrid.inputSchema.required.includes("question"));

  const question = "what caps the indemnity?";
  const result = await call("infino_hybrid_search", {
    table: "docs",
    query: "indemnity cap",
    k: 2,
    question,
    expand: true,
  });
  assert.ok(result.ok, result.text);
  // The table's shape (its schema; it has no card and no load record), the
  // check that the service embeds queries for its vector column, the search,
  // then the graph.
  assert.deepEqual(
    result.sent.map((r) => [r.route, r.binding]),
    [
      ["schema", false],
      ["table_card", false],
      ["hydrate", false],
      ["vector_search", false],
      ["hybrid_search", false],
      ["graph_expand", false],
    ],
  );
  assert.deepEqual(to(result.sent, "hybrid_search")[0].body, {
    table_name: "docs",
    text_field: "content",
    text_query: "indemnity cap",
    mode: "Or",
    vector_field: "embedding",
    vector_text: "indemnity cap",
    k: 2,
    projection: ["content", "_id", "score"],
    rerank: { question, k: 2 },
  });
  assert.deepEqual(to(result.sent, "graph_expand")[0].body, {
    table_name: "docs",
    rows: [
      { _id: 1, content: "first", score: 0.9 },
      { _id: 2, content: "second", score: 0.8 },
    ],
    query: "indemnity cap",
  });
  assert.deepEqual(Object.keys(result.body), [
    "table",
    "query",
    "score_kind",
    "ranking",
    "results",
    "connected",
    "took_ms",
  ]);
  assert.equal(result.body.ranking, "hybrid");
  assert.match(result.body.score_kind, /^ordered by the service's grader, best first; score is how well/);
  assert.deepEqual(result.body.results, [
    { _id: 1, content: "first", score: 0.9 },
    { _id: 2, content: "second", score: 0.8 },
  ]);
  assert.deepEqual(result.body.connected.tables, [linked]);

  // The shape is kept, and `columns` is the projection it always was.
  const again = await call("infino_hybrid_search", {
    table: "docs",
    query: "fees",
    question,
    columns: ["id"],
    expand: true,
  });
  assert.deepEqual(
    again.sent.map((r) => r.route),
    ["hybrid_search", "graph_expand"],
  );
  assert.deepEqual(to(again.sent, "hybrid_search")[0].body.projection, ["id", "_id", "score"]);
  assert.equal(to(again.sent, "hybrid_search")[0].body.k, 10);
});

test("a search with a question asks the graph only when expand says so", async () => {
  const linked = { table: "notes", rows: [{ _id: "90", id: "n1" }] };
  const { call, client } = await serve(ON, { graph: () => [200, { connected: [linked], seeds: 2 }] });
  const hybrid = (await client.listTools()).tools.find((t) => t.name === "infino_hybrid_search");
  assert.equal(hybrid.inputSchema.properties.expand.type, "boolean");
  assert.ok(!hybrid.inputSchema.required.includes("expand"));
  const args = { table: "docs", query: "indemnity cap", question: "what caps the indemnity?" };
  for (const asked of [args, { ...args, expand: false }]) {
    const result = await call("infino_hybrid_search", asked);
    assert.ok(result.ok, result.text);
    assert.equal(to(result.sent, "graph_expand").length, 0);
    assert.deepEqual(Object.keys(result.body), [
      "table",
      "query",
      "score_kind",
      "ranking",
      "results",
      "took_ms",
    ]);
  }
  // Every query is a question: without one the search the service runs is
  // ordered for the query, and expand asks the graph as with a question.
  const alone = await call("infino_hybrid_search", { table: "docs", query: "indemnity cap", expand: true });
  assert.ok(alone.ok, alone.text);
  assert.equal(to(alone.sent, "graph_expand").length, 1);
  // The tool's text says so: expand is not held to `question` alone.
  for (const text of [hybrid.description, hybrid.inputSchema.properties.expand.description]) {
    assert.doesNotMatch(text, /Only with `question`/);
    assert.doesNotMatch(text, /With `question`, `expand: true`/);
  }
  assert.match(
    hybrid.inputSchema.properties.expand.description,
    /^Only where the service runs the search: with `question`, or without it on a table whose vector column the service fills/,
  );
  assert.match(
    hybrid.description,
    /Wherever the service runs the search, `expand: true` also adds `connected`/,
  );
});

test("a table whose vectors the service does not fill is ranked by keywords, and says so", async () => {
  const { call } = await serve(ON);
  const question = "what did we decide?";
  const result = await call("infino_hybrid_search", { table: "notes", query: "decision", question });
  assert.ok(result.ok, result.text);
  assert.equal(to(result.sent, "hybrid_search").length, 0);
  assert.deepEqual(to(result.sent, "bm25_search")[0].body, {
    table_name: "notes",
    field_name: "body",
    query: "decision",
    k: 10,
    mode: "Or",
    projection: ["body", "_id", "score"],
    rerank: { question, k: 10 },
  });
  assert.equal(result.body.ranking, "keyword");
  assert.match(result.body.score_kind, /^ordered by the service's grader/);
});

test("a question does not go with mode 'and', and the refusal says how to search", async () => {
  const { call } = await serve(ON);
  const result = await call("infino_hybrid_search", {
    table: "docs",
    query: "indemnity cap",
    mode: "and",
    question: "what caps the indemnity?",
  });
  assert.ok(!result.ok);
  assert.match(result.text, /drop mode 'and', or drop 'question'/);
  assert.deepEqual(result.sent, []);
});

test("the service's refusal of a search reaches the caller in its words", async () => {
  const { call } = await serve(ON, {
    search: () => [400, { error: "column content has no full-text index" }],
  });
  const result = await call("infino_hybrid_search", { table: "docs", query: "x", question: "which?" });
  assert.ok(!result.ok);
  assert.match(result.text, /^hybrid_search failed: .*column content has no full-text index/);
});

test("without a question, a search the service runs is ordered for the query itself", async () => {
  const args = { table: "docs", query: "indemnity cap", k: 3, columns: ["id"] };
  // Every query is a question; a blank question is no question.
  const { call } = await serve(ON);
  const result = await call("infino_hybrid_search", { ...args, question: "  " });
  assert.ok(result.ok, result.text);
  assert.deepEqual(to(result.sent, "hybrid_search")[0].body.rerank, { question: "indemnity cap", k: 3 });
  // Without the features, the binding opens the table, as before.
  const off = await (await serve(OFF)).call("infino_hybrid_search", args);
  assert.ok(off.sent.length > 0);
  assert.ok(off.sent.every((r) => r.binding));
});

test("a table's shape that fails to read once does not turn off the default order for the session", async () => {
  const args = { table: "docs", query: "indemnity cap", k: 3, columns: ["id"] };
  let failures = 1;
  const { call } = await serve(ON, {
    schema: () => (failures-- > 0 ? [500, { error: "the schema could not be read" }] : undefined),
  });
  // The shape cannot be read: the search runs in the binding, which the stand-in cannot answer.
  const first = await call("infino_hybrid_search", args);
  assert.deepEqual(to(first.sent, "hybrid_search"), []);
  // The next search reads the shape again, and the service orders it for the query.
  const second = await call("infino_hybrid_search", args);
  assert.ok(second.ok, second.text);
  assert.ok(to(second.sent, "schema").length > 0, "the shape is read again");
  assert.deepEqual(to(second.sent, "hybrid_search")[0].body.rerank, { question: "indemnity cap", k: 3 });
});
