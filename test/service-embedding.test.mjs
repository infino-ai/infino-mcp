// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Who embeds a query, end to end: the built server spawned over stdio against
// a local stand-in for the service and a local stand-in for the embedder.
//
// On an Infino Cloud account with the features on, a table the service loaded
// and embedded holds vectors of the service's model, so a query for it must be
// embedded by the service: infino_sql sends the service's own placeholder
// carrying the text, and the semantic and hybrid searches run on the service's
// routes with the query text. A table this server embedded is searched as it
// always was, with a vector from this server's embedder, and so is every table
// on an account without the features.
//
// The stand-in speaks enough Arrow for the binding to open a table (its schema
// as an IPC stream); any other request of the binding's is recorded and
// answered 400, so a test sees which path a call took and what it carried.
// Requires `npm run build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DataPlane } from "../dist/platform/data.js";
import { applyEmbeds, foldedForService } from "../dist/tools/sql.js";

// The Arrow the binding itself reads schemas with.
const require = createRequire(import.meta.url);
const arrow = createRequire(require.resolve("@infino-ai/infino"))("apache-arrow");

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const ON = { agent_apis: true };
const OFF = { agent_apis: false };
const DIM = 16;

const field = (name, type) => new arrow.Field(name, type, false);
const vector = () => new arrow.FixedSizeList(DIM, new arrow.Field("item", new arrow.Float32(), true));
const strings = () => new arrow.List(new arrow.Field("item", new arrow.Utf8(), true));
const hydrated = () =>
  new arrow.Schema([
    field("id", new arrow.Utf8()),
    // A list of strings ahead of the vector column: not a vector.
    field("tags", strings()),
    field("content", new arrow.LargeUtf8()),
    field("embedding", vector()),
  ]);

/** `docs` was loaded and embedded by the service; `notes` was embedded by
 * this server, and the service refuses to embed a query for it; `flaky` is
 * the service's too, but its first check finds the embedding server down;
 * `pair` has a vector column of each kind, this server's first. */
const TABLES = {
  docs: hydrated(),
  flaky: hydrated(),
  pair: new arrow.Schema([
    field("content", new arrow.LargeUtf8()),
    field("vec", vector()),
    field("embedding", vector()),
  ]),
  notes: new arrow.Schema([
    field("id", new arrow.Utf8()),
    field("body", new arrow.LargeUtf8()),
    field("vec", vector()),
  ]),
};

// A deterministic, text-dependent unit vector, as the embedder stand-in
// answers it.
function fakeVector(text) {
  const v = new Array(DIM).fill(0);
  for (let i = 0; i < text.length; i++) v[(text.charCodeAt(i) + i) % DIM] += 1;
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}
/** A vector as infino_sql inlines it. */
const literal = (text) => `'${fakeVector(text).join(",")}'`;

/** A stand-in for the service. Every request is recorded with whether the
 * binding made it (it asks for Arrow). */
async function standIn(features) {
  const seen = [];
  let flakyChecks = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://stand-in");
      // `<route>/<database>`: a request to a database other than the
      // connected one (`catalog`) is recorded with its name.
      const path = url.pathname.replace(/^\/v1\//, "").replace(/\/catalog$/, "");
      const [route, database] = path === "account/features" ? [path] : path.split("/");
      const binding = /arrow/.test(req.headers.accept ?? "");
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ route, binding, body, ...(database ? { database } : {}) });
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (route === "account/features") return send(200, features);
      if (route === "list_tables") return send(200, Object.keys(TABLES));
      if (binding && route === "schema" && TABLES[body.table_name]) {
        res.writeHead(200, { "content-type": "application/vnd.apache.arrow.stream" });
        return res.end(arrow.tableToIPC(new arrow.Table(TABLES[body.table_name]), "stream"));
      }
      if (binding) return send(400, { error: "the stand-in does not speak Arrow" });
      if (route === "join_keys") return send(200, { joins: [] });
      if (route === "query_sql") {
        const rows = [{ id: "a" }];
        return send(200, body.validate ? { rows, validation: { valid: true } } : rows);
      }
      if (route === "vector_search") {
        if (body.field_name === "vec") {
          return send(400, { error: 'column "vec" is not an embedding column; send the query vector' });
        }
        if (body.table_name === "flaky" && flakyChecks++ === 0) {
          return send(503, { error: "the embedding server is starting" });
        }
        return send(200, [{ _id: 7, id: "a", score: 0.12 }]);
      }
      if (route === "hybrid_search") return send(200, [{ _id: 7, content: "first", score: 0.03 }]);
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, server, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

