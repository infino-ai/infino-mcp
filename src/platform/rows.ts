// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Two reads over the rows of a table on Infino Cloud, driven by the table's
// shape (table-shape.ts) and run as SQL on the service:
//
//   find - every row whose text column holds every word of a string: the
//          engine's token intersection, complete and unranked, with the
//          table-wide total beside the rows.
//   read - whole documents of a table that holds them as rows: each named
//          document's rows joined in order and numbered by line, cut to the
//          ranges asked for, a line cap and the result's byte budget.
//
// Nothing here knows about tools: the limits are the caller's to pass, and
// the errors say what the table lacks, not which tool to call next.

import type { PlatformDb, RowRecord } from "./client.js";
import { jsonify } from "./json.js";
import {
  ENGINE_ID_COLUMN,
  rowHit,
  sqlIdentifier,
  sqlLiteral,
  type TableDocument,
  type TableShape,
} from "./table-shape.js";

// --- find ---------------------------------------------------------------------------

/** The most rows one find returns. A row's hit carries its columns and its
 * text as snippets, so a few hundred is a large result but a bounded one,
 * where an unbounded find of a common word could return the table. A cut
 * list still carries the full total. */
export const MAX_FIND_LIMIT = 500;

/** The rows a find returns when the caller names no limit: the cap itself,
 * so the cut only ever lands on a flood. */
export const DEFAULT_FIND_LIMIT = MAX_FIND_LIMIT;

/** One row as a hit: the key, the scalars, the text as snippets (see
 * `rowHit`). */
export type RowHit = RowRecord;

export interface RowFindResult {
  query: string;
  table: string;
  /** The table's main text column: the one every token of the query was
   * matched in, where it was matched in one. */
  column: string;
  /** Every full-text column the find matched in, where it matched in more
   * than one (a table with several): `column` is then the main one, and
   * each match names the columns that held the words (`matched_in`). */
  columns?: string[];
  /** The column that names a row in `matches`. */
  key: string;
  /** Rows holding every token, as hits, cut at the limit. */
  matches: RowHit[];
  /** Rows holding every token across the table, before the limit. Absent
   * only when `skip` passed the last of them: no row came back to carry it. */
  total?: number;
  /** The rows of the order left out before `matches`, when a find skipped any. */
  skip?: number;
  /** Set when rows past `matches` hold every token too: `next_skip` is
   * then the `skip` that returns them, or, where the grader's order ends
   * before them (a find with a question), `pages_end` says so. */
  truncated?: boolean;
  next_skip?: number;
  pages_end?: string;
  /** Set when the service's rerank cut matches at its pool (`overPoolNote`). */
  over_pool?: string;
}

/** How many rows a reranked read found past the service's rerank pool,
 * which were neither graded nor returned: its coverage's `over_pool`, absent
 * when there were none; 0 for a read not reranked. */
