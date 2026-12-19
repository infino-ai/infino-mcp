// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// A local catalog's table whose vectors are kept in a table of their own
// beside it (`<table>_vectors`, paired by the table's key), end to end over
// the built server and the engine's own binding on a folder: a search by
// meaning ranks those vectors while returning the text table's rows. Also
// what holds around it: no such table, a width the embedder cannot match,
// and read-only mode. The embedder is an in-process stub. Requires
// `npm run build` first (the pretest script handles that).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { connect, IndexSpec } from "@infino-ai/infino";
import { FUSION_DEPTH, LocalTables, RRF_K, fuseByRank } from "../dist/local.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
// The engine's smallest vector width, and one the stub never produces.
const DIM = 16;
const OTHER_DIM = 32;

/** A unit vector that depends on the text alone: a query that is a row's
 * own text is at distance 0 from that row's vector. */
function fakeVector(text, dim = DIM) {
  const v = new Array(dim).fill(0);
  for (let i = 0; i < text.length; i++) v[(text.charCodeAt(i) + i) % dim] += 1;
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

const MEMOS = [
  { memo_id: "m1", topic: "release", body: "Releases go out on Thursdays after the staging soak." },
  { memo_id: "m2", topic: "people", body: "Priya owns the warehouse migration." },
  { memo_id: "m3", topic: "office", body: "The kettle is descaled on the first Monday." },
];

let stub;
let baseUrl;
const dir = mkdtempSync(join(tmpdir(), "infino-mcp-companion-"));

before(async () => {
  stub = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const { input } = JSON.parse(raw);
      const data = (Array.isArray(input) ? input : [input]).map((text, index) => ({
        index,
        embedding: fakeVector(text),
      }));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data }));
    });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${stub.address().port}/v1`;

  const db = connect(dir);
  // A text table, and its vectors in a table beside it: for two of its three
  // rows, and for one row it no longer holds.
  db.createTable(
    "memos",
    { memo_id: "utf8", topic: "utf8", body: "large_utf8" },
    new IndexSpec().fts("body"),
  );
  db.openTable("memos").append(MEMOS);
  db.createTable(
    "memos_vectors",
    { memo_id: "utf8", embedding: { vector: DIM } },
    new IndexSpec().vector("embedding", DIM, "cosine"),
  );
  db.openTable("memos_vectors").append([
    ...MEMOS.slice(0, 2).map((m) => ({ memo_id: m.memo_id, embedding: fakeVector(m.body) })),
    { memo_id: "gone", embedding: fakeVector("a memo deleted since") },
  ]);
  // A text table whose table of vectors holds none yet.
  db.createTable("fresh", { fresh_id: "utf8", body: "large_utf8" }, new IndexSpec().fts("body"));
  db.openTable("fresh").append([{ fresh_id: "f1", body: "written before anything was embedded" }]);
  db.createTable(
    "fresh_vectors",
    { fresh_id: "utf8", embedding: { vector: DIM } },
    new IndexSpec().vector("embedding", DIM, "cosine"),
  );
  // A text table with no vectors anywhere.
  db.createTable("plain", { plain_id: "utf8", body: "large_utf8" }, new IndexSpec().fts("body"));
  db.openTable("plain").append([{ plain_id: "p1", body: "nothing embeds this" }]);
  // A text table whose vectors are of a width the embedder does not produce.
  db.createTable("wide", { wide_id: "utf8", body: "large_utf8" }, new IndexSpec().fts("body"));
  db.openTable("wide").append([{ wide_id: "w1", body: "embedded by another model" }]);
  db.createTable(
    "wide_vectors",
    { wide_id: "utf8", embedding: { vector: OTHER_DIM } },
    new IndexSpec().vector("embedding", OTHER_DIM, "cosine"),
  );
  db.openTable("wide_vectors").append([
    { wide_id: "w1", embedding: fakeVector("embedded by another model", OTHER_DIM) },
  ]);
});

after(async () => {
  await new Promise((r) => stub.close(r));
  rmSync(dir, { recursive: true, force: true });
});

/** The built server over stdio on the folder, with `env`. */
async function serve(env = {}) {
  const client = new Client({ name: "local-companion", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: {
      ...process.env,
      INFINO_MCP_URI: dir,
      INFINO_API_KEY: "",
      INFINO_MCP_SCOPE: "",
      INFINO_MCP_READ_ONLY: "",
      INFINO_MCP_EMBED_PROVIDER: "openai",
      INFINO_MCP_EMBED_BASE_URL: baseUrl,
      INFINO_MCP_EMBED_MODEL: "stub",
      ...env,
    },
    stderr: "pipe",
  });
  await client.connect(transport);
  after(() => client.close());
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    return { ok: !result.isError, text, body: result.isError ? null : JSON.parse(text) };
  };
  return { tools, call };
}

/** Every file under `root` with its size, for a before and after. */
function files(root) {
  return readdirSync(root, { recursive: true })
    .map((name) => {
      const stat = statSync(join(root, name));
      return stat.isFile() ? `${name} ${stat.size}` : name;
    })
    .sort();
}

test("a table's vectors in a table beside it serve its searches by meaning", async () => {
  const { call } = await serve();
  // By meaning alone: the text table's rows, nearest first by distance.
  const near = await call("infino_semantic_search", { table: "memos", query: MEMOS[1].body, k: 3 });
  assert.ok(near.ok, near.text);
  assert.equal(near.body.table, "memos");
  assert.equal(near.body.vectors, "memos_vectors");
  assert.equal(
    near.body.score_kind,
    "distance over memos_vectors.embedding, paired with memos by memo_id: lower is closer, 0 is an identical vector",
  );
  assert.equal(near.body.results[0].body, MEMOS[1].body);
  assert.ok(Math.abs(near.body.results[0].score) < 1e-4);
  assert.deepEqual(Object.keys(near.body.results[0]), ["body", "_id", "score"]);
  // The row with no vector is not ranked, and a vector whose row is gone returns nothing.
  assert.deepEqual(near.body.results.map((r) => r.body).sort(), [MEMOS[0].body, MEMOS[1].body].sort());
  const projected = await call("infino_semantic_search", {
    table: "memos",
    query: MEMOS[0].body,
    k: 1,
    columns: ["memo_id", "topic"],
  });
  assert.deepEqual(projected.body.results, [
    { ...projected.body.results[0], memo_id: "m1", topic: "release" },
  ]);
  assert.deepEqual(Object.keys(projected.body.results[0]), ["memo_id", "topic", "_id", "score"]);
  const filtered = await call("infino_semantic_search", {
    table: "memos",
    query: "x",
    filter: { column: "body", query: "kettle" },
  });
  assert.match(
    filtered.text,
    /^semantic_search: 'filter' does not go with 'memos', whose vectors are kept in/,
  );

  // Fused: a row first in both rankings scores 2 / (RRF_K + 1).
  const fused = await call("infino_hybrid_search", { table: "memos", query: MEMOS[1].body, k: 3 });
  assert.ok(fused.ok, fused.text);
  assert.equal(
    fused.body.score_kind,
    "reciprocal-rank fusion of keyword ranks over body and semantic ranks over memos_vectors.embedding, " +
      "paired with memos by memo_id: higher is better",
  );
  assert.equal(fused.body.vectors, "memos_vectors");
  assert.equal(fused.body.results[0].body, MEMOS[1].body);
  assert.ok(Math.abs(fused.body.results[0].score - 2 / (RRF_K + 1)) < 1e-9);
  // A row with no vector yet is still reached by its words.
  const words = await call("infino_hybrid_search", { table: "memos", query: "kettle descaled", k: 3 });
  assert.equal(words.body.results[0].body, MEMOS[2].body);
  assert.ok(!words.body.results.some((r) => r.body === undefined), "every hit is a row of the text table");
  // A table of vectors that holds none yet leaves the keyword ranking, fused alone.
  const early = await call("infino_hybrid_search", { table: "fresh", query: "embedded", k: 3 });
  assert.deepEqual(
    early.body.results.map((r) => [r.body, r.score]),
    [["written before anything was embedded", 1 / (RRF_K + 1)]],
  );
  assert.deepEqual(
    (await call("infino_semantic_search", { table: "fresh", query: "embedded" })).body.results,
    [],
  );
  // Several at once, as any search.
  const several = await call("infino_hybrid_search", { table: "memos", queries: ["kettle", "Priya"], k: 1 });
  assert.deepEqual(
    several.body.results.map((r) => r.results[0].body),
    [MEMOS[2].body, MEMOS[1].body],
  );
});

test("with no vectors anywhere a hybrid search ranks by keyword alone and says so", async () => {
  const { call } = await serve();
  const ranked = await call("infino_keyword_search", { table: "plain", query: "embeds" });
  const hybrid = await call("infino_hybrid_search", { table: "plain", query: "embeds" });
  assert.ok(hybrid.ok, hybrid.text);
  const said = { ...hybrid.body };
  delete said.took_ms;
  assert.deepEqual(said, {
    table: "plain",
    column: "body",
    query: "embeds",
    score_kind: "bm25 relevance: higher is better",
    ranking: "keyword",
    note: "plain has no vector column, so this is ranked by keyword matching alone",
    results: ranked.body.results,
  });
  assert.equal(hybrid.body.results[0].body, "nothing embeds this");
  // The keyword half's own arguments still apply, and each query of a batch
  // is answered the same way.
  const strict = await call("infino_hybrid_search", { table: "plain", query: "embeds nowhere", mode: "and" });
  assert.deepEqual(strict.body.results, []);
  const several = await call("infino_hybrid_search", {
    table: "plain",
    queries: ["embeds", "nothing"],
    columns: ["plain_id"],
  });
  assert.deepEqual(
    several.body.results.map((r) => [r.query, r.ranking, r.note, r.results[0].plain_id]),
    ["embeds", "nothing"].map((query) => [
      query,
      "keyword",
      "plain has no vector column, so this is ranked by keyword matching alone",
      "p1",
    ]),
  );
  // A vector column the call names and the table lacks is still an error.
  const named = await call("infino_hybrid_search", {
    table: "plain",
    query: "embeds",
    vectorColumn: "embedding",
  });
  assert.ok(!named.ok);
  assert.match(named.text, /^hybrid_search failed: /);
  // A search by meaning has nothing to fall back to, and says where to go.
  const semantic = await call("infino_semantic_search", { table: "plain", query: "embeds" });
  assert.equal(
    semantic.text,
    "semantic_search: no vector column in 'plain', so there is nothing to rank its meaning by: pass " +
      "'vectorColumn', or search its words with infino_keyword_search or infino_hybrid_search.",
  );
});

test("vectors of a width the embedder does not produce are refused, naming the setting", async () => {
  const { call } = await serve();
  for (const tool of ["infino_hybrid_search", "infino_semantic_search"]) {
    const refused = await call(tool, { table: "wide", query: "another model" });
    assert.ok(!refused.ok);
    assert.match(
      refused.text,
      /failed: the embedder produces 16-dimensional vectors but 'embedding' in 'wide_vectors' is 32-dimensional; set INFINO_MCP_EMBED_MODEL/,
    );
  }
});

test("a read-only server searches by meaning and writes nothing", async () => {
  const before = files(dir);
  const { tools, call } = await serve({ INFINO_MCP_READ_ONLY: "1" });
  assert.ok(!tools.has("infino_add_documents"));
  assert.equal(
    (await call("infino_hybrid_search", { table: "memos", query: "kettle", k: 1 })).body.results[0].body,
    MEMOS[2].body,
  );
  assert.ok((await call("infino_semantic_search", { table: "memos", query: MEMOS[0].body })).ok);
  const write = await call("infino_sql", { query: "DELETE FROM memos_vectors" });
  assert.match(write.text, /^sql refused: this server is read-only/);
  assert.deepEqual(files(dir), before);
});

test("rankings fuse by reciprocal rank on the key, ties in the order met", () => {
  const words = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const meaning = [{ id: "c" }, { id: "a" }, { id: "d" }];
  const fused = fuseByRank([words, meaning], "id", 3);
  assert.deepEqual(
    fused.map((f) => f.id),
    ["a", "c", "b"],
  );
  assert.equal(fused[0].score, 1 / (RRF_K + 1) + 1 / (RRF_K + 2));
  assert.equal(fused[1].score, 1 / (RRF_K + 3) + 1 / (RRF_K + 1));
  // b and d tie on one second place each: the one met first comes first.
  assert.deepEqual(
    fuseByRank(
      [
        [{ id: "x" }, { id: "b" }],
        [{ id: "y" }, { id: "d" }],
      ],
      "id",
      4,
    ).map((f) => f.id),
    ["x", "y", "b", "d"],
  );
  assert.equal(FUSION_DEPTH, 3);
});

test("a table of vectors counts only for a table with none of its own, by its key and one indexed column", () => {
  const text = [
    { id: 1, name: "note_id", type: "utf8", nullable: false },
    { id: 2, name: "body", type: "large_utf8", nullable: false, index: { kind: "fts" } },
  ];
  const vector = { id: 2, name: "emb", type: "vector", dim: 8, nullable: false, index: { kind: "vector" } };
  const beside = (own, companion, tables = ["notes", "notes_vectors"]) =>
    new LocalTables({
      listTables: () => tables,
      schema: (table) => ({ fields: table === "notes" ? own : companion }),
    }).vectors("notes");
  const key = { id: 1, name: "note_id", type: "utf8", nullable: false };
  assert.deepEqual(beside(text, [key, vector]), { table: "notes_vectors", column: "emb", key: "note_id" });
  // No such table; a vector column of the table's own; another key; no index; two vector columns.
  assert.equal(beside(text, [key, vector], ["notes"]), null);
  assert.equal(beside([...text, { ...vector, id: 3 }], [key, vector]), null);
  assert.equal(beside(text, [{ ...key, name: "other_id" }, vector]), null);
  assert.equal(beside(text, [key, { ...vector, index: undefined }]), null);
  assert.equal(beside(text, [key, vector, { ...vector, id: 3, name: "emb2" }]), null);
});

test("a table's shape is read from the indexes its schema declares", () => {
  const fields = [
    { id: 1, name: "session_id", type: "utf8", nullable: false },
    { id: 2, name: "content", type: "large_utf8", nullable: false, index: { kind: "fts" } },
    { id: 3, name: "tool_result", type: "large_utf8", nullable: false, index: { kind: "fts" } },
    { id: 4, name: "raw", type: "large_utf8", nullable: false },
    { id: 5, name: "embedding", type: "vector", dim: 384, nullable: false, index: { kind: "vector" } },
  ];
  const asked = [];
  const local = new LocalTables({
    listTables: () => ["turns"],
    schema: (table) => (asked.push(table), { fields }),
  });
  const shape = local.shape("turns");
  // Long text no index covers is not taken for searchable.
  assert.deepEqual(shape.textColumns, ["content", "tool_result"]);
  assert.equal(shape.textColumnsInferred, false);
  assert.equal(shape.primaryText, "content");
  // The vector column is the one the schema indexes: this server's embedder embeds a query for it.
  assert.equal(shape.vectorColumn, "embedding");
  // Read afresh on every call, so a table changed since is read as it is.
  local.shape("turns");
  assert.deepEqual(asked, ["turns", "turns"]);
});
