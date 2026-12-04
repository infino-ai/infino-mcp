// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The shape of a table on Infino Cloud: what a schema, a card and a load's
// record resolve to (text columns, key, vector column, documents), how a row
// becomes a hit, and how several tables share a card budget. No network: the
// reads go to scripted stand-ins for the client. Requires `npm run build`
// first (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { PlatformError } from "../dist/platform/client.js";
import {
  ENGINE_ID_COLUMN,
  EmbeddingUnavailableError,
  SNIPPET_CHARS,
  cardLayouts,
  chunkingFrom,
  chunkingNote,
  databaseTables,
  familiesAllowance,
  fetchCard,
  isMapEntry,
  isVectorField,
  loadEmbeddingFrom,
  resolveTableShape,
  rowFact,
  rowHit,
  rowKey,
  serviceEmbedsQueries,
  serviceEmbedsQueriesFor,
  snippet,
  sqlIdentifier,
  sqlLiteral,
  tableShapeFrom,
  vectorCandidate,
  wholeAllowances,
} from "../dist/platform/table-shape.js";

// --- fixtures -----------------------------------------------------------------

/** A table of code chunks, as `POST /v1/schema` describes one. */
const CHUNKS_SCHEMA = [
  { name: "path", type: "large_utf8" },
  { name: "start_line", type: "int32" },
  { name: "end_line", type: "int32" },
  { name: "lang", type: "large_utf8" },
  { name: "symbol", type: "large_utf8" },
  { name: "content", type: "large_utf8" },
  { name: "embedding", type: "embedding", source: ["content"] },
];

/** A table of job postings loaded by a hydrate job: the indexed and embedded
 * text columns cast to large_utf8, the rest left utf8. */
const JOBS_SCHEMA = [
  { name: "id", nullable: true, type: "utf8" },
  { name: "source_slug", nullable: true, type: "utf8" },
  { name: "title", nullable: true, type: "large_utf8" },
  { name: "apply_url", nullable: true, type: "utf8" },
  { name: "description_html", nullable: true, type: "large_utf8" },
  { name: "employment_type", nullable: true, type: "utf8" },
  { name: "department", nullable: true, type: "utf8" },
  { item: "utf8", name: "locations", nullable: true, type: "list" },
  { name: "remote", nullable: true, type: "bool" },
  { name: "posted_at", nullable: true, type: "utf8" },
  { name: "updated_at", nullable: true, type: "utf8" },
  { name: "salary_min", nullable: true, type: "f64" },
  { name: "salary_max", nullable: true, type: "f64" },
  { name: "salary_currency", nullable: true, type: "utf8" },
  { name: "salary_period", nullable: true, type: "utf8" },
  { name: "emb", nullable: false, source: ["title"], type: "embedding" },
];

const JOBS = tableShapeFrom("jobs", JOBS_SCHEMA);

/** A table of articles cut into passages: its columns but the vector. */
const PASSAGES_COLUMNS = [
  { name: "name", type: "large_utf8" },
  { name: "url", type: "utf8" },
  { name: "abstract", type: "large_utf8" },
  { name: "sections", type: "large_utf8" },
  { name: "references", type: "large_utf8" },
  { name: "chunk", type: "i32" },
];
const PASSAGES_DIM = 768;
const PASSAGES_SCHEMA = [
  ...PASSAGES_COLUMNS,
  { name: "emb", nullable: false, type: "vector", dim: PASSAGES_DIM },
];
/** The same table as an older deployment described it. */
const PASSAGES_EMBEDDING_SCHEMA = [
  ...PASSAGES_COLUMNS,
  { name: "emb", type: "embedding", source: ["name", "sections"] },
];

/** The record of the hydrate job that loaded the articles, as `GET
 * /v1/hydrate` serves one: the request, and the names and roles the job
 * settled on. */
const PASSAGES_LOAD = {
  state: "succeeded",
  request: {
    table: "articles",
    no_embed: false,
    chunk: { column: "sections", max_tokens: 512, markdown: false },
  },
  schema: {
    fts: [{ column: "name" }, { column: "abstract" }, { column: "sections" }, { column: "references" }],
    embed: { column: "emb", source: ["name", "sections"] },
  },
};

/** The articles table's lean card, the roles the shape reads. */
const PASSAGES_CARD = {
  table: "articles",
  schema: [
    { name: "name", index: "fts" },
    { name: "url", index: "scalar" },
    { name: "abstract", index: "fts" },
    { name: "sections", index: "fts" },
    { name: "references", index: "fts" },
    { name: "chunk", index: "scalar" },
    { name: "emb", type: "FixedSizeList(768 x Float32)", index: "vector" },
  ],
};

/** A table of numbers and short codes, loaded with no full-text index and
 * no vector, so every text column is Utf8. */
const TRANSACTIONS_SCHEMA = [
  { name: "trans_id", type: "i64" },
  { name: "account_id", type: "i64" },
  { name: "date", type: "i64" },
  { name: "type", type: "utf8" },
  { name: "operation", type: "utf8" },
  { name: "amount", type: "f64" },
  { name: "balance", type: "f64" },
  { name: "k_symbol", type: "utf8" },
  { name: "bank", type: "utf8" },
  { name: "account", type: "i64" },
];

// --- tableShapeFrom -------------------------------------------------------------

