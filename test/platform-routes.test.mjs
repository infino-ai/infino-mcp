// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The Infino Cloud REST client's routes beyond the ones the tools use today,
// against a scripted stand-in fetch: table writes, the searches (and their
// rerank fallback), several tables' cards at once, validate and cite, the
// graph reads, pages, memory, hydrate jobs and uploads. Request shapes as the
// service spells them, and what an answer with no body means on each. No
// network is ever touched. Requires `npm run build` first (the pretest script
// handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { PlatformDb, PlatformError, uploadBytes } from "../dist/platform/client.js";

// --- the stand-in fetch -------------------------------------------------------

/** A fetch that records every request and answers from a script, in order. */
function fakeFetch(script) {
  const calls = [];
  const impl = async (input, init) => {
    const headers = {};
    for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = v;
    calls.push({ url: String(input), method: init?.method ?? "GET", headers, body: init?.body, init });
    const next = script.shift();
    if (!next) throw new Error(`fake fetch: no scripted response for call ${calls.length}`);
    return new Response(next.body ?? "", { status: next.status, headers: next.headers ?? {} });
  };
  return { fetch: impl, calls };
}

const KEY = "inf_test_key_do_not_log";
const TARGET = { baseUrl: "https://api.example.test", database: "logs", apiKey: KEY };

function client(script, extra = {}) {
  const fake = fakeFetch(script);
  return {
    db: new PlatformDb(TARGET, { fetch: fake.fetch, ...extra }),
    calls: fake.calls,
    fetch: fake.fetch,
  };
}

const json = (body, headers = {}) => ({
  status: 200,
  body: JSON.stringify(body),
  headers: { "content-type": "application/json", ...headers },
});

const error = (status, message) => ({
  status,
  body: JSON.stringify({ message }),
  headers: { "content-type": "application/json" },
});

/** A success with no body. */
const empty = () => ({ status: 200, body: "", headers: { "content-type": "application/json" } });

const bodyJson = (call) => JSON.parse(call.body);

/** A stream of `bytes`, as a file's would be. */
const streamOf = (bytes) =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

// --- table writes -------------------------------------------------------------

test("createTable posts the service's schema descriptors and indexes", async () => {
  const { db, calls } = client([json({})]);
  const columns = [
    { name: "path", type: "large_utf8", nullable: false },
    { name: "start_line", type: "int32" },
    { name: "embedding", type: { type: "vector", dim: 4 } },
    { name: "auto", type: { type: "embedding", source: ["content"] } },
  ];
  await db.createTable("events", columns, {
    fts: [{ column: "content", analyzer: "ascii_lower" }, { column: "path" }],
    vector: [{ column: "embedding", metric: "cosine" }],
  });
  assert.equal(calls[0].url, "https://api.example.test/v1/create_table/logs");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(bodyJson(calls[0]), {
    table_name: "events",
    schema: [
      { name: "path", type: "large_utf8", nullable: false },
      { name: "start_line", type: "int32" },
      { name: "embedding", type: "vector", dim: 4 },
      { name: "auto", type: "embedding", source: ["content"] },
    ],
    indexes: {
      fts: [{ column: "content", analyzer: "ascii_lower" }, { column: "path" }],
      vector: [{ column: "embedding", metric: "cosine" }],
    },
  });
});

test("createTable leaves the vector index list out when there is none", async () => {
  const { db, calls } = client([json({})]);
  await db.createTable("t", [{ name: "content", type: "large_utf8" }], { fts: [{ column: "content" }] });
  assert.deepEqual(bodyJson(calls[0]).indexes, { fts: [{ column: "content" }] });
});

test("dropTable posts {table_name, purge}", async () => {
  const { db, calls } = client([json({}), json({})]);
  await db.dropTable("events");
  await db.dropTable("events", false);
  assert.equal(calls[0].url, "https://api.example.test/v1/drop_table/logs");
  assert.deepEqual(bodyJson(calls[0]), { table_name: "events", purge: true });
  assert.deepEqual(bodyJson(calls[1]), { table_name: "events", purge: false });
});

