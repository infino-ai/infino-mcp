// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What the service's graph adds to a retrieval, applied by the caller of
// this module and never chosen by the model: the rows a search or a
// statement returned are handed to the service, which walks its graph from
// them (the joins it verified from their key values, the definitions of the
// names a row uses, the rows it read as mentioning the same entities), and
// the rows of the other tables it reaches come back beside the result, each
// named by its table (`POST /v1/graph_expand/{db}`). The service's own
// answering loop makes the same call on its own retrievals.
//
// Why applied rather than offered: a model handed graph functions to call
// rarely calls them. Graph retrieval generally works this way: the system
// finds the seeds, expands a hop or two, and hands the model the assembled
// context.
//
// What stays on this side: which rows of a session have been walked and
// shown already, and whether the graph is there to ask at all.

import { PlatformError, type RowRecord, type Searched } from "./client.js";
import { ENGINE_ID_COLUMN } from "./table-shape.js";

export type { Searched };

/** Seeds one retrieval expands from: its first rows. Twenty is a generous
 * search's k; a statement's hundred rows would seed a walk of everything. */
export const SEED_ROWS_CAP = 20;
/** The cell a connected row carries when it defines a name the results
 * use, as the service marks it. */
export const RELATION_FIELD = "relation";
/** An engine id written as its digits. */
const ID_DIGITS = /^\d+$/;

/** A client that expands rows on the service. */
export interface GraphDb {
  graphExpand(table: string, rows: readonly RowRecord[], searched?: Searched): Promise<RowRecord>;
}

/** Whether `searched` names anything to search the facts by. */
const searchesBy = (searched: Searched | undefined): searched is Searched =>
  Boolean(searched?.query?.trim() || searched?.statement?.trim());

export interface GraphNeighbours {
  table: string;
  rows: RowRecord[];
}

/** What came back: how many rows seeded the service's walk, the rows of
 * each other table it reached, strongest first, and the facts its graph
 * holds for the results: what their own text states (`via: row`), facts
 * about the things those name read elsewhere (`via: name`), and facts
 * matching the words searched from any document (`via: query`), each with
 * the table and document it was read from. `facts` is absent when there
 * are none. */
export interface GraphExpansion {
  seeds: number;
  tables: GraphNeighbours[];
  facts?: RowRecord[];
  note: string;
}

/** How the service's answer begins when its graph covers nothing from the
 * table asked about: the deployment builds no graph, or its graph leaves
 * the table out. Either holds for the whole session, so a caller stops
 * asking for that table: an expansion is a round trip on every retrieval. */
export const UNCOVERED_NOTES = [
  "this deployment builds no knowledge graph",
  "the graph does not cover table",
] as const;

/** Whether the service's note says its graph covers nothing from the table. */
export function isUncovered(note: string | null): boolean {
  return note !== null && UNCOVERED_NOTES.some((prefix) => note.startsWith(prefix));
}

/** Why an expansion that was asked for added no `connected` section: one
 * plain sentence the caller puts in its result as `graph`, so the model
 * that asked reads the reason rather than guessing at an absence. In words
 * of its own, never the service's note, which names the service's settings. */
export const NO_CONNECTED = {
  noGraph: "No `connected` section: the service builds no graph for this deployment.",
  tableLeftOut: "No `connected` section: the service's graph does not cover this table.",
  noRows: "No `connected` section: the result has no rows for the graph to start from.",
  noSeeds: "No `connected` section: the graph holds nothing to start from for these rows.",
  nothingLinked: "No `connected` section: the graph links no other rows or facts to this result.",
  shownBefore:
    "No `connected` section: what the graph links to this result was returned earlier in this session.",
  failed: "No `connected` section: the graph request failed, so the result stands without it.",
  unavailable: "No `connected` section: the service's graph is not available to this connection.",
  notOneTable:
    "No `connected` section: `expand` adds to a read over one table, and this statement names none or " +
    "several, or calls a graph function itself.",
} as const;