test("a table of code chunks is recognized by its place columns and content", () => {
  const shape = tableShapeFrom("chunks", CHUNKS_SCHEMA);
  assert.equal(shape.isChunks, true);
  assert.equal(shape.vectorColumn, "embedding");
  assert.equal(shape.primaryText, "content");
  assert.equal(JOBS.isChunks, false);
});

test("a schema alone gives the embedded column, the LargeUtf8 text, the key", () => {
  assert.equal(JOBS.vectorColumn, "emb");
  assert.deepEqual(JOBS.vectorSource, ["title"]);
  assert.deepEqual(JOBS.textColumns, ["title", "description_html"]);
  // No card named the roles: the LargeUtf8 types stood in, and the shape says so.
  assert.equal(JOBS.textColumnsInferred, true);
  // Named like the text, so preferred over the embedding's source.
  assert.equal(JOBS.primaryText, "description_html");
  assert.equal(JOBS.keyColumn, "id");
  assert.deepEqual(JOBS.listColumns, ["locations"]);
  assert.ok(!JOBS.scalarColumns.includes("title"));
  assert.ok(!JOBS.scalarColumns.includes("locations"));
  assert.ok(JOBS.scalarColumns.includes("source_slug"));
});

test("the projection is every column but the vector, with score, and the types are shown readably", () => {
  assert.ok(!JOBS.projection.includes("emb"));
  assert.ok(!JOBS.projection.includes(ENGINE_ID_COLUMN));
  assert.equal(JOBS.projection[JOBS.projection.length - 1], "score");
  assert.ok(JOBS.projection.includes("locations"));
  assert.equal(JOBS.columns.find((c) => c.name === "locations")?.type, "list<utf8>");
  assert.equal(JOBS.columns.find((c) => c.name === "emb")?.type, "embedding");
});

test("a card's roles win over the types when a card names them", () => {
  const card = {
    table: "jobs",
    rows: 10,
    schema: [
      { name: "title", type: "LargeUtf8", index: "scalar" },
      { name: "description_html", type: "LargeUtf8", index: "fts" },
      { name: "emb", type: "FixedSizeList(768 x non-null Float32)", index: "vector" },
      { name: "source_slug", type: "Utf8", index: "key" },
    ],
  };
  const shape = tableShapeFrom("jobs", JOBS_SCHEMA, card);
  assert.deepEqual(shape.textColumns, ["description_html"]);
  assert.equal(shape.textColumnsInferred, false);
  assert.equal(shape.keyColumn, "source_slug");
  assert.equal(shape.card, card);
});

test("the primary text is an indexed column, never the embedding's source when that is not indexed", () => {
  // A column embedded but not indexed: the card indexes `notes` and marks
  // `subject`, the embedding's source, scalar. A search or token match over
  // `subject` is refused by the engine, which has no full-text index there.
  const fields = [
    { name: "ticket", type: "utf8" },
    { name: "notes", type: "large_utf8" },
    { name: "subject", type: "large_utf8" },
    { name: "vec", type: "embedding", source: ["subject"] },
  ];
  const card = {
    table: "tickets",
    schema: [
      { name: "notes", type: "LargeUtf8", index: "fts" },
      { name: "subject", type: "LargeUtf8", index: "scalar" },
      { name: "vec", type: "FixedSizeList(768 x non-null Float32)", index: "vector" },
    ],
  };
  const shape = tableShapeFrom("tickets", fields, card);
  assert.deepEqual(shape.textColumns, ["notes"]);
  assert.equal(shape.primaryText, "notes");
  // Without the card both columns are LargeUtf8 and so taken as indexed,
  // and the embedding's source is the pick among them.
  assert.equal(tableShapeFrom("tickets", fields).primaryText, "subject");
});

test("a card that names no full-text column is believed: nothing is searched, nothing is called inferred", () => {
  // The optimizer probed every text column; a card with no fts role is a
  // table with no full-text index, not a table with no card.
  const fields = [
    { name: "ticket", type: "utf8" },
    { name: "subject", type: "large_utf8" },
    { name: "vec", type: "embedding", source: ["subject"] },
  ];
  const card = {
    table: "tickets",
    schema: [
      { name: "ticket", type: "Utf8", index: "key" },
      { name: "subject", type: "LargeUtf8", index: "scalar" },
      { name: "vec", type: "FixedSizeList(768 x non-null Float32)", index: "vector" },
    ],
  };
  const shape = tableShapeFrom("tickets", fields, card);
  assert.deepEqual(shape.textColumns, []);
  assert.equal(shape.textColumnsInferred, false);
  assert.equal(shape.primaryText, "");
  assert.equal(shape.keyColumn, "ticket");
  // Nor does a plain text column become the searched one when a card exists.
  const plainFields = [
    { name: "ticket", type: "utf8" },
    { name: "subject", type: "utf8" },
  ];
  assert.equal(tableShapeFrom("tickets", plainFields, card).primaryText, "");
  // Nor without one: with no card only the LargeUtf8 types stand in for the
  // fts role, and a Utf8 column never does.
  const uncarded = tableShapeFrom("tickets", plainFields);
  assert.deepEqual(uncarded.textColumns, []);
  assert.equal(uncarded.primaryText, "");
});

test("with neither hint, the primary text is the embedding's source and the key is the engine id", () => {
  const shape = tableShapeFrom("t", [
    { name: "headline", type: "large_utf8" },
    { name: "n", type: "i64" },
    { name: "vec", type: "embedding", source: ["headline"] },
  ]);
  assert.equal(shape.primaryText, "headline");
  assert.equal(shape.keyColumn, ENGINE_ID_COLUMN);
  // With nothing of the table's to key a row, the engine's id is asked for.
  assert.equal(shape.projection[0], ENGINE_ID_COLUMN);
});