test("appendIpc posts the bytes untouched as an Arrow stream with ?table=", async () => {
  const { db, calls } = client([json({}, { "x-infino-write-tokens": "1.250" })]);
  const ipc = new Uint8Array([65, 82, 82, 79, 87, 49]);
  await db.appendIpc("events", ipc);
  const call = calls[0];
  assert.equal(call.url, "https://api.example.test/v1/append/logs?table=events");
  assert.equal(call.headers["content-type"], "application/vnd.apache.arrow.stream");
  assert.equal(call.body, ipc);
  const last = db.lastCall();
  assert.deepEqual(
    { op: last.op, status: last.status, retries: last.retries, writeTokens: last.writeTokens },
    { op: "append", status: 200, retries: 0, writeTokens: 1.25 },
  );
});

test("appendRows posts the JSON {data} envelope", async () => {
  const { db, calls } = client([json({})]);
  await db.appendRows("events", [{ path: "a.ts", start_line: 1 }]);
  assert.equal(calls[0].url, "https://api.example.test/v1/append/logs?table=events");
  assert.equal(calls[0].headers["content-type"], "application/json");
  assert.deepEqual(bodyJson(calls[0]), { data: [{ path: "a.ts", start_line: 1 }] });
});

test("a write that answers with no body has still been made", async () => {
  const { db, calls } = client([empty(), empty(), empty(), empty(), empty(), empty()]);
  await db.createTable("t", [{ name: "content", type: "large_utf8" }], { fts: [] });
  await db.dropTable("t");
  await db.appendRows("t", [{ content: "x" }]);
  await db.appendIpc("t", new Uint8Array([1]));
  await db.remember([{ kind: "note", content: "x" }]);
  // A delete returns counts; with no body there are none to give, and the
  // rows are gone all the same.
  assert.deepEqual(await db.deleteWhere("t", "id = 1"), {});
  assert.equal(calls.length, 6);
});

test("deleteWhere rides the query string with no body and returns the mutation counts", async () => {
  const stats = { matched: 2, n_tombstoned: 2, n_not_found: 0 };
  const { db, calls } = client([json(stats)]);
  assert.deepEqual(await db.deleteWhere("events", "path IN ('a b.ts','c.ts')"), stats);
  const url = new URL(calls[0].url);
  assert.equal(calls[0].method, "POST");
  assert.equal(url.pathname, "/v1/delete/logs");
  assert.equal(url.searchParams.get("table"), "events");
  assert.equal(url.searchParams.get("predicate"), "path IN ('a b.ts','c.ts')");
  assert.equal(calls[0].body, undefined);
});

// --- validate and cite --------------------------------------------------------

test("validate posts the statement, rows and question, and decodes the verdict", async () => {
  const verdict = {
    valid: false,
    reason: "The result does not contain what the question asks for: its rows mention none of write_pointer.",
    check: "anchors",
    anchors: ["write_pointer"],
    rows: 1,
  };
  const { db, calls } = client([json(verdict), json(verdict)]);
  const request = {
    table: "events",
    column: "content",
    statement: "SELECT path FROM events",
    rows: [{ path: "README.md" }],
    question: "Where is `write_pointer` called?",
  };
  assert.deepEqual(await db.validate(request), verdict);
  assert.equal(calls[0].url, "https://api.example.test/v1/validate/logs");
  assert.equal(calls[0].method, "POST");
  // The table and column travel under the service's names for them.
  assert.deepEqual(bodyJson(calls[0]), {
    table_name: "events",
    field_name: "content",
    statement: "SELECT path FROM events",
    rows: [{ path: "README.md" }],
    question: "Where is `write_pointer` called?",
  });
  // Without a question only the statement and rows travel: the service
  // reads an absent question as "nothing to anchor on", and an explicit
  // null would be refused as a type error.
  await db.validate({
    table: "events",
    column: "content",
    statement: "SELECT COUNT(*) AS n FROM events",
    rows: [{ n: 0 }],
  });
  assert.deepEqual(bodyJson(calls[1]), {
    table_name: "events",
    field_name: "content",
    statement: "SELECT COUNT(*) AS n FROM events",
    rows: [{ n: 0 }],
  });
});

