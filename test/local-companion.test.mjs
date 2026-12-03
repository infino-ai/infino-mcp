// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Two things a local catalog's table can be, end to end over the built
// server and the engine's own binding on a folder: text in several full-text
// columns, which a find matches in each; and vectors kept in a table of
// their own beside it (`<table>_vectors`, paired by the table's key), which
// a search by meaning ranks while returning the text table's rows. Also what
// holds around them: no such table, a width the embedder cannot match, the
// `table` scope, read-only mode, and rows another connection writes while
// the server runs. The embedder is an in-process stub. Requires
// `npm run build` first (the pretest script handles that).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { connect, IndexSpec } from "@infino-ai/infino";
import {
  FUSION_DEPTH,
  LocalTables,
  RECHECK_WINDOW_MS,
  RRF_K,
  catalogConnection,
  catalogSignature,
  fuseByRank,
} from "../dist/local.js";
import { findRows } from "../dist/platform/rows.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(REPO, "dist", "index.js");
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
  // Rows of sessions with text in two full-text columns. The first `_id`
  // column, the table's key, repeats across a session's rows.
  db.createTable(
    "turns",
    { session_id: "utf8", role: "utf8", content: "large_utf8", tool_result: "large_utf8" },
    new IndexSpec().fts("content").fts("tool_result"),
  );
  db.openTable("turns").append([
    { session_id: "s1", role: "user", content: "the exporter crashed last night", tool_result: "" },
    {
      session_id: "s1",
      role: "tool",
      content: "",
      tool_result: "out of memory while flushing the invoice batch",
    },
    { session_id: "s1", role: "tool", content: "flushing again", tool_result: "flushing the retry queue" },
    { session_id: "s2", role: "user", content: "which invoice is late", tool_result: "batch seven" },
  ]);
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
      INFINO_MCP_TABLE: "",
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
  return { tools, call, instructions: client.getInstructions() };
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