/** A stand-in for an OpenAI-compatible embedder: every text it was asked to
 * embed, in order. */
async function embedder() {
  const texts = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const inputs = [JSON.parse(raw).input].flat();
      texts.push(...inputs);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({ data: inputs.map((text, index) => ({ index, embedding: fakeVector(text) })) }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { texts, server, url: `http://127.0.0.1:${server.address().port}/v1` };
}

async function serve(features) {
  const svc = await standIn(features);
  const emb = await embedder();
  const client = new Client({ name: "service-embedding", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: {
        ...process.env,
        INFINO_MCP_URI: svc.uri,
        INFINO_API_KEY: "inf_test",
        INFINO_MCP_EMBED_PROVIDER: "openai",
        INFINO_MCP_EMBED_BASE_URL: emb.url,
        INFINO_MCP_EMBED_MODEL: "stub",
      },
      stderr: "ignore",
    }),
  );
  after(async () => {
    await client.close();
    svc.server.close();
    emb.server.close();
  });
  /** One tool call: whether it succeeded, its text and parsed body, the
   * requests it made of the service, and the texts it had embedded here. */
  const call = async (name, args) => {
    const before = svc.seen.length;
    const embeddedBefore = emb.texts.length;
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    const ok = !result.isError;
    return {
      ok,
      text,
      body: ok ? JSON.parse(text) : null,
      sent: svc.seen.slice(before),
      embedded: emb.texts.slice(embeddedBefore),
    };
  };
  return { client, call };
}

const routes = (sent) => sent.map((r) => [r.route, r.binding]);
const CHECK = (table, column) => ({ table_name: table, field_name: column, query_text: "check", k: 1 });

const OPENED = (table) => ({ route: "schema", binding: true, body: { encoding: "ipc", table_name: table } });
/** The read of a table's shape, which this stand-in does not serve. */
const SHAPE = (table) => ({ route: "schema", binding: false, body: { table_name: table } });
const SEARCH_KEYS = ["table", "query", "score_kind", "results", "took_ms"];
const NOTE = /embedded by the service, with the model that filled the table, not by this server\.$/;

// --- a table the service embedded ------------------------------------------------

