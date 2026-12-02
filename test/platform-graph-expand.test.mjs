// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What the service's graph adds to a retrieval: the rows handed to it, what
// comes back, what one session walks and shows once, and when a session
// stops asking. Over a stand-in client; no network is touched.
// Requires `npm run build` first (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { PlatformError } from "../dist/platform/client.js";
import {
  CONNECTED_NOTE,
  NO_CONNECTED,
  SEED_ROWS_CAP,
  engineId,
  expandAcrossGraph,
  graphConnector,
  isUncovered,
  newExpansionMemory,
  withIdAsText,
} from "../dist/platform/graph-expand.js";

/** A service that answers every expansion with `answer` (or throws it, when
 * it is an error) and remembers what it was handed. */
function service(answer) {
  const asked = [];
  return {
    asked,
    async graphExpand(table, rows, searched) {
      asked.push({ table, rows, ...(searched ? { searched } : {}) });
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

const ISSUES = "issues";
const ANSWER = {
  connected: [
    {
      table: "code",
      rows: [{ path: "m.py", start_line: 9, symbol: "roc_curve", relation: "defines roc_curve" }],
    },
    { table: "issues", rows: [{ instance_id: "i2", problem_statement: "the same test" }] },
  ],
  seeds: 1,
};

test("a row's engine id is read whole, and nothing else names a row", () => {
  const wide = 33045846845217366828836519439606n;
  assert.equal(engineId({ _id: wide, title: "t" }), wide);
  assert.equal(engineId({ _id: wide.toString() }), wide);
  assert.equal(engineId({ _id: 12 }), 12n);
  assert.equal(engineId({ _id: "x" }), null);
  assert.equal(engineId({ path: "a.py", start_line: 3, content: "x" }), null);
  assert.equal(engineId({ instance_id: "i1" }), null);
});

test("every row the service reached comes back whole: its _id and every value, none cut", async () => {
  const long = "the filing deadline moved ".repeat(400);
  const passages = Array.from({ length: 40 }, (_, i) => ({
    _id: `${1000 + i}`,
    area: "tax",
    content: `${long}${i}`,
  }));
  const db = service({ connected: [{ table: "docs", rows: passages }], seeds: 1 });
  const out = await expandAcrossGraph(db, "docs", [{ _id: "7", content: "seed" }]);
  assert.deepEqual(out.tables, [{ table: "docs", rows: passages }]);
});

test("an engine id is handed over as its digits in text, which the route reads exactly", async () => {
  const db = service(ANSWER);
  const id = 33045846845217366828836519439606n;
  await expandAcrossGraph(db, "docs", [
    { _id: id, title: "t" },
    { _id: "7", title: "u" },
  ]);
  assert.deepEqual(db.asked[0].rows, [
    { _id: "33045846845217366828836519439606", title: "t" },
    { _id: "7", title: "u" },
  ]);
  assert.deepEqual(withIdAsText({ title: "no id" }), { title: "no id" });
});

test("the first rows are handed over and what the service reached comes back, with the note", async () => {
  const db = service(ANSWER);
  const rows = Array.from({ length: SEED_ROWS_CAP + 5 }, (_, i) => ({ instance_id: `i${i}` }));
  const out = await expandAcrossGraph(db, ISSUES, rows);
  assert.equal(db.asked.length, 1);
  assert.equal(db.asked[0].table, ISSUES);
  assert.equal(db.asked[0].rows.length, SEED_ROWS_CAP);
  assert.deepEqual(out, { seeds: 1, tables: ANSWER.connected, note: CONNECTED_NOTE });
});

test("no rows, or nothing reached, is no expansion", async () => {
  assert.equal(await expandAcrossGraph(service(ANSWER), ISSUES, []), null);
  const nothing = service({ connected: [], seeds: 1, note: "nothing reached from these rows" });
  const trace = [];
  assert.equal(
    await expandAcrossGraph(nothing, ISSUES, [{ instance_id: "i1" }], { trace: (l) => trace.push(l) }),
    null,
  );
  assert.match(trace.at(-1), /nothing reached/);
});

test("with a memory, a row is walked from once a session and shown once, each by its _id", async () => {
  const reached = {
    connected: [
      { table: "code", rows: [{ _id: "90", path: "m.py", start_line: 9, relation: "defines roc_curve" }] },
      { table: "issues", rows: [{ _id: "2", instance_id: "i2", problem_statement: "the same test" }] },
    ],
    seeds: 1,
  };
  const db = service(reached);
  const memory = newExpansionMemory();
  const trace = [];
  const opts = { memory, trace: (l) => trace.push(l) };
  const first = await expandAcrossGraph(db, ISSUES, [{ _id: 1n, instance_id: "i1" }], opts);
  assert.deepEqual(
    first.tables.map((t) => t.rows.length),
    [1, 1],
  );
  assert.deepEqual(memory.seeds, new Map([["issues", new Set([1n])]]));
  assert.deepEqual(
    memory.rows,
    new Map([
      ["code", new Set([90n])],
      ["issues", new Set([2n])],
    ]),
  );
  // The same rows again: no call, one trace line saying so.
  assert.equal(await expandAcrossGraph(db, ISSUES, [{ _id: 1n, instance_id: "i1" }], opts), null);
  assert.equal(db.asked.length, 1);
  assert.match(trace.at(-1), /walked from before/);
  // A new row beside an old one walks from the new one alone, and rows shown
  // before are not shown again, so the same answer is nothing new.
  assert.equal(
    await expandAcrossGraph(
      db,
      ISSUES,
      [
        { _id: 1n, instance_id: "i1" },
        { _id: 3n, instance_id: "i3" },
      ],
      { memory },
    ),
    null,
  );
  assert.deepEqual(db.asked[1].rows, [{ _id: "3", instance_id: "i3" }]);
  // A row placed by its key alone is walked from each time: the service looks
  // its _id up, and the rows it reaches are not shown again.
  assert.equal(await expandAcrossGraph(db, ISSUES, [{ instance_id: "i9" }], { memory }), null);
  assert.equal(await expandAcrossGraph(db, ISSUES, [{ instance_id: "i9" }], { memory }), null);
  assert.equal(db.asked.length, 4);
});

test("the facts the graph holds for the results come back, each once a session", async () => {
  const own = {
    subject: "Acme Corp",
    relation: "must repay",
    object: "$50,000",
    table: "docs",
    document: "a.md",
    via: "row",
  };
  const linked = {
    subject: "Prairie State Bank",
    relation: "is located in",
    object: "Springfield",
    table: "docs",
    document: "b.md",
    via: "name",
  };
  const db = service({ connected: [], facts: [own, linked, "not a fact"], seeds: 1 });
  const memory = newExpansionMemory();
  const trace = [];
  const out = await expandAcrossGraph(db, "docs", [{ _id: "1", content: "seed" }], {
    memory,
    trace: (l) => trace.push(l),
  });
  assert.deepEqual(out, { seeds: 1, tables: [], facts: [own, linked], note: CONNECTED_NOTE });
  assert.match(trace.at(-1), /2 fact\(s\)/);
  // The same facts from another row: nothing new to show.
  assert.equal(await expandAcrossGraph(db, "docs", [{ _id: "2", content: "another" }], { memory }), null);
  // An answer with no facts carries no facts field.
  const rowsOnly = await expandAcrossGraph(service(ANSWER), ISSUES, [{ instance_id: "i1" }]);
  assert.ok(!("facts" in rowsOnly));
});

test("what was searched is handed over, and asked for with no row new or none at all", async () => {
  const found = {
    subject: "The revolver",
    relation: "terminates upon",
    object: "a change of control",
    table: "docs",
    document: "b.md",
    via: "query",
  };
  const db = service({ connected: [], facts: [found], seeds: 0 });
  const memory = newExpansionMemory();
  const out = await expandAcrossGraph(db, "docs", [], { memory, searched: { query: "change of control" } });
  assert.deepEqual(out, { seeds: 0, tables: [], facts: [found], note: CONNECTED_NOTE });
  assert.deepEqual(db.asked[0], { table: "docs", rows: [], searched: { query: "change of control" } });
  // Rows walked from before, with words searched: asked again for the words.
  await expandAcrossGraph(db, "docs", [{ _id: "1" }], { memory });
  assert.equal(
    await expandAcrossGraph(db, "docs", [{ _id: "1" }], { memory, searched: { statement: "SELECT 1" } }),
    null,
  );
  assert.deepEqual(db.asked.at(-1), { table: "docs", rows: [], searched: { statement: "SELECT 1" } });
  // Blank words search by nothing: no call.
  const calls = db.asked.length;
  assert.equal(await expandAcrossGraph(db, "docs", [], { searched: { query: "  " } }), null);
  assert.equal(db.asked.length, calls);
});

test("the caller is told when the graph covers nothing from the table, and only then", async () => {
  for (const [note, uncovered] of [
    ["this deployment builds no knowledge graph", true],
    ["the graph does not cover table issues", true],
    ["nothing reached from these rows", false],
    ["no seeds: the rows carry no _id, key or place to walk from", false],
  ]) {
    let told = false;
    const db = service({ connected: [], seeds: 0, note });
    const out = await expandAcrossGraph(db, ISSUES, [{ instance_id: "i1" }], {
      onUncovered: () => (told = true),
    });
    assert.equal(out, null, note);
    assert.equal(told, uncovered, note);
    assert.equal(isUncovered(note), uncovered, note);
  }
  assert.equal(isUncovered(null), false);
});

// --- one session's expansions ---------------------------------------------------

test("a session shares its memory across calls and stops asking about a table the graph does not cover", async () => {
  const db = service({ connected: [{ table: "code", rows: [{ _id: "90", path: "m.py" }] }], seeds: 1 });
  const connected = graphConnector(db);
  assert.equal((await connected(ISSUES, [{ _id: "1" }])).tables[0].table, "code");
  // The same row from another call: walked already, nothing asked.
  assert.equal(await connected(ISSUES, [{ _id: "1" }]), null);
  assert.equal(db.asked.length, 1);

  const none = service({ connected: [], seeds: 0, note: "the graph does not cover table issues" });
  const uncovered = graphConnector(none);
  assert.equal(await uncovered(ISSUES, [{ _id: "1" }]), null);
  assert.equal(await uncovered(ISSUES, [{ _id: "2" }]), null);
  assert.equal(none.asked.length, 1, "the table is asked about once");
  assert.equal(await uncovered("docs", [{ _id: "3" }]), null);
  assert.equal(none.asked.length, 2, "another table is still asked about");
});

test("a graph that is not there ends expansion for the session; a failure that may pass pauses it", async () => {
  for (const status of [401, 403, 404, 501]) {
    const gone = service(new PlatformError("graph_expand", status, "no such route"));
    const lines = [];
    const connected = graphConnector(gone, (line) => lines.push(line));
    assert.equal(await connected(ISSUES, [{ _id: "1" }]), null, `${status} is no expansion, not a throw`);
    assert.equal(await connected("docs", [{ _id: "2" }]), null);
    assert.equal(gone.asked.length, 1, `${status} is asked once`);
    assert.match(lines.at(-1), /^graph expansion off for this session: /);
  }
  const busy = service(new PlatformError("graph_expand", 503, "starting"));
  const lines = [];
  const connected = graphConnector(busy, (line) => lines.push(line));
  assert.equal(await connected(ISSUES, [{ _id: "1" }]), null);
  assert.equal(await connected(ISSUES, [{ _id: "2" }]), null);
  assert.equal(busy.asked.length, 1, "not asked again while paused");
  assert.match(lines.at(-1), /^graph expansion paused for 60 s: /);
});

test("an expansion that adds nothing tells its caller why, and one that adds something tells it nothing", async () => {
  /** The reasons one session's calls gave, in order. */
  const reasons = async (answer, calls) => {
    const connected = graphConnector(service(answer));
    const said = [];
    for (const [table, rows] of calls) {
      const told = [];
      const out = await connected(table, rows, undefined, (reason) => told.push(reason));
      assert.equal(told.length, out === null ? 1 : 0, "one reason for nothing, none for something");
      said.push(told[0]);
    }
    return said;
  };
  const one = [ISSUES, [{ _id: "1" }]];
  const noted = (note) => ({ connected: [], seeds: 0, note });
  // The service's note names its settings; the reason is in words of this server's.
  assert.deepEqual(
    await reasons(noted("this deployment builds no knowledge graph (optimizer_settings.graph)"), [one, one]),
    [NO_CONNECTED.noGraph, NO_CONNECTED.noGraph],
  );
  assert.deepEqual(await reasons(noted("the graph does not cover table issues"), [one, one]), [
    NO_CONNECTED.tableLeftOut,
    NO_CONNECTED.tableLeftOut,
  ]);
  assert.deepEqual(await reasons(noted("no seeds: the rows carry no _id"), [one]), [NO_CONNECTED.noSeeds]);
  assert.deepEqual(await reasons({ connected: [], seeds: 1 }, [one]), [NO_CONNECTED.nothingLinked]);
  assert.deepEqual(await reasons(ANSWER, [[ISSUES, []]]), [NO_CONNECTED.noRows]);
  // Something reached says nothing; the same rows again were shown before.
  assert.deepEqual(await reasons(ANSWER, [one, one]), [undefined, NO_CONNECTED.shownBefore]);
  assert.deepEqual(await reasons(new PlatformError("graph_expand", 404, "no such route"), [one, one]), [
    NO_CONNECTED.unavailable,
    NO_CONNECTED.unavailable,
  ]);
  assert.deepEqual(await reasons(new PlatformError("graph_expand", 503, "starting"), [one, one]), [
    NO_CONNECTED.failed,
    NO_CONNECTED.failed,
  ]);
  // Every reason is one plain sentence that names no setting of the service.
  for (const reason of Object.values(NO_CONNECTED)) {
    assert.match(reason, /^No `connected` section: [^.]+\.$/);
    assert.doesNotMatch(reason, /optimizer|settings|_/);
  }
});