test("validate sends a bigint cell with every digit", async () => {
  const { db, calls } = client([json({ valid: true })]);
  await db.validate({ table: "t", column: "c", statement: "SELECT 1", rows: [{ n: 2n ** 64n }] });
  assert.ok(calls[0].body.includes('"n":18446744073709551616'));
});

test("cite posts the answer under the service's names, with the question only when given", async () => {
  const verdict = { answer: "It is set in a.ts:3.", citations: 1, held: 1, repaired: [] };
  const { db, calls } = client([json(verdict), json(verdict)]);
  assert.deepEqual(
    await db.cite({ table: "events", column: "content", answer: "It is set in a.ts:3.", question: "q" }),
    verdict,
  );
  assert.equal(calls[0].url, "https://api.example.test/v1/cite/logs");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(bodyJson(calls[0]), {
    table_name: "events",
    field_name: "content",
    answer: "It is set in a.ts:3.",
    question: "q",
  });
  await db.cite({ table: "events", column: "content", answer: "a" });
  assert.deepEqual(bodyJson(calls[1]), { table_name: "events", field_name: "content", answer: "a" });
});

// --- the graph ----------------------------------------------------------------

test("graphExpand sends what was searched beside the rows, and nothing for it when nothing was", async () => {
  const { db, calls } = client([json({ connected: [], seeds: 0 }), json({ connected: [], seeds: 0 })]);
  await db.graphExpand("docs", [{ _id: "1" }], { query: "change of control", statement: "SELECT 1" });
  assert.equal(new URL(calls[0].url).pathname, "/v1/graph_expand/logs");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(bodyJson(calls[0]), {
    table_name: "docs",
    rows: [{ _id: "1" }],
    query: "change of control",
    statement: "SELECT 1",
  });
  await db.graphExpand("docs", [{ _id: "1" }]);
  assert.deepEqual(bodyJson(calls[1]), { table_name: "docs", rows: [{ _id: "1" }] });
});

test("graphFacts posts the statement and returns the facts' rows", async () => {
  const answer = { rows: [{ subject: "Acme Corp", relation: "must repay", object: "$50,000" }] };
  const { db, calls } = client([json(answer)]);
  const sql = "SELECT subject, relation, object FROM facts WHERE subject_node = 'acme'";
  assert.deepEqual(await db.graphFacts(sql), answer);
  assert.equal(calls[0].method, "POST");
  assert.equal(new URL(calls[0].url).pathname, "/v1/graph_facts/logs");
  assert.deepEqual(bodyJson(calls[0]), { sql });
});

test("a graph read that answers with no body reached nothing", async () => {
  const { db } = client([empty(), empty()]);
  assert.deepEqual(await db.graphExpand("docs", [{ _id: "1" }]), {});
  assert.deepEqual(await db.graphFacts("SELECT 1"), {});
});

// --- pages --------------------------------------------------------------------

test("page posts the row's table, document and page and returns the service's image", async () => {
  const answer = { media_type: "image/jpeg", data: "/9j/2Q==", width: 1350, height: 1803 };
  const { db, calls } = client([json(answer)]);
  assert.deepEqual(await db.page("reports", "annual-1991", 17), answer);
  assert.equal(calls[0].method, "POST");
  assert.equal(new URL(calls[0].url).pathname, "/v1/page/logs");
  assert.deepEqual(bodyJson(calls[0]), { table: "reports", document: "annual-1991", page: 17 });
});

test("the service's refusal of a drawn page is an error", async () => {
  const { db } = client([{ status: 422, body: "page: a.pdf: page 2 holds no scanned image" }]);
  await assert.rejects(db.page("reports", "a", 2), /holds no scanned image/);
});