test("a table's one vector column is nominated with nothing to say who filled it", () => {
  // The schema spells a vector a caller filled as it spells the service's
  // own. The shape alone offers the one such column; resolveTableShape can
  // then ask the service to embed a query for it.
  const shape = tableShapeFrom("t", [
    { name: "body", type: "large_utf8" },
    { name: "v", type: "vector", dim: 16 },
  ]);
  assert.equal(shape.vectorColumn, "v");
  assert.deepEqual(shape.vectorSource, []);
  assert.ok(!shape.projection.includes("v"));
  assert.equal(shape.columns.find((c) => c.name === "v")?.type, "vector<16>");
});

test("a table's own total and score columns are kept, and score is projected once", () => {
  const shape = tableShapeFrom("t", [
    { name: "id", type: "utf8" },
    { name: "total", type: "i64" },
    { name: "score", type: "f64" },
    { name: "body", type: "large_utf8" },
  ]);
  assert.deepEqual(shape.rowColumns, ["id", "total", "score", "body"]);
  assert.deepEqual(shape.projection, ["id", "total", "score", "body"]);
});

// --- snippets and hits ------------------------------------------------------------

test("a snippet decodes entity-escaped HTML, strips the tags, collapses whitespace", () => {
  const stored =
    "&lt;div class=&quot;intro&quot;&gt;&lt;p&gt;&lt;strong&gt;About&lt;/strong&gt; us&amp;nbsp;&amp;mdash; we\n\n  build&lt;/p&gt;&lt;/div&gt;";
  assert.equal(snippet(stored), "About us \u{2014} we build");
  assert.equal(snippet("<p>That&#39;s <em>fine</em> &amp; done</p>"), "That's fine & done");
});

test("a snippet is capped at SNIPPET_CHARS and marks the cut", () => {
  const out = snippet("word ".repeat(SNIPPET_CHARS));
  assert.equal(out.length, SNIPPET_CHARS + "...".length);
  assert.ok(out.endsWith("..."));
  assert.equal(snippet("short"), "short");
});

test("a snippet keeps plain text verbatim, angle brackets and entities included", () => {
  // Prose that holds a `<` is not markup, and a tag stripper that does not
  // ask first turns "a < b and c > d" into "a d".
  assert.equal(snippet("retry while a < b and c > d"), "retry while a < b and c > d");
  assert.equal(snippet("returns a Vec<T> of rows", "title"), "returns a Vec<T> of rows");
  assert.equal(snippet("Tom &amp; Jerry", "title"), "Tom &amp; Jerry");
  // Two tags make it HTML, and so does a column whose name says so.
  assert.equal(snippet("<p>Vec<T></p>"), "Vec");
  assert.equal(snippet("Vec<T>", "description_html"), "Vec");
});

const JOB_ROW = {
  id: "acme:1",
  source_slug: "acme",
  title: "Rust Engineer",
  apply_url: "https://acme.test/1",
  description_html: "&lt;p&gt;Build &lt;b&gt;fast&lt;/b&gt; things&lt;/p&gt;",
  locations: ["Remote"],
  remote: true,
  score: 0.5,
};

test("a hit is ordered score, key, scalars, then the text columns as snippets, omitted cells dropped", () => {
  const hit = rowHit(JOB_ROW, JOBS);
  assert.deepEqual(Object.keys(hit), [
    "score",
    "id",
    "source_slug",
    "apply_url",
    "locations",
    "remote",
    "title",
    "description_html",
  ]);
  assert.equal(hit.description_html, "Build fast things");
  assert.equal(hit.title, "Rust Engineer");
  assert.ok(!("salary_min" in hit));
  assert.equal(rowKey(JOB_ROW, JOBS), "acme:1");
});

test("a statement's row keeps its own aliases and leaves the vector out", () => {
  // A statement is not a projection of the table: an aggregate's count
  // travels under an alias no schema carries.
  const fact = rowFact({ ...JOB_ROW, n: 7, ranked_rows: 3, emb: [0.1, 0.2] }, JOBS);
  assert.deepEqual(Object.keys(fact), [
    "score",
    "id",
    "source_slug",
    "apply_url",
    "locations",
    "remote",
    "title",
    "description_html",
    "n",
    "ranked_rows",
  ]);
  assert.equal(fact.description_html, "Build fast things");
  assert.deepEqual(fact.locations, ["Remote"]);
  assert.ok(!("emb" in fact));
  assert.deepEqual(rowFact({ department: "Eng", n: 42 }, JOBS), { department: "Eng", n: 42 });
});

test("SQL spelling doubles the quotes of a literal and of an identifier", () => {
  assert.equal(sqlLiteral("it's"), "'it''s'");
  assert.equal(sqlIdentifier('a "b"'), '"a ""b"""');
});

// --- the vector column --------------------------------------------------------------

/** The shape of the articles table over `fields`, with what it said. */
function noted(fields, card, load) {
  const heard = [];
  const shape = tableShapeFrom("articles", fields, card, load, { onNote: (line) => heard.push(line) });
  return { shape, heard };
}

