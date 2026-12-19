// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// find and read over the rows of a table on Infino Cloud, through the REST
// client with a stand-in fetch: the statements they send, what they make of
// the rows, and how a read pages. The stand-in for read evaluates the
// statements against a table laid out as a load lays out documents cut into
// passages: one row per passage, its place in `chunk` and its text in
// `content`; `task` and `title` copied onto every passage, but `path` kept on
// a document's first passage alone. A document's passages hold consecutive
// engine ids, except where a commit boundary fell inside one. No network is
// ever touched. Requires `npm run build` first (the pretest script handles
// that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { PlatformDb } from "../dist/platform/client.js";
import {
  DEFAULT_FIND_LIMIT,
  MAX_FIND_LIMIT,
  READ_LINES_CAP,
  RERANK_POOL_ROWS,
  findColumns,
  findRows,
  findRowsSql,
  gradedPagesEndNote,
  overPool,
  overPoolNote,
  plainTerms,
  readHeadsSql,
  readNextCalls,
  readRanges,
  readRows,
} from "../dist/platform/rows.js";
import { tableShapeFrom } from "../dist/platform/table-shape.js";

// --- the stand-in service ---------------------------------------------------------

const TARGET = { baseUrl: "https://api.example.test", database: "docs", apiKey: "inf_test_key_do_not_log" };

/** A client whose every `query_sql` is answered by `answer(body)`: rows, an
 * envelope, or `{ status, error }` for a refusal. Every request is recorded. */