export function overPool(rerank: RowRecord | undefined): number {
  const n = Number(rerank?.over_pool);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** What a result says of the rows a rerank's pool cut, so the reader knows
 * rows were left out rather than that there were no more. */
export function overPoolNote(n: number): string {
  return `${n} more row${n === 1 ? " was" : "s were"} found past the service's rerank pool and left out: neither graded nor returned`;
}

/** What a cut find under a question says where its pages end: the grader's
 * order covers its pool, not every match. */
export function gradedPagesEndNote(): string {
  return (
    `the grader orders the first ${RERANK_POOL_ROWS} matches, and this page ends its order: ` +
    "page through the rest without question"
  );
}

/** The alias the table-wide count travels under beside each row: a name no
 * schema carries, so stripping it from a match can never take a column of
 * the table's own with it (a table may well have a `total`). */
const FIND_TOTAL_COLUMN = "__infino_total";

/** Rows a reranked find fetches for the service's grader to order: the
 * service's default rerank pool, the most one read's rows are graded from.
 * A statement names its own LIMIT, so a find widens it here. */
export const RERANK_POOL_ROWS = 1_000;

/** The characters the engine's full-text query parser reads as grammar
 * rather than text: a `+` or `-` leading a run marks a must / must-not
 * clause, and `"` opens a phrase. A find query is a literal, never a boolean
 * expression, so each becomes a space before the engine sees the query. All
 * three separate words anyway, so the tokens are unchanged. */
const QUERY_GRAMMAR_CHARS = /["+-]/g;

/** `query` with the engine's query-grammar characters blanked, so the engine
 * tokenizes it as bare terms and every term is a required token (under
 * `and` mode). */
export function plainTerms(query: string): string {
  return query.replace(QUERY_GRAMMAR_CHARS, " ");
}

/** A character the index keeps a word around: a letter or a digit. A query
 * holding none tokenizes to nothing. */
const HAS_ALPHANUMERIC = /[\p{Alphabetic}\p{N}]/u;

/** What a find refuses before it asks the index: an empty query, a query
 * spanning lines, one the index keeps no token from (it would match nothing
 * and read as "no occurrences" rather than "cannot look this up"), and a
 * malformed limit or skip (rejected rather than clamped: NaN would slice to
 * nothing and report nothing, which reads as "no matches"). Returns the
 * limit to apply. */
export function checkFindQuery(
  query: string,
  column: string,
  limit: number | undefined,
  skip?: number,
): number {
  if (query.length === 0) throw new Error("find needs a non-empty string to look for");
  if (/[\r\n]/.test(query)) {
    throw new Error("find matches a single string: the query must not contain a newline");
  }
  if (!HAS_ALPHANUMERIC.test(query)) {
    throw new Error(
      "find needs at least one word or number the index can look up, and it keeps none from this query " +
        `(only punctuation): use a ranked search, or SQL with regexp_like(${column}, ...)`,
    );
  }
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error(`limit must be a positive integer, got ${limit}`);
  }
  if (skip !== undefined && (!Number.isInteger(skip) || skip < 0)) {
    throw new Error(`skip must be a whole number of rows, 0 or more, got ${skip}`);
  }
  return Math.min(limit ?? DEFAULT_FIND_LIMIT, MAX_FIND_LIMIT);
}

/** The statement a find runs: every column of the row (the shape's
 * rowColumns) for the rows whose text column holds every token of `terms`
 * (`token_match` in `and` mode: the engine's inverted-list intersection,
 * unranked and complete), cut at `limit`, with the count of all such rows
 * beside each one. `COUNT(*) OVER ()` runs over the whole relation before
 * the cut, so the total and the rows come from one snapshot and cost one
 * call rather than a second statement. No search `score`: a token match has
 * no rank. `terms` travels as a SQL string literal, quotes doubled. The rows
 * come in the order of their engine ids, so the same find cut at the same
 * place is the same rows, and `skip` pages through them: the statement
 * leaves out the first `skip` rows of that order.
 *
 * A table with several full-text columns (`findColumns`) is matched in each
 * of them, still in one statement, so a find over the network costs one
 * request however many rows match. Each column's `token_match` gives the
 * ids of its rows; their union is grouped by id, which leaves each row once
 * with a flag per column that held the words; and the rows themselves are
 * read by joining the table on its id, for the first `limit` alone. The
 * count is over the grouped rows, so it counts a row once whichever columns
 * matched. The order is fixed, so a cut result is the same rows every time:
 * rows matching in an earlier column of the table first, by row id within.
 * Every name the statement adds starts `__infino_`, which no schema's does. */
export function findRowsSql(shape: TableShape, terms: string, limit: number, skip = 0): string {
  const columns = findColumns(shape);
  const cut = `LIMIT ${limit}${skip > 0 ? ` OFFSET ${skip}` : ""}`;
  const match = (column: string) =>
    `token_match(${sqlLiteral(shape.table)}, ${sqlLiteral(column)}, ${sqlLiteral(terms)}, 'and')`;
  if (columns.length <= 1) {
    const projection = shape.rowColumns.map(sqlIdentifier).join(", ");
    return (
      `SELECT COUNT(*) OVER () AS ${FIND_TOTAL_COLUMN}, ${projection} ` +
      `FROM ${match(shape.primaryText)} ORDER BY ${ENGINE_ID_COLUMN} ${cut}`
    );
  }
  const flags = columns.map((_, at) => `${FIND_IN_PREFIX}${at}`);
  const matched = columns
    .map(
      (column, at) =>
        `SELECT ${ENGINE_ID_COLUMN} AS ${FIND_ID}, ${at} AS ${FIND_AT}, ` +
        `${flags.map((flag, i) => `${i === at ? 1 : 0} AS ${flag}`).join(", ")} FROM ${match(column)}`,
    )
    .join(" UNION ALL ");
  const found =
    `SELECT ${FIND_ID}, MIN(${FIND_AT}) AS ${FIND_AT}, ` +
    `${flags.map((flag) => `MAX(${flag}) AS ${flag}`).join(", ")} FROM __infino_matched GROUP BY ${FIND_ID}`;
  return (
    `WITH __infino_matched AS (${matched}), __infino_found AS (${found}) ` +
    `SELECT COUNT(*) OVER () AS ${FIND_TOTAL_COLUMN}, ${flags.map((flag) => `f.${flag}`).join(", ")}, ` +
    `${shape.rowColumns.map((name) => `r.${sqlIdentifier(name)}`).join(", ")} ` +
    `FROM __infino_found f JOIN ${sqlIdentifier(shape.table)} r ON r.${ENGINE_ID_COLUMN} = f.${FIND_ID} ` +
    `ORDER BY f.${FIND_AT}, f.${FIND_ID} ${cut}`
  );
}

/** The names a find over several columns adds to its statement: a matching
 * row's id, the first of the columns it matched in (by its place among
 * them), and one flag per column, numbered the same way. */
const FIND_ID = "__infino_id";
const FIND_AT = "__infino_at";
const FIND_IN_PREFIX = "__infino_in_";

/** The columns a find matches in: every full-text column of the table, in
 * the table's order. Where no card or schema named the indexes and the
 * long-text columns stand in for them (`textColumnsInferred`), the main one
 * alone: a column in that list may carry no index, and the engine refuses a
 * match over one, which would fail the whole find. */
export function findColumns(shape: TableShape): string[] {
  if (shape.primaryText === "") return [];
  return shape.textColumnsInferred ? [shape.primaryText] : shape.textColumns;
}

/** The rows of a table holding every token of `query` in one of its
 * full-text columns (`findColumns`), matched by the index's own analyzer.
 * Token semantics, not grep's: a row is one long text with no line to cite,
 * so the index's answer is the answer, and a match holds the words, not
 * necessarily the phrase in that order. Where it matched in several columns
 * the result names them (`columns`) and each match the ones that held the
 * words in it (`matched_in`); `column` is the main one either way. One
 * statement, on the service or over the binding, whatever the columns. */
export async function findRows(
  db: Pick<PlatformDb, "querySqlChecked"> & Partial<Pick<PlatformDb, "reranksOnRead">>,
  shape: TableShape,
  query: string,
  opts: { limit?: number; skip?: number; question?: string } = {},
): Promise<RowFindResult> {
  if (shape.primaryText === "") throw new Error(`${shape.table} has no text column to match in`);
  const asked = checkFindQuery(query, shape.primaryText, opts.limit, opts.skip);
  const skip = opts.skip ?? 0;
  // With the question, the statement fetches the rerank pool and the
  // service's grader returns the `limit` it puts first. The matches arrive
  // in index order, so a statement cut at `limit` would have the grader
  // order only the first matches of the index, not the best. A service that
  // has already said it runs no grader gets the plain statement: a pool
  // fetched for nobody to grade is cut here unread. Over several columns
  // the pool is the first rows of the statement's own order: the rows
  // matching in the table's first full-text column, then those matching
  // only in a later one, each row once.
  const columns = findColumns(shape);
  const several = columns.length > 1;
  //
  // A skip pages through the order: the statement's own, by OFFSET, or the
  // grader's, by asking it for the rows up to the page's end and leaving
  // out the first `skip` here.
  const question = db.reranksOnRead === false ? undefined : opts.question?.trim();
  // The grader orders at most its pool, so pages in its order end there: the
  // last page is cut to what is left of the pool, so a limit that does not
  // divide it still reaches every row the grader orders, and a skip at or
  // past the pool is refused, rather than fetched for the grader to leave
  // out and handed back empty.
  if (question && skip >= RERANK_POOL_ROWS) {
    throw new Error(
      `with question, a find pages through the first ${RERANK_POOL_ROWS} matches the grader orders, and ` +
        `skip ${skip} is past them: ask without question to page through every match`,
    );
  }
  const limit = question ? Math.min(asked, RERANK_POOL_ROWS - skip) : asked;
  const checks = question ? { rerank: { question, k: skip + limit } } : {};
  const fetched = question ? Math.max(skip + limit, RERANK_POOL_ROWS) : limit;
  const { rows, rerank } = await db.querySqlChecked(
    findRowsSql(shape, plainTerms(query), fetched, question ? 0 : skip),
    checks,
  );
  // Each row carries the table-wide count; a skip past the last match
  // leaves no row to read it from, and none of the find's own to report.
  const total = rows.length > 0 ? Number(rows[0][FIND_TOTAL_COLUMN]) : skip > 0 ? undefined : 0;
  // A service that did not rerank returns the whole pool: the caller still
  // gets `limit`.
  // A long cell's snippet is taken around the words it matched (`snippet`).
  const words = [query.trim(), ...plainTerms(query).split(" ").filter(Boolean)];
  const matches = (question ? rows.slice(skip, skip + limit) : rows.slice(0, limit)).map((found) => {
    const row = { ...found };
    delete row[FIND_TOTAL_COLUMN];
    if (!several) return rowHit(row, shape, words);
    // The columns that held the words in this row, by the statement's flags.
    const held = columns.filter((_, at) => Number(row[`${FIND_IN_PREFIX}${at}`]) === 1);
    columns.forEach((_, at) => delete row[`${FIND_IN_PREFIX}${at}`]);
    return { ...rowHit(row, shape, words), matched_in: held };
  });
  const cut = overPool(rerank);
  return {
    query,
    table: shape.table,
    column: shape.primaryText,
    ...(several ? { columns } : {}),
    key: shape.keyColumn,
    matches,
    ...(total === undefined ? {} : { total }),
    ...(skip > 0 ? { skip } : {}),
    ...(total !== undefined && total > skip + matches.length
      ? {
          truncated: true,
          // In the grader's order a page that came back empty, or that
          // reached the end of its pool, is the last there is.
          ...(question && (matches.length === 0 || skip + matches.length >= RERANK_POOL_ROWS)
            ? { pages_end: gradedPagesEndNote() }
            : { next_skip: skip + matches.length }),
        }
      : {}),
    ...(cut > 0 ? { over_pool: overPoolNote(cut) } : {}),
  };
}

// --- read: pages of numbered lines ----------------------------------------------------

/** The most lines one document returns in one read; past it the result says
 * where the next page starts. */
export const READ_LINES_CAP = 400;

/** The most documents one read names. */
export const READ_PATHS_MAX = 16;

/** What separates a line's number from the line. */
const LINE_NUMBER_SEPARATOR = ": ";

/** Stands between two ranges of one document in a read of several: grep's
 * group separator, so the numbers on either side say what was left out. */
export const READ_RANGE_GAP = "--";

/** What a document past the result's budget says in place of its lines; its
 * `more` says where to start, as a page cut short does. */
const READ_PAST_BUDGET = "past the result budget - read it again from the line more names";

/** One line range of a read, 1-based and inclusive. */
export interface ReadRange {
  from: number;
  to: number;
}

/** Where the next page of a read starts: the line after the last one
 * returned, or, for a read of several ranges, the ranges still to come, the
 * first cut to start after that line, in the same paired form they were
 * asked for. */
export type ReadMore = { from: number; to?: number } | { from: number[]; to: number[] };

export interface ReadFileResult {
  path: string;
  /** The first and last line returned. */
  from: number;
  to: number;
  /** The lines, each numbered with its line in the document; in a read of
   * several ranges, READ_RANGE_GAP between two that do not meet. Empty past
   * the result budget, with `note` saying so. */
  lines: string;
  /** The document's last line. */
  total: number;
  /** Set when the ranges asked for go past the page: where to read next. */
  more?: ReadMore;
  note?: string;
}

export interface ReadFileMiss {
  path: string;
  error: string;
}

/** The documents of a read that came back, without the misses. */
export function readHits(files: ReadonlyArray<ReadFileResult | ReadFileMiss>): ReadFileResult[] {
  return files.filter((f): f is ReadFileResult => !("error" in f));
}

/** One read's arguments: the paths and where to start them. */
export interface ReadCall {
  paths: string[];
  from: number | number[];
  to?: number | number[];
}

/** The reads that fetch the rest of every document a read cut short, by the
 * line cap or by the result's budget, one per distinct `more`, so documents
 * that resume at the same line share a call. Empty when every document came
 * back whole. Said on the result because `from` applies to every path of a
 * call: a caller handed several cut documents would otherwise have to work
 * out the calls itself. */
export function readNextCalls(files: ReadonlyArray<ReadFileResult | ReadFileMiss>): ReadCall[] {
  const calls = new Map<string, ReadCall>();
  for (const file of readHits(files)) {
    if (!file.more) continue;
    const key = JSON.stringify(file.more);
    const call = calls.get(key);
    if (call) call.paths.push(file.path);
    else calls.set(key, { paths: [file.path], ...file.more });
  }
  return [...calls.values()];
}

/** The ranges a read's `from` and `to` name. Plain numbers are one range
 * (either end left open); lists pair up in order, one range per pair
 * (`from [559, 1938], to [610, 1975]` is lines 559-610 and 1938-1975), so
 * the windows around several places in a document come back in one call.
 * Undefined when neither end is given: the whole document. */
export function readRanges(
  from: number | number[] | undefined,
  to: number | number[] | undefined,
): ReadRange[] | undefined {
  if (from === undefined && to === undefined) return undefined;
  if (!Array.isArray(from) && !Array.isArray(to)) {
    return [{ from: Math.max(1, from ?? 1), to: to ?? Number.MAX_SAFE_INTEGER }];
  }
  if (!Array.isArray(from) || !Array.isArray(to) || from.length !== to.length) {
    throw new Error(
      "several ranges are lists of the same length in from and to, paired in order: from [10, 200], to [40, 230] " +
        "reads lines 10-40 and 200-230",
    );
  }
  return from.map((f, i) => ({ from: Math.max(1, f), to: to[i] }));
}

/** Where a read cut at `last` resumes: the next line, with the same end, for
 * one range (an end the caller named is kept, so following `more` stops
 * where the caller asked); for several, every range not yet finished, the
 * first starting after `last`. */
function moreAfter(ranges: readonly ReadRange[], last: number): ReadMore {
  if (ranges.length === 1) {
    const { to } = ranges[0];
    return to === Number.MAX_SAFE_INTEGER ? { from: last + 1 } : { from: last + 1, to };
  }
  const rest = [...ranges]
    .sort((a, b) => a.from - b.from)
    .filter((r) => r.to > last)
    .map((r) => ({ from: Math.max(r.from, last + 1), to: r.to }));
  return { from: rest.map((r) => r.from), to: rest.map((r) => r.to) };
}

/** What every read takes: the ranges to cut each document to (the whole
 * document when absent) and the bytes the numbered lines of the whole
 * result may take as the result is sent, JSON-escaped and UTF-8 encoded
 * (`serializedBytes`), which the caller, knowing the cap on one result,
 * sets. */
export interface ReadOptions {
  ranges?: ReadRange[];
  budget: number;
}

/** The two quotes JSON.stringify puts around a string, which a line inside
 * the page's one string does not bring with it. */
const JSON_QUOTES_BYTES = 2;

/** The bytes `text` takes inside a JSON string, UTF-8 encoded: what a line
 * costs the result it is sent in. Escaping inflates text past its length (a
 * quote or a backslash doubles, a control character becomes six, a line
 * break two) and a character past ASCII is two to four bytes. */
export function serializedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - JSON_QUOTES_BYTES;
}

