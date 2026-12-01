// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The parts of the join check a statement is read with: which tables it
// names or reaches, the aliases it gives them, whether a key's predicate is
// written in it either way round, and what the check asks for and says when
// it refuses. Unit-level over the built module.
// Requires `npm run build` first (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aliasesOf,
  joinGate,
  joinRefusal,
  joinsTables,
  predicateHolds,
  tablesNamed,
  tablesReached,
  withoutGraphCalls,
} from "../dist/join-gate.js";

const TABLES = ["chunks", "issues", "chunks_logs"];
const BY_ID = {
  from_table: "chunks_logs",
  to_table: "issues",
  predicate: "chunks_logs.issue_id = issues.issue_id",
};
const BY_PREFIX = {
  from_table: "chunks",
  to_table: "issues",
  predicate: "split_part(chunks.path, '/', 1) = issues.project",
};
const keys = (joins) => {
  const asked = [];
  return {
    asked,
    fetch: async (tables) => {
      asked.push(tables);
      return joins;
    },
  };
};

// --- the table-scope check ---------------------------------------------------

const JOBS = "jobs";
const PAYROLL = "payroll";

test("a table is reached bare, joined, as a search function's table, quoted or qualified", () => {
  for (const sql of [
    `SELECT * FROM ${PAYROLL}`,
    `SELECT j.title FROM ${JOBS} j JOIN ${PAYROLL} p ON j.id = p.employee_id`,
    `SELECT * FROM bm25_search('${PAYROLL}', 'employee_id', 'x', 5)`,
    `WITH p AS (SELECT * FROM "${PAYROLL}") SELECT COUNT(*) FROM p`,
    // Qualified by a schema or by the database's own name, quoted or not.
    `SELECT * FROM public.${PAYROLL}`,
    `SELECT * FROM hr.${PAYROLL}`,
    `SELECT * FROM ${JOBS} j JOIN public.${PAYROLL} p ON j.id = p.employee_id`,
    `SELECT * FROM "public"."${PAYROLL}"`,
    `select * from PAYROLL`,
  ]) {
    assert.deepEqual(tablesReached(sql, [PAYROLL]), [PAYROLL], sql);
  }
});

test("a statement over other tables reaches none of the tables asked about", () => {
  for (const sql of [
    `SELECT COUNT(*) AS n FROM ${JOBS}`,
    // A longer name that only contains the table's is another name.
    `SELECT * FROM ${PAYROLL}_2024`,
    `SELECT * FROM old_${PAYROLL}`,
  ]) {
    assert.deepEqual(tablesReached(sql, [PAYROLL]), [], sql);
  }
  assert.deepEqual(tablesReached(`SELECT * FROM ${PAYROLL}`, []), []);
  assert.deepEqual(tablesReached(`SELECT * FROM ${PAYROLL}`, [""]), []);
});

test("the table-scope check errs toward refusing where the join check's naming does not", () => {
  // A qualified name is not a mention to `tablesNamed`, and is a reach.
  const qualified = `SELECT * FROM hr.${PAYROLL}`;
  assert.deepEqual(tablesNamed(qualified, [PAYROLL]), []);
  assert.deepEqual(tablesReached(qualified, [PAYROLL]), [PAYROLL]);
  // A column that shares the table's name, and the name in a string literal.
  for (const sql of [
    `SELECT p.${PAYROLL} FROM ${JOBS} p`,
    `SELECT * FROM ${JOBS} WHERE note = 'see ${PAYROLL}'`,
  ]) {
    assert.deepEqual(tablesReached(sql, [PAYROLL]), [PAYROLL], sql);
  }
});

test("each table reached is listed once, in the order of the tables given", () => {
  const sql = `SELECT * FROM ${PAYROLL} p JOIN ${JOBS} j ON j.id = p.employee_id JOIN ${PAYROLL} q ON q.employee_id = p.employee_id`;
  assert.deepEqual(tablesReached(sql, [JOBS, PAYROLL, "reviews"]), [JOBS, PAYROLL]);
});

// --- the tables a statement names, and their aliases -------------------------