test("webFetch posts the page's address and offset and returns the service's text", async () => {
  const answer = {
    url: "https://data.example.test/series/PRICES",
    content_type: "text/plain",
    text: "1960-01-01 31.7",
    offset: 0,
    total_chars: 15,
    next_offset: null,
  };
  const { db, calls } = client([json(answer)]);
  assert.deepEqual(await db.webFetch("https://data.example.test/series/PRICES", 0), answer);
  assert.equal(calls[0].method, "POST");
  assert.equal(new URL(calls[0].url).pathname, "/v1/fetch/logs");
  assert.deepEqual(bodyJson(calls[0]), { url: "https://data.example.test/series/PRICES", offset: 0 });
});

test("the service's refusal of an address that is not public is an error", async () => {
  const { db } = client([{ status: 403, body: "fetch: 169.254.169.254 is not on the public internet" }]);
  await assert.rejects(db.webFetch("http://169.254.169.254/", 0), /not on the public internet/);
});

// --- several tables' cards ----------------------------------------------------

const RENDERED = { cards: '{"logs":{}}', shown: ["logs"], listed: ["issues"] };

test("tableCards asks for the tables' cards in one call, with the tier and question when given", async () => {
  const full = {
    ...RENDERED,
    vocabulary: "status: open, closed",
    missing: ["gone"],
    tier: "lean",
    ranked: true,
    graded: true,
    note: "logs first",
  };
  const { db, calls } = client([json(full), json(RENDERED)]);
  assert.deepEqual(await db.tableCards(["logs", "issues", "gone"], "lean", "which errors?"), full);
  const url = new URL(calls[0].url);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].body, undefined);
  assert.equal(url.pathname, "/v1/table_card/logs");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    tables: "logs,issues,gone",
    tier: "lean",
    question: "which errors?",
  });
  // What the service left out reads as none of it.
  assert.deepEqual(await db.tableCards(["logs", "issues"]), {
    ...RENDERED,
    vocabulary: "",
    missing: [],
    tier: "",
    ranked: false,
    graded: false,
  });
  assert.deepEqual(Object.fromEntries(new URL(calls[1].url).searchParams), { tables: "logs,issues" });
});

test("tableCards asks for the overview only when there is no question", async () => {
  const { db, calls } = client([json(RENDERED), json(RENDERED)]);
  await db.tableCards(["logs"], undefined, undefined, true);
  await db.tableCards(["logs"], undefined, "q", true);
  const [overview, asked] = calls.map((c) => Object.fromEntries(new URL(c.url).searchParams));
  assert.deepEqual(overview, { tables: "logs", overview: "true" });
  assert.deepEqual(asked, { tables: "logs", question: "q" });
});

test("an answer that is not the rendered cards is an error", async () => {
  const { db } = client([json({ card: { table: "logs" } })]);
  await assert.rejects(db.tableCards(["logs"]), (err) => {
    assert.ok(err instanceof PlatformError);
    assert.equal(err.message, "table_card: the service did not render the cards (no `cards` in its answer)");
    return true;
  });
});

// --- searches -----------------------------------------------------------------

test("hybridSearch posts the query as both legs and returns the rows", async () => {
  const { db, calls } = client([json([{ _id: 1, path: "a" }])]);
  assert.deepEqual(await db.hybridSearch("t", "body", "emb", "disk full", 5, ["path"]), [
    { _id: 1, path: "a" },
  ]);
  assert.equal(calls[0].url, "https://api.example.test/v1/hybrid_search/logs");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers.accept, "application/json");
  assert.deepEqual(bodyJson(calls[0]), {
    table_name: "t",
    text_field: "body",
    text_query: "disk full",
    mode: "Or",
    vector_field: "emb",
    vector_text: "disk full",
    k: 5,
    projection: ["path"],
  });
});