/** A line break between two lines of a page, as the result sends it: `\n`. */
const SERIALIZED_LINE_BREAK_BYTES = serializedBytes("\n");

/** The gap marker between two ranges, with the line break before it. */
const SERIALIZED_GAP_BYTES = serializedBytes(READ_RANGE_GAP) + SERIALIZED_LINE_BREAK_BYTES;

/** Each document's lines, by number, read into pages: the ranges asked for,
 * merged where they meet, at most READ_LINES_CAP lines a page, and the
 * budget shared across the documents in order. A page ends where its lines
 * would pass what is left of the budget, the first document to carry lines
 * carrying at least one, and a document none of whose lines fit keeps its
 * count and a note. A page cut short, or not started, names where the next
 * starts (`more`). `files` holds a null for a path the table does not hold,
 * which comes back as a miss beside the others, never a failure of the
 * call; a document's `note`, when it has one, rides on its result. */
export function readPages(
  files: ReadonlyArray<{ path: string; byLine: Map<number, string> | null; note?: string }>,
  opts: ReadOptions,
  missing: string,
): Array<ReadFileResult | ReadFileMiss> {
  const ranges = opts.ranges ?? [{ from: 1, to: Number.MAX_SAFE_INTEGER }];
  for (const r of ranges) {
    if (r.to < r.from) throw new Error(`to (${r.to}) is before from (${r.from})`);
  }
  const several = ranges.length > 1;
  const first = Math.min(...ranges.map((r) => r.from));
  let used = 0;
  // Whether a document has carried lines yet: the first to do so takes its
  // first line whatever its length, so a read never comes back with nothing.
  let carried = false;
  return files.map(({ path, byLine, note }): ReadFileResult | ReadFileMiss => {
    if (!byLine || byLine.size === 0) return { path, error: missing };
    const numbers = [...byLine.keys()].sort((a, b) => a - b);
    const total = numbers[numbers.length - 1];
    const wanted = numbers.filter((n) => ranges.some((r) => n >= r.from && n <= r.to));
    const room = opts.budget - used;
    const numbered: string[] = [];
    let bytes = 0;
    let taken = 0;
    for (const n of wanted) {
      if (taken === READ_LINES_CAP) break;
      const line = `${n}${LINE_NUMBER_SEPARATOR}${byLine.get(n)}`;
      const gap = several && taken > 0 && n !== wanted[taken - 1] + 1;
      // What the line adds to the page as the result sends it: itself, the
      // line break before it, and the gap marker's line where a range is
      // skipped, all as JSON-escaped UTF-8 bytes.
      const cost =
        serializedBytes(line) +
        (taken > 0 ? SERIALIZED_LINE_BREAK_BYTES : 0) +
        (gap ? SERIALIZED_GAP_BYTES : 0);
      if ((taken > 0 || carried) && bytes + cost > room) break;
      if (gap) numbered.push(READ_RANGE_GAP);
      numbered.push(line);
      bytes += cost;
      taken++;
    }
    if (taken === 0 && wanted.length > 0) {
      const notes = [READ_PAST_BUDGET, ...(note ? [note] : [])].join("; ");
      return {
        path,
        from: wanted[0],
        to: wanted[0],
        lines: "",
        total,
        more: moreAfter(ranges, wanted[0] - 1),
        note: notes,
      };
    }
    used += bytes;
    if (taken > 0) carried = true;
    const last = wanted[taken - 1] ?? first;
    return {
      path,
      from: wanted[0] ?? first,
      to: last,
      lines: numbered.join("\n"),
      total,
      ...(wanted.length > taken ? { more: moreAfter(ranges, last) } : {}),
      ...(note ? { note } : {}),
    };
  });
}