test("the known tables a statement uses are named, as identifiers or as a search function's table", () => {
  assert.deepEqual(
    tablesNamed("SELECT * FROM issues i JOIN chunks_logs l ON l.issue_id = i.issue_id", TABLES),
    ["issues", "chunks_logs"],
  );
  assert.deepEqual(
    tablesNamed(
      "SELECT path FROM hybrid_search('chunks', 'content', 'x', 'embedding', {{q}}, 20) AS c JOIN issues s ON split_part(c.path, '/', 1) = s.project",
      TABLES,
    ),
    ["chunks", "issues"],
  );
  // `chunks_logs` is not a mention of `chunks`.
  assert.deepEqual(tablesNamed("SELECT count(*) FROM chunks_logs WHERE resolved = 'false'", TABLES), [
    "chunks_logs",
  ]);
});

test("each table's alias is read, with or without AS, and never a keyword", () => {
  const aliases = aliasesOf(
    "SELECT i.project FROM issues i JOIN chunks_logs AS l ON l.issue_id = i.issue_id WHERE l.resolved = 'false' GROUP BY i.project",
    TABLES,
  );
  assert.deepEqual(
    [...aliases],
    [
      ["i", "issues"],
      ["l", "chunks_logs"],
    ],
  );
  const searched = aliasesOf(
    "SELECT c.path FROM hybrid_search('chunks', 'content', 'x', 'embedding', {{q}}, 20) AS c JOIN issues ON split_part(c.path, '/', 1) = issues.project",
    TABLES,
  );
  assert.deepEqual([...searched], [["c", "chunks"]]);
});

test("a subquery over one table is aliased as that table, and one over several as none", () => {
  const grouped =
    "SELECT c.issue_id, c.n, e.logs FROM (SELECT issue_id, count(*) AS n FROM issues GROUP BY issue_id HAVING count(*) > 0) c " +
    "LEFT JOIN (SELECT issue_id, count(*) AS logs FROM chunks_logs WHERE resolved = 'false' GROUP BY issue_id) e " +
    "ON e.issue_id = c.issue_id ORDER BY c.n DESC LIMIT 40";
  assert.deepEqual(
    [...aliasesOf(grouped, TABLES)],
    [
      ["c", "issues"],
      ["e", "chunks_logs"],
    ],
  );
  const several =
    "SELECT x.issue_id FROM (SELECT i.issue_id FROM issues i JOIN chunks_logs l ON l.issue_id = i.issue_id) x";
  assert.equal(aliasesOf(several, TABLES).get("x"), undefined);
});

// --- the key's predicate -----------------------------------------------------

test("the key is found either way round, through aliases, blanks and quotes", () => {
  const q = 'SELECT 1 FROM issues i JOIN chunks_logs l ON i."issue_id"=l.issue_id';
  assert.equal(predicateHolds(q, BY_ID.predicate, aliasesOf(q, TABLES)), true);
  const expr =
    "SELECT 1 FROM hybrid_search('chunks','content','x','embedding',{{q}},20) AS c JOIN issues s ON s.project = split_part( c.path , '/', 1 )";
  assert.equal(predicateHolds(expr, BY_PREFIX.predicate, aliasesOf(expr, TABLES)), true);
  const other = "SELECT 1 FROM issues i JOIN chunks_logs l ON l.project = i.project";
  assert.equal(predicateHolds(other, BY_ID.predicate, aliasesOf(other, TABLES)), false);
  const subquery = "SELECT 1 FROM issues WHERE issue_id IN (SELECT issue_id FROM chunks_logs)";
  assert.equal(predicateHolds(subquery, BY_ID.predicate, aliasesOf(subquery, TABLES)), false);
});

// --- the verdict -------------------------------------------------------------

test("a one-table statement runs with its table and no keys asked for", async () => {
  const k = keys([BY_ID]);
  const v = await joinGate("SELECT count(*) FROM chunks_logs WHERE resolved = 'false'", TABLES, k.fetch);
  assert.deepEqual(v, { kind: "run", tables: ["chunks_logs"], keysAsked: false });
  assert.deepEqual(k.asked, []);
});

test("the keys of the tables named are asked for, and a statement on one of them runs", async () => {
  const k = keys([BY_ID, BY_PREFIX]);
  const v = await joinGate(
    "SELECT i.project, count(*) FROM issues i JOIN chunks_logs l ON l.issue_id = i.issue_id GROUP BY i.project",
    TABLES,
    k.fetch,
  );
  assert.deepEqual(v, { kind: "run", tables: ["issues", "chunks_logs"], keysAsked: true });
  assert.deepEqual(k.asked, [["issues", "chunks_logs"]]);
});