function service(answer) {
  const sent = [];
  const fetchImpl = async (input, init) => {
    const body = JSON.parse(init.body);
    sent.push({ url: String(input), body });
    const value = answer(body);
    const refusal = value && !Array.isArray(value) && value.status;
    return new Response(JSON.stringify(refusal ? { error: value.error } : value), {
      status: refusal || 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { db: new PlatformDb(TARGET, { fetch: fetchImpl, coldStartSecs: 0 }), sent };
}

// --- find --------------------------------------------------------------------------

const JOBS = tableShapeFrom("jobs", [
  { name: "id", type: "utf8" },
  { name: "source_slug", type: "utf8" },
  { name: "title", type: "large_utf8" },
  { name: "description_html", type: "large_utf8" },
  { item: "utf8", name: "locations", type: "list" },
  { name: "emb", type: "embedding", source: ["title"] },
]);

test("find spells the token_match statement with quotes doubled and the total under a name no schema carries", () => {
  assert.equal(
    findRowsSql(JOBS, "o'reilly rust", 40),
    'SELECT COUNT(*) OVER () AS __infino_total, "id", "source_slug", "title", "description_html", "locations" ' +
      "FROM token_match('jobs', 'description_html', 'o''reilly rust', 'and') ORDER BY _id LIMIT 40",
  );
  assert.equal(plainTerms('senior -rust "engineer" c++'), "senior  rust  engineer  c  ");
});

test("find blanks the query grammar, reads the total off the rows, and marks a cut", async () => {
  const { db, sent } = service(() => [
    { __infino_total: 7, id: "a", title: "A" },
    { __infino_total: 7, id: "b", title: "B" },
  ]);
  const result = await findRows(db, JOBS, 'senior -rust "engineer"', { limit: 2 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://api.example.test/v1/query_sql/docs");
  assert.ok(sent[0].body.query.includes("'senior  rust  engineer '"));
  assert.ok(sent[0].body.query.endsWith("LIMIT 2"));
  assert.deepEqual(Object.keys(sent[0].body), ["query"], "no check is asked without a question");
  assert.deepEqual(result, {
    query: 'senior -rust "engineer"',
    table: "jobs",
    column: "description_html",
    key: "id",
    matches: [
      { id: "a", title: "A" },
      { id: "b", title: "B" },
    ],
    total: 7,
    truncated: true,
    next_skip: 2,
  });
});

test("find keeps a table's own total and score columns: the count alias collides with neither", async () => {
  const shape = tableShapeFrom("t", [
    { name: "id", type: "utf8" },
    { name: "total", type: "i64" },
    { name: "score", type: "f64" },
    { name: "body", type: "large_utf8" },
  ]);
  assert.equal(
    findRowsSql(shape, "x", 5),
    "SELECT COUNT(*) OVER () AS __infino_total, \"id\", \"total\", \"score\", \"body\" FROM token_match('t', 'body', 'x', 'and') ORDER BY _id LIMIT 5",
  );
  const { db, sent } = service(() => [{ __infino_total: 2, id: "a", total: 9, score: 0.5, body: "x" }]);
  const result = await findRows(db, shape, "x");
  assert.ok(sent[0].body.query.endsWith(`LIMIT ${DEFAULT_FIND_LIMIT}`));
  assert.equal(result.total, 2);
  assert.deepEqual(result.matches, [{ score: 0.5, id: "a", total: 9, body: "x" }]);
});

/** A table whose card names two full-text columns, beside long text no
 * index covers. */
const TRACE_FIELDS = [
  { name: "trace_id", type: "utf8" },
  { name: "content", type: "large_utf8" },
  { name: "tool_result", type: "large_utf8" },
  { name: "raw", type: "large_utf8" },
];
const TRACES_CARD = {
  table: "traces",
  schema: [
    { name: "trace_id", index: "key" },
    { name: "content", index: "fts" },
    { name: "tool_result", index: "fts" },
    { name: "raw", index: "scalar" },
  ],
};
const TRACES = tableShapeFrom("traces", TRACE_FIELDS, TRACES_CARD);
const TRACES_SQL = (terms, limit) =>
  "WITH __infino_matched AS (" +
  "SELECT _id AS __infino_id, 0 AS __infino_at, 1 AS __infino_in_0, 0 AS __infino_in_1 " +
  `FROM token_match('traces', 'content', '${terms}', 'and') UNION ALL ` +
  "SELECT _id AS __infino_id, 1 AS __infino_at, 0 AS __infino_in_0, 1 AS __infino_in_1 " +
  `FROM token_match('traces', 'tool_result', '${terms}', 'and')), ` +
  "__infino_found AS (SELECT __infino_id, MIN(__infino_at) AS __infino_at, " +
  "MAX(__infino_in_0) AS __infino_in_0, MAX(__infino_in_1) AS __infino_in_1 " +
  "FROM __infino_matched GROUP BY __infino_id) " +
  "SELECT COUNT(*) OVER () AS __infino_total, f.__infino_in_0, f.__infino_in_1, " +
  'r."trace_id", r."content", r."tool_result", r."raw" ' +
  'FROM __infino_found f JOIN "traces" r ON r._id = f.__infino_id ' +
  `ORDER BY f.__infino_at, f.__infino_id LIMIT ${limit}`;

test("a find matches in every full-text column the table's indexes name, in one statement", () => {
  assert.deepEqual(findColumns(TRACES), ["content", "tool_result"]);
  assert.equal(findRowsSql(TRACES, "o'neil", 40), TRACES_SQL("o''neil", 40));
  // The main text column is one of them, whichever the card names.
  const byResult = tableShapeFrom("traces", TRACE_FIELDS, { ...TRACES_CARD, text_column: "tool_result" });
  assert.equal(byResult.primaryText, "tool_result");
  assert.equal(findRowsSql(byResult, "x", 5), TRACES_SQL("x", 5));
  // With no card the long-text columns only stand in for the indexed ones,
  // and one of them may carry no index: the main column alone is matched.
  const inferred = tableShapeFrom("traces", TRACE_FIELDS);
  assert.deepEqual(findColumns(inferred), ["content"]);
  assert.equal(
    findRowsSql(inferred, "x", 5),
    'SELECT COUNT(*) OVER () AS __infino_total, "trace_id", "content", "tool_result", "raw" ' +
      "FROM token_match('traces', 'content', 'x', 'and') ORDER BY _id LIMIT 5",
  );
  assert.deepEqual(findColumns(tableShapeFrom("t", [{ name: "id", type: "utf8" }])), []);
});

test("a find over several columns merges them: each row once, with the columns that held the words", async () => {
  const rows = [
    { __infino_total: 3, __infino_in_0: 1, __infino_in_1: 1, trace_id: "t1", content: "a", tool_result: "b" },
    { __infino_total: 3, __infino_in_0: 1, __infino_in_1: 0, trace_id: "t2", content: "a", tool_result: "c" },
    { __infino_total: 3, __infino_in_0: 0, __infino_in_1: 1, trace_id: "t3", content: "d", tool_result: "b" },
  ];
  const { db, sent } = service(() => rows);
  const result = await findRows(db, TRACES, "timeout", { limit: 2 });
  assert.equal(sent.length, 1, "one request whatever matched");
  assert.equal(sent[0].body.query, TRACES_SQL("timeout", 2));
  assert.deepEqual(result, {
    query: "timeout",
    table: "traces",
    column: "content",
    columns: ["content", "tool_result"],
    key: "trace_id",
    matches: [
      { trace_id: "t1", content: "a", tool_result: "b", matched_in: ["content", "tool_result"] },
      { trace_id: "t2", content: "a", tool_result: "c", matched_in: ["content"] },
    ],
    total: 3,
    truncated: true,
    next_skip: 2,
  });

  // With the question the same statement fetches the rerank pool, and the
  // service's grader returns the limit it puts first.
  const graded = service(() => ({ rows: [rows[2]], rerank: { model: "grader", over_pool: 4 } }));
  const asked = await findRows(graded.db, TRACES, "timeout", { limit: 1, question: "what timed out?" });
  assert.equal(graded.sent[0].body.query, TRACES_SQL("timeout", RERANK_POOL_ROWS));
  assert.deepEqual(graded.sent[0].body.rerank, { question: "what timed out?", k: 1 });
  assert.deepEqual(asked.matches, [
    { trace_id: "t3", content: "d", tool_result: "b", matched_in: ["tool_result"] },
  ]);
  assert.equal(asked.total, 3);
  assert.match(asked.over_pool, /^4 more rows were found past the service's rerank pool/);
});

test("find pages by skip: the statement leaves out the rows before, and the result says where the next page starts", async () => {
  assert.equal(
    findRowsSql(JOBS, "rust", 2, 4),
    'SELECT COUNT(*) OVER () AS __infino_total, "id", "source_slug", "title", "description_html", "locations" ' +
      "FROM token_match('jobs', 'description_html', 'rust', 'and') ORDER BY _id LIMIT 2 OFFSET 4",
  );
  assert.equal(findRowsSql(TRACES, "x", 5, 10), TRACES_SQL("x", 5).replace(/LIMIT 5$/, "LIMIT 5 OFFSET 10"));

  const { db, sent } = service(() => [
    { __infino_total: 7, id: "e", title: "E" },
    { __infino_total: 7, id: "f", title: "F" },
  ]);
  const page = await findRows(db, JOBS, "rust", { limit: 2, skip: 4 });
  assert.ok(sent[0].body.query.endsWith("LIMIT 2 OFFSET 4"));
  assert.deepEqual(
    [page.matches.map((m) => m.id), page.total, page.skip, page.truncated, page.next_skip],
    [["e", "f"], 7, 4, true, 6],
  );

  // The last page is not cut; a skip past the last match has no row to
  // carry the total, and says none.
  const last = await findRows(service(() => [{ __infino_total: 7, id: "g", title: "G" }]).db, JOBS, "rust", {
    limit: 2,
    skip: 6,
  });
  assert.deepEqual([last.total, last.truncated, last.next_skip], [7, undefined, undefined]);
  const past = await findRows(service(() => []).db, JOBS, "rust", { limit: 2, skip: 9 });
  assert.deepEqual([past.matches, "total" in past, past.skip], [[], false, 9]);
  const none = await findRows(service(() => []).db, JOBS, "rust", { limit: 2 });
  assert.equal(none.total, 0, "with no skip, no row is a total of none");

  // With the question the grader orders the pool and is asked for the rows
  // up to the page's end; the statement itself is not offset.
  const graded = service(() => ({
    rows: ["a", "b", "c", "d"].map((id) => ({ __infino_total: 9, id, title: id })),
    rerank: { model: "grader" },
  }));
  const asked = await findRows(graded.db, JOBS, "rust", { limit: 2, skip: 2, question: "which want rust?" });
  assert.ok(graded.sent[0].body.query.endsWith(`LIMIT ${RERANK_POOL_ROWS}`));
  assert.deepEqual(graded.sent[0].body.rerank, { question: "which want rust?", k: 4 });
  assert.deepEqual(
    asked.matches.map((m) => m.id),
    ["c", "d"],
  );
  assert.equal(asked.next_skip, 4);

  await assert.rejects(findRows(db, JOBS, "rust", { skip: -1 }), /skip must be a whole number of rows/);
  await assert.rejects(findRows(db, JOBS, "rust", { skip: 1.5 }), /skip must be a whole number of rows/);
});

test("under a question, pages follow the grader's order and end at its pool, never on a page that repeats", async () => {
  // A service that grades at most its pool: of 5,000 matches it returns the
  // first k it orders, up to RERANK_POOL_ROWS.
  const graded = service((body) => ({
    rows: Array.from({ length: Math.min(body.rerank.k, RERANK_POOL_ROWS) }, (_, i) => ({
      __infino_total: 5000,
      id: `r${i}`,
      title: "T",
    })),
    rerank: { model: "grader", over_pool: 4000 },
  }));
  const ask = (skip) => findRows(graded.db, JOBS, "rust", { limit: 500, skip, question: "which want rust?" });

  const first = await ask(0);
  assert.deepEqual([first.matches.length, first.truncated, first.next_skip], [500, true, 500]);
  assert.ok(!("pages_end" in first));
  const last = await ask(first.next_skip);
  assert.deepEqual([last.matches.length, last.matches[0].id, last.truncated], [500, "r500", true]);
  assert.ok(!("next_skip" in last), "the page that ends the grader's order gives no next skip");
  assert.equal(last.pages_end, gradedPagesEndNote());
  assert.match(last.pages_end, /^the grader orders the first 1000 matches/);

  // A skip at or past the pool is refused, and nothing is sent for it.
  const before = graded.sent.length;
  await assert.rejects(
    ask(1000),
    /with question, a find pages through the first 1000 matches the grader orders/,
  );
  await assert.rejects(ask(1500), /skip 1500 is past them/);
  assert.equal(graded.sent.length, before);

  // A limit that does not divide the pool: the last page is cut to what is
  // left of it, so every row the grader orders is reached.
  const by300 = (skip) =>
    findRows(graded.db, JOBS, "rust", { limit: 300, skip, question: "which want rust?" });
  const pages = [];
  for (let skip = 0, page; skip !== undefined; skip = page.next_skip) {
    page = await by300(skip);
    pages.push([skip, page.matches.length, page.next_skip, "pages_end" in page]);
  }
  assert.deepEqual(pages, [
    [0, 300, 300, false],
    [300, 300, 600, false],
    [600, 300, 900, false],
    [900, 100, undefined, true],
  ]);
  assert.deepEqual(graded.sent.at(-1).body.rerank, { question: "which want rust?", k: 1000 });
  const tail = await ask(600);
  assert.deepEqual(
    [tail.matches.length, tail.matches[0].id, tail.pages_end],
    [400, "r600", gradedPagesEndNote()],
  );

  // A grader that returns fewer rows than asked for leaves an empty page: it
  // ends the paging too, rather than naming the skip it was asked for.
  const short = service(() => ({
    rows: [{ __infino_total: 50, id: "a", title: "A" }],
    rerank: { model: "grader" },
  }));
  const empty = await findRows(short.db, JOBS, "rust", { limit: 5, skip: 5, question: "q" });
  assert.deepEqual([empty.matches, empty.truncated, "next_skip" in empty], [[], true, false]);
  assert.equal(empty.pages_end, gradedPagesEndNote());

  // Without the question every match pages, past the pool as well.
  const plain = service(() => [{ __infino_total: 5000, id: "x", title: "X" }]);
  const far = await findRows(plain.db, JOBS, "rust", { limit: 500, skip: 1500 });
  assert.ok(plain.sent[0].body.query.endsWith("LIMIT 500 OFFSET 1500"));
  assert.equal(far.next_skip, 1501);
});

test("find with the question fetches the rerank pool for the grader and asks for its limit", async () => {
  const { db, sent } = service(() => ({
    rows: [{ __infino_total: 1, id: "a", title: "A" }],
    rerank: { model: "grader" },
  }));
  await findRows(db, JOBS, "rust", { limit: 2, question: "which jobs want rust?" });
  await findRows(db, JOBS, "rust", { limit: 2 });
  assert.deepEqual(sent[0].body.rerank, { question: "which jobs want rust?", k: 2 });
  assert.ok(sent[0].body.query.endsWith(`LIMIT ${RERANK_POOL_ROWS}`));
  assert.equal(sent[1].body.rerank, undefined);
  assert.ok(sent[1].body.query.endsWith("LIMIT 2"));
});

test("find with the question still returns its limit when the service did not rerank, and counts every match", async () => {
  const pool = Array.from({ length: 5 }, (_, i) => ({ __infino_total: 9, id: `r${i}`, title: "A" }));
  const { db } = service(() => pool);
  const result = await findRows(db, JOBS, "rust", { limit: 2, question: "which jobs want rust?" });
  assert.deepEqual(
    result.matches.map((m) => m.id),
    ["r0", "r1"],
  );
  assert.equal(result.total, 9);
  assert.equal(result.truncated, true);
});

test("find says how many rows the service's rerank pool left out, and nothing when it left none", async () => {
  const row = { __infino_total: 1, id: "a", title: "A" };
  const cut = service(() => ({ rows: [row], rerank: { model: "grader", over_pool: 250 } }));
  const result = await findRows(cut.db, JOBS, "rust", { limit: 2, question: "which jobs want rust?" });
  assert.equal(result.over_pool, overPoolNote(250));
  assert.ok(
    result.over_pool.includes("250 more rows were found past the service's rerank pool and left out"),
  );
  const whole = service(() => ({ rows: [row], rerank: { model: "grader" } }));
  assert.ok(!("over_pool" in (await findRows(whole.db, JOBS, "rust", { limit: 2, question: "q" }))));
  const plain = service(() => [row]);
  assert.ok(!("over_pool" in (await findRows(plain.db, JOBS, "rust", { limit: 2 }))));
  assert.equal(overPool({ over_pool: 1 }), 1);
  assert.ok(overPoolNote(1).includes("1 more row was found"));
  for (const none of [undefined, {}, { over_pool: 0 }, { over_pool: "x" }]) assert.equal(overPool(none), 0);
});

test("once the service has said it runs no grader, a find with the question fetches only its limit", async () => {
  const { db, sent } = service((body) =>
    body.rerank
      ? { status: 400, error: "unknown field `rerank`" }
      : [{ __infino_total: 1, id: "a", title: "A" }],
  );
  const first = await findRows(db, JOBS, "rust", { limit: 2, question: "which jobs want rust?" });
  assert.equal(first.matches.length, 1, "the rows still come, from the statement resent plain");
  sent.length = 0;
  await findRows(db, JOBS, "rust", { limit: 2, question: "which jobs want rust?" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.rerank, undefined);
  assert.ok(sent[0].body.query.endsWith("LIMIT 2"));
});

test("find refuses what the index cannot look up before asking, caps its limit, and reports no rows as zero", async () => {
  const { db, sent } = service(() => []);
  await assert.rejects(findRows(db, JOBS, ""), /non-empty/);
  await assert.rejects(findRows(db, JOBS, "a\nb"), /newline/);
  await assert.rejects(findRows(db, JOBS, "->"), /regexp_like\(description_html/);
  await assert.rejects(findRows(db, JOBS, "x", { limit: 0 }), /positive integer/);
  await assert.rejects(
    findRows(db, tableShapeFrom("plain", [{ name: "id", type: "utf8" }]), "x"),
    /plain has no text column to match in/,
  );
  assert.equal(sent.length, 0, "nothing reached the service");
  const none = await findRows(db, JOBS, "nothing", { limit: MAX_FIND_LIMIT * 4 });
  assert.equal(none.total, 0);
  assert.deepEqual(none.matches, []);
  assert.ok(sent[0].body.query.endsWith(`LIMIT ${MAX_FIND_LIMIT}`));
});

test("a refusal of the statement is thrown in the service's words", async () => {
  const { db } = service(() => ({ status: 400, error: "table 'jobs' has no full-text index on 'title'" }));
  await assert.rejects(
    findRows(db, JOBS, "rust"),
    /query_sql: the service answered 400: table 'jobs' has no full-text index on 'title'/,
  );
});

// --- read: the table ------------------------------------------------------------------

const DOCS_TABLE = "docs";

/** The documents table's columns, as `POST /v1/schema` describes them. */
const DOCS_SCHEMA = [
  { name: "area", nullable: true, type: "large_utf8" },
  { name: "content", nullable: true, type: "large_utf8" },
  { name: "file_type", nullable: true, type: "utf8" },
  { name: "path", nullable: true, type: "large_utf8" },
  { name: "task", nullable: true, type: "large_utf8" },
  { name: "title", nullable: true, type: "large_utf8" },
  { name: "chunk", nullable: false, type: "i32" },
  { dim: 768, name: "emb", nullable: false, type: "vector" },
];

/** The record of the hydrate job that loaded the table: content cut into
 * passages, no numbering column named. */
const DOCS_LOAD = {
  state: "succeeded",
  request: { table: DOCS_TABLE, chunk: { column: "content", max_tokens: 512, markdown: false } },
  schema: { embed: { column: "emb", source: ["title", "content"] } },
};

/** The two shapes a read runs under: the load's record naming the passages
 * and their numbering column, and no record, where the numbering column is
 * the one a hydrate load uses by default. */
const SHAPES = [
  ["its load's record naming the passages", tableShapeFrom(DOCS_TABLE, DOCS_SCHEMA, null, DOCS_LOAD)],
  ["no record of its load", tableShapeFrom(DOCS_TABLE, DOCS_SCHEMA)],
];

const TASK = "contracts/review-master-services-agreement";

/** A file of three passages, each running over two lines. */
const ENGAGEMENT = {
  path: `${TASK}/engagement-letter.docx`,
  task: TASK,
  title: "engagement letter",
  passages: [
    "ENGAGEMENT LETTER\nDear Acme,",
    "We are pleased to act for you\nin the merger.",
    "Fees are hourly.\nSincerely, R. V.",
  ],
};

/** A file of one passage, whose path holds a quote the statement must double. */
const MEMO = {
  path: `${TASK}/o'neil conflict-check memo.docx`,
  task: TASK,
  title: "conflict check memo",
  passages: ["Conflict check: clear."],
};

/** Lines of each passage of the long file. */
const LONG_PASSAGE_LINES = 90;
/** Passages of the long file: past the line cap, by fifty lines. */
const LONG_PASSAGES = (READ_LINES_CAP + 50) / LONG_PASSAGE_LINES;

/** `count` lines, numbered from `first`, made of `text`. */
const linesOf = (count, first, text) => Array.from({ length: count }, (_, i) => text(first + i)).join("\n");

/** A file past the line cap, cut into passages of LONG_PASSAGE_LINES lines. */
const LONG = {
  path: `${TASK}/closing-checklist.xlsx`,
  task: TASK,
  title: "closing checklist",
  passages: Array.from({ length: LONG_PASSAGES }, (_, p) =>
    linesOf(LONG_PASSAGE_LINES, p * LONG_PASSAGE_LINES + 1, (n) => `row ${n}`),
  ),
};

/** The title the split file and its decoy share. */
const RIDER_TITLE = "merchandise rider";
/** A file a commit boundary cuts after its second passage: its last two
 * passages begin the next commit's block of ids. */
const SPLIT = {
  path: "diligence/deal-one/merchandise-rider.docx",
  task: "diligence/deal-one",
  title: RIDER_TITLE,
  passages: ["RIDER part one", "RIDER part two", "RIDER part three", "RIDER part four"],
};
/** Passages of SPLIT before the commit boundary. */
const SPLIT_AT = 2;
/** Another task's file of the same title, cut at the same passage by another
 * boundary: its continuation also begins a block, numbered as SPLIT's is,
 * and must not be taken for SPLIT's. */
const DECOY = {
  path: "diligence/deal-two/merchandise-rider.docx",
  task: "diligence/deal-two",
  title: RIDER_TITLE,
  passages: ["DECOY part one", "DECOY part two", "DECOY part three"],
};

/** Lines and width of each line of the files that fill the result's budget. */
const BIG_LINES = 300;
const BIG_LINE_CHARS = 150;
const BIG_PASSAGE_LINES = 100;
/** What pads their lines: a quote, which JSON escapes to two bytes, and a
 * section sign, two bytes in UTF-8, so a line is sent at about twice its
 * length. */
const ESCAPED_PAD = '"\u{a7}';
/** A file of BIG_LINES lines of BIG_LINE_CHARS characters: some 45,000
 * characters, sent as some 90,000 bytes. */
const big = (name) => ({
  path: `${TASK}/${name}.docx`,
  task: TASK,
  title: name,
  passages: Array.from({ length: BIG_LINES / BIG_PASSAGE_LINES }, (_, p) =>
    linesOf(BIG_PASSAGE_LINES, p * BIG_PASSAGE_LINES + 1, (n) =>
      `${name} line ${n} `.padEnd(BIG_LINE_CHARS, ESCAPED_PAD),
    ),
  ),
});
const BIG = [big("sow-one"), big("sow-two"), big("sow-three")];

/** A path the table does not hold. */
const NOWHERE = `${TASK}/nothing.docx`;

/** The first ids of the commit blocks: 32 digits, past what a number holds. */
const BLOCK_A = 33045841832672128640984815779816n;
const BLOCK_B = 33045856573307698086114660188160n;
const BLOCK_C = 33045854670980747328263498498048n;
const BLOCK_D = 33045850000000000000000000000000n;

/** The passages `from` up to `to` of `doc`, laid out from `first`. */
function passagesOf(doc, first, from = 0, to = doc.passages.length) {
  return doc.passages.slice(from, to).map((content, i) => {
    const chunk = from + i;
    const cells = { area: "contracts", content, file_type: "docx", task: doc.task, title: doc.title, chunk };
    // The load keeps the path on a document's first passage alone.
    if (chunk === 0) cells.path = doc.path;
    return { id: first + BigInt(i), cells };
  });
}

/** Rows laid out one after another from `first`, in the order given. */
function block(first, ...parts) {
  const out = [];
  for (const part of parts) out.push(...part(first + BigInt(out.length)));
  return out;
}

/** The table: block A holds the small files, then SPLIT's first passages,
 * cut there by the commit; block B begins with SPLIT's rest, then the big
 * files; block D ends with DECOY's first passages, and block C begins with
 * its rest. */
const STORED = [
  ...block(
    BLOCK_A,
    (at) => passagesOf(ENGAGEMENT, at),
    (at) => passagesOf(MEMO, at),
    (at) => passagesOf(LONG, at),
    (at) => passagesOf(SPLIT, at, 0, SPLIT_AT),
  ),
  ...block(
    BLOCK_B,
    (at) => passagesOf(SPLIT, at, SPLIT_AT),
    ...BIG.map((doc) => (at) => passagesOf(doc, at)),
  ),
  ...block(BLOCK_D, (at) => passagesOf(DECOY, at, 0, SPLIT_AT)),
  ...block(BLOCK_C, (at) => passagesOf(DECOY, at, SPLIT_AT)),
];
const ALL_DOCS = [ENGAGEMENT, MEMO, LONG, SPLIT, DECOY, ...BIG];

/** `text` as a SQL string literal, as the statement must spell a path. */
const literal = (text) => `'${text.replace(/'/g, "''")}'`;

/** A stored row as the service's JSON names it: its cells, and its id as
 * text under the alias a statement asked for it by. */
function rowOf(stored, query) {
  const alias = /CAST\((?:a\.)?_id AS VARCHAR\) AS "([^"]+)"/.exec(query)?.[1];
  return alias ? { [alias]: String(stored.id), ...stored.cells } : { ...stored.cells };
}

/** The service evaluating the statements a read sends, over STORED, rows in
 * no order (the last first): a statement by path keeps the rows whose path
 * cell is one of the literals it names (passages past the first have none)
 * and `chunk = 0` when it says so; one by id ranges keeps the rows inside
 * any; one for the rows that begin a block keeps those numbered as it says
 * that no row precedes by id. */
function evaluate(query) {
  let kept;
  if (query.includes("NOT IN (SELECT")) {
    const numbers = (/WHERE a\."chunk" IN \(([\d, ]+)\)/.exec(query)?.[1] ?? "").split(",").map(Number);
    const ids = new Set(STORED.map((s) => s.id));
    kept = STORED.filter((s) => !ids.has(s.id - 1n) && numbers.includes(Number(s.cells.chunk)));
  } else if (query.includes("BETWEEN")) {
    const ranges = [...query.matchAll(/BETWEEN '(\d+)' AND '(\d+)'/g)].map((m) => [
      BigInt(m[1]),
      BigInt(m[2]),
    ]);
    kept = STORED.filter((s) => ranges.some(([low, high]) => s.id >= low && s.id <= high));
  } else if (query.includes('"path" IN (')) {
    const named = new Set(ALL_DOCS.map((d) => d.path).filter((p) => query.includes(literal(p))));
    kept = STORED.filter(
      (s) => named.has(String(s.cells.path)) && (!/"chunk" = 0/.test(query) || s.cells.chunk === 0),
    );
  } else {
    return [];
  }
  return kept.map((s) => rowOf(s, query)).reverse();
}

const docsService = () => service((body) => evaluate(body.query));

/** The budget the reads below page within, as a tool would set it. */
const BUDGET = 45_000;

/** A read's lines with their numbers taken off, joined. */
const textOf = (file) =>
  file.lines
    .split("\n")
    .map((line) => line.replace(/^\d+: /, ""))
    .join("\n");

// --- read: the reads --------------------------------------------------------------------

for (const [name, shape] of SHAPES) {
  test(`read joins every passage of several documents though only the first carries the path (${name})`, async () => {
    const { db, sent } = docsService();
    const files = await readRows(db, shape, [ENGAGEMENT.path, MEMO.path, NOWHERE], { budget: BUDGET });
    // The first rows of every document named, then their passages by id.
    assert.equal(sent.length, 2);
    assert.ok(
      sent[0].body.query.includes(
        `WHERE "path" IN (${[ENGAGEMENT.path, MEMO.path, NOWHERE].map(literal).join(", ")}) AND "chunk" = 0`,
      ),
    );
    assert.match(
      sent[1].body.query,
      /^SELECT CAST\(_id AS VARCHAR\) AS "__infino_id", "chunk", "content" FROM docs WHERE \(_id BETWEEN '\d+' AND '\d+'\) OR/,
    );
    assert.deepEqual(files[0], {
      path: ENGAGEMENT.path,
      from: 1,
      to: 6,
      lines: [
        "1: ENGAGEMENT LETTER",
        "2: Dear Acme,",
        "3: We are pleased to act for you",
        "4: in the merger.",
        "5: Fees are hourly.",
        "6: Sincerely, R. V.",
      ].join("\n"),
      total: 6,
    });
    assert.deepEqual(files[1], {
      path: MEMO.path,
      from: 1,
      to: 1,
      lines: "1: Conflict check: clear.",
      total: 1,
    });
    assert.deepEqual(files[2], { path: NOWHERE, error: "not in docs" });
    assert.deepEqual(readNextCalls(files), []);
  });

  test(`read follows a document across a commit boundary, never into another document's passages (${name})`, async () => {
    const { db } = docsService();
    const [split, decoy] = await readRows(db, shape, [SPLIT.path, DECOY.path], { budget: BUDGET });
    assert.equal(textOf(split), SPLIT.passages.join("\n"));
    assert.equal(textOf(decoy), DECOY.passages.join("\n"));
    assert.equal(split.note, undefined);
  });

  test(`read cuts a document to the ranges asked for, a gap marked between ranges that do not meet (${name})`, async () => {
    const { db } = docsService();
    const [doc] = await readRows(db, shape, [ENGAGEMENT.path], {
      ranges: readRanges([1, 5], [2, 6]),
      budget: BUDGET,
    });
    assert.deepEqual(doc.lines.split("\n"), [
      "1: ENGAGEMENT LETTER",
      "2: Dear Acme,",
      "--",
      "5: Fees are hourly.",
      "6: Sincerely, R. V.",
    ]);
    await assert.rejects(
      readRows(db, shape, [ENGAGEMENT.path], { ranges: readRanges(5, 2), budget: BUDGET }),
      /to \(2\) is before from \(5\)/,
    );
  });

  test(`read pages a document past the line cap, and the next call fetches the rest (${name})`, async () => {
    const { db } = docsService();
    const files = await readRows(db, shape, [LONG.path], { budget: BUDGET });
    const [page] = files;
    assert.equal(page.from, 1);
    assert.equal(page.to, READ_LINES_CAP);
    assert.equal(page.total, READ_LINES_CAP + 50);
    assert.deepEqual(page.more, { from: READ_LINES_CAP + 1 });
    assert.deepEqual(readNextCalls(files), [{ paths: [LONG.path], from: READ_LINES_CAP + 1 }]);
    const lines = page.lines.split("\n");
    assert.equal(lines.length, READ_LINES_CAP);
    // The passages came last first; the page reads in order across them.
    assert.equal(lines[0], "1: row 1");
    assert.equal(lines[LONG_PASSAGE_LINES], `${LONG_PASSAGE_LINES + 1}: row ${LONG_PASSAGE_LINES + 1}`);
    const [rest] = await readRows(db, shape, [LONG.path], {
      ranges: readRanges(page.more.from, undefined),
      budget: BUDGET,
    });
    assert.equal(rest.from, READ_LINES_CAP + 1);
    assert.equal(rest.to, READ_LINES_CAP + 50);
    assert.equal(rest.more, undefined);
    // An end the caller named is kept on the way: following `more` stops there.
    const [cut] = await readRows(db, shape, [LONG.path], {
      ranges: readRanges(10, READ_LINES_CAP + 30),
      budget: BUDGET,
    });
    assert.deepEqual(cut.more, { from: READ_LINES_CAP + 10, to: READ_LINES_CAP + 30 });
  });

  test(`read keeps a page's lines, as sent, within the budget, and the next calls fetch every document whole (${name})`, async () => {
    const { db } = docsService();
    const first = await readRows(
      db,
      shape,
      BIG.map((d) => d.path),
      { budget: BUDGET },
    );
    const [one, two, three] = first;
    // The page as sent, escaped and encoded, holds to the budget.
    const sentBytes = Buffer.byteLength(JSON.stringify(first.map((f) => f.lines).join("")));
    assert.ok(sentBytes <= BUDGET, `${sentBytes} bytes`);
    // The first document as far as the budget reaches; the others with no
    // line in this result, each told where to start.
    assert.ok(one.to > 1);
    assert.deepEqual(one.more, { from: one.to + 1 });
    assert.equal(two.lines, "");
    assert.match(two.note, /past the result budget/);
    assert.deepEqual(two.more, { from: 1 });
    assert.deepEqual(three.more, { from: 1 });
    assert.deepEqual(readNextCalls(first), [
      { paths: [BIG[0].path], from: one.to + 1 },
      { paths: [BIG[1].path, BIG[2].path], from: 1 },
    ]);
    // Followed to the end, every document whole, in order, once.
    const pages = new Map(BIG.map((d) => [d.path, []]));
    const pending = [];
    const take = (files) => {
      for (const file of files) if (file.lines) pages.get(file.path).push(textOf(file));
      pending.push(...readNextCalls(files));
    };
    take(first);
    for (let calls = 0; pending.length > 0; calls++) {
      assert.ok(calls < BIG.length * BIG_LINES, "next keeps naming calls");
      const call = pending.shift();
      take(await readRows(db, shape, call.paths, { ranges: readRanges(call.from, call.to), budget: BUDGET }));
    }
    for (const doc of BIG) assert.equal(pages.get(doc.path).join("\n"), doc.passages.join("\n"), doc.path);
  });
}

test("a read's from and to are one range, or lists paired in order", () => {
  assert.equal(readRanges(undefined, undefined), undefined);
  assert.deepEqual(readRanges(5, undefined), [{ from: 5, to: Number.MAX_SAFE_INTEGER }]);
  assert.deepEqual(readRanges(undefined, 9), [{ from: 1, to: 9 }]);
  assert.deepEqual(readRanges([559, 1938], [610, 1975]), [
    { from: 559, to: 610 },
    { from: 1938, to: 1975 },
  ]);
  assert.throws(() => readRanges([1, 2], [3]), /same length/);
  assert.throws(() => readRanges([1, 2], 9), /same length/);
  assert.throws(() => readRanges([1, 2], undefined), /same length/);
});

test("a read of several ranges past the line cap names the ranges still to come", async () => {
  const { db } = docsService();
  const ranges = readRanges(
    [1, READ_LINES_CAP + 10, READ_LINES_CAP + 40],
    [READ_LINES_CAP - 5, READ_LINES_CAP + 20, READ_LINES_CAP + 50],
  );
  const [page] = await readRows(db, SHAPES[0][1], [LONG.path], { ranges, budget: BUDGET });
  // 395 lines of the first range, then five of the second: the cap.
  assert.equal(page.to, READ_LINES_CAP + 14);
  assert.deepEqual(page.more, {
    from: [READ_LINES_CAP + 15, READ_LINES_CAP + 40],
    to: [READ_LINES_CAP + 20, READ_LINES_CAP + 50],
  });
});

test("a table of records is read in one statement, its rows in id order, by a suffixed path column", async () => {
  const shape = tableShapeFrom("notes", [
    { name: "file_path", type: "utf8" },
    { name: "body", type: "large_utf8" },
  ]);
  assert.equal(shape.document.orderColumn, null);
  const { db, sent } = service(() => [
    { __infino_id: "20", file_path: "a.md", body: "second" },
    { __infino_id: "100", file_path: "a.md", body: "third\nand last" },
    { __infino_id: "3", file_path: "a.md", body: "first" },
  ]);
  const [doc] = await readRows(db, shape, ["a.md"], { budget: BUDGET });
  assert.equal(sent.length, 1);
  assert.equal(
    sent[0].body.query,
    `SELECT CAST(_id AS VARCHAR) AS "__infino_id", "body", "file_path" FROM notes WHERE "file_path" IN ('a.md')`,
  );
  assert.equal(sent[0].body.query, readHeadsSql(shape, shape.document, ["a.md"]));
  assert.equal(doc.lines, "1: first\n2: second\n3: third\n4: and last");
});

test("a table that holds no documents is refused before anything reaches the service", async () => {
  const { db, sent } = docsService();
  await assert.rejects(
    readRows(db, JOBS, ["anything"], { budget: BUDGET }),
    /jobs has no path column naming a document: read its rows with SQL by id/,
  );
  assert.equal(sent.length, 0);
});

test("a find shows a long cell's text around the words it matched, not the cell's head", async () => {
  const filler = "the deploy log says worker finished cleanly. ".repeat(200);
  const content = `${filler}THE-K2-CODEWORD is HERON-ALPHA. ${filler}`;
  const { db } = service(() => [
    { __infino_total: 1, __infino_in_0: 1, __infino_in_1: 0, trace_id: "t9", content, tool_result: "" },
  ]);
  const result = await findRows(db, TRACES, "HERON-ALPHA", { limit: 1 });
  assert.ok(result.matches[0].content.includes("HERON-ALPHA"), "the matched words reach the hit");
  assert.ok(result.matches[0].content.startsWith("..."));
});