// --- read: a table's documents ----------------------------------------------------------
//
// A document of a table loaded as passages is NOT the rows sharing its path.
// The load copies a record's columns onto each of its passages except the
// ones it keeps on the first passage alone (by default every nested column
// and every long text column not embedded with the passage), and on a table
// of documents that can be `path` itself: NULL on every passage but the one
// numbered 0. A read by `WHERE path IN (...)` then gets one passage a
// document. Which columns stay on the first passage is not in the load's
// record, so no column can be trusted to name every passage. What does: the
// load appends a record's passages together, so passage k sits at the engine
// id of its first passage plus k, except where a commit boundary fell inside
// a record, whose rest begins the next commit's block of ids.

/** The engine id as a read selects it: as text, since it is 32 digits and a
 * number would round it. */
const READ_ID_ALIAS = "__infino_id";
/** The ids one round of the walk reads past each document's last passage: a
 * typical document runs to a few dozen passages, so most are read in one
 * round. */
const READ_WALK_WINDOW = 256n;
/** The rounds of the walk at most, past which a document is returned as far
 * as it got, with a note: READ_WALK_WINDOW passages a round. */
const READ_WALK_ROUNDS_MAX = 64;

/** The cells a read selects of a passage beside its id and text. */
function readCells(shape: TableShape, document: TableDocument): string[] {
  return [
    document.textColumn,
    ...shape.rowColumns.filter((c) => c !== ENGINE_ID_COLUMN && c !== document.textColumn),
  ];
}