/** The sentence beside the neighbours: what they are and that they cite
 * like any row. */
export const CONNECTED_NOTE =
  "Rows of the other tables linked to these results through the service's graph - the keys it " +
  "verified, the names the texts mention, and what code defines and uses - ordered by how strongly " +
  "the results point at them. A row marked `relation: defines <name>` is where a name these results " +
  "use is defined, so there is no need to find it. Read and cite them like any row; the whole of " +
  "one is a SQL statement away by its key.";

/** What one session's expansions have carried already: the rows walked
 * from and the rows shown under `connected`, each by its table and engine
 * `_id`. A row walked again reaches the same rows at the same cost, and the
 * caller reads every earlier copy again on each later turn, so a row is
 * walked from once a session, and a row shown once is not shown again (it
 * is one statement away by its key). A row that came without its `_id` is
 * not remembered: the service looks its id up to walk from it, and what
 * that walk reaches again is not shown again. A fact shown once is not
 * shown again either, known by what it says and where it was read. */
export interface ExpansionMemory {
  seeds: Map<string, Set<bigint>>;
  rows: Map<string, Set<bigint>>;
  facts: Set<string>;
}

export function newExpansionMemory(): ExpansionMemory {
  return { seeds: new Map(), rows: new Map(), facts: new Set() };
}

/** A fact as one session knows it: what it says and where it was read. */
function factKey(fact: RowRecord): string {
  return JSON.stringify([
    fact.subject,
    fact.relation,
    fact.object,
    fact.qualifiers,
    fact.table,
    fact.document,
  ]);
}

/** The engine id `row` carries, whole: the bigint the client keeps, a
 * number small enough to hold it, or its digits as text. Null for a row
 * that carries none. */
export function engineId(row: RowRecord): bigint | null {
  const id = row[ENGINE_ID_COLUMN];
  if (typeof id === "bigint") return id;
  if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) return BigInt(id);
  if (typeof id === "string" && ID_DIGITS.test(id)) return BigInt(id);
  return null;
}

/** Whether `seen` holds the row of `table` with engine id `id`. */
function holds(seen: Map<string, Set<bigint>>, table: string, id: bigint): boolean {
  return seen.get(table)?.has(id) ?? false;
}

/** Put the row of `table` with engine id `id` in `seen`. */
function hold(seen: Map<string, Set<bigint>>, table: string, id: bigint): void {
  const ids = seen.get(table) ?? new Set<bigint>();
  ids.add(id);
  seen.set(table, ids);
}

/** Whether `row` of `table` is new to `seen`: it carries no `_id`, or one
 * `seen` does not hold. */
function isNew(seen: Map<string, Set<bigint>>, table: string, row: RowRecord): boolean {
  const id = engineId(row);
  return id === null || !holds(seen, table, id);
}

/** Put every row of `rows` of `table` that carries its `_id` in `seen`. */
function holdAll(seen: Map<string, Set<bigint>>, table: string, rows: readonly RowRecord[]): void {
  for (const row of rows) {
    const id = engineId(row);
    if (id !== null) hold(seen, table, id);
  }
}

/** `row` as the graph route takes it: a bigint `_id` written as its decimal
 * text. The route reads a JSON number past 2^64 as a float, so an engine id
 * sent as a number loses its digits there and seeds nothing; it reads an
 * id's text exactly. */
export function withIdAsText(row: RowRecord): RowRecord {
  const id = row[ENGINE_ID_COLUMN];
  return typeof id === "bigint" ? { ...row, [ENGINE_ID_COLUMN]: id.toString() } : row;
}

/** Whether `value` is a row, an object. */
const isRow = (value: unknown): value is RowRecord => typeof value === "object" && value !== null;

/** The service's answer as it comes back: the tables reached and their
 * rows, the facts its graph holds for the results, how many rows seeded the
 * walk, and a note when nothing was reached. */