test("a vector column is recognized by both spellings, nothing else", () => {
  const fields = [
    { name: "emb", type: "vector", dim: PASSAGES_DIM },
    { name: "emb", type: "embedding", source: ["sections"] },
    { name: "sections", type: "large_utf8" },
    { name: "tags", type: "list", item: "utf8" },
    { type: "vector", dim: 4 },
    null,
    undefined,
  ];
  assert.deepEqual(
    fields.map((f) => isVectorField(f)),
    [true, true, false, false, false, false, false],
  );
});

test("what the load embedded is read from its record, only when the table has the columns it names", () => {
  assert.deepEqual(loadEmbeddingFrom(PASSAGES_LOAD, PASSAGES_SCHEMA), {
    column: "emb",
    source: ["name", "sections"],
  });
  // A load that embedded nothing, and no record at all.
  assert.equal(
    loadEmbeddingFrom(
      { state: "succeeded", request: { no_embed: true }, schema: { fts: [] } },
      PASSAGES_SCHEMA,
    ),
    null,
  );
  assert.equal(loadEmbeddingFrom(null, PASSAGES_SCHEMA), null);
  // A record of some other load under the name: a column, or a source, this
  // table does not have.
  assert.equal(
    loadEmbeddingFrom({ schema: { embed: { column: "vec", source: ["sections"] } } }, PASSAGES_SCHEMA),
    null,
  );
  assert.equal(
    loadEmbeddingFrom({ schema: { embed: { column: "emb", source: ["body"] } } }, PASSAGES_SCHEMA),
    null,
  );
});

test("a `vector` column the load's record says the service embedded is the vector column", () => {
  for (const card of [null, PASSAGES_CARD]) {
    const { shape, heard } = noted(PASSAGES_SCHEMA, card, PASSAGES_LOAD);
    assert.equal(shape.vectorColumn, "emb");
    assert.deepEqual(shape.vectorSource, ["name", "sections"]);
    assert.equal(shape.columns.find((c) => c.name === "emb")?.type, `vector<${PASSAGES_DIM}>`);
    assert.ok(!shape.projection.includes("emb"));
    assert.ok(!shape.scalarColumns.includes("emb"));
    assert.deepEqual(heard, []);
  }
});

test("the older `embedding` spelling reads as it did, record or not", () => {
  for (const load of [null, PASSAGES_LOAD]) {
    const shape = tableShapeFrom("articles", PASSAGES_EMBEDDING_SCHEMA, null, load);
    assert.equal(shape.vectorColumn, "emb");
    assert.deepEqual(shape.vectorSource, ["name", "sections"]);
  }
});

test("with no record naming one: the one vector column, or the one the card names, and of several unnamed none", () => {
  const two = [...PASSAGES_SCHEMA, { name: "own", type: "vector", dim: 16 }];
  // No record: the one vector column is the candidate, with no source to name.
  let { shape, heard } = noted(PASSAGES_SCHEMA, PASSAGES_CARD, null);
  assert.equal(shape.vectorColumn, "emb");
  assert.deepEqual(shape.vectorSource, []);
  assert.deepEqual(heard, []);
  ({ shape, heard } = noted(PASSAGES_SCHEMA, null, null));
  assert.equal(shape.vectorColumn, "emb");
  assert.deepEqual(heard, []);
  // Of two vector columns, the one the record says the load embedded.
  ({ shape } = noted(two, null, { schema: { embed: { column: "own", source: ["sections"] } } }));
  assert.equal(shape.vectorColumn, "own");
  // Of two that no record names: the one the card gives the vector role;
  // with no card either, neither, and why.
  ({ shape } = noted(two, PASSAGES_CARD, null));
  assert.equal(shape.vectorColumn, "emb");
  ({ shape, heard } = noted(two, null, null));
  assert.equal(shape.vectorColumn, null);
  assert.deepEqual(heard, [
    "vector column emb, own is not searched by meaning: no record of the load that made the table says the service embedded it, and nothing names one of them",
  ]);
  // A load that embedded nothing: the one vector column is still the candidate.
  ({ shape, heard } = noted(PASSAGES_SCHEMA, null, { request: { no_embed: true }, schema: {} }));
  assert.equal(shape.vectorColumn, "emb");
  assert.deepEqual(heard, []);
  // A width the schema does not give.
  ({ shape, heard } = noted([...PASSAGES_COLUMNS, { name: "emb", type: "vector" }], null, PASSAGES_LOAD));
  assert.equal(shape.vectorColumn, null);
  assert.deepEqual(heard, ["vector column emb is not searched by meaning: the schema gives it no width"]);
  // A card that does not give it the vector role.
  const scalarCard = {
    schema: PASSAGES_CARD.schema.map((c) => (c.name === "emb" ? { ...c, index: "scalar" } : c)),
  };
  ({ shape, heard } = noted(PASSAGES_SCHEMA, scalarCard, PASSAGES_LOAD));
  assert.equal(shape.vectorColumn, null);
  assert.deepEqual(heard, [
    "vector column emb is not searched by meaning: the table's card gives it the role scalar, not vector",
  ]);
});

// --- resolveTableShape and the service's check of a vector column ---------------------

/** The service's words for a column filled under another model. */
const MISMATCH =
  'column "emb" was embedded with model "model-a"; this deployment embeds with "model-b", so text cannot be queried against it';
/** What the service answers a check it ran: the nearest row. */
const NEAREST = [{ _id: 1, score: 0.26 }];
/** An articles card naming `sections` as the table's prose. */
const SECTIONS_CARD = { ...PASSAGES_CARD, text_column: "sections" };

/** A stand-in client for the articles table whose vector check answers as
 * `check` does, every read it was asked recorded. */