/** The statement that finds each named document's first row: the row whose
 * path column is the path and, for a table of passages, whose number is 0
 * (the one row a load keeps a first-passage-only path on), with every cell,
 * which the walk matches a passage across a commit boundary against. Paths
 * travel as SQL string literals, quotes doubled. */
export function readHeadsSql(shape: TableShape, document: TableDocument, paths: readonly string[]): string {
  const cells = readCells(shape, document).map(sqlIdentifier).join(", ");
  return (
    `SELECT CAST(${ENGINE_ID_COLUMN} AS VARCHAR) AS ${sqlIdentifier(READ_ID_ALIAS)}, ${cells} FROM ${shape.table} ` +
    `WHERE ${sqlIdentifier(document.pathColumn)} IN (${paths.map(sqlLiteral).join(", ")})` +
    (document.orderColumn ? ` AND ${sqlIdentifier(document.orderColumn)} = 0` : "")
  );
}

/** The statement one round of the walk runs: the id, number and text of the
 * rows in each id range, every document's in one statement. */
export function readWindowSql(
  shape: TableShape,
  document: TableDocument,
  windows: ReadonlyArray<readonly [bigint, bigint]>,
): string {
  const ranges = windows
    .map(([low, high]) => `(${ENGINE_ID_COLUMN} BETWEEN '${low}' AND '${high}')`)
    .join(" OR ");
  return (
    `SELECT CAST(${ENGINE_ID_COLUMN} AS VARCHAR) AS ${sqlIdentifier(READ_ID_ALIAS)}, ` +
    `${sqlIdentifier(document.orderColumn!)}, ${sqlIdentifier(document.textColumn)} FROM ${shape.table} WHERE ${ranges}`
  );
}

