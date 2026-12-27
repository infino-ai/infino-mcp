// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Every tool result is held under the size an MCP client shows the model
// whole (RESULT_CHAR_BUDGET): past about 50,000 characters Claude Code and
// Hermes keep a result in a file and hand the model its path. What a result
// leaves out is named with the call that fetches it.
// Requires `npm run build` first (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { RESULT_CHAR_BUDGET, batched, fitResult, ok, sentSize, toText } from "../dist/tools/context.js";
import { fitCards } from "../dist/tools/agent.js";
import { pageRows } from "../dist/tools/sql.js";

/** A service card of `columns` columns, each about `width` characters as sent. */
const card = (table, columns, width) => ({
  table,
  rows: 10,
  schema: Array.from({ length: columns }, (_, i) => ({
    name: `${table}_c${i}`,
    description: "d".repeat(width),
  })),
});

test("the budget is under the 50,000 characters past which a client keeps a result in a file", () => {
  assert.ok(RESULT_CHAR_BUDGET < 50_000);
  // A client that escapes the result into a JSON string inside a notice, as
  // Hermes does, still counts it under 50,000.
  const rows = Array.from({ length: 2_000 }, (_, i) => ({ id: `r${i}`, body: `line "${i}"\nnext` }));
  const sent = ok({ rows }).content[0].text;
  assert.ok(sent.length <= RESULT_CHAR_BUDGET);
  assert.ok(
    JSON.stringify({ result: sent }).length + 400 < 50_000,
    String(JSON.stringify({ result: sent }).length),
  );
});

test("cards that fit come as they are", () => {
  const result = { question: "q", cards: { dataset: "d", tables: [card("a", 3, 100)] } };
  assert.deepEqual(fitCards(result), result);
});

test("cards past the budget keep the ranked tables that fit, and name the call for each one left out", () => {
  const tables = ["messages", "conversations", "attachments", "memory", "traces"].map((t) =>
    card(t, 20, 600),
  );
  const fitted = fitCards({ question: "q", cards: { dataset: "d", tables } });
  assert.ok(sentSize(fitted) <= RESULT_CHAR_BUDGET, String(sentSize(fitted)));
  const kept = fitted.cards.tables.map((t) => t.table);
  // Kept in the service's order, most relevant first.
  assert.equal(kept[0], "messages");
  assert.deepEqual(
    kept,
    ["messages", "conversations", "attachments", "memory", "traces"].slice(0, kept.length),
  );
  // Every table is either kept whole, cut with its missing columns named, or named with its call.
  const named = fitted.left_out.map((e) => e.table);
  for (const t of ["messages", "conversations", "attachments", "memory", "traces"]) {
    assert.ok(kept.includes(t) || named.includes(t), t);
  }
  for (const entry of fitted.left_out) {
    assert.match(
      entry.call,
      new RegExp(`infino_describe_columns with table "${entry.table}" and your question`),
    );
  }
});

test("a database of many tables keeps the cards the question ranked, with their rules, and names five of the rest", () => {
  const rules = ["Amounts are in cents."];
  const tables = ["logins", "sessions"].map((t) => ({ ...card(t, 11, 600), data_source: { rules } }));
  // A line for every table the ranking did not pick: alone, past the budget.
  const rest = Array.from({ length: 142 }, (_, i) => ({ table: `t${i}`, rows: 10, about: "a".repeat(260) }));
  const other_tables = { note: "judged least relevant", tables: rest };
  assert.ok(sentSize(other_tables) > RESULT_CHAR_BUDGET);
  const fitted = fitCards({ question: "q", cards: { dataset: "d", tables, other_tables } });
  assert.ok(sentSize(fitted) <= RESULT_CHAR_BUDGET, String(sentSize(fitted)));
  assert.deepEqual(fitted.cards.tables, tables);
  assert.equal(fitted.left_out, undefined);
  // The first the service lists, best first, and how many more there are.
  assert.deepEqual(fitted.cards.other_tables, {
    note: "judged least relevant",
    tables: rest.slice(0, 5),
    more: 137,
  });
});

test("a table that does not fit whole keeps the columns that fit, and names the rest", () => {
  const big = card("messages", 60, 1_000);
  const fitted = fitCards({ question: "q", cards: { dataset: "d", tables: [big, card("traces", 5, 100)] } });
  assert.ok(sentSize(fitted) <= RESULT_CHAR_BUDGET);
  const part = fitted.cards.tables[0];
  assert.equal(part.table, "messages");
  assert.ok(part.schema.length > 0 && part.schema.length < 60);
  const cut = fitted.left_out.find((e) => e.table === "messages");
  assert.equal(part.schema.length + cut.columns.length, 60, "every column is kept or named");
  assert.equal(cut.columns[0], `messages_c${part.schema.length}`);
  assert.ok(fitted.left_out.some((e) => e.table === "traces"));
});