test("a local find matches in every full-text column and counts rows", async () => {
  const { tools, call, instructions } = await serve({ INFINO_MCP_TABLE: "turns" });
  // Only the second column holds the phrase.
  const second = await call("infino_find", { query: "invoice batch" });
  assert.ok(second.ok, second.text);
  assert.equal(second.body.total, 1);
  assert.equal(second.body.column, "content");
  assert.deepEqual(second.body.columns, ["content", "tool_result"]);
  assert.equal(second.body.key, "session_id");
  assert.deepEqual(second.body.matches[0].matched_in, ["tool_result"]);
  assert.match(second.body.matches[0].tool_result, /flushing the invoice batch/);
  // A row holding the word in both columns is one match, and two rows of one
  // session are two.
  const both = await call("infino_find", { query: "flushing" });
  assert.equal(both.body.total, 2);
  assert.deepEqual(both.body.matches.map((m) => m.matched_in).sort(), [
    ["content", "tool_result"],
    ["tool_result"],
  ]);
  assert.ok(!("truncated" in both.body));
  const cut = await call("infino_find", { query: "flushing", limit: 1 });
  assert.equal(cut.body.total, 2);
  assert.equal(cut.body.matches.length, 1);
  assert.equal(cut.body.truncated, true);
  // Every word in one column: a word in each of two columns is no match.
  const split = await call("infino_find", { query: "invoice seven" });
  assert.equal(split.body.total, 0);
  assert.deepEqual(split.body.matches, []);
  const refused = await call("infino_find", { query: "..." });
  assert.match(refused.text, /^find failed: find needs at least one word or number/);
  // A table with one full-text column answers as it always did.
  const one = await call("infino_find", { table: "memos", query: "kettle" });
  assert.equal(one.body.column, "body");
  assert.ok(!("columns" in one.body) && !("matched_in" in one.body.matches[0]));

  assert.match(
    tools.get("infino_find").description,
    /^Every row of turns that holds every word of an exact string in one of its full-text columns \(content, tool_result\), like grep/,
  );
  assert.match(tools.get("infino_find").description, /`columns` names them all/);
  assert.match(
    instructions,
    /\n- infino_find - every row holding every word of an exact phrase in one of content, tool_result, where/,
  );
});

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
  const { tools, call } = await serve({ INFINO_MCP_TABLE: "plain" });
  const ranked = await call("infino_keyword_search", { table: "plain", query: "embeds" });
  const hybrid = await call("infino_hybrid_search", { query: "embeds" });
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
  const strict = await call("infino_hybrid_search", { query: "embeds nowhere", mode: "and" });
  assert.deepEqual(strict.body.results, []);
  const several = await call("infino_hybrid_search", {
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
  const named = await call("infino_hybrid_search", { query: "embeds", vectorColumn: "embedding" });
  assert.ok(!named.ok);
  assert.match(named.text, /^hybrid_search failed: /);
  // A search by meaning has nothing to fall back to, and says where to go.
  const semantic = await call("infino_semantic_search", { table: "plain", query: "embeds" });
  assert.equal(
    semantic.text,
    "semantic_search: no vector column in 'plain', so there is nothing to rank its meaning by: pass " +
      "'vectorColumn', or search its words with infino_keyword_search or infino_hybrid_search.",
  );
  assert.match(tools.get("infino_sql").description, /No vector column: rank by terms alone\./);
  assert.match(
    tools.get("infino_hybrid_search").description,
    /plain has no vector column, so there is no semantic half: it is ranked by exact keyword matching \(BM25\) over body alone, which the result says \(`ranking`, `note`\)/,
  );
  // The table of vectors is another table's, and is listed with the rest.
  assert.match(tools.get("infino_sql").description, /memos_vectors\(memo_id utf8, embedding vector<16>\)/);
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

test("a fixed table's descriptions say how it is searched by meaning", async () => {
  const { tools, call, instructions } = await serve({ INFINO_MCP_TABLE: "memos" });
  const search = tools.get("infino_hybrid_search").description;
  assert.match(
    search,
    /^Ranked search over the rows of memos, the table this server is set to: fusing exact keyword matching over body with semantic similarity over its vectors, kept beside it in memos_vectors and paired with it by memo_id/,
  );
  assert.match(search, /a row with no vector yet is still found by its words/);
  const sql = tools.get("infino_sql").description;
  assert.doesNotMatch(sql, /No vector column/);
  const statement =
    "SELECT t.memo_id, t.body, v.score FROM vector_search('memos_vectors','embedding', {{q}}, 20) v " +
    "JOIN memos t ON t.memo_id = v.memo_id ORDER BY v.score";
  assert.ok(sql.includes(statement), sql);
  assert.match(sql, /hybrid_search runs within one table/);
  // Its vectors are its own, not a table beside it.
  assert.doesNotMatch(sql.slice(sql.indexOf("Also in this database")), /memos_vectors/);
  assert.match(
    instructions,
    /^Infino is serving the memos table, one row per record, and the 6 other tables of its database/,
  );
  assert.match(
    instructions,
    /\n- infino_hybrid_search - which rows are about X: exact terms over body and meaning over its vectors \(memos_vectors\) in one ranked pass\./,
  );
  assert.doesNotMatch(instructions, /infino_keyword_search/);

  // The statement the description gives runs, and the default table is the fixed one.
  const ran = await call("infino_sql", { query: statement, embed: { q: MEMOS[0].body } });
  assert.ok(ran.ok, ran.text);
  assert.equal(ran.body.rows[0].memo_id, "m1");
  assert.equal(ran.body.rows.length, 2);
  const byDefault = await call("infino_hybrid_search", { query: MEMOS[0].body, k: 1 });
  assert.equal(byDefault.body.results[0].body, MEMOS[0].body);
});

test("the table scope reaches the table of vectors only as the fixed table's own", async () => {
  const { tools, call } = await serve({ INFINO_MCP_TABLE: "memos", INFINO_MCP_SCOPE: "table" });
  const found = await call("infino_hybrid_search", { query: MEMOS[1].body, k: 1 });
  assert.equal(found.body.results[0].body, MEMOS[1].body);
  const near = await call("infino_semantic_search", { table: "memos", query: MEMOS[1].body, k: 1 });
  assert.equal(near.body.results[0].body, MEMOS[1].body);
  // A tool may not name it as a table; a statement may, for the fixed table's own alone.
  const named = await call("infino_semantic_search", { table: "memos_vectors", query: "x" });
  assert.match(named.text, /refused: this server is held to the memos table/);
  assert.match(
    tools.get("infino_sql").description,
    /held to the memos table: a statement that names another table of its database is refused\. memos_vectors holds its vectors and is its own: a statement may name it\./,
  );
  const own = await call("infino_sql", {
    query:
      "SELECT t.memo_id FROM vector_search('memos_vectors','embedding', {{q}}, 5) v " +
      "JOIN memos t ON t.memo_id = v.memo_id ORDER BY v.score",
    embed: { q: MEMOS[1].body },
  });
  assert.ok(own.ok, own.text);
  assert.equal(own.body.rows[0].memo_id, "m2");
  for (const other of ["wide_vectors", "turns"]) {
    const refused = await call("infino_sql", { query: `SELECT COUNT(*) AS n FROM ${other}` });
    assert.match(refused.text, /^sql refused: this server is held to the memos table/, other);
  }
});

test("a read-only server searches by meaning and writes nothing", async () => {
  const before = files(dir);
  const { tools, call } = await serve({ INFINO_MCP_TABLE: "memos", INFINO_MCP_READ_ONLY: "1" });
  assert.ok(!tools.has("infino_add_documents"));
  assert.equal(
    (await call("infino_hybrid_search", { query: "kettle", k: 1 })).body.results[0].body,
    MEMOS[2].body,
  );
  assert.ok((await call("infino_semantic_search", { table: "memos", query: MEMOS[0].body })).ok);
  assert.ok((await call("infino_find", { table: "turns", query: "invoice batch" })).ok);
  const write = await call("infino_sql", { query: "DELETE FROM memos_vectors" });
  assert.match(write.text, /^sql refused: this server is read-only/);
  assert.deepEqual(files(dir), before);
});

test("rows another connection adds while the server runs are found", async () => {
  const { call } = await serve({ INFINO_MCP_TABLE: "memos" });
  const added = "The quokka cache needs a warm restart.";
  assert.equal((await call("infino_find", { query: "quokka" })).body.total, 0);
  assert.equal((await call("infino_hybrid_search", { query: added, k: 1 })).ok, true);
  const db = connect(dir);
  db.openTable("memos").append([{ memo_id: "m9", topic: "cache", body: added }]);
  const words = await call("infino_hybrid_search", { query: "quokka", k: 1 });
  assert.equal(words.body.results[0].body, added);
  db.openTable("memos_vectors").append([{ memo_id: "m9", embedding: fakeVector(added) }]);
  db.openTable("turns").append([
    { session_id: "s3", role: "tool", content: "", tool_result: "quokka cache restarted" },
  ]);

  assert.equal((await call("infino_find", { query: "quokka" })).body.total, 1);
  const turns = await call("infino_find", { table: "turns", query: "quokka" });
  assert.deepEqual(turns.body.matches[0].matched_in, ["tool_result"]);
  const near = await call("infino_semantic_search", { table: "memos", query: added, k: 1 });
  assert.equal(near.body.results[0].body, added);
  const fused = await call("infino_hybrid_search", { query: added, k: 1 });
  assert.equal(fused.body.results[0].body, added);
  assert.ok(Math.abs(fused.body.results[0].score - 2 / (RRF_K + 1)) < 1e-9);
  const counted = await call("infino_sql", { query: "SELECT COUNT(*) AS n FROM memos" });
  assert.equal(Number(counted.body.rows[0].n), MEMOS.length + 1);
  const ranked = await call("infino_keyword_search", { table: "memos", query: "quokka" });
  assert.equal(ranked.body.results.length, 1);

  // A row another connection deletes is gone from the next call, and a table it makes is there.
  db.openTable("memos").delete("memo_id = 'm9'");
  assert.equal((await call("infino_find", { query: "quokka" })).body.total, 0);
  const fewer = await call("infino_sql", { query: "SELECT COUNT(*) AS n FROM memos" });
  assert.equal(Number(fewer.body.rows[0].n), MEMOS.length);
  assert.ok(!(await call("infino_list_tables", {})).body.tables.includes("late"));
  db.createTable("late", { late_id: "utf8", body: "large_utf8" }, new IndexSpec().fts("body"));
  db.openTable("late").append([{ late_id: "l1", body: "made while the server ran" }]);
  assert.ok((await call("infino_list_tables", {})).body.tables.includes("late"));
  const late = await call("infino_find", { table: "late", query: "server ran" });
  assert.equal(late.body.total, 1);
});

test("a row a separate process commits is read by the next call", async () => {
  const { call } = await serve({ INFINO_MCP_TABLE: "memos" });
  assert.equal((await call("infino_find", { query: "numbat" })).body.total, 0);
  const script =
    'const { connect } = require("@infino-ai/infino");' +
    'connect(process.argv[1]).openTable("memos").append([' +
    '{ memo_id: "m10", topic: "burrow", body: "The numbat burrow is mapped." }]);';
  const wrote = spawnSync(process.execPath, ["-e", script, dir], { cwd: REPO, encoding: "utf8" });
  assert.equal(wrote.status, 0, wrote.stderr);
  const found = await call("infino_find", { query: "numbat" });
  assert.equal(found.body.total, 1);
  assert.equal(found.body.matches[0].memo_id, "m10");
});

test("reads with no write between them share one connection, and a commit opens one more", async () => {
  let opens = 0;
  const current = catalogConnection(
    () => (opens++, connect(dir)),
    () => catalogSignature(dir),
  );
  const local = new LocalTables(current(), current);
  const turns = local.shape("turns");
  // A find over a local catalog: the one statement, run through `local`.
  const find = (query) => findRows(local, turns, query);
  for (let i = 0; i < 200; i++) {
    assert.equal((await find("wombat")).total, 0);
    local.shape("memos");
    local.vectors("memos");
    await local.querySql("SELECT COUNT(*) AS n FROM memos");
  }
  assert.equal(opens, 1);
  connect(dir)
    .openTable("turns")
    .append([{ session_id: "s4", role: "tool", content: "", tool_result: "wombat seen" }]);
  assert.equal((await find("wombat")).total, 1);
  assert.equal(opens, 2);
  for (let i = 0; i < 50; i++) assert.equal((await find("wombat")).total, 1);
  assert.equal(opens, 2);
});

test("a catalog's signature changes with every commit and with nothing else", () => {
  const root = mkdtempSync(join(tmpdir(), "infino-mcp-signature-"));
  after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(catalogSignature(root), null, "a folder with no catalog in it");
  assert.equal(catalogSignature("s3://bucket/prefix"), null, "not a folder");
  const db = connect(root);
  db.createTable("s", { s_id: "utf8", body: "large_utf8" }, new IndexSpec().fts("body"));
  let last = catalogSignature(root);
  assert.equal(typeof last, "string");
  const changed = (what) => {
    const now = catalogSignature(root);
    assert.notEqual(now, last, what);
    last = now;
  };
  connect(root)
    .openTable("s")
    .append([
      { s_id: "1", body: "one" },
      { s_id: "2", body: "two" },
    ]);
  changed("an append");
  connect(root)
    .openTable("s")
    .append([{ s_id: "3", body: "three" }]);
  changed("a second append");
  connect(root).querySql("SELECT COUNT(*) AS n FROM s");
  connect(root).openTable("s").bm25Search("body", "one", 3);
  connect(root).listTables();
  assert.equal(catalogSignature(root), last, "reads leave it as it was");
  connect(root).openTable("s").delete("s_id = '2'");
  changed("a delete");
  connect(root).openTable("s").optimize();
  changed("an optimize");
  connect(root).createTable("made", { made_id: "utf8" }, new IndexSpec());
  changed("a table made");
  connect(root).dropTable("made");
  changed("a table dropped");
});

test("where no signature can be read a connection is held for the window, then replaced", () => {
  let opens = 0;
  let clock = 0;
  const current = catalogConnection(
    () => ++opens,
    () => null,
    RECHECK_WINDOW_MS,
    () => clock,
  );
  assert.equal(current(), 1);
  clock = RECHECK_WINDOW_MS - 1;
  assert.equal(current(), 1);
  clock = RECHECK_WINDOW_MS;
  assert.equal(current(), 2);
  clock = 2 * RECHECK_WINDOW_MS - 1;
  assert.equal(current(), 2);
  assert.equal(opens, 2);
  assert.equal(RECHECK_WINDOW_MS, 2000);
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