test("bm25Search posts the keyword leg alone and returns the rows", async () => {
  const { db, calls } = client([json([{ _id: 1 }])]);
  assert.deepEqual(await db.bm25Search("t", "body", "disk full", 5, ["path"]), [{ _id: 1 }]);
  assert.equal(calls[0].url, "https://api.example.test/v1/bm25_search/logs");
  assert.deepEqual(bodyJson(calls[0]), {
    table_name: "t",
    field_name: "body",
    query: "disk full",
    k: 5,
    mode: "Or",
    projection: ["path"],
  });
});

test("vectorSearchText posts the text for the service to embed, with no projection", async () => {
  const { db, calls } = client([json([{ _id: 1, score: 0.9 }])]);
  assert.deepEqual(await db.vectorSearchText("t", "emb", "disk full", 3), [{ _id: 1, score: 0.9 }]);
  assert.equal(calls[0].url, "https://api.example.test/v1/vector_search/logs");
  assert.deepEqual(bodyJson(calls[0]), { table_name: "t", field_name: "emb", query_text: "disk full", k: 3 });
});

test("a search that asks for a rerank sends it and reads the rows out of the envelope", async () => {
  const { db, calls } = client([
    json({ rows: [{ id: 2 }, { id: 1 }], rerank: { model: "grader" } }),
    json({ rows: [{ id: 3 }], rerank: { model: "grader" } }),
  ]);
  assert.deepEqual(await db.hybridSearch("t", "body", "emb", "x", 5, [], { question: "q", k: 5 }), [
    { id: 2 },
    { id: 1 },
  ]);
  assert.deepEqual(bodyJson(calls[0]).rerank, { question: "q", k: 5 });
  assert.deepEqual(await db.bm25Search("t", "body", "x", 5, [], { question: "q" }), [{ id: 3 }]);
  assert.deepEqual(bodyJson(calls[1]).rerank, { question: "q" });
});

test("a search falls back to no rerank on a deployment that runs no grader (501)", async () => {
  const refused = error(501, "rerank is not available on this deployment; send the query without `rerank`");
  const { db, calls } = client([refused, json([{ id: 1 }])]);
  const rows = await db.hybridSearch("t", "body", "emb", "x", 5, [], { question: "q", k: 5 });
  assert.deepEqual(rows, [{ id: 1 }]);
  assert.equal(calls.length, 2);
  assert.deepEqual(bodyJson(calls[0]).rerank, { question: "q", k: 5 });
  assert.equal(bodyJson(calls[1]).rerank, undefined);
  assert.equal(db.reranksOnRead, false);
});

test("a rerank refused on one read is not asked for by a later search", async () => {
  const refused = error(400, "unknown field `rerank`, expected one of `query`, `validate`");
  const { db, calls } = client([refused, json([{ id: 1 }]), json([{ id: 3 }]), json([{ id: 4 }])]);
  const first = await db.querySqlChecked("SELECT id FROM t", { rerank: { question: "q" } });
  assert.deepEqual(first.rows, [{ id: 1 }]);
  // Remembered: the next reads do not ask again.
  await db.bm25Search("t", "body", "x", 5, [], { question: "q", k: 5 });
  await db.hybridSearch("t", "body", "emb", "x", 5, [], { question: "q", k: 5 });
  assert.equal(calls.length, 4);
  assert.equal(bodyJson(calls[2]).rerank, undefined);
  assert.equal(bodyJson(calls[3]).rerank, undefined);
});

test("a search whose rerank k is over the pool is retried without k, and later searches keep reranking", async () => {
  const overPool = error(400, "rerank: 500 rows asked for, and this deployment grades at most 200");
  const { db, calls } = client([overPool, json([{ id: 2 }, { id: 1 }]), json([{ id: 3 }])]);
  const first = await db.bm25Search("t", "body", "x", 500, [], { question: "q", k: 500 });
  assert.deepEqual(first, [{ id: 2 }, { id: 1 }]);
  assert.deepEqual(bodyJson(calls[1]).rerank, { question: "q" });
  // Not remembered as "no rerank": the next read still asks.
  assert.equal(db.reranksOnRead, true);
  await db.bm25Search("t", "body", "x", 5, [], { question: "q", k: 5 });
  assert.deepEqual(bodyJson(calls[2]).rerank, { question: "q", k: 5 });
});