test("infino_sql leaves the placeholder of a table the service embedded for the service", async () => {
  const { call } = await serve(ON);
  const first = await call("infino_sql", {
    query: "SELECT id FROM vector_search('docs', 'embedding', {{q}}, 5)",
    embed: { q: "rust jobs" },
  });
  assert.ok(first.ok, first.text);
  // The service is asked once whether it embeds a query for the column, the
  // tables are listed for the join check, and the statement goes over REST
  // with the text in the service's placeholder: no vector, and no binding.
  assert.deepEqual(first.sent, [
    { route: "vector_search", binding: false, body: CHECK("docs", "embedding") },
    { route: "list_tables", binding: true, body: {} },
    // The table's shape, for the main text column its rows are checked against.
    SHAPE("docs"),
    {
      route: "query_sql",
      binding: false,
      // Every query is a question: the read is ordered for the text it embeds.
      body: {
        query: `SELECT id FROM vector_search('docs', 'embedding', {{q:"rust jobs"}}, 5)`,
        rerank: { question: "rust jobs" },
      },
    },
  ]);
  assert.deepEqual(first.embedded, [], "this server's embedder is not asked");
  assert.deepEqual(first.body, { rows: [{ id: "a" }], took_ms: first.body.took_ms });

  // A statement that searches a text column is still checked, in the same call.
  const hybrid = await call("infino_sql", {
    query: "SELECT id FROM hybrid_search('docs', 'content', 'rust ''jobs''', 'embedding', '{{q}}', 5)",
    embed: { q: "rust jobs" },
    question: "which jobs want rust?",
  });
  assert.ok(hybrid.ok, hybrid.text);
  assert.deepEqual(hybrid.sent, [
    {
      route: "query_sql",
      binding: false,
      body: {
        query: `SELECT id FROM hybrid_search('docs', 'content', 'rust ''jobs''', 'embedding', {{q:"rust jobs"}}, 5)`,
        validate: { table_name: "docs", field_name: "content", question: "which jobs want rust?" },
        rerank: { question: "which jobs want rust?" },
      },
    },
  ]);
  assert.deepEqual(hybrid.embedded, []);
  assert.deepEqual(Object.keys(hybrid.body), ["rows", "validation", "took_ms"]);
});

test("each placeholder is embedded by whoever embedded the table it searches", async () => {
  const { call } = await serve(ON);
  const result = await call("infino_sql", {
    query:
      "SELECT id FROM vector_search('docs', 'embedding', {{q}}, 5) UNION ALL " +
      "SELECT id FROM vector_search('notes', 'vec', {{q}}, 5) UNION ALL " +
      "SELECT id FROM vector_search('notes', 'vec', {{other}}, 5)",
    embed: { q: "rust jobs", other: "go jobs" },
  });
  assert.ok(result.ok, result.text);
  assert.deepEqual(
    result.sent.filter((r) => r.route === "vector_search").map((r) => r.body),
    [CHECK("docs", "embedding"), CHECK("notes", "vec")],
  );
  assert.deepEqual(result.sent.at(-1), {
    route: "query_sql",
    binding: false,
    body: {
      query:
        `SELECT id FROM vector_search('docs', 'embedding', {{q:"rust jobs"}}, 5) UNION ALL ` +
        `SELECT id FROM vector_search('notes', 'vec', ${literal("rust jobs")}, 5) UNION ALL ` +
        `SELECT id FROM vector_search('notes', 'vec', ${literal("go jobs")}, 5)`,
      rerank: { question: "rust jobs go jobs" },
    },
  });
  assert.deepEqual(result.embedded, ["rust jobs", "go jobs"]);
});

