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
import { RESULT_CHAR_BUDGET, fitResult, ok, sentSize, toText } from "../dist/tools/context.js";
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

test("rows past the budget leave the last rows out, and say the OFFSET that returns them", () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ id: `M${i}`, subject: "s".repeat(300) }));
  const paged = pageRows({ rows, took_ms: 1 }, RESULT_CHAR_BUDGET);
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

test("statements sent together share the budget", () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ id: `M${i}`, subject: "s".repeat(300) }));
  const half = pageRows({ rows, took_ms: 1 }, RESULT_CHAR_BUDGET / 2);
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