/** The statement that finds where a document goes on past a commit
 * boundary: the rows numbered one of `numbers` that begin a block of ids
 * (no row holds the id before theirs), with every cell, for the walk to
 * match against the document's first row. Only the candidates' predecessors
 * are looked up, so the statement reads the rows numbered as asked and
 * those ids, never the table joined against itself. */
export function readContinuationSql(
  shape: TableShape,
  document: TableDocument,
  numbers: readonly number[],
): string {
  const cells = readCells(shape, document)
    .map((c) => `a.${sqlIdentifier(c)}`)
    .join(", ");
  const numbered = `${sqlIdentifier(document.orderColumn!)} IN (${[...new Set(numbers)].join(", ")})`;
  const id = ENGINE_ID_COLUMN;
  return (
    `SELECT CAST(a.${id} AS VARCHAR) AS ${sqlIdentifier(READ_ID_ALIAS)}, ${cells} FROM ${shape.table} a ` +
    `WHERE a.${numbered} AND a.${id} NOT IN (` +
    `SELECT ${id} + 1 FROM ${shape.table} WHERE ${id} IN (SELECT ${id} - 1 FROM ${shape.table} WHERE ${numbered}))`
  );
}

/** Whether `row` is a passage of the document `head` begins: every cell the
 * passage carries, its id, number and text aside, is a copy of the head's,
 * since a load leaves a first-passage-only column empty on the rest and
 * copies every other. At least one cell must be compared, or nothing ties
 * the row to the head. */