test("any other refusal of a reranked search stands", async () => {
  const { db, calls } = client([error(400, "no such table: t")]);
  await assert.rejects(db.bm25Search("t", "body", "x", 5, [], { question: "q" }), /no such table/);
  assert.equal(calls.length, 1);
});

// --- memory -------------------------------------------------------------------

test("remember posts the rows in the {data} envelope", async () => {
  const { db, calls } = client([json({})]);
  await db.remember([{ kind: "note", content: "the deploy runs at noon" }]);
  assert.equal(calls[0].url, "https://api.example.test/v1/remember/logs");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(bodyJson(calls[0]), { data: [{ kind: "note", content: "the deploy runs at noon" }] });
});

test("recall posts the query and k, and the kinds only when some are named", async () => {
  const rows = [{ kind: "note", content: "the deploy runs at noon", score: 0.8 }];
  const { db, calls } = client([json(rows), json(rows), json(rows)]);
  assert.deepEqual(await db.recall("when is the deploy", 3, ["note", "answer"]), rows);
  assert.equal(calls[0].url, "https://api.example.test/v1/recall/logs");
  assert.deepEqual(bodyJson(calls[0]), { query: "when is the deploy", k: 3, kinds: ["note", "answer"] });
  await db.recall("when is the deploy", 3);
  await db.recall("when is the deploy", 3, []);
  assert.deepEqual(bodyJson(calls[1]), { query: "when is the deploy", k: 3 });
  assert.deepEqual(bodyJson(calls[2]), { query: "when is the deploy", k: 3 });
});

// --- hydrate ------------------------------------------------------------------

test("hydrateSubmit posts the request as it was given and returns the job", async () => {
  const job = { table: "events", state: "queued" };
  const request = { table: "events", source: "s3://bucket/events/", format: "parquet", fts: ["message"] };
  const { db, calls } = client([{ ...json(job), status: 202 }]);
  assert.deepEqual(await db.hydrateSubmit(request), job);
  assert.equal(calls[0].url, "https://api.example.test/v1/hydrate/logs");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(bodyJson(calls[0]), request);
});

test("hydrateJob reads the table's job with a GET", async () => {
  const job = { table: "events", state: "running", progress: { rows: 10 } };
  const { db, calls } = client([json(job)]);
  assert.deepEqual(await db.hydrateJob("events"), job);
  assert.equal(calls[0].url, "https://api.example.test/v1/hydrate/logs?table=events");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].body, undefined);
});

test("a table no hydrate job loaded is the service's 404", async () => {
  const { db } = client([error(404, "no hydrate job for table events")]);
  await assert.rejects(db.hydrateJob("events"), (err) => {
    assert.ok(err instanceof PlatformError);
    assert.equal(err.status, 404);
    assert.equal(err.message, "hydrate: the service answered 404: no hydrate job for table events");
    return true;
  });
});

test("hydrateCancel sends a DELETE, and returns the cancelling job or null for a cleared one", async () => {
  const job = { table: "events", state: "cancelling" };
  const { db, calls } = client([{ ...json(job), status: 202 }, empty()]);
  assert.deepEqual(await db.hydrateCancel("events"), job);
  assert.equal(await db.hydrateCancel("events"), null);
  for (const call of calls) {
    assert.equal(call.url, "https://api.example.test/v1/hydrate/logs?table=events");
    assert.equal(call.method, "DELETE");
    assert.equal(call.body, undefined);
  }
});

// --- uploads ------------------------------------------------------------------

