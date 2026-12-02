// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What a statement's rows gain and lose before a caller reads them: the
// verdict's facts about a ranked aggregate fold into the rows and leave the
// verdict carrying the note alone, a wide result is held to a budget without
// dropping a row, and an ordered result's rows can be numbered.
// Requires `npm run build` first (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SQL_CELL_CHAR_CAP,
  budgetSqlRows,
  foldValidationFacts,
  ordersRows,
  rankRows,
  sqlBudgetHint,
} from "../dist/platform/facts.js";
import { jsonify } from "../dist/platform/json.js";

const size = (row) => jsonify(row).length;

// --- the budget ---------------------------------------------------------------

test("the budget keeps every row: text cut at the cap while it lasts, short cells alone past it", () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    path: `logs/run-${i}.log`,
    start_line: i * 60 + 1,
    content: "x".repeat(SQL_CELL_CHAR_CAP + 500),
  }));
  // Each capped row costs the cap and about 100 characters more; a budget of
  // three caps and 500 carries three with their text and the other 37 as keys.
  const { rows: held, budget } = budgetSqlRows(rows, size, 3 * SQL_CELL_CHAR_CAP + 500);
  assert.equal(held.length, 40);
  assert.deepEqual(budget, { cutCells: 40, keysOnly: 37 });
  assert.ok(String(held[0].content).startsWith("x".repeat(SQL_CELL_CHAR_CAP)));
  assert.match(String(held[0].content), /\[cut: 500 more characters\]/);
  assert.deepEqual(held[3], { path: "logs/run-3.log", start_line: 181 });
  const hint = sqlBudgetHint(40, budget);
  assert.match(hint, /37 of 40 rows carry their keys and short cells only/);
  assert.match(hint, /40 long text cells were cut/);
});

test("a small result is left exactly as it was, with no hint", () => {
  const rows = [
    { path: "a.rs", n: 3n },
    { path: "b.rs", n: 1n },
  ];
  const { rows: held, budget } = budgetSqlRows(rows, size);
  assert.deepEqual(held, rows);
  assert.equal(sqlBudgetHint(2, budget), null);
});

test("a single row wider than the budget still carries its (cut) text", () => {
  const { rows: held, budget } = budgetSqlRows([{ path: "a.log", content: "y".repeat(50_000) }], size, 100);
  assert.equal(held.length, 1);
  assert.equal(budget.keysOnly, 0);
  assert.ok(String(held[0].content).length < SQL_CELL_CHAR_CAP + 60);
});

// --- the rank -----------------------------------------------------------------

const ORDERED = [
  { path: "a", n: 3 },
  { path: "b", n: 2 },
  { path: "c", n: 1 },
];

test("an ordered result's rows are numbered with their place, rank first", () => {
  const ranked = rankRows(
    ORDERED,
    "SELECT path, COUNT(*) AS n FROM chunks GROUP BY path\n  ORDER BY n DESC LIMIT 3",
  );
  assert.deepEqual(
    ranked.map((r) => r.rank),
    [1, 2, 3],
  );
  assert.equal(Object.keys(ranked[0])[0], "rank");
  assert.ok(!("rank" in ORDERED[0]), "the input is not mutated");
});

test("an unordered result, a single row, and rows that already carry a rank are left alone", () => {
  assert.deepEqual(rankRows(ORDERED, "SELECT path, COUNT(*) AS n FROM chunks GROUP BY path"), ORDERED);
  assert.deepEqual(rankRows([ORDERED[0]], "SELECT path FROM chunks ORDER BY path"), [ORDERED[0]]);
  const own = [
    { rank: 7, path: "a" },
    { rank: 9, path: "b" },
  ];
  assert.deepEqual(rankRows(own, "SELECT rank, path FROM t ORDER BY rank"), own);
  assert.equal(ordersRows("select 1 order\n by 1"), true);
  assert.equal(ordersRows("select 1"), false);
});

// --- the facts ----------------------------------------------------------------

const GROUPED = [
  { path: "src/vector/reader.rs", ranked_lines: 1089, chunks: 17 },
  { path: "src/fts/builder.rs", ranked_lines: 407, chunks: 8 },
  { path: "docs/unknown.md", ranked_lines: 12, chunks: 1 },
];
const VERDICT = {
  valid: true,
  check: "aggregate",
  group_column: "path",
  groups: [
    { value: "src/vector/reader.rs", file_lines: 11847, term_lines: { bm25: 0, vector: 210 } },
    { value: "src/fts/builder.rs", file_lines: 5089, term_lines: { bm25: 41, vector: 0 } },
  ],
  note: "what the columns measure",
};

test("each group's length and term lines are added to the rows that name it, and the rest kept", () => {
  const { rows: folded, verdict: shown } = foldValidationFacts(GROUPED, VERDICT);
  assert.deepEqual(folded[0], { ...GROUPED[0], file_lines: 11847, term_lines: { bm25: 0, vector: 210 } });
  assert.equal(folded[1].file_lines, 5089);
  assert.deepEqual(folded[1].term_lines, { bm25: 41, vector: 0 });
  // A row whose group has no facts is untouched.
  assert.deepEqual(folded[2], GROUPED[2]);
  // The facts are in the rows now; the verdict keeps the note that says what
  // they measure, not a second copy of them.
  assert.deepEqual(shown, {
    valid: true,
    check: "aggregate",
    group_column: "path",
    note: "what the columns measure",
  });
  // Neither input is mutated.
  assert.ok(!("file_lines" in GROUPED[0]));
  assert.equal(VERDICT.groups.length, 2);
});

test("rows and verdict are left alone when there are no facts", () => {
  const plain = { valid: true, check: "unchecked" };
  assert.deepEqual(foldValidationFacts(GROUPED, plain), { rows: GROUPED, verdict: plain });
  assert.deepEqual(foldValidationFacts(GROUPED, undefined), { rows: GROUPED, verdict: undefined });
  const empty = { ...VERDICT, groups: [] };
  assert.deepEqual(foldValidationFacts(GROUPED, empty), { rows: GROUPED, verdict: empty });
});

test("group values are matched as text, since JSON carries a group either way", () => {
  const { rows: folded } = foldValidationFacts([{ id: 7, n: 3 }], {
    group_column: "id",
    groups: [{ value: "7", file_lines: 40 }],
  });
  assert.equal(folded[0].file_lines, 40);
});