test("a table whose joins leave no room for a column keeps its columns, and names infino_join_keys for the joins", () => {
  const wide = card("events", 40, 1_000);
  wide.joins = Array.from({ length: 300 }, (_, i) => ({
    from_table: "events",
    from_column: `c${i}`,
    to_table: i % 2 ? "accounts" : "visitors",
    to_column: "id",
    inclusion: 1,
    coverage: 0.5,
    verified: true,
  }));
  assert.ok(toText(wide.joins).length > RESULT_CHAR_BUDGET, "the joins alone pass the budget");
  const fitted = fitCards({ question: "q", cards: { dataset: "d", tables: [wide] } });
  assert.ok(sentSize(fitted) <= RESULT_CHAR_BUDGET);
  const part = fitted.cards.tables[0];
  assert.equal(part.table, "events");
  assert.ok(!("joins" in part), "the joins are left out");
  assert.ok(part.schema.length > 0, "the columns that fit are kept");
  const entry = fitted.left_out.find((e) => e.table === "events");
  assert.deepEqual(entry.joins.sort(), ["accounts", "visitors"]);
  assert.match(entry.joins_call, /^infino_join_keys with tables \["events", /);
  assert.equal(part.schema.length + (entry.columns?.length ?? 0), 40, "every column is kept or named");
});

test("joins that fit but leave no room for a column are left out, and the column kept", () => {
  const events = card("events", 3, 8_000);
  events.joins = Array.from({ length: 120 }, (_, i) => ({
    from_table: "events",
    from_column: `c${i}`,
    to_table: i % 2 ? "accounts" : "visitors",
    to_column: "id",
    inclusion: 1,
    coverage: 0.5,
    verified: true,
  }));
  // The card with its joins and no column fits; with its first column it does not.
  const joins = sentSize({ question: "q", cards: { dataset: "d", tables: [{ ...events, schema: [] }] } });
  assert.ok(joins > 30_000 && joins < 36_000, `about 33k characters of joins as sent: ${joins}`);
  assert.ok(joins + 8_000 > RESULT_CHAR_BUDGET);
  const fitted = fitCards({ question: "q", cards: { dataset: "d", tables: [events] } });
  assert.ok(sentSize(fitted) <= RESULT_CHAR_BUDGET);
  // The table is kept, with columns, rather than left out whole.
  assert.equal(fitted.cards.tables.length, 1);
  const part = fitted.cards.tables[0];
  assert.equal(part.table, "events");
  assert.ok(!("joins" in part), "the joins are left out");
  assert.ok(part.schema.length > 0, "a column is kept");
  const entry = fitted.left_out.find((e) => e.table === "events");
  assert.deepEqual(entry.joins.sort(), ["accounts", "visitors"]);
  assert.match(entry.joins_call, /^infino_join_keys with tables \["events", /);
  assert.equal(part.schema.length + (entry.columns?.length ?? 0), 3, "every column is kept or named");
});

test("rows past the budget leave the last rows out, and say the OFFSET that returns them", () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ id: `M${i}`, subject: "s".repeat(300) }));
  const paged = pageRows({ rows, took_ms: 1 }, RESULT_CHAR_BUDGET, { code: "SELECT * FROM m ORDER BY id" });
  assert.ok(sentSize(paged) <= RESULT_CHAR_BUDGET);
  const shown = paged.rows.length;
  assert.ok(shown > 0 && shown < 300);
  assert.deepEqual(paged.rows, rows.slice(0, shown));
  assert.match(paged.more, new RegExp(`^${300 - shown} of 300 rows were left out`));
  assert.match(paged.more, new RegExp(`OFFSET ${shown} added`));
  // Rows that fit come as they are.
  const small = { rows: rows.slice(0, 3), took_ms: 1 };
  assert.deepEqual(pageRows(small, RESULT_CHAR_BUDGET), small);
});

const WIDE_ROWS = Array.from({ length: 300 }, (_, i) => ({ id: `M${i}`, subject: "s".repeat(300) }));