test("openUploads posts the origin and files under the database's hydrate route", async () => {
  const answer = {
    upload: "u1",
    prefix: "uploads/u1/",
    files: [{ name: "a.csv", url: "https://storage.example.test/session/1" }],
  };
  const files = [{ name: "a.csv", size: 6 }];
  const { db, calls } = client([json(answer), json(answer)]);
  assert.deepEqual(await db.openUploads("https://app.example.test", files), answer);
  assert.equal(calls[0].url, "https://api.example.test/v1/hydrate/logs/uploads");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(bodyJson(calls[0]), { origin: "https://app.example.test", files });
  // An upload already open is named, to add files to it.
  await db.openUploads("https://app.example.test", files, "u1");
  assert.deepEqual(bodyJson(calls[1]), { origin: "https://app.example.test", files, upload: "u1" });
});

test("upload PUTs the stream to the session URL with its length and no key", async () => {
  const { db, calls } = client([{ status: 200 }, { status: 200 }]);
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const body = streamOf(bytes);
  await db.upload("https://storage.example.test/session/1", body, bytes.length);
  const call = calls[0];
  assert.equal(call.url, "https://storage.example.test/session/1");
  assert.equal(call.method, "PUT");
  assert.deepEqual(call.headers, { "content-length": "6" });
  assert.ok(!("authorization" in call.headers));
  assert.equal(call.body, body);
  assert.equal(call.init.duplex, "half");
  assert.ok(call.init.signal instanceof AbortSignal);
  // The upload is not one of the service's calls: no telemetry for it.
  assert.equal(db.lastCall(), null);
  // The function the method wraps, with the client's own fetch.
  await uploadBytes("https://storage.example.test/session/2", streamOf(bytes), bytes.length, db.fetchFn());
  assert.deepEqual(calls[1].headers, { "content-length": "6" });
});

test("a refused upload fails with the storage's own words, and a failed one with the cause", async () => {
  const { db } = client([{ status: 403, body: "session expired" }]);
  await assert.rejects(db.upload("https://storage.example.test/session/1", streamOf(new Uint8Array(1)), 1), {
    name: "PlatformError",
    status: 403,
    message: "upload: the service answered 403: session expired",
  });
  const cause = new Error("socket hang up");
  await assert.rejects(
    uploadBytes("https://storage.example.test/session/1", streamOf(new Uint8Array(1)), 1, async () => {
      throw cause;
    }),
    (err) => {
      assert.ok(err instanceof PlatformError);
      assert.equal(err.status, 0);
      assert.equal(err.message, "upload: request failed: socket hang up");
      assert.equal(err.cause, cause);
      return true;
    },
  );
});

// --- an answer with no body ---------------------------------------------------

test("an empty body from a new route that returns a record is an error, never a null", async () => {
  for (const [op, call] of [
    ["validate", (db) => db.validate({ table: "t", column: "c", statement: "SELECT 1", rows: [] })],
    ["cite", (db) => db.cite({ table: "t", column: "c", answer: "a" })],
    ["table_card", (db) => db.tableCards(["t"])],
    ["page", (db) => db.page("t", "d", 1)],
    ["fetch", (db) => db.webFetch("https://example.test/", 0)],
    ["hydrate", (db) => db.hydrateJob("t")],
    ["hydrate", (db) => db.hydrateSubmit({ table: "t" })],
    ["uploads", (db) => db.openUploads("https://app.example.test", [])],
  ]) {
    const { db } = client([{ status: 200, body: " \n", headers: { "content-type": "application/json" } }]);
    await assert.rejects(call(db), (err) => {
      assert.ok(err instanceof PlatformError);
      assert.equal(err.status, 200);
      assert.equal(err.message, `${op}: the service answered 200: the service sent an empty response`);
      return true;
    });
  }
});

test("an empty body from a search or a recall is no rows", async () => {
  const { db } = client([empty(), empty(), empty(), empty()]);
  assert.deepEqual(await db.hybridSearch("t", "body", "emb", "x", 5, []), []);
  assert.deepEqual(await db.bm25Search("t", "body", "x", 5, []), []);
  assert.deepEqual(await db.vectorSearchText("t", "emb", "x", 5), []);
  assert.deepEqual(await db.recall("x", 5), []);
});