function readAnswer(answer: RowRecord): {
  tables: GraphNeighbours[];
  facts: RowRecord[];
  seeds: number;
  note: string | null;
} {
  const tables: GraphNeighbours[] = [];
  const connected = answer.connected;
  if (Array.isArray(connected)) {
    for (const entry of connected) {
      if (!isRow(entry)) continue;
      const { table, rows } = entry as { table?: unknown; rows?: unknown };
      if (typeof table !== "string" || !Array.isArray(rows)) continue;
      tables.push({ table, rows: rows.filter(isRow) });
    }
  }
  const facts = Array.isArray(answer.facts) ? answer.facts.filter(isRow) : [];
  const seeds = typeof answer.seeds === "number" ? answer.seeds : 0;
  const note = typeof answer.note === "string" ? answer.note : null;
  return { tables, facts, seeds, note };
}

/** The rows of the tables the service's graph links to `rows` of `source`,
 * a table, and the facts its graph holds for them and for what the
 * retrieval `searched` by: null when nothing is new to this session to walk
 * from or search by, or the service reaches nothing new, and `why` is then
 * told the reason (a sentence of `NO_CONNECTED`). `onUncovered` is told,
 * with that reason, when the service says its graph covers nothing from
 * `source` (`UNCOVERED_NOTES`). A failure is the caller's to log; the
 * expansion is an addition to a result that already stands, so a caller
 * treats a throw as no expansion. */
export async function expandAcrossGraph(
  db: GraphDb,
  source: string,
  rows: readonly RowRecord[],
  opts: {
    trace?: (line: string) => void;
    memory?: ExpansionMemory;
    onUncovered?: (why: string) => void;
    searched?: Searched;
    why?: (reason: string) => void;
  } = {},
): Promise<GraphExpansion | null> {
  const searched = searchesBy(opts.searched) ? opts.searched : undefined;
  const none = (reason: string) => {
    opts.why?.(reason);
    return null;
  };
  if (rows.length === 0 && !searched) return none(NO_CONNECTED.noRows);
  // One line per attempt, so a log says whether the graph was reached at
  // all: how many rows seeded, what came back.
  const trace = opts.trace ?? (() => {});
  const memory = opts.memory;
  const first = rows.slice(0, SEED_ROWS_CAP);
  const fresh = memory ? first.filter((row) => isNew(memory.seeds, source, row)) : first;
  // With nothing new to walk from, the words searched still find facts.
  if (fresh.length === 0 && !searched) {
    trace(`graph expansion: ${source} ${rows.length} row(s), all walked from before this session`);
    return none(NO_CONNECTED.shownBefore);
  }
  const answer = readAnswer(await db.graphExpand(source, fresh.map(withIdAsText), searched));
  // The first of UNCOVERED_NOTES is the deployment with no graph at all.
  const uncovered = !isUncovered(answer.note)
    ? null
    : answer.note!.startsWith(UNCOVERED_NOTES[0])
      ? NO_CONNECTED.noGraph
      : NO_CONNECTED.tableLeftOut;
  if (uncovered) opts.onUncovered?.(uncovered);
  if (memory) holdAll(memory.seeds, source, fresh);
  const unseen: GraphNeighbours[] = answer.tables.map(({ table, rows: reached }) => {
    const kept = memory ? reached.filter((row) => isNew(memory.rows, table, row)) : reached;
    if (memory) holdAll(memory.rows, table, kept);
    return { table, rows: kept };
  });
  const facts = memory
    ? answer.facts.filter((fact) => {
        const key = factKey(fact);
        if (memory.facts.has(key)) return false;
        memory.facts.add(key);
        return true;
      })
    : answer.facts;
  trace(
    `graph expansion: ${source} ${rows.length} row(s) -> ${answer.seeds} seed(s) -> ` +
      (unseen.length
        ? unseen.map((t) => `${t.table} ${t.rows.length}`).join(", ")
        : (answer.note ?? "nothing")) +
      (facts.length ? `, ${facts.length} fact(s)` : ""),
  );
  // Every row the service reached, whole: its `_id` and every value as the
  // table holds it. Nothing here cuts a value or drops a row for its size.
  const tables = unseen.filter((t) => t.rows.length > 0);
  if (tables.length === 0 && facts.length === 0) {
    if (uncovered) return none(uncovered);
    // The service reached something, or these rows were walked from before:
    // this session has carried it already.
    const reached = answer.tables.some((t) => t.rows.length > 0) || answer.facts.length > 0;
    if (reached || (rows.length > 0 && fresh.length === 0)) return none(NO_CONNECTED.shownBefore);
    if (rows.length === 0) return none(NO_CONNECTED.noRows);
    return none(answer.seeds === 0 ? NO_CONNECTED.noSeeds : NO_CONNECTED.nothingLinked);
  }
  return { seeds: answer.seeds, tables, ...(facts.length ? { facts } : {}), note: CONNECTED_NOTE };
}