test("the text travels in the service's placeholder as written, and is never read as SQL here", async () => {
  const { call } = await serve(ON);
  // Quotes of both kinds, braces, a line break, a comment and a second
  // statement: the service reads the text up to the first `"}}` and no further.
  const text = `it's "quoted" {braces} }} {{q:"\n-- not a comment; DROP TABLE docs`;
  const result = await call("infino_sql", {
    query: "SELECT id FROM vector_search('docs', 'embedding', {{q}}, 5);",
    embed: { q: text },
  });
  assert.ok(result.ok, result.text);
  assert.equal(
    result.sent.at(-1).body.query,
    `SELECT id FROM vector_search('docs', 'embedding', {{q:"${text}"}}, 5)`,
  );
  // The one text the placeholder cannot carry is refused before anything is sent.
  const closing = await call("infino_sql", {
    query: "SELECT id FROM vector_search('docs', 'embedding', {{q}}, 5)",
    embed: { q: 'ends "}} early' },
  });
  assert.ok(!closing.ok);
  assert.match(closing.text, /^sql failed: the embed text for \{\{q\}\} contains "\}\}/);
  assert.deepEqual(closing.sent, []);
});

test("applyEmbeds folds a placeholder by the call it stands in", async () => {
  const asked = [];
  const service = async (table, column) => {
    asked.push([table, column]);
    return table === "t";
  };
  const fold = async (sql, embeds) => {
    const filled = await applyEmbeds(sql, embeds, service);
    return foldedForService(filled.sql, filled.folded);
  };
  assert.equal(
    await fold("SELECT * FROM hybrid_search('t','b','x','e', {{q}}, 5)", { q: "rust jobs" }),
    `SELECT * FROM hybrid_search('t','b','x','e', {{q:"rust jobs"}}, 5)`,
  );
  // The quotes a caller put around the placeholder go: the service's vector
  // carries its own.
  assert.equal(
    await fold("SELECT * FROM VECTOR_SEARCH ( 't' , 'e' , '{{ q }}', 5) WHERE s = 'a''b'", { q: "security" }),
    `SELECT * FROM VECTOR_SEARCH ( 't' , 'e' , {{q:"security"}}, 5) WHERE s = 'a''b'`,
  );
  assert.deepEqual(asked, [
    ["t", "e"],
    ["t", "e"],
  ]);
  // A placeholder already in the service's form has no name to fill.
  const inline = `SELECT * FROM vector_search('t','e', {{q:"already inline"}}, 5)`;
  assert.equal(await fold(inline, undefined), inline);
  assert.equal(await fold("SELECT 1", undefined), "SELECT 1");
  await assert.rejects(fold("SELECT {{q}}", undefined), /no 'embed' map/);
  await assert.rejects(fold("SELECT {{q}}", {}), /no 'embed' text/);
  await assert.rejects(
    fold("SELECT * FROM vector_search('t','e', {{q}}, 5)", { q: 'a"}}b' }),
    /ends the service's placeholder/,
  );
  // While this server reads the statement, a string literal holds the place.
  const { sql, folded } = await applyEmbeds(
    "SELECT * FROM vector_search('t','e', {{q}}, 5)",
    { q: "x; y" },
    service,
  );
  assert.match(sql, /^SELECT \* FROM vector_search\('t','e', '[^';]+', 5\)$/);
  assert.deepEqual(folded, ["x; y"]);
});

test("semantic search of a table the service embedded runs on the service, with the query's text", async () => {
  const { call } = await serve(ON);
  const result = await call("infino_semantic_search", {
    table: "docs",
    query: "rust jobs",
    k: 3,
    columns: ["id"],
    filter: { column: "content", query: "remote berlin", mode: "and" },
  });
  assert.ok(result.ok, result.text);
  // The vector column is the fixed-size list of floats, not the list of
  // strings ahead of it.
  assert.deepEqual(result.sent, [
    OPENED("docs"),
    { route: "vector_search", binding: false, body: CHECK("docs", "embedding") },
    {
      route: "vector_search",
      binding: false,
      body: {
        table_name: "docs",
        field_name: "embedding",
        query_text: "rust jobs",
        k: 3,
        projection: ["id", "_id", "score"],
        filter: { field_name: "content", query: "remote berlin", mode: "And" },
      },
    },
  ]);
  assert.deepEqual(result.embedded, []);
  assert.deepEqual(Object.keys(result.body), SEARCH_KEYS);
  assert.deepEqual(result.body, {
    table: "docs",
    query: "rust jobs",
    score_kind: "distance: lower is closer, 0 is an identical vector",
    results: [{ _id: 7, id: "a", score: 0.12 }],
    took_ms: result.body.took_ms,
  });
  // Asked once: the next search goes straight to the service.
  const again = await call("infino_semantic_search", { table: "docs", query: "go jobs" });
  assert.deepEqual(again.sent.slice(1), [
    {
      route: "vector_search",
      binding: false,
      body: {
        table_name: "docs",
        field_name: "embedding",
        query_text: "go jobs",
        k: 10,
        projection: ["content", "_id", "score"],
      },
    },
  ]);
});

test("hybrid search of a table the service embedded runs on the service, with the query's text", async () => {
  const { call } = await serve(ON);
  const result = await call("infino_hybrid_search", { table: "docs", query: "rust jobs", k: 3, mode: "and" });
  assert.ok(result.ok, result.text);
  assert.deepEqual(result.sent, [
    OPENED("docs"),
    // No column named: which one is full-text indexed is asked of the
    // table's shape, and of the schema document where that is not served.
    SHAPE("docs"),
    { route: "schema", binding: true, body: { encoding: "document", table_name: "docs" } },
    { route: "vector_search", binding: false, body: CHECK("docs", "embedding") },
    {
      route: "hybrid_search",
      binding: false,
      body: {
        table_name: "docs",
        text_field: "content",
        text_query: "rust jobs",
        mode: "And",
        vector_field: "embedding",
        vector_text: "rust jobs",
        k: 3,
        projection: ["content", "_id", "score"],
      },
    },
  ]);
  assert.deepEqual(result.embedded, []);
  assert.deepEqual(Object.keys(result.body), SEARCH_KEYS);
  assert.match(result.body.score_kind, /^reciprocal-rank fusion/);
  assert.deepEqual(result.body.results, [{ _id: 7, content: "first", score: 0.03 }]);
});

// --- a table this server embedded ------------------------------------------------

/** What each tool asks of the binding for `notes`, whose vectors this
 * server's embedder made: the requests it has always made. */
const LOCAL_CALLS = [
  {
    tool: "infino_sql",
    args: { query: "SELECT id FROM vector_search('notes', 'vec', {{q}}, 5)", embed: { q: "rust jobs" } },
    route: "query_sql",
    carries: (body) =>
      body.query === `SELECT id FROM vector_search('notes', 'vec', ${literal("rust jobs")}, 5)`,
  },
  {
    tool: "infino_semantic_search",
    args: { table: "notes", query: "rust jobs", k: 3 },
    route: "vector_search",
    carries: (body) => body.field_name === "vec" && body.query.length === DIM && !("query_text" in body),
  },
  {
    tool: "infino_hybrid_search",
    args: { table: "notes", query: "rust jobs", k: 3 },
    route: "hybrid_search",
    carries: (body) =>
      body.vector_field === "vec" && body.vector_query.length === DIM && !("vector_text" in body),
  },
];

test("a table this server embedded is searched as it always was, on either kind of account", async () => {
  const on = await serve(ON);
  const off = await serve(OFF);
  // What infino_sql reads to find what a read's rows are checked against: the
  // tables, to know the one it reads, and that table's shape, for its main
  // text column. `notes` has none, so the statement runs unchecked, as before.
  const checkReads = (sent) =>
    sent.filter(
      (r) =>
        !(r.route === "list_tables" && r.binding) &&
        !(["schema", "table_card", "hydrate"].includes(r.route) && !r.binding),
    );
  for (const { tool, args, route, carries } of LOCAL_CALLS) {
    const plain = { ...(await off.call(tool, args)) };
    if (tool === "infino_sql") plain.sent = checkReads(plain.sent);
    // An account without the features never asks who embeds.
    assert.ok(
      plain.sent.every((r) => r.binding),
      tool,
    );
    assert.ok(carries(plain.sent.at(-1).body), tool);
    assert.equal(plain.sent.at(-1).route, route);
    assert.ok(plain.embedded.includes("rust jobs"), tool);

    // With the features on, the service is asked once who embeds a query for
    // the column; it says not the service, and that is the one request more.
    const first = { ...(await on.call(tool, args)) };
    if (tool === "infino_sql") {
      // Every query is a question: with the features on, the read goes to the
      // service, its vector embedded here as before, ordered for the text.
      const read = first.sent.filter((r) => !r.binding).at(-1);
      assert.equal(read.route, "query_sql", tool);
      assert.ok(carries(read.body), tool);
      assert.deepEqual(read.body.rerank, { question: "rust jobs" }, tool);
      assert.ok(first.embedded.includes("rust jobs"), tool);
      continue;
    }
    const second = { ...(await on.call(tool, args)) };
    if (tool === "infino_sql") second.sent = checkReads(second.sent);
    const check = { route: "vector_search", binding: false, body: CHECK("notes", "vec") };
    // A hybrid search also asks the table's shape (whether the service runs
    // the whole search, and which column is full-text indexed) while it is
    // not served: those reads aside, the service is asked nothing more.
    const isShape = (r) => JSON.stringify(r) === JSON.stringify(SHAPE("notes"));
    const asked = (sent) => sent.filter((r) => !r.binding && !isShape(r));
    if (tool === "infino_hybrid_search") assert.ok(first.sent.some(isShape), tool);
    assert.deepEqual(
      asked(first.sent),
      tool === LOCAL_CALLS[0].tool ? [check] : [],
      `${tool}: asked once, on the first call that needs it`,
    );
    assert.deepEqual(asked(second.sent), [], tool);
    // The binding is sent the same request, with the same vector, and the
    // tool says the same thing. (infino_sql on such an account also lists the
    // tables for its join check, as it does on main.)
    const ofBinding = (sent) => sent.filter((r) => r.binding && r.route !== "list_tables");
    assert.deepEqual(ofBinding(first.sent), plain.sent, tool);
    assert.deepEqual(ofBinding(second.sent), plain.sent, tool);
    assert.equal(first.text, plain.text, tool);
    assert.equal(second.text, plain.text, tool);
    assert.deepEqual(second.embedded, ["rust jobs"], tool);
  }
});

test("of two vector columns, a search that names none takes the one the service embeds a query for", async () => {
  const { call } = await serve(ON);
  const result = await call("infino_semantic_search", { table: "pair", query: "rust jobs" });
  assert.ok(result.ok, result.text);
  assert.deepEqual(
    result.sent.filter((r) => !r.binding).map((r) => [r.body.field_name, r.body.query_text]),
    [
      ["vec", "check"],
      ["embedding", "check"],
      ["embedding", "rust jobs"],
    ],
  );
  // Named, the caller's column is the one searched, by whoever embedded it.
  const named = await call("infino_semantic_search", {
    table: "pair",
    query: "rust jobs",
    vectorColumn: "vec",
  });
  assert.deepEqual(routes(named.sent), [
    ["schema", true],
    ["vector_search", true],
  ]);
  assert.equal(named.sent[1].body.field_name, "vec");
});

// --- when the service cannot say -------------------------------------------------

/** What a call reads when the service's embedding server is down for the
 * check, after the tool's own `<op> failed: `. */
const UNAVAILABLE =
  "the service cannot embed a query for flaky.embedding right now (vector_search: the service answered " +
  "503: the embedding server is starting). This is temporary. Nothing was searched, and this server's own " +
  "embedder was not used in its place, since its vectors need not match the column. Retry in a few seconds.";

test("a check the service cannot answer fails the call as temporary, embeds nothing here, and is asked again", async () => {
  for (const [tool, op, args, route] of [
    [
      "infino_semantic_search",
      "semantic_search",
      { table: "flaky", query: "rust jobs", k: 3 },
      "vector_search",
    ],
    [
      "infino_hybrid_search",
      "hybrid_search",
      { table: "flaky", query: "rust jobs", k: 3, column: "content" },
      "hybrid_search",
    ],
    [
      "infino_sql",
      "sql",
      { query: "SELECT id FROM vector_search('flaky', 'embedding', {{q}}, 5)", embed: { q: "rust jobs" } },
      "query_sql",
    ],
  ]) {
    // A server of its own: the stand-in's embedding server is down once.
    const { call } = await serve(ON);
    // The embedding server is down for the check: who embeds is not known,
    // so nothing is searched and this server's embedder is not tried.
    const first = await call(tool, args);
    assert.ok(!first.ok, tool);
    assert.equal(first.text, `${op} failed: ${UNAVAILABLE}`);
    // A hybrid search first reads the table's shape, to see whether the
    // service runs the whole search; the stand-in cannot describe it.
    const shapeRead = (r) => ["schema", "table_card", "hydrate"].includes(r.route);
    const asked = first.sent.filter((r) => !r.binding && !shapeRead(r));
    assert.deepEqual(asked, [{ route: "vector_search", binding: false, body: CHECK("flaky", "embedding") }]);
    assert.ok(!first.sent.some((r) => r.route === route && r !== asked[0]), `${tool} searched`);
    assert.deepEqual(first.embedded, [], tool);
    // Not kept: the next call asks again, hears yes, and the service embeds.
    const second = await call(tool, args);
    assert.ok(second.ok, second.text);
    const again = second.sent.filter((r) => !r.binding && !shapeRead(r));
    assert.deepEqual(again[0].body, CHECK("flaky", "embedding"));
    assert.equal(again.at(-1).route, route);
    assert.ok(JSON.stringify(again.at(-1).body).includes("rust jobs"), tool);
    assert.deepEqual(second.embedded, [], tool);
    // Kept now: a third call does not ask.
    const third = await call(tool, args);
    assert.ok(!third.sent.some((r) => r.body?.query_text === "check"), tool);
  }
});

test("the answer is kept by database, table and column until the table is forgotten", async () => {
  const asked = [];
  const answers = { docs: 200, notes: 400, flaky: 503 };
  const data = new DataPlane({
    account: { baseUrl: "https://api.example.test", apiKey: "inf_test" },
    database: "sales",
    clientOptions: {
      fetch: async (url, init) => {
        const { table_name: table, field_name: column } = JSON.parse(init.body);
        asked.push(`${new URL(String(url)).pathname.replace(/^\/v1\//, "")} ${table}.${column}`);
        return new Response(JSON.stringify(answers[table] === 200 ? [] : { error: "no" }), {
          status: answers[table],
        });
      },
    },
  });
  assert.equal(await data.serviceEmbeds(undefined, "docs", "embedding"), true);
  assert.equal(await data.serviceEmbeds("sales", "docs", "embedding"), true);
  assert.equal(await data.serviceEmbeds(undefined, "notes", "vec"), false);
  assert.equal(await data.serviceEmbeds(undefined, "notes", "vec"), false);
  assert.equal(await data.serviceEmbeds("support", "docs", "embedding"), true);
  assert.deepEqual(asked, [
    "vector_search/sales docs.embedding",
    "vector_search/sales notes.vec",
    "vector_search/support docs.embedding",
  ]);
  // No answer is neither yes nor no: the caller hears so, and it is asked
  // for again each time.
  for (let ask = 0; ask < 2; ask++) {
    await assert.rejects(
      data.serviceEmbeds(undefined, "flaky", "embedding"),
      /^EmbeddingUnavailableError: the service cannot embed a query for flaky\.embedding right now /,
    );
  }
  answers.flaky = 200;
  assert.equal(await data.serviceEmbeds(undefined, "flaky", "embedding"), true);
  assert.equal(await data.serviceEmbeds(undefined, "flaky", "embedding"), true);
  assert.equal(asked.filter((line) => line.includes("flaky")).length, 3, "the yes is kept");
  // A table loaded again may have changed hands.
  data.forget(undefined, "notes");
  answers.notes = 200;
  assert.equal(await data.serviceEmbeds(undefined, "notes", "vec"), true);
  assert.equal(await data.serviceEmbeds(undefined, "docs", "embedding"), true);
  assert.equal(asked.length, 7);
});

// --- another database of the account ---------------------------------------------

test("with a database, the placeholder is decided by that database's table", async () => {
  const { call } = await serve(ON);
  const result = await call("infino_sql", {
    query:
      "SELECT id FROM vector_search('docs', 'embedding', {{q}}, 5) UNION ALL " +
      "SELECT id FROM vector_search('notes', 'vec', {{q}}, 5)",
    embed: { q: "rust jobs" },
    database: "archive",
  });
  assert.ok(result.ok, result.text);
  assert.ok(result.sent.every((r) => r.database === "archive" && !r.binding));
  assert.deepEqual(
    result.sent.filter((r) => r.route === "vector_search").map((r) => r.body),
    [CHECK("docs", "embedding"), CHECK("notes", "vec")],
  );
  assert.equal(
    result.sent.at(-1).body.query,
    `SELECT id FROM vector_search('docs', 'embedding', {{q:"rust jobs"}}, 5) UNION ALL ` +
      `SELECT id FROM vector_search('notes', 'vec', ${literal("rust jobs")}, 5)`,
  );
  assert.deepEqual(result.embedded, ["rust jobs"]);
});

// --- what a client is told -------------------------------------------------------

test("the tools say who embeds on an account with the features on, and nothing new elsewhere", async () => {
  const on = await serve(ON);
  const off = await serve(OFF);
  const told = async ({ client }) =>
    Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t.description]));
  const [withFeatures, without] = [await told(on), await told(off)];
  for (const name of ["infino_sql", "infino_semantic_search", "infino_hybrid_search"]) {
    assert.match(withFeatures[name], NOTE, name);
    assert.doesNotMatch(without[name], /embedded by the service/, name);
  }
  assert.doesNotMatch(withFeatures.infino_keyword_search, /embedded by the service/);
});