function passageOf(row: RowRecord, head: RowRecord, document: TableDocument): boolean {
  let compared = 0;
  for (const [name, value] of Object.entries(row)) {
    if (name === READ_ID_ALIAS || name === document.orderColumn || name === document.textColumn) continue;
    if (value === null || value === undefined) continue;
    if (jsonify(value) !== jsonify(head[name])) return false;
    compared++;
  }
  return compared > 0;
}

/** A row's text cell, or "" when it has none. */
function passageText(row: RowRecord, document: TableDocument): string {
  // A document of records whose text sits in several columns reads each row
  // as the text of those it holds, so a row with text in another column is
  // not an empty line.
  if (document.textColumns && document.textColumns.length > 0) {
    return document.textColumns
      .map((column) => row[column])
      .filter((cell): cell is string => typeof cell === "string" && cell !== "")
      .join(" ");
  }
  const cell = row[document.textColumn];
  return typeof cell === "string" ? cell : "";
}

/** One document's walk: its first row, the passages read so far, the id of
 * the last, the number the next must carry, and why it stopped. */
interface Walk {
  head: RowRecord;
  texts: string[];
  last: bigint;
  next: number;
  done: boolean;
  note?: string;
}

/** Every passage of each document `heads` begin, in order: the rows at the
 * ids after the first passage's, numbered 1, 2, ... without a break, read a
 * window a round for every open document in one statement; where a block of
 * ids ends under a document (a commit boundary), the one row that begins a
 * block, carries the next number and copies the head's cells (`passageOf`),
 * found for every such document in one statement, and the walk goes on from
 * it. A document ends at a row of another number (the next record's first
 * passage), or at a block's end that nothing continues. More than one row
 * that could continue it is not guessed between: the document ends there,
 * with a note. */
