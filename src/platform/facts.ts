// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What a statement's rows gain, and lose, before a caller reads them: the
// facts the service's verdict carries beside a ranked aggregate, folded into
// the rows; and the budget that keeps a wide result readable.
//
// "Which documents have the most text about X" runs as a search relation
// grouped by a column, its rows summed per group. The sums are right and are
// easily read wrong: a group's total over the top k reads as the size of the
// whole document, and a group the ranking reached by meaning alone reads as
// one about the term. A sentence in a tool's text does not prevent that; two
// numbers on the row do. The service's check reads them off the index for an
// aggregate of that shape (each group's whole length, and its lines holding
// each search term), and this folds them into the rows, so a row reads
// "1,089 of 11,847 lines" and a group with no line holding the term shows
// it. The facts are folded and then dropped from the verdict, which keeps
// the note saying what the two columns measure.

/** The facts about one group, as the service reports them. */
export interface GroupFacts {
  value: unknown;
  file_lines?: number;
  term_lines?: Record<string, number>;
}

/** A verdict that may carry the facts. */
export interface FactsVerdict {
  group_column?: string;
  groups?: GroupFacts[];
  note?: string;
  [key: string]: unknown;
}

/** The columns a row gains, named as the service names them. */
export const FILE_LINES_FIELD = "file_lines";
export const TERM_LINES_FIELD = "term_lines";
/** What a ranked row is numbered under: its 1-based place in the order the
 * statement asked for. A reader that drops the rows it judges off-topic and
 * renumbers the rest presents the remainder as the statement's ranking; with
 * the statement's own numbers on the rows, a row left out leaves a gap. */
export const RANK_FIELD = "rank";

/** Whether `statement` orders its rows, so their places are its own answer. */
export function ordersRows(statement: string): boolean {
  return /\border\s+by\b/i.test(statement);
}

/** `rows` numbered under `rank` with their 1-based place when `statement`
 * orders them, there is more than one, and no row carries a rank already: a
 * single row has no order to keep, and a statement that selected a `rank`
 * column said what it meant. `rank` goes first so the row reads in order. */
export function rankRows<R extends Record<string, unknown>>(rows: readonly R[], statement: string): R[] {
  if (rows.length < 2 || !ordersRows(statement) || rows.some((row) => RANK_FIELD in row)) return [...rows];
  return rows.map((row, i) => ({ [RANK_FIELD]: i + 1, ...row }) as R);
}

/** Characters of cell text one statement's result carries at most. A
 * statement that selects whole passages of a text table can return hundreds
 * of thousands of characters, past what an MCP client shows a model inline;
 * the result then goes to a file and the model reads a preview. Past the
 * budget a row keeps its place and loses its long text, so no row is
 * dropped. */
export const SQL_RESULT_CHAR_BUDGET = 24_000;
/** A text cell longer than this is cut and the cut marked, so one wide
 * column cannot spend the whole budget on its first rows. Half the budget:
 * a row of two such cells still fits, and a typical document passage, which
 * runs past 2,000 characters, comes back whole. */
export const SQL_CELL_CHAR_CAP = SQL_RESULT_CHAR_BUDGET / 2;
/** A string cell at most this long is a key or a name, kept on a row past
 * the budget; a longer one is text, dropped there. */
const KEY_CELL_CHARS = 120;

/** What the budget did to a result: how many cells were cut, how many rows
 * carry their keys alone. */
export interface SqlBudget {
  cutCells: number;
  keysOnly: number;
}

function cutCell(text: string): string {
  if (text.length <= SQL_CELL_CHAR_CAP) return text;
  return `${text.slice(0, SQL_CELL_CHAR_CAP)} …[cut: ${text.length - SQL_CELL_CHAR_CAP} more characters]`;
}

/** `rows` held to the result budget: every row kept, in order. While the
 * budget lasts a row's long text cells are cut at the cell cap; past it a
 * row keeps only its short cells (keys, names, numbers) and its text is one
 * statement away by those. `size` measures a row the way it is written. */
export function budgetSqlRows<R extends Record<string, unknown>>(
  rows: readonly R[],
  size: (row: Record<string, unknown>) => number,
  budget = SQL_RESULT_CHAR_BUDGET,
): { rows: Record<string, unknown>[]; budget: SqlBudget } {
  const out: Record<string, unknown>[] = [];
  const tally: SqlBudget = { cutCells: 0, keysOnly: 0 };
  let chars = 0;
  for (const row of rows) {
    const capped: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (typeof value === "string" && value.length > SQL_CELL_CHAR_CAP) {
        capped[key] = cutCell(value);
        tally.cutCells += 1;
      } else capped[key] = value;
    }
    const cost = size(capped);
    if (out.length === 0 || chars + cost <= budget) {
      out.push(capped);
      chars += cost;
      continue;
    }
    const slim: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (typeof value !== "string" || value.length <= KEY_CELL_CHARS) slim[key] = value;
    }
    out.push(slim);
    tally.keysOnly += 1;
    chars += size(slim);
  }
  return { rows: out, budget: tally };
}

/** What a budgeted result tells its reader, or null when nothing was cut. */
export function sqlBudgetHint(total: number, budget: SqlBudget): string | null {
  if (budget.cutCells === 0 && budget.keysOnly === 0) return null;
  const parts: string[] = [];
  if (budget.keysOnly > 0) {
    parts.push(
      `${budget.keysOnly} of ${total} rows carry their keys and short cells only, their text left out`,
    );
  }
  if (budget.cutCells > 0) {
    parts.push(`${budget.cutCells} long text cells were cut at ${SQL_CELL_CHAR_CAP} characters`);
  }
  return (
    `${parts.join("; ")}: the result passed the tool's budget. Narrow with WHERE or LIMIT, select ` +
    "substr(<text column>, 1, n) or the rows you mean by their key, or count instead of reading."
  );
}

/** `rows` with the verdict's facts folded in, and the verdict without the
 * facts it no longer needs to carry. A row whose group value has facts gains
 * `file_lines` when the source's length is known and `term_lines` when any
 * term was counted; every other row, and a verdict with no facts, comes back
 * as it was. Group values are compared as text, the way JSON carries them. */
export function foldValidationFacts<R extends Record<string, unknown>>(
  rows: readonly R[],
  verdict: FactsVerdict | undefined,
): { rows: R[]; verdict: FactsVerdict | undefined } {
  const column = verdict?.group_column;
  const groups = verdict?.groups;
  if (!verdict || typeof column !== "string" || !Array.isArray(groups) || groups.length === 0) {
    return { rows: [...rows], verdict };
  }
  const byValue = new Map<string, GroupFacts>();
  for (const fact of groups) byValue.set(String(fact.value), fact);
  const folded = rows.map((row) => {
    if (!(column in row)) return row;
    const fact = byValue.get(String(row[column]));
    if (!fact) return row;
    const out: Record<string, unknown> = { ...row };
    if (typeof fact.file_lines === "number") out[FILE_LINES_FIELD] = fact.file_lines;
    if (fact.term_lines && Object.keys(fact.term_lines).length > 0) out[TERM_LINES_FIELD] = fact.term_lines;
    return out as R;
  });
  const rest = { ...verdict };
  delete rest.groups;
  return { rows: folded, verdict: rest };
}