test("a statement with its own LIMIT is told the LIMIT that keeps the next page inside it", () => {
  const paged = pageRows({ rows: WIDE_ROWS, took_ms: 1 }, RESULT_CHAR_BUDGET, {
    code: "SELECT id, subject FROM m ORDER BY id LIMIT 300",
  });
  const shown = paged.rows.length;
  assert.match(paged.more, new RegExp(`LIMIT ${300 - shown} OFFSET ${shown},`));
  // An OFFSET the statement has is added to.
  const later = pageRows({ rows: WIDE_ROWS, took_ms: 1 }, RESULT_CHAR_BUDGET, {
    code: "SELECT id, subject FROM m ORDER BY id LIMIT 300 OFFSET 600",
  });
  const next = later.rows.length;
  assert.match(later.more, new RegExp(`LIMIT ${300 - next} OFFSET ${600 + next},`));
  // A LIMIT inside a subquery is not the statement's; a LIMIT it cannot read is lowered by the rows returned.
  const inner = pageRows({ rows: WIDE_ROWS, took_ms: 1 }, RESULT_CHAR_BUDGET, {
    code: "SELECT * FROM (SELECT * FROM m ORDER BY id LIMIT 300) s ORDER BY id",
  });
  assert.match(inner.more, new RegExp(`OFFSET ${inner.rows.length} added \\(to any OFFSET it has`));
  assert.doesNotMatch(inner.more, /LIMIT/);
  const unread = pageRows({ rows: WIDE_ROWS, took_ms: 1 }, RESULT_CHAR_BUDGET, {
    code: "SELECT * FROM m ORDER BY id LIMIT 150 + 150",
  });
  assert.match(unread.more, new RegExp(`its LIMIT lowered by ${unread.rows.length}`));
});

test("a statement with no ORDER BY is told its rows have no stable order to page", () => {
  for (const code of [
    "SELECT id, subject FROM m",
    // An ORDER BY inside a subquery or a quoted text orders nothing outside it.
    "WITH s AS (SELECT * FROM m ORDER BY id) SELECT * FROM s",
    "SELECT * FROM m WHERE subject = 'order by id'",
  ]) {
    const paged = pageRows({ rows: WIDE_ROWS, took_ms: 1 }, RESULT_CHAR_BUDGET, { code });
    assert.match(paged.more, /has no ORDER BY, so its rows have no stable order to page by OFFSET/, code);
    assert.match(paged.more, /add an ORDER BY/, code);
  }
});

test("rows the grader ordered are not offered OFFSET paging", () => {
  const paged = pageRows({ rows: WIDE_ROWS, took_ms: 1 }, RESULT_CHAR_BUDGET, {
    code: "SELECT id, subject FROM m ORDER BY id LIMIT 300",
    reranked: true,
  });
  assert.ok(paged.rows.length > 0 && paged.rows.length < 300);
  assert.match(
    paged.more,
    /in the order the service's grader gave them for the question, which OFFSET does not page/,
  );
  assert.doesNotMatch(paged.more, /Run the statement again with/);
});

test("a field too large to fit beside any rows is left out and named, never paged by OFFSET 0", () => {
  const rows = [
    { id: "a", n: 1 },
    { id: "b", n: 2 },
  ];
  const validation = { valid: false, missing: Array.from({ length: 4_000 }, (_, i) => `term ${i}`) };
  assert.ok(sentSize(validation) > RESULT_CHAR_BUDGET);
  const paged = pageRows({ rows, validation, took_ms: 1 }, RESULT_CHAR_BUDGET, {
    code: "SELECT id, n FROM t ORDER BY id",
  });
  assert.ok(sentSize(paged) <= RESULT_CHAR_BUDGET);
  assert.deepEqual(paged.rows, rows, "every row is kept");
  assert.ok(!("validation" in paged));
  assert.match(
    paged.too_large,
    /^`validation` \(\d+ characters\) was left out to keep the result under 40000/,
  );
  assert.match(paged.too_large, /no smaller page of rows would make room for it/);
  assert.ok(!("more" in paged), "no rows were left out, so none are offered");
  // The tools' generic fit does the same for any other field.
  const hits = Array.from({ length: 3 }, (_, i) => ({ id: i }));
  const connected = Array.from({ length: 2_000 }, (_, i) => ({ table: "notes", id: `n${i}` }));
  const fitted = fitResult({ table: "docs", hits, connected, took_ms: 1 });
  assert.ok(sentSize(fitted) <= RESULT_CHAR_BUDGET);
  assert.deepEqual(fitted.hits, hits);
  assert.match(fitted.too_large, /^`connected` \(\d+ characters\) was left out/);
});

test("a first row that alone passes the budget is not offered OFFSET 0", () => {
  const rows = [
    { id: "a", body: "b".repeat(60_000) },
    { id: "b", body: "short" },
  ];
  const paged = pageRows({ rows, took_ms: 1 }, RESULT_CHAR_BUDGET, { code: "SELECT * FROM t ORDER BY id" });
  assert.ok(sentSize(paged) <= RESULT_CHAR_BUDGET);
  assert.equal(paged.rows.length, 0);
  assert.match(paged.more, /^2 of 2 rows were left out/);
  assert.match(paged.more, /The first row alone passes that, so no OFFSET returns it/);
  assert.doesNotMatch(paged.more, /OFFSET 0/);
  const hits = rows.map((r) => ({ ...r }));
  const fitted = fitResult({ table: "docs", hits, took_ms: 1 });
  assert.match(fitted.more, /The first of them alone passes that, so no smaller page returns it/);
});