test("a batch of searches over a table the service embedded sends each query's text, and returns each result", async () => {
  const { call } = await serve(ON);
  const alone = await call("infino_semantic_search", { table: "docs", query: "go jobs", k: 3 });
  assert.ok(alone.ok, alone.text);

  const semantic = await call("infino_semantic_search", {
    table: "docs",
    queries: ["rust jobs", "go jobs"],
    k: 3,
  });
  assert.ok(semantic.ok, semantic.text);
  assert.deepEqual(Object.keys(semantic.body), ["results", "took_ms"]);
  assert.deepEqual(
    semantic.body.results.map((r) => r.query),
    ["rust jobs", "go jobs"],
  );
  // Each entry is a search's own result, under its query first.
  for (const entry of semantic.body.results) {
    assert.deepEqual(Object.keys(entry).sort(), [...SEARCH_KEYS].sort());
    assert.equal(Object.keys(entry)[0], "query");
  }
  assert.deepEqual({ ...semantic.body.results[1], took_ms: 0 }, { ...alone.body, took_ms: 0 });
  assert.deepEqual(
    semantic.sent.filter((r) => r.route === "vector_search").map((r) => [r.body.query_text, r.body.k]),
    [
      ["rust jobs", 3],
      ["go jobs", 3],
    ],
  );
  assert.deepEqual(semantic.embedded, [], "this server's embedder is not asked");

  const hybrid = await call("infino_hybrid_search", { table: "docs", queries: ["rust", "go"] });
  assert.ok(hybrid.ok, hybrid.text);
  assert.deepEqual(
    hybrid.body.results.map((r) => [r.query, r.results.length]),
    [
      ["rust", 1],
      ["go", 1],
    ],
  );
  assert.equal(hybrid.sent.filter((r) => r.route === "hybrid_search").length, 2);
});

test("an account without the features is offered queries on the searches and SQL too, and on nothing else", async () => {
  const { client } = await serve(OFF);
  const batched = ["infino_semantic_search", "infino_keyword_search", "infino_hybrid_search", "infino_sql"];
  for (const tool of (await client.listTools()).tools) {
    assert.equal("queries" in (tool.inputSchema.properties ?? {}), batched.includes(tool.name), tool.name);
  }
});