function service(check, fields = PASSAGES_SCHEMA, load = PASSAGES_LOAD, card = PASSAGES_CARD) {
  const checks = [];
  const asked = [];
  const db = {
    schema: async () => {
      asked.push("schema");
      return fields;
    },
    tableCard: async (table, tier, options) => {
      asked.push(["table_card", tier, options]);
      return { card };
    },
    hydrateJob: async () => {
      asked.push("hydrate");
      if (load === null) throw new PlatformError("hydrate", 404, "no hydrate job for articles");
      return load;
    },
    vectorSearchText: async (...args) => {
      checks.push(args);
      return check();
    },
  };
  return { db, checks, asked };
}

async function resolve(db, options = {}) {
  const heard = [];
  const shape = await resolveTableShape(db, "articles", "lean", undefined, true, {
    onNote: (line) => heard.push(line),
    ...options,
  });
  return { shape, heard };
}

const refused = (status, words) => async () => {
  throw new PlatformError("vector_search", status, words);
};

test("a shape is read from the schema, the card and the load's record, and the vector is checked once", async () => {
  const { db, checks, asked } = service(async () => NEAREST, PASSAGES_SCHEMA, PASSAGES_LOAD, SECTIONS_CARD);
  const { shape, heard } = await resolve(db);
  assert.deepEqual(asked, ["schema", ["table_card", "lean", {}], "hydrate"]);
  assert.equal(shape.vectorColumn, "emb");
  assert.deepEqual(shape.vectorSource, ["name", "sections"]);
  assert.equal(shape.primaryText, "sections");
  assert.deepEqual(shape.chunking, { column: "sections", indexColumn: "chunk", maxTokens: 512 });
  assert.deepEqual(heard, []);
  assert.equal(checks.length, 1);
  const [table, column, text, k] = checks[0];
  assert.deepEqual([table, column, k], ["articles", "emb", 1]);
  assert.ok(typeof text === "string" && text.length > 0);
});

test("told not to check, the service is asked nothing and the column is offered as described", async () => {
  const { db, checks } = service(refused(400, MISMATCH), PASSAGES_SCHEMA, PASSAGES_LOAD, SECTIONS_CARD);
  const { shape, heard } = await resolve(db, { checkVector: false });
  assert.equal(checks.length, 0);
  assert.equal(shape.vectorColumn, "emb");
  assert.deepEqual(heard, []);
});

test("a column the service refuses to embed a query for is not offered, in the service's words", async () => {
  for (const fields of [PASSAGES_SCHEMA, PASSAGES_EMBEDDING_SCHEMA]) {
    const { db, checks } = service(refused(400, MISMATCH), fields, PASSAGES_LOAD, SECTIONS_CARD);
    const { shape, heard } = await resolve(db);
    assert.equal(checks.length, 1);
    assert.equal(shape.vectorColumn, null);
    assert.deepEqual(shape.vectorSource, []);
    assert.deepEqual(heard, [
      `vector column emb is not searched by meaning: the service did not embed a query for it (vector_search: the service answered 400: ${MISMATCH})`,
    ]);
    // Nothing else of the shape moves: the card's text column, the rows.
    assert.equal(shape.primaryText, "sections");
    assert.ok(!shape.projection.includes("emb"));
  }
});