test("statements sent together share the budget", () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ id: `M${i}`, subject: "s".repeat(300) }));
  const half = pageRows({ rows, took_ms: 1 }, RESULT_CHAR_BUDGET / 2, { code: "SELECT * FROM m" });
  assert.ok(sentSize(half) <= RESULT_CHAR_BUDGET / 2);
});

test("any other tool's result past the budget keeps the first entries of its longest list, and says how to ask for the rest", () => {
  const hits = Array.from({ length: 100 }, (_, i) => ({ id: i, body: "b".repeat(2_000) }));
  const fitted = fitResult({ table: "docs", hits, took_ms: 1 });
  assert.ok(sentSize(fitted) <= RESULT_CHAR_BUDGET);
  assert.deepEqual(fitted.hits, hits.slice(0, fitted.hits.length));
  assert.match(fitted.more, new RegExp(`^${100 - fitted.hits.length} of 100 hits were left out`));
  // ok() sends what fitResult keeps.
  assert.equal(ok({ table: "docs", hits, took_ms: 1 }).content[0].text, toText(fitted));
  // A result with no list of rows comes as it is.
  const record = { table: "docs", text: "t".repeat(60_000) };
  assert.deepEqual(fitResult(record), record);
});

/** A statement's rows: `n` rows of five short columns. */
const shortRows = (n, tag) =>
  Array.from({ length: n }, (_, i) => ({ id: `${tag}${i}`, a: "x", b: i, c: "yy", d: true }));

test("statements sent together each keep their result, and the batch as sent fits the budget", async () => {
  for (const n of [2, 3, 5]) {
    const queries = Array.from({ length: n }, (_, i) => `SELECT * FROM t${i} ORDER BY id`);
    // As infino_sql does: each statement fitted to its share, measured as its entry of the batch.
    const handler = batched("sql", async ({ query, share }) =>
      ok(
        pageRows({ rows: shortRows(2_000, query.slice(-2)), took_ms: 1 }, RESULT_CHAR_BUDGET / (share ?? 1), {
          code: query,
          ...(share === undefined ? {} : { inBatch: query }),
        }),
      ),
    );
    const sent = (await handler({ queries })).content[0].text;
    const body = JSON.parse(sent);
    assert.ok(JSON.stringify(sent).length <= RESULT_CHAR_BUDGET, `${n}: ${JSON.stringify(sent).length}`);
    assert.deepEqual(
      body.results.map((r) => r.query),
      queries,
      `${n}: every statement keeps its entry`,
    );
    for (const entry of body.results) {
      assert.ok(entry.rows.length > 0, `${n}: ${entry.query} keeps rows`);
      assert.match(entry.more, new RegExp(`^${2_000 - entry.rows.length} of 2000 rows were left out`));
      assert.match(entry.more, new RegExp(`OFFSET ${entry.rows.length}`));
    }
  }
});

test("a batch of results with no share of their own is cut within each entry, never by leaving one out", async () => {
  const queries = ["alpha", "beta", "gamma"];
  const handler = batched("hybrid_search", async ({ query }) =>
    ok({ table: "docs", query, hits: shortRows(2_000, query), took_ms: 1 }),
  );
  const sent = (await handler({ queries })).content[0].text;
  assert.ok(JSON.stringify(sent).length <= RESULT_CHAR_BUDGET);
  const body = JSON.parse(sent);
  assert.deepEqual(
    body.results.map((r) => r.query),
    queries,
  );
  for (const entry of body.results) {
    assert.ok(entry.hits.length > 0, entry.query);
    assert.deepEqual(entry.hits, shortRows(2_000, entry.query).slice(0, entry.hits.length));
    // Counted from the 2,000 the search returned, though the tool's own result was cut first.
    assert.match(entry.more, new RegExp(`^${2_000 - entry.hits.length} of 2000 hits were left out`));
    assert.match(entry.more, /fewer `queries` in one call/);
  }
  // A small entry beside large ones comes whole.
  const mixed = batched("hybrid_search", async ({ query }) =>
    ok({ table: "docs", query, hits: shortRows(query === "small" ? 3 : 2_000, query), took_ms: 1 }),
  );
  const out = JSON.parse((await mixed({ queries: ["big", "small"] })).content[0].text);
  assert.deepEqual(out.results[1].hits, shortRows(3, "small"));
  assert.ok(!("more" in out.results[1]));
});