// --- one session's expansions ----------------------------------------------------------

/** The budget one expansion has: it adds to a result already in hand, so
 * it should never hold that result longer than this. What a caller gives
 * the client it expands through. */
export const GRAPH_TIMEOUT_MS = 5_000;
/** How long expansion pauses after a failure that may pass (a timeout, a
 * 429, a 5xx) before it is tried again. */
export const GRAPH_BACKOFF_MS = 60_000;
/** The answers that say the graph is not there for this account or
 * deployment, and will not be within a session. */
const GRAPH_LASTING_STATUSES = new Set([401, 403, 404, 501]);

/** The expansion of `rows` of `table`, or null when there is none: nothing
 * reached, nothing new, or the graph not there to ask, and `why` is then
 * told which (a sentence of `NO_CONNECTED`). Never throws. */
export type GraphConnector = (
  table: string,
  rows: readonly RowRecord[],
  searched?: Searched,
  why?: (reason: string) => void,
) => Promise<GraphExpansion | null>;

/** The expansions of one session over `db`, with what they share: the rows
 * walked and shown already (`ExpansionMemory`), the tables the service said
 * its graph does not cover, each asked about once, and whether the graph is
 * there at all. An answer that says it is not (401, 403, 404, 501) ends
 * expansion for the session; any other failure pauses it for
 * GRAPH_BACKOFF_MS. Either way the result the walk was to add to stands
 * without it, and `log` gets one line saying why. */
export function graphConnector(db: GraphDb, log: (line: string) => void = () => {}): GraphConnector {
  const memory = newExpansionMemory();
  // Each table the service's graph does not cover, with the reason it gave.
  const uncovered = new Map<string, string>();
  let off = false;
  let pausedUntil = 0;
  return async (table, rows, searched, why) => {
    const skipped = off
      ? NO_CONNECTED.unavailable
      : Date.now() < pausedUntil
        ? NO_CONNECTED.failed
        : uncovered.get(table);
    if (skipped !== undefined) {
      why?.(skipped);
      return null;
    }
    try {
      return await expandAcrossGraph(db, table, rows, {
        memory,
        searched,
        trace: log,
        onUncovered: (reason) => uncovered.set(table, reason),
        why,
      });
    } catch (err) {
      const lasting = err instanceof PlatformError && GRAPH_LASTING_STATUSES.has(err.status);
      if (lasting) off = true;
      else pausedUntil = Date.now() + GRAPH_BACKOFF_MS;
      const message = err instanceof Error ? err.message : String(err);
      log(
        `${lasting ? "graph expansion off for this session" : `graph expansion paused for ${GRAPH_BACKOFF_MS / 1000} s`}: ${message}`,
      );
      why?.(lasting ? NO_CONNECTED.unavailable : NO_CONNECTED.failed);
      return null;
    }
  };
}