test("a check that could not be made is no answer: the read fails as temporary, in the service's words", async () => {
  for (const [status, words] of [
    [503, "embedding server unreachable; retry after the Retry-After seconds, once it is back"],
    [429, "too many requests"],
    [0, "request failed: connect ECONNREFUSED"],
  ]) {
    const { db } = service(refused(status, words));
    await assert.rejects(resolve(db), (err) => {
      assert.ok(err instanceof EmbeddingUnavailableError, `${status}: ${err}`);
      assert.match(
        err.message,
        /^the service cannot embed a query for articles\.emb right now \(vector_search: /,
      );
      assert.ok(err.message.includes(words));
      assert.match(err.message, /This is temporary\. .* Retry in a few seconds\.$/);
      return true;
    });
    await assert.rejects(serviceEmbedsQueries(db, "articles", "emb"), EmbeddingUnavailableError);
  }
  // The wait the service names is the wait the message gives.
  const wait = new PlatformError("vector_search", 503, "starting", { retryAfterSecs: 20 });
  assert.match(new EmbeddingUnavailableError("articles", "emb", wait).message, / Retry in 20 s\.$/);
  // An answer that will not change on its own is not thrown: a refusal is a
  // no, and a table the service does not find establishes nothing.
  assert.equal(await serviceEmbedsQueries(service(refused(400, MISMATCH)).db, "articles", "emb"), false);
  assert.equal(
    await serviceEmbedsQueries(service(refused(404, "no table")).db, "articles", "emb"),
    undefined,
  );
  assert.equal(await serviceEmbedsQueries(service(async () => NEAREST).db, "articles", "emb"), true);
});

test("the check goes through checkWith when given, and nothing is asked where there is no candidate", async () => {
  const { db } = service(async () => {
    throw new Error("not this client: the check goes through checkWith");
  });
  const viaCheck = [];
  const checkWith = {
    vectorSearchText: async (...args) => {
      viaCheck.push(args);
      return NEAREST;
    },
  };
  const { shape } = await resolve(db, { checkWith });
  assert.equal(shape.vectorColumn, "emb");
  assert.equal(viaCheck.length, 1);
  // No record of the load: the card names the one vector column, so it is
  // the candidate all the same, checked once, with no source to name.
  const unrecorded = service(async () => NEAREST, PASSAGES_SCHEMA, null);
  const { shape: bare, heard } = await resolve(unrecorded.db);
  assert.equal(unrecorded.checks.length, 1);
  assert.equal(bare.vectorColumn, "emb");
  assert.deepEqual(bare.vectorSource, []);
  assert.deepEqual(heard, []);
  // A table with no vector column at all: nothing asked, nothing said.
  const plain = service(async () => NEAREST, TRANSACTIONS_SCHEMA, { state: "succeeded", request: {} });
  const { shape: trans, heard: quiet } = await resolve(plain.db);
  assert.deepEqual(plain.checks, []);
  assert.equal(trans.vectorColumn, null);
  assert.deepEqual(quiet, []);
});

test("the candidate the descriptors give is what the check is asked about", async () => {
  assert.deepEqual(vectorCandidate(PASSAGES_SCHEMA, PASSAGES_CARD, PASSAGES_LOAD), {
    name: "emb",
    source: ["name", "sections"],
  });
  const asked = [];
  const check = {
    vectorSearchText: async (...args) => {
      asked.push(args);
      return NEAREST;
    },
  };
  assert.equal(
    await serviceEmbedsQueriesFor(check, "articles", { name: "emb", source: ["name", "sections"] }),
    true,
  );
  assert.deepEqual(
    asked.map(([table, column, , k]) => [table, column, k]),
    [["articles", "emb", 1]],
  );
  assert.equal(
    await serviceEmbedsQueriesFor({ vectorSearchText: refused(400, MISMATCH) }, "articles", {
      name: "emb",
      source: [],
    }),
    false,
  );
});

test("a table with no card yet, and one whose schema is not descriptors", async () => {
  const heardNoCard = [];
  const db = {
    schema: async () => JOBS_SCHEMA,
    tableCard: async () => {
      throw new PlatformError("table_card", 404, "no lean card for table jobs");
    },
    vectorSearchText: async () => NEAREST,
  };
  const shape = await resolveTableShape(db, "jobs", "lean", (err) => heardNoCard.push(err.message));
  assert.equal(shape.card, undefined);
  assert.equal(shape.textColumnsInferred, true);
  assert.equal(shape.primaryText, "description_html");
  assert.match(heardNoCard[0], /no lean card for table jobs/);
  // The pages flag rides beside the card, on the record.
  const paged = await resolveTableShape(
    { ...db, tableCard: async () => ({ card: { schema: [] }, pages: true }) },
    "jobs",
    "lean",
    undefined,
    false,
    { checkVector: false },
  );
  assert.equal(paged.pages, true);
  await assert.rejects(
    resolveTableShape({ ...db, schema: async () => ({ error: "no" }) }, "jobs"),
    /schema of jobs: expected the service's column descriptors/,
  );
});

test("a card at a tier the table lacks falls back to the lean one; any other failure does not", async () => {
  const asked = [];
  const heard = [];
  const db = {
    tableCard: async (table, tier, options) => {
      asked.push([tier, options]);
      if (tier === "enriched") throw new PlatformError("table_card", 404, "no enriched card for table t");
      return { card: { schema: [] } };
    },
  };
  await fetchCard(db, "t", "enriched", (line) => heard.push(line), { whole: 5, families: 2 });
  assert.deepEqual(asked, [
    ["enriched", { whole: 5, families: 2 }],
    ["lean", { whole: 5, families: 2 }],
  ]);
  assert.match(heard[0], /^no enriched card for t .*using the lean card$/);
  const down = {
    tableCard: async () => {
      throw new PlatformError("table_card", 503, "the database is starting");
    },
  };
  await assert.rejects(fetchCard(down, "t", "enriched"), /the database is starting/);
});

// --- text, passages, documents, links ---------------------------------------------------

test("the card's prose column comes ahead of the pick by name, where the engine can search it", () => {
  const shapeWith = (textColumn) =>
    tableShapeFrom("articles", PASSAGES_SCHEMA, { ...PASSAGES_CARD, text_column: textColumn }, PASSAGES_LOAD);
  assert.equal(shapeWith(undefined).primaryText, "abstract");
  assert.equal(shapeWith("url").primaryText, "abstract");
  const shape = shapeWith("sections");
  assert.equal(shape.primaryText, "sections");
  // The rest of the shape does not move.
  assert.deepEqual(shape.textColumns, shapeWith(undefined).textColumns);
  assert.equal(shape.vectorColumn, "emb");
});

test("the chunking is read from the load's record, only when the table has its columns", () => {
  const load = { request: { chunk: { column: "sections", max_tokens: 512, markdown: false } } };
  assert.deepEqual(chunkingFrom(load, PASSAGES_SCHEMA), {
    column: "sections",
    indexColumn: "chunk",
    maxTokens: 512,
  });
  // A numbering column the request named.
  const named = { request: { chunk: { column: "sections", index_column: "part" } } };
  assert.deepEqual(chunkingFrom(named, [...PASSAGES_SCHEMA, { name: "part", type: "i32" }]), {
    column: "sections",
    indexColumn: "part",
    maxTokens: null,
  });
  // The table lacks the numbering column the record implies: nothing sure.
  assert.equal(chunkingFrom(named, PASSAGES_SCHEMA), null);
  // A load that cut nothing, and no record at all.
  assert.equal(chunkingFrom({ request: { table: "t" } }, PASSAGES_SCHEMA), null);
  assert.equal(chunkingFrom(null, PASSAGES_SCHEMA), null);
  assert.equal(tableShapeFrom("t", PASSAGES_SCHEMA).chunking, undefined);
  // What a row is, said once; nothing for a table loaded one row per record.
  assert.equal(chunkingNote(undefined), "");
  const note = chunkingNote(chunkingFrom(load, PASSAGES_SCHEMA));
  assert.match(note, /passages of up to 512 tokens, one row each, numbered by chunk from 0/);
});

test("a table with a path column and text holds documents, ordered by the load's numbering column", () => {
  const fields = [
    { name: "content", type: "large_utf8" },
    { name: "path", type: "large_utf8" },
    { name: "title", type: "large_utf8" },
    { name: "chunk", type: "i32" },
  ];
  const load = { request: { chunk: { column: "content", max_tokens: 512 } } };
  assert.deepEqual(tableShapeFrom("docs", fields, null, load).document, {
    pathColumn: "path",
    textColumn: "content",
    orderColumn: "chunk",
  });
  // No record of the load: the default numbering column, when the table has it.
  assert.equal(tableShapeFrom("docs", fields).document.orderColumn, "chunk");
  // A table of records: no numbering column, a suffixed path column.
  const records = tableShapeFrom("notes", [
    { name: "file_path", type: "utf8" },
    { name: "body", type: "large_utf8" },
  ]);
  assert.deepEqual(records.document, { pathColumn: "file_path", textColumn: "body", orderColumn: null });
  // No path column, or no text to read: no documents.
  assert.equal(JOBS.document, undefined);
  assert.equal(tableShapeFrom("t", [{ name: "path", type: "utf8" }]).document, undefined);
});

test("the link and the title are read off the columns' names, a bare name before a suffixed one", () => {
  const passages = tableShapeFrom("articles", PASSAGES_SCHEMA);
  assert.deepEqual([passages.linkColumn, passages.titleColumn], ["url", "name"]);
  assert.deepEqual([JOBS.linkColumn, JOBS.titleColumn], ["apply_url", "title"]);
  const both = tableShapeFrom("t", [
    { name: "image_url", type: "utf8" },
    { name: "url", type: "large_utf8" },
    { name: "display_name", type: "utf8" },
  ]);
  assert.deepEqual([both.linkColumn, both.titleColumn], ["url", "display_name"]);
  // Only a text column holds a link.
  assert.equal(tableShapeFrom("t", [{ name: "url", type: "i64" }]).linkColumn, null);
  assert.equal(tableShapeFrom("chunks", CHUNKS_SCHEMA).linkColumn, null);
});

test("a table with no full-text column has no text column, carded or not, and keys rows by its own id", () => {
  const uncarded = tableShapeFrom("transactions", TRANSACTIONS_SCHEMA);
  // The optimizer's card for such a table names every column scalar.
  const carded = tableShapeFrom("transactions", TRANSACTIONS_SCHEMA, {
    schema: TRANSACTIONS_SCHEMA.map((f) => ({ name: f.name, index: "scalar" })),
  });
  for (const shape of [uncarded, carded]) {
    assert.deepEqual(shape.textColumns, []);
    assert.equal(shape.primaryText, "");
    assert.equal(shape.vectorColumn, null);
    assert.equal(shape.linkColumn, null);
    assert.equal(shape.keyColumn, "trans_id");
    assert.equal(shape.document, undefined);
  }
});

// --- a wide table's card, and several tables sharing a budget -----------------------------

const EVENT_COLUMNS = 400;
/** A table of events: a few plain columns, a family of hundreds of
 * `property_<n>` columns, and a list column with no value in any row. */
const EVENTS_SCHEMA = [
  { name: "visitorid", type: "utf8" },
  { name: "eventtype", type: "utf8" },
  { name: "title", type: "large_utf8" },
  { name: "title_visitor_permission_summary", type: "large_utf8" },
  { item: "utf8", name: "toolsused", type: "list" },
  ...Array.from({ length: EVENT_COLUMNS }, (_, i) => ({ name: `property_${i}`, type: "utf8" })),
  { name: "emb", type: "embedding", source: ["title"] },
];
/** Its card as the service lays it out within a budget: the plain columns
 * whole, the family and the empty column as entries, the prose column named. */
const EVENTS_CARD = {
  table: "events",
  rows: 100,
  text_column: "title",
  schema: [
    { name: "visitorid", type: "Utf8", index: "scalar", count: 100 },
    { name: "eventtype", type: "Utf8", index: "scalar", count: 100 },
    { name: "title_visitor_permission_summary", type: "LargeUtf8", index: "fts", count: 90 },
    { name: "title", type: "LargeUtf8", index: "fts", count: 10 },
    { name: "property_*", type: "Utf8", index: "scalar", description: "400 columns named property_<n>" },
    { name: "(empty columns)", type: "List(Utf8)", index: "scalar", count: 0, description: "toolsused" },
  ],
};

test("a card entry that stands for many columns is told from one that names a column", () => {
  assert.deepEqual(
    EVENTS_CARD.schema.map((c) => isMapEntry(c)),
    [false, false, false, false, true, true],
  );
});

test("the whole columns are shared among the tables, floors included", () => {
  // Two wide tables: an even share. A narrow table beside a wide one takes
  // what it has and leaves the rest. Floors past the budget grow the text
  // by a floor a table.
  assert.deepEqual(wholeAllowances([4865, 4692], 200, 20), [100, 100]);
  assert.deepEqual(wholeAllowances([3, 4865], 200, 20), [3, 197]);
  assert.deepEqual(wholeAllowances(Array(12).fill(5000), 200, 20), Array(12).fill(20));
  assert.equal(familiesAllowance(5, 20, 4), 4);
  assert.equal(familiesAllowance(1, 20, 4), 20);
  assert.equal(familiesAllowance(12, 20, 4), 4);
});

test("every table's schema is read first, once, and each gets its share", async () => {
  const asked = [];
  const db = {
    schema: async (table) => {
      asked.push(table);
      if (table === "unreadable") throw new Error("no such table");
      return table === "wide" ? EVENTS_SCHEMA : EVENTS_SCHEMA.slice(0, 3);
    },
  };
  const { layouts, failures } = await cardLayouts(db, ["wide", "narrow", "unreadable"]);
  assert.deepEqual(asked, ["wide", "narrow", "unreadable"]);
  assert.equal(layouts.get("narrow").whole, 3);
  assert.equal(layouts.get("narrow").families, 10);
  assert.equal(layouts.get("wide").whole, 197);
  assert.equal(layouts.get("wide").families, 10);
  assert.equal(layouts.get("wide").fields, EVENTS_SCHEMA);
  assert.equal(layouts.has("unreadable"), false);
  // The one read's error, for the caller to report; not asked a second time.
  assert.equal(failures.get("unreadable")?.message, "no such table");
});

test("the column a laid-out card names as the table's prose is searched, over one named like text", () => {
  const events = tableShapeFrom("events", EVENTS_SCHEMA, EVENTS_CARD);
  assert.deepEqual(events.textColumns, ["title", "title_visitor_permission_summary"]);
  assert.equal(events.primaryText, "title");
  assert.equal(
    tableShapeFrom("events", EVENTS_SCHEMA, { ...EVENTS_CARD, text_column: undefined }).primaryText,
    "title_visitor_permission_summary",
  );
  assert.equal(events.vectorColumn, "emb");
});

test("the database's other tables are every one the service lists but the given one", async () => {
  const listed = { listTables: async () => ["accounts", "transactions", "loans", "districts"] };
  const heard = [];
  assert.deepEqual(await databaseTables(listed, "transactions", (line) => heard.push(line)), [
    "accounts",
    "loans",
    "districts",
  ]);
  assert.deepEqual(heard, []);
  const refusing = {
    listTables: async () => {
      throw new PlatformError("list_tables", 503, "the database is starting");
    },
  };
  assert.deepEqual(await databaseTables(refusing, "transactions", (line) => heard.push(line)), []);
  assert.deepEqual(heard, [
    "the database's tables could not be listed, so transactions is described alone: list_tables: the service answered 503: the database is starting",
  ]);
});

test("a find's snippet of a long text is the window around its words, not the text's head", () => {
  const filler = "the deploy log says worker finished batch cleanly. ".repeat(200);
  const text = `${filler}THE-K2-CODEWORD is HERON-ALPHA and nothing else. ${filler}`;
  const head = snippet(text);
  assert.ok(!head.includes("HERON-ALPHA"), "without words, the head as before");
  const found = snippet(text, "content", ["HERON-ALPHA", "HERON", "ALPHA"]);
  assert.ok(found.includes("HERON-ALPHA"), "the matched words are in the snippet");
  assert.ok(found.startsWith("...") && found.endsWith("..."), "both cuts are marked");
  assert.ok(found.length <= SNIPPET_CHARS + 6);
  // Words inside the head keep the head; words in no snippet keep it too.
  assert.equal(snippet(text, "content", ["deploy"]), head);
  assert.equal(snippet(text, "content", ["absent-word"]), head);
  // The whole query wins over an earlier lone word.
  const early = `ALPHA ${filler}HERON-ALPHA ${filler}`;
  assert.ok(snippet(early, "content", ["HERON-ALPHA", "HERON", "ALPHA"]).includes("HERON-ALPHA"));
});

test("a find's snippet matches whole words, on the text as written", () => {
  const pad = (n) => "x ".repeat(n / 2);
  // "log" inside "catalog" is no match: the window is around the word itself.
  const text = `${pad(5000)}catalog ${pad(15000)}the log line ${pad(5000)}`;
  const got = snippet(text, "content", ["log"]);
  assert.ok(got.includes("the log line"), "the whole word is shown");
  // A lowercasing that changes length moves nothing: the position is found on the text itself.
  const dotted = `${"\u0130".repeat(4000)} ${pad(4000)}the HERON-ALPHA mark ${pad(4000)}`;
  assert.ok(snippet(dotted, "content", ["HERON-ALPHA", "HERON", "ALPHA"]).includes("the HERON-ALPHA mark"));
});

test("a find's snippet of several words shows the deepest one when the head misses it", () => {
  const pad = (n) => "x ".repeat(n / 2);
  const text = `deploy started ${pad(20000)}HERON was seen ${pad(5000)}`;
  const got = snippet(text, "content", ["deploy HERON", "deploy", "HERON"]);
  assert.ok(got.includes("HERON was seen"), "the word past the cut is shown");
  // Every word in the head: the head stands.
  const early = `deploy HERON-ish but HERON here ${pad(20000)}`;
  assert.equal(snippet(early, "content", ["deploy HERON", "deploy", "HERON"]), snippet(early));
});