test("a refusal carries the keys between the statement's tables only, and says what to do", async () => {
  const k = keys([BY_ID, BY_PREFIX]);
  const v = await joinGate(
    "SELECT i.issue_id FROM issues i WHERE i.issue_id IN (SELECT issue_id FROM chunks_logs WHERE resolved = 'false')",
    TABLES,
    k.fetch,
  );
  assert.equal(v.kind, "refuse");
  assert.deepEqual(v.keys, [BY_ID]);
  const text = joinRefusal("infino_sql", v);
  assert.match(text, /^infino_sql refused: /);
  assert.ok(text.includes("spans issues, chunks_logs without a key"), text);
  assert.ok(text.includes("  chunks_logs.issue_id = issues.issue_id"), text);
  assert.ok(text.includes("Rewrite the statement with one of these"), text);
});

test("two tables with no key between them run, and the keys were asked for", async () => {
  const v = await joinGate(
    "SELECT 1 FROM chunks c JOIN chunks_logs l ON c.path = l.path",
    TABLES,
    keys([]).fetch,
  );
  assert.deepEqual(v, { kind: "run", tables: ["chunks", "chunks_logs"], keysAsked: true });
});

test("only a statement that joins tables is held to a key; queries side by side are not", async () => {
  for (const sql of [
    "SELECT 1 FROM issues i JOIN chunks_logs l ON i.project = l.path",
    "SELECT 1 FROM issues i, chunks_logs l WHERE i.project = l.path",
    "SELECT i.issue_id FROM issues i WHERE i.issue_id IN (SELECT issue_id FROM chunks_logs)",
    "SELECT * FROM issues i WHERE EXISTS (SELECT 1 FROM chunks_logs l WHERE l.issue_id = i.issue_id)",
    "WITH a AS (SELECT project FROM issues), b AS (SELECT path FROM chunks_logs) SELECT * FROM a JOIN b ON a.project = b.path",
    "SELECT count(*) FROM issues UNION ALL SELECT count(*) FROM chunks c JOIN chunks_logs l ON c.path = l.path",
  ]) {
    assert.equal(joinsTables(sql, TABLES), true, sql);
  }
  const sideBySide = [
    "SELECT 'issues' AS t, count(*) FROM issues UNION ALL SELECT 'logs', count(*) FROM chunks_logs",
    "SELECT count(*) FROM issues INTERSECT SELECT count(*) FROM chunks_logs",
    "SELECT (SELECT count(*) FROM issues) AS open, (SELECT count(*) FROM chunks_logs) AS logs",
    "WITH a AS (SELECT count(*) n FROM issues), b AS (SELECT count(*) n FROM chunks_logs) SELECT n FROM a UNION ALL SELECT n FROM b",
    "SELECT 'a,b' FROM issues UNION SELECT '(select 1 from chunks)' FROM chunks_logs",
  ];
  for (const sql of sideBySide) assert.equal(joinsTables(sql, TABLES), false, sql);
  // A UNION of two tables' counts runs without asking for keys at all.
  const k = keys([BY_ID]);
  const v = await joinGate(sideBySide[0], TABLES, k.fetch);
  assert.deepEqual(v, { kind: "run", tables: ["issues", "chunks_logs"], keysAsked: false });
  assert.deepEqual(k.asked, []);
});

test("a graph walk runs: the tables it names are its arguments, not a join to hold to a key", async () => {
  const walk =
    "SELECT issue_id, score FROM graph_walk('issues', 'chunks_logs', [42, 43], 2, 50) ORDER BY score";
  assert.ok(!withoutGraphCalls(walk).includes("issues"));
  const k = keys([BY_ID]);
  assert.deepEqual(await joinGate(walk, TABLES, k.fetch), { kind: "run", tables: [], keysAsked: false });
  assert.deepEqual(k.asked, []);
  // A walk JOINed to a third table is still held to that join's key.
  const joined =
    "SELECT c.path FROM graph_rank('issues', 'chunks_logs', [42], 2, 20) g JOIN chunks c ON split_part(c.path, '/', 1) = g.project";
  const held = await joinGate(joined, TABLES, keys([BY_PREFIX]).fetch);
  assert.equal(held.kind, "run");
  assert.deepEqual(held.tables, ["chunks"]);
});