async function walkPassages(
  db: Pick<PlatformDb, "querySql">,
  shape: TableShape,
  document: TableDocument,
  heads: readonly RowRecord[],
): Promise<Walk[]> {
  const walks: Walk[] = heads.map((head) => ({
    head,
    texts: [passageText(head, document)],
    last: BigInt(String(head[READ_ID_ALIAS])),
    next: 1,
    done: false,
  }));
  const order = document.orderColumn!;
  for (let round = 0; round < READ_WALK_ROUNDS_MAX; round++) {
    const open = walks.filter((w) => !w.done);
    if (open.length === 0) return walks;
    const windows = open.map((w) => [w.last + 1n, w.last + READ_WALK_WINDOW] as const);
    const byId = new Map<bigint, RowRecord>();
    for (const row of await db.querySql(readWindowSql(shape, document, windows))) {
      byId.set(BigInt(String(row[READ_ID_ALIAS])), row);
    }
    const boundaries: Walk[] = [];
    open.forEach((walk, i) => {
      const end = windows[i][1];
      while (walk.last < end) {
        const row = byId.get(walk.last + 1n);
        if (!row) {
          // No row holds the next id: a block of ids ends here.
          boundaries.push(walk);
          return;
        }
        if (Number(row[order]) !== walk.next) {
          walk.done = true;
          return;
        }
        walk.texts.push(passageText(row, document));
        walk.last += 1n;
        walk.next += 1;
      }
    });
    if (boundaries.length === 0) continue;
    const candidates = await db.querySql(
      readContinuationSql(
        shape,
        document,
        boundaries.map((w) => w.next),
      ),
    );
    for (const walk of boundaries) {
      const found = candidates.filter(
        (row) => Number(row[order]) === walk.next && passageOf(row, walk.head, document),
      );
      if (found.length !== 1) {
        walk.done = true;
        if (found.length > 1) {
          walk.note = `its passages from ${order} ${walk.next} on could not be told from another document's, so it ends there`;
        }
        continue;
      }
      walk.texts.push(passageText(found[0], document));
      walk.last = BigInt(String(found[0][READ_ID_ALIAS]));
      walk.next += 1;
    }
  }
  for (const walk of walks.filter((w) => !w.done)) {
    walk.note = `read to ${order} ${walk.next - 1}, past which this read does not follow a document`;
  }
  return walks;
}

/** Whole documents of a table that holds them (`TableShape.document`): each
 * named document's first row by the table's own path column, then, for a
 * table of passages, every passage after it (`walkPassages`), joined in
 * order, a passage to a line break, into the document's text, numbered by
 * line from 1 and paged (`readPages`). Each statement serves every document
 * named. The document is read whole and cut to its page here, since where a
 * line falls among the passages is known only once they are joined. */
export async function readRows(
  db: Pick<PlatformDb, "querySql">,
  shape: TableShape,
  paths: string[],
  opts: ReadOptions,
): Promise<Array<ReadFileResult | ReadFileMiss>> {
  const document = shape.document;
  if (!document) {
    throw new Error(
      `${shape.table} has no path column naming a document: read its rows with SQL by ${shape.keyColumn}`,
    );
  }
  const heads = (await db.querySql(readHeadsSql(shape, document, paths))).sort((a, b) =>
    BigInt(String(a[READ_ID_ALIAS])) < BigInt(String(b[READ_ID_ALIAS])) ? -1 : 1,
  );
  // A table of records: a document is its row (or rows), in the order of
  // their ids. A table of passages: each first passage's walk.
  const pieces = document.orderColumn
    ? (await walkPassages(db, shape, document, heads)).map((walk) => ({
        row: walk.head,
        text: walk.texts.join("\n"),
        note: walk.note,
      }))
    : heads.map((row) => ({ row, text: passageText(row, document), note: undefined }));
  const files = paths.map((path) => {
    const mine = pieces.filter((piece) => String(piece.row[document.pathColumn] ?? "") === path);
    if (mine.length === 0) return { path, byLine: null };
    const text = mine.map((piece) => piece.text).join("\n");
    const notes = mine.map((piece) => piece.note).filter((n): n is string => n !== undefined);
    return {
      path,
      byLine: new Map(text.split("\n").map((line, i) => [i + 1, line] as const)),
      ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
    };
  });
  return readPages(files, opts, `not in ${shape.table}`);
}
