// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// infino_sql: one statement, with the search functions callable inside it. On
// Infino Cloud its rows can be checked against the question, and a join held
// to the keys the service found. On an account with the agent tools on, a
// read is also ordered for its question by the service's grader, held to a
// size budget as SuperGrep's sql is, and, when the caller asks, joined by the
// rows the service's graph links to it (`expand`).

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { searchedTextColumn, validationUnavailable, type CheckedRows } from "../agent-api.js";
import { embed } from "../embedding.js";
import { guardSql } from "../guards.js";
import {
  joinGate,
  offKeyNote,
  tablesNamed,
  withoutComments,
  withoutGraphCalls,
  type Join,
} from "../join-gate.js";
import type { RowRecord } from "../platform/client.js";
import { NO_CONNECTED } from "../platform/graph-expand.js";
import {
  SQL_RESULT_CHAR_BUDGET,
  budgetSqlRows,
  foldValidationFacts,
  sqlBudgetHint,
} from "../platform/facts.js";
import { jsonify } from "../platform/json.js";
import { overPool, overPoolNote } from "../platform/rows.js";
import { ENGINE_ID_COLUMN, sqlIdentifier, sqlLiteral } from "../platform/table-shape.js";
import { GROUP_FACTS_NOTE, sqlRulesText, VALIDATION_NOTE } from "./supergrep-text.js";
import {
  agentErrFor,
  annotations,
  batched,
  databaseArg,
  errTextFor,
  fail,
  ok,
  otherDatabase,
  queryArgs,
  reachesAccount,
  RESULT_CHAR_BUDGET,
  timed,
  type AgentContext,
  type ToolContext,
  sentSizeIn,
  shedFields,
} from "./context.js";

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

// Substitute `{{name}}` placeholders in a SQL string with a query vector: embed
// each `embeds[name]` text with the server's embedder and inline it as a
// comma-separated float literal. This is what lets the vector_search /
// hybrid_search TVFs run from SQL (the engine itself never embeds). The
// injected values are model-generated floats, so there's no injection surface;
// a referenced placeholder with no supplied text is a hard error.
//
// On Infino Cloud a column the service filled is not this embedder's to
// query: its vectors are of the service's model. `serviceEmbeds` says, for
// the table and vector column of the search call a placeholder stands in,
// whether the service embeds a query for it. Such a placeholder is left for
// the service: `folded` holds its text, and the statement carries a marker
// where it stood (`foldedForService` writes the service's placeholder there
// once the statement has been read). A placeholder outside a search call
// that names its table and column, or with no `serviceEmbeds` to ask, is
// embedded here as ever.
export async function applyEmbeds(
  sql: string,
  embeds: Record<string, string> | undefined,
  serviceEmbeds?: (table: string, column: string) => Promise<boolean>,
): Promise<{ sql: string; folded: string[] }> {
  const referenced = new Set<string>();
  for (const m of sql.matchAll(PLACEHOLDER)) referenced.add(m[1]);
  if (referenced.size === 0) return { sql, folded: [] };
  if (!embeds) {
    throw new Error(
      `query has placeholder(s) {{${[...referenced].join("}}, {{")}}} but no 'embed' map was provided`,
    );
  }
  for (const name of referenced) {
    const text = embeds[name];
    if (typeof text !== "string" || text.length === 0) {
      throw new Error(`no 'embed' text supplied for placeholder {{${name}}}`);
    }
  }
  // Each placeholder by where it stands: one name may search two tables.
  const searched = serviceEmbeds ? searchedVectorColumns(sql) : new Map<number, VectorSlot>();
  const forService = new Map<number, VectorSlot>();
  for (const [at, slot] of searched) {
    if (await serviceEmbeds!(slot.table, slot.column)) forService.set(at, slot);
  }
  const literals = new Map<string, string>();
  for (const m of sql.matchAll(PLACEHOLDER)) {
    if (forService.has(m.index) || literals.has(m[1])) continue;
    literals.set(m[1], `'${Array.from(await embed(embeds[m[1]])).join(",")}'`);
  }
  const folded: string[] = [];
  let out = "";
  let copied = 0;
  for (const m of sql.matchAll(PLACEHOLDER)) {
    const slot = forService.get(m.index);
    const text = embeds[m[1]];
    if (slot && text.includes(SERVICE_PLACEHOLDER_CLOSE)) {
      throw new Error(
        `the embed text for {{${m[1]}}} contains ${SERVICE_PLACEHOLDER_CLOSE}, which ends the service's ` +
          "placeholder; reword the text without it",
      );
    }
    const [from, to] = slot ? [slot.from, slot.to] : [m.index, m.index + m[0].length];
    out += sql.slice(copied, from) + (slot ? foldMarker(folded.push(text) - 1) : literals.get(m[1]));
    copied = to;
  }
  return { sql: out + sql.slice(copied), folded };
}

/** The service's own placeholder, `{{q:"text"}}`: the text is embedded by
 * the service before the statement runs. It reads the text as written up to
 * the first `"}}`, with no escape, so quotes, braces and line breaks travel
 * as they are and a text holding that sequence cannot be sent. */
const SERVICE_PLACEHOLDER_OPEN = '{{q:"';
const SERVICE_PLACEHOLDER_CLOSE = '"}}';

/** What stands in a statement for a placeholder the service will embed,
 * while this server reads the statement (the guard, the join check, the
 * searched column): a string literal, as an inlined vector is, holding the
 * place of `folded[n]`. The text itself is kept out of the statement until
 * it is sent, so nothing in it is read as SQL here. */
const foldMarker = (n: number): string => `'\u0001${n}\u0001'`;
// eslint-disable-next-line no-control-regex
const FOLD_MARKER = /'\u0001(\d+)\u0001'/g;

/** `sql` as the service is sent it: each marker `applyEmbeds` left replaced
 * by the service's placeholder carrying its text. */
export function foldedForService(sql: string, folded: readonly string[]): string {
  return sql.replace(FOLD_MARKER, (full, n) =>
    folded[Number(n)] === undefined
      ? full
      : `${SERVICE_PLACEHOLDER_OPEN}${folded[Number(n)]}${SERVICE_PLACEHOLDER_CLOSE}`,
  );
}

/** A placeholder standing as the query of a search call: the table and
 * vector column the call names, and the span the placeholder takes, with
 * the quotes a caller put around it. */
interface VectorSlot {
  table: string;
  column: string;
  from: number;
  to: number;
}

const SQL_STRING = String.raw`'((?:[^']|'')*)'`;
const SLOT = String.raw`('?)(\{\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\})`;
const COMMA = String.raw`\s*,\s*`;
// vector_search('table', 'vec_col', {{q}}, k)
const VECTOR_CALL = new RegExp(
  String.raw`\bvector_search\s*\(\s*${SQL_STRING}${COMMA}${SQL_STRING}${COMMA}${SLOT}`,
  "dgi",
);
// hybrid_search('table', 'text_col', 'terms', 'vec_col', {{q}}, k)
const HYBRID_CALL = new RegExp(
  String.raw`\bhybrid_search\s*\(\s*${SQL_STRING}${COMMA}${SQL_STRING}${COMMA}${SQL_STRING}${COMMA}${SQL_STRING}${COMMA}${SLOT}`,
  "dgi",
);

/** The placeholders of `sql` that stand as the query vector of a
 * vector_search or hybrid_search call naming its table and vector column as
 * string literals, by where each `{{` stands. A placeholder anywhere else
 * is not in the map: its table cannot be read off the statement. */
function searchedVectorColumns(sql: string): Map<number, VectorSlot> {
  const unquote = (literal: string) => literal.replaceAll("''", "'");
  const slots = new Map<number, VectorSlot>();
  const calls = [
    { call: VECTOR_CALL, column: 2, slot: 4 },
    { call: HYBRID_CALL, column: 4, slot: 6 },
  ];
  for (const { call, column, slot } of calls) {
    for (const m of sql.matchAll(call)) {
      const [at, end] = m.indices![slot]!;
      // '{{q}}' is the same query: the service's placeholder carries its
      // own quotes, so the caller's go with it.
      const quoted = m[slot - 1] === "'" && sql[end] === "'";
      slots.set(at, {
        table: unquote(m[1]),
        column: unquote(m[column]),
        from: quoted ? at - 1 : at,
        to: quoted ? end + 1 : end,
      });
    }
  }
  return slots;
}

// The database's tables, for the join check: listed at most once a minute,
// since a statement may name a table created a moment ago.
const TABLES_TTL_MS = 60_000;

// The name the link lookup reads each row's key under, as a string.
export const LINK_KEY_ALIAS = "__infino_link_key";

/** `code` with its quoted text and everything inside parentheses blanked:
 * what is left is the outermost statement, whose ORDER BY and LIMIT are the
 * ones that order and cut its rows. */
export function outermost(code: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < code.length;) {
    const c = code[i]!;
    if (c === "'" || c === '"') {
      const close = code.indexOf(c, i + 1);
      const end = close < 0 ? code.length : close + 1;
      out += " ".repeat(end - i);
      i = end;
      continue;
    }
    if (c === "(") depth += 1;
    out += depth > 0 ? " " : c;
    if (c === ")") depth = Math.max(0, depth - 1);
    i += 1;
  }
  return out;
}

/** How the rows a result leaves out are read: the statement that returned
 * them, as run (comments removed), and whether the service's grader ordered
 * them. `inBatch` is the statement as sent, when it is one of a call's
 * `queries`: the result is then measured as its entry of the batch's
 * `results` (sentSizeIn), where it is sent. */
export interface Paging {
  code?: string;
  reranked?: boolean;
  inBatch?: string;
}

/** What a result whose first `shown` rows were kept says of the next ones:
 * how to read them, where OFFSET pages the statement's own order and not
 * otherwise. */
function nextRowsNote(shown: number, paging: Paging): string {
  if (shown === 0) {
    return (
      "The first row alone passes that, so no OFFSET returns it: select fewer or shorter columns (substr) " +
      "for it."
    );
  }
  const fewer = "or select fewer rows or columns.";
  if (paging.reranked) {
    return (
      "The rows are in the order the service's grader gave them for the question, which OFFSET does not page: " +
      "it skips rows of the statement's own order, not of this one. For the rest, select fewer or shorter columns " +
      "(substr), or narrow the statement (a WHERE, a smaller k or LIMIT)."
    );
  }
  if (paging.code === undefined) {
    return (
      `Run the statement again with OFFSET ${shown} added (to any OFFSET it has, under the same ORDER BY, and any ` +
      `LIMIT it has lowered by ${shown}) for the next rows, ${fewer}`
    );
  }
  const outer = outermost(paging.code);
  if (!/\border\s+by\b/i.test(outer)) {
    return (
      "The statement has no ORDER BY, so its rows have no stable order to page by OFFSET: add an ORDER BY that " +
      `gives every row its own place (a key last), then run it with OFFSET ${shown} for the next rows, ${fewer}`
    );
  }
  const cut = /\blimit\s+(\d+)(?:\s+offset\s+(\d+))?\s*$/i.exec(outer.trimEnd());
  if (cut) {
    const limit = Number(cut[1]);
    const offset = Number(cut[2] ?? 0);
    return (
      `Run the statement again with LIMIT ${limit - shown} OFFSET ${offset + shown}, under the same ORDER BY, ` +
      `for the next rows (its LIMIT lowered by the ${shown} rows returned, so the pages end where it did), ${fewer}`
    );
  }
  if (/\blimit\b/i.test(outer)) {
    return (
      `Run the statement again with OFFSET ${shown} added to any OFFSET it has and its LIMIT lowered by ${shown}, ` +
      `under the same ORDER BY, for the next rows, ${fewer}`
    );
  }
  return `Run the statement again with OFFSET ${shown} added (to any OFFSET it has, under the same ORDER BY) for the next rows, ${fewer}`;
}

/** `body` held to `budget` characters as sent, so the client hands it to the
 * model whole instead of keeping it in a file: its last rows are left out
 * until it fits, and `more` says how many and how to read them (`Paging`).
 * Every row stays one call away. A field too large to fit beside any rows
 * (a long `validation` or `connected`) is left out and named in `too_large`
 * (shedFields), since no page of rows would make room for it. */
export function pageRows<B extends { rows: unknown[] }>(
  body: B,
  budget: number,
  paging: Paging = {},
): B & { more?: string; too_large?: string } {
  const size = (value: object) => sentSizeIn(value, paging.inBatch);
  if (size(body) <= budget) return body;
  const all = body.rows;
  const lean = shedFields(body, "rows", budget, size);
  if (size(lean) <= budget) return lean;
  const shaped = (shown: number) => ({
    ...lean,
    rows: all.slice(0, shown),
    more:
      `${all.length - shown} of ${all.length} rows were left out to keep the result under ${RESULT_CHAR_BUDGET} ` +
      `characters, the size an agent client shows whole. ${nextRowsNote(shown, paging)}`,
  });
  let lo = 0;
  let hi = all.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (size(shaped(mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return shaped(lo);
}

// A statement that reads: what can be ordered, budgeted and expanded on an
// account with the agent tools on. A write's result is returned as it came.
const READ_STATEMENT = /^\s*(?:select|with)\b/i;

// What a reranked result that left rows out says beside the count: how to
// get every row instead.
const OVER_POOL_SQL_HINT =
  "A statement with its own GROUP BY, or an ORDER BY on anything but a search's score, is not reranked " +
  "and returns every row it finds";

// A word that makes a statement a write wherever it sits: a WITH that ends in
// an INSERT, a SELECT ... INTO. Looked for outside quoted text, in a statement
// naming another database, where only a read may run. A read naming a column
// by one of these words unquoted is refused with it, which errs the safe way.
const WRITE_WORD = /\b(?:insert|update|delete|merge|create|drop|alter|truncate|into)\b/i;
const QUOTED = /'[^']*'|"[^"]*"/g;

/** The word that makes `code` (a statement without its comments) something
 * other than a read, or null when it is one: a SELECT or a WITH naming no
 * write. */
export function writeWord(code: string): string | null {
  const lead = /^\s*(\w+)/.exec(code)?.[1] ?? "";
  if (!READ_STATEMENT.test(code)) return lead.toUpperCase() || "an empty statement";
  return WRITE_WORD.exec(code.replace(QUOTED, "''"))?.[0].toUpperCase() ?? null;
}

// The catalog views a statement can list tables and columns from:
// information_schema, and the SHOW statements DataFusion answers from it. An
// agent reads them through infino_list_tables, infino_describe_table and, with
// the agent tools on, infino_describe_columns, which answer from what the
// service keeps about each table rather than from every table's schema at once.
// Looked for outside quoted strings, so a value naming them still runs; a
// double-quoted "information_schema" is the view itself, so it is looked for too.
const CATALOG_VIEWS = /\binformation_schema\b/i;
const SHOW_STATEMENT = /^\s*show\b/i;
// Quoted runs, read left to right in one pass so an apostrophe inside a
// double-quoted name ("don't") is not taken for the start of a string.
const QUOTED_RUN = /"[^"]*"|'[^']*'/g;

/** What in `code` (a statement without its comments) reads the catalog's
 * views, or null when it reads none of them. */
export function catalogRead(code: string): string | null {
  if (SHOW_STATEMENT.test(code)) return "a SHOW statement";
  // Blank string values; keep double-quoted names, which can name the view.
  const names = code.replace(QUOTED_RUN, (run) => (run.startsWith('"') ? run : "''"));
  return CATALOG_VIEWS.test(names) ? "information_schema" : null;
}

/** The question a read with none is ordered for: the texts its statement
 * embeds, the query it searches by meaning, or nothing where it embeds none. */
function embedQuestion(embeds: Record<string, string> | undefined): string | undefined {
  const texts = Object.values(embeds ?? {})
    .map((t) => t.trim())
    .filter((t) => t !== "");
  return texts.length > 0 ? texts.join(" ") : undefined;
}

/** The statement that reads the link column `link` of the rows of `table`
 * whose `key` is one of `values`, each row's key under LINK_KEY_ALIAS as a
 * string. Every key travels as a string literal: an `_id` is too wide for a
 * number, so it is compared as a string and read back as one, and the rows
 * match on the same digits the read returned. */
export function linkLookupSql(table: string, key: string, link: string, values: readonly string[]): string {
  const keyRead = key === ENGINE_ID_COLUMN ? `CAST(${ENGINE_ID_COLUMN} AS VARCHAR)` : sqlIdentifier(key);
  return (
    `SELECT ${keyRead} AS ${sqlIdentifier(LINK_KEY_ALIAS)}, ${sqlIdentifier(link)} FROM ${sqlIdentifier(table)} ` +
    `WHERE ${sqlIdentifier(key)} IN (${values.map(sqlLiteral).join(", ")})`
  );
}

export function registerSqlTool(
  server: McpServer,
  { db, hosted, data, readOnly, scope }: ToolContext,
  agent: AgentContext | null,
): void {
  // `database` is offered, and said, only where the scope is the account.
  const account = reachesAccount({ data, scope });
  const { READ_ONLY, DESTRUCTIVE } = annotations(hosted);
  const errText = errTextFor(hosted);
  const agentErr = agentErrFor(hosted);
  const agentApi = agent?.api ?? null;
  const agentTools = agent?.tools ?? false;

  let tablesListed: { at: number; names: string[] } | null = null;
  function knownTables(): string[] {
    if (!tablesListed || performance.now() - tablesListed.at > TABLES_TTL_MS) {
      tablesListed = { at: performance.now(), names: db.listTables() };
    }
    return tablesListed.names;
  }

  // What a read's rows are checked against, as SuperGrep's sql checks every
  // statement over a table (its sqlOnPlatform), not only one that searches:
  // the text column the statement's own text search names, else the main
  // full-text column of the first table it names. Null for a write, or for a
  // read naming no table with a full-text column. A table that cannot be
  // described is said on stderr, and the read then runs without a verdict.
  async function checkedColumn(
    code: string,
    names: readonly string[] | (() => readonly string[]),
    database?: string,
  ): Promise<{ table: string; column: string } | null> {
    const searched = searchedTextColumn(code);
    if (searched || !READ_STATEMENT.test(code)) return searched;
    const table = tablesNamed(withoutGraphCalls(code), typeof names === "function" ? names() : names)[0];
    if (table === undefined) return null;
    try {
      const column = data
        ? (await data.shape(database, table)).primaryText
        : database === undefined && agentApi
          ? await agentApi.primaryText(table)
          : "";
      return column !== "" ? { table, column } : null;
    } catch (err) {
      console.error(
        `${table} could not be described; the statement runs without a verdict: ${agentErr(err)}`,
      );
      return null;
    }
  }

  // Each row's own link, where the one table a read names has a link column
  // (`linkColumn`) and the statement did not select it: looked up by the key
  // the rows do carry, the table's or the engine's `_id`, in one statement,
  // and set on each row, so every row a read returns can be cited as its
  // link. Rows that carry neither a link nor a key to look one up by - an
  // aggregate's, or a selection that left both out - are said to be so when
  // they hold the table's text, and a lookup that fails is said in the
  // result: never a row passed off as having no link.
  async function withLinks(
    code: string,
    rows: RowRecord[],
    other?: string,
  ): Promise<{ rows: RowRecord[]; links?: string }> {
    if (!data || rows.length === 0) return { rows };
    let named: string[];
    let shape;
    try {
      const names = other === undefined ? knownTables() : await data.tableNames(other, true);
      named = tablesNamed(code, names);
      if (named.length !== 1) return { rows };
      shape = await data.shape(other, named[0]);
    } catch (err) {
      return { rows, links: `the rows' links were not read: ${agentErr(err)}` };
    }
    const link = shape.linkColumn;
    if (!link || rows.every((row) => typeof row[link] === "string")) return { rows };
    const key = [shape.keyColumn, ENGINE_ID_COLUMN].find((k) => rows.some((row) => row[k] != null));
    if (key === undefined) {
      const textual = shape.textColumns.some((column) => rows.some((row) => row[column] !== undefined));
      return textual
        ? {
            rows,
            links: `these rows carry neither ${link} nor ${shape.keyColumn}: select ${link} to cite each row as its link`,
          }
        : { rows };
    }
    const values = [
      ...new Set(
        rows
          .map((row) => row[key])
          .filter((v) => v != null)
          .map(String),
      ),
    ];
    try {
      const found = await data.client(other).querySql(linkLookupSql(shape.table, key, link, values));
      const byKey = new Map(found.map((row) => [String(row[LINK_KEY_ALIAS]), row[link]]));
      return {
        rows: rows.map((row) => {
          const at = row[key] == null ? undefined : byKey.get(String(row[key]));
          return at === undefined || row[link] !== undefined ? row : { ...row, [link]: at };
        }),
      };
    } catch (err) {
      return { rows, links: `the rows' ${link} could not be read by ${key}: ${agentErr(err)}` };
    }
  }

  // The service's keys among a set of tables, asked for once per set for the
  // server's life. A service that cannot answer leaves the statement unchecked
  // rather than unrun - the check is a guard, not a precondition - and says so
  // on stderr. `other` is another database of the account, whose keys are
  // its own: asked of it, and kept under its name.
  const keysAsked = new Map<string, Promise<Join[]>>();
  function keysAmong(tables: string[], other?: string): Promise<Join[]> {
    const set = [...tables].sort().join(",");
    const kept = other === undefined ? set : `${other}\n${set}`;
    let pending = keysAsked.get(kept);
    if (!pending) {
      pending = (other === undefined ? agentApi!.joinKeys(tables) : data!.quick(other).joinKeys(tables))
        .then((record) =>
          ((record.joins as Join[] | undefined) ?? []).filter((j) => typeof j?.predicate === "string"),
        )
        .catch((err) => {
          console.error(
            `join_keys for ${set}${other === undefined ? "" : ` of ${other}`} failed; ` +
              `the statement runs unchecked: ${agentErr(err)}`,
          );
          keysAsked.delete(kept);
          return [] as Join[];
        });
      keysAsked.set(kept, pending);
    }
    return pending;
  }

  // A read's result on an account with the agent tools on, as SuperGrep's sql
  // returns it: the verdict's facts about a ranked aggregate's groups folded
  // into the rows and the rows held to the size budget (SQL_RESULT_CHAR_BUDGET,
  // under the 50,000 characters past which an agent client keeps a tool's
  // result in a file); with `expand`, and a statement over one table, the rows
  // the service's graph links to them are added, at the cost of one more
  // request. `checked` is what the service said of the rows when it was
  // asked to check or order them.
  async function readResult(
    asked: {
      statement: string;
      code: string;
      embeds?: Record<string, string>;
      expand?: boolean;
      // How many statements the call carries, when it carries `queries`:
      // they share the one size budget.
      share?: number;
      // Whether each row's link is looked up where the statement left it out.
      links?: boolean;
      // A join on other columns than the keys found: said beside the rows.
      offKey?: { tables: string[]; keys: Join[] };
    },
    rows: RowRecord[],
    tookMs: number,
    checked: Pick<CheckedRows, "validation" | "rerank"> = {},
    // The other database the rows were read from, said beside them.
    other?: string,
  ) {
    const linked = asked.links === true ? await withLinks(asked.code, rows, other) : { rows };
    rows = linked.rows;
    let connected = null;
    // Why `expand` added nothing, said in the result in place of `connected`.
    let graph: string | undefined;
    if (asked.expand) {
      // An aggregate's rows seed nothing; the words the statement searched by
      // still find the facts holding them. A statement over several tables has
      // crossed them already, and one calling a graph function asked for itself.
      const named = /\bgraph_(?:walk|rank)\s*\(/i.test(asked.code)
        ? []
        : tablesNamed(withoutGraphCalls(asked.code), knownTables());
      const embedded = Object.values(asked.embeds ?? {})
        .join(" ")
        .trim();
      if (named.length === 1) {
        connected = await agentApi!.connected(
          named[0],
          rows,
          { statement: asked.statement, ...(embedded ? { query: embedded } : {}) },
          (reason) => (graph = reason),
        );
      } else graph = NO_CONNECTED.notOneTable;
    }
    const folded = foldValidationFacts(rows, checked.validation);
    const held = budgetSqlRows(
      folded.rows,
      (row) => jsonify(row).length,
      SQL_RESULT_CHAR_BUDGET / (asked.share ?? 1),
    );
    const out = held.rows;
    const validation = folded.verdict;
    const hint = sqlBudgetHint(folded.rows.length, held.budget);
    // Rows the grader's pool left out are said, so the rows returned are not
    // taken for every row there is.
    const reranked = checked.rerank !== undefined && checked.rerank.skipped === undefined;
    const cut = reranked ? overPool(checked.rerank) : 0;
    return ok(
      pageRows(
        {
          ...(other === undefined ? {} : { database: other }),
          rows: out,
          ...(hint ? { hint } : {}),
          ...(cut > 0 ? { over_pool: `${overPoolNote(cut)}. ${OVER_POOL_SQL_HINT}` } : {}),
          ...(connected ? { connected } : graph ? { graph } : {}),
          ...(validation ? { validation } : {}),
          ...(linked.links ? { links: linked.links } : {}),
          ...(asked.offKey ? { join_keys: offKeyNote(asked.offKey, rows.length) } : {}),
          took_ms: tookMs,
        },
        RESULT_CHAR_BUDGET / (asked.share ?? 1),
        {
          code: asked.code,
          reranked,
          ...(asked.share === undefined ? {} : { inBatch: asked.statement }),
        },
      ),
    );
  }

  // A statement over another database of the account, named on the call. Only
  // a read runs there, over the service's REST routes (the binding reaches the
  // connected database alone): held to that database's join keys among that
  // database's tables, checked against its question (checkedColumn), ordered
  // for the question, and, when the checked read cannot
  // answer for a statement with no text search, run plain. A write is refused
  // before anything is sent, and so is `expand`, whose graph is the connected
  // database's.
  async function readOnDatabase(
    other: string,
    asked: Parameters<typeof readResult>[0],
    sql: string,
    question: string | undefined,
    // The table the call says the statement is about (`table`).
    about?: string,
  ) {
    const write = writeWord(asked.code);
    if (write !== null) {
      return fail(
        `sql refused: with \`database\` only a read runs (a SELECT, or a WITH that only selects), and this ` +
          `statement names ${write}. A write goes to the connected database: leave \`database\` out. ` +
          `Nothing was sent to ${other}.`,
      );
    }
    if (asked.expand) {
      return fail(
        "sql refused: `expand` reads the connected database's graph and does not go with `database`; drop one.",
      );
    }
    let names: string[];
    try {
      names = await data!.tableNames(other);
    } catch (err) {
      return fail(`sql failed: the tables of ${other} could not be listed: ${agentErr(err)}`);
    }
    // A table the kept list lacks may have been made since it was read, so
    // the list is read once more before the table is refused.
    if (about !== undefined && !names.includes(about)) {
      try {
        names = await data!.tableNames(other, true);
      } catch (err) {
        return fail(`sql failed: the tables of ${other} could not be listed: ${agentErr(err)}`);
      }
      if (!names.includes(about)) {
        return fail(
          `sql: ${other} has no table ${about}; its tables are ${names.join(", ")}. Nothing was run.`,
        );
      }
    }
    const verdict = await joinGate(asked.code, names, (tables) => keysAmong(tables, other));
    // A read joined off the keys runs, and its rows say which keys hold.
    if (verdict.kind === "offKey") asked = { ...asked, offKey: verdict };
    // What the rows are checked against: the main full-text column of the
    // table the call named, else the column the statement's own text search
    // names. A named table that cannot be described, or has no full-text
    // column, leaves it to the statement.
    let searched =
      about === undefined && agentTools
        ? await checkedColumn(asked.code, names, other)
        : searchedTextColumn(asked.code);
    if (about !== undefined) {
      try {
        const column = (await data!.shape(other, about)).primaryText;
        if (column !== "") searched = { table: about, column };
      } catch (err) {
        console.error(
          `${other}.${about} could not be described; the rows are checked as the statement names ` +
            `its search: ${agentErr(err)}`,
        );
      }
    }
    const order = question?.trim() || embedQuestion(asked.embeds);
    if (searched || order) {
      const t0 = performance.now();
      try {
        const checked = await data!.quick(other).querySqlValidated(
          sql,
          searched
            ? {
                table_name: searched.table,
                field_name: searched.column,
                ...(question ? { question } : {}),
              }
            : undefined,
          order ? { question: order } : undefined,
        );
        const tookMs = Math.round((performance.now() - t0) * 1000) / 1000;
        return await readResult(
          asked,
          checked.rows,
          tookMs,
          { ...(searched ? { validation: checked.validation ?? {} } : {}), rerank: checked.rerank },
          other,
        );
      } catch (err) {
        // As before this check covered every read: a named table, or the
        // statement's own text search, fails loudly; a read checked only
        // against the first table it names runs below as it always has.
        const loud = about !== undefined ? searched : searchedTextColumn(asked.code);
        if (loud && !validationUnavailable(err)) return fail(`sql failed: ${agentErr(err)}`);
      }
    }
    try {
      const t0 = performance.now();
      const rows = await data!.client(other).querySql(sql);
      const tookMs = Math.round((performance.now() - t0) * 1000) / 1000;
      return await readResult(asked, rows, tookMs, {}, other);
    } catch (err) {
      return fail(`sql failed: ${agentErr(err)}`);
    }
  }

  server.registerTool(
    "infino_sql",
    {
      title: "SQL over Infino",
      annotations: readOnly ? READ_ONLY : DESTRUCTIVE,
      description:
        // SuperGrep's sql text, word for word (tools/supergrep-text.ts).
        sqlRulesText({ serviceEmbeds: Boolean(data), joins: agentTools, read: Boolean(data) }) +
        "vector_search and hybrid_search need a query vector: put a {{name}} placeholder " +
        'where the vector goes and pass embed:{"name":"query text"} — the server embeds the text and substitutes the ' +
        "vector in. " +
        (readOnly
          ? "This server is read-only: one SELECT, or a WITH that only selects, per call; any other statement is refused."
          : "Any single statement is allowed, DDL/DML included.") +
        " Several read statements at once: pass `queries`." +
        (agentApi && agentTools
          ? " A statement that reads information_schema, or a SHOW statement, is refused: call " +
            "infino_describe_columns with your question for the cards of the tables it needs, then with a table " +
            "for its columns."
          : " A statement that reads information_schema, or a SHOW statement, is refused: infino_list_tables and " +
            "infino_describe_table list the tables and their columns.") +
        (agentApi
          ? VALIDATION_NOTE +
            (agentTools ? GROUP_FACTS_NOTE : "") +
            " A GROUP BY " +
            "over a search function with a k under 300 is refused, since its totals rank a share of the top k rather " +
            "than the table."
          : "") +
        (agentTools
          ? " When a question needs more than one table, call infino_join_keys with them before querying the " +
            "second, and join them in one statement on a key it found, with a JOIN or an IN subquery, rather " +
            "than one query per table; a read joined on other " +
            "columns runs, a read or a write, and its result names the keys found." +
            " With `question`, a read's rows are also ordered for it by the service's " +
            "grader, unless the statement groups them or orders them by anything but a search's score; " +
            "`over_pool` then says when rows past the grader's pool were left out. " +
            "A result past the tool's budget keeps every row's keys and places and cuts the text, so select " +
            "the lines you mean rather than whole windows. " +
            "`expand: true` adds `connected`, the rows of other tables and facts " +
            "the service's graph links to the result of a read over one table, for one more request to the " +
            "service, which may be metered."
          : "") +
        (account
          ? " With `database`, a read runs over that database of the account instead of the connected one " +
            "(infino_list_databases names them), held to that database's join keys; a statement that writes " +
            "is refused there, and `expand` does not go with it. " +
            (agentApi && agentTools
              ? "infino_describe_columns reads the connected database unless it is given `database`: for another " +
                "database's tables and columns, call infino_list_databases with `database` (and `table`), or " +
                "infino_describe_columns with `database`."
              : "infino_list_tables and infino_describe_table read the connected database only: for another " +
                "database's tables and columns, call infino_list_databases with `database` (and `table`).")
          : "") +
        (data
          ? " On Infino Cloud, a {{name}} placeholder that searches a table the service embedded is embedded " +
            "by the service, with the model that filled the table, not by this server."
          : ""),
      inputSchema: {
        ...queryArgs(
          "A single SQL statement. May use search TVFs and {{name}} vector placeholders.",
          "Several read statements in one call (each a SELECT, or a WITH that only selects), run at the same " +
            "time and sharing the other arguments; the result is then `results`, one statement's result per " +
            "statement in the same order, each under its `query`, a failed or refused one as its `error`. " +
            // The size budget holds only on an account with the agent tools on.
            (agentApi && agentTools ? "The statements share the one size budget. " : "") +
            "A statement that writes is refused " +
            "here: send it alone, as `query`. Use it in place of one call per statement. With it, `query` " +
            "is not read.",
        ),
        embed: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            "Map of placeholder name -> query text. Each text is embedded with the server's embedder and its vector " +
              "is substituted for every {{name}} in the query — required to use vector_search / hybrid_search. " +
              'E.g. {"q":"error timeout"} fills {{q}}.',
          ),
        ...(agentApi
          ? {
              question: z
                .string()
                .optional()
                .describe(
                  "The question these rows are meant to answer, in the words it was asked. Used only to check " +
                    "the rows against it - the result's 'validation' then says whether they answer it and what " +
                    "is missing if not." +
                    (agentTools
                      ? " On this account the service's grader also orders a read's rows for it; absent, a read " +
                        "that embeds a text is ordered for that text."
                      : ""),
                ),
            }
          : {}),
        ...(agentApi && agentTools
          ? {
              expand: z
                .boolean()
                .optional()
                .describe(
                  "Reads over one table only. true asks the service's graph for the rows of other tables and " +
                    "the facts it links to this result, returned as `connected` when it links any. It is one " +
                    "more request to the service, which may be metered, and can add up to five seconds. Absent " +
                    "or false, no such request is made.",
                ),
            }
          : {}),
        ...(account
          ? {
              database: databaseArg(
                "Reads only. Another database of the account to run the statement over instead of the " +
                  "connected one, by the name infino_list_databases gives. A statement that writes is " +
                  "refused with it, and nothing is sent. Absent, the connected database.",
              ),
            }
          : {}),
        // Beside `database`, where a statement's rows are checked at all.
        ...(account
          ? {
              table: z
                .string()
                .min(1)
                .optional()
                .describe(
                  "Only with `database`: the table of that database the statement is about, whose main " +
                    "full-text column the rows are checked against. Absent, the table the statement's own " +
                    "text search names.",
                ),
            }
          : {}),
        // Each row's own link, read by its key where a statement left it
        // out: an Infino Cloud read, over a table with a link column.
        ...(data
          ? {
              links: z
                .boolean()
                .optional()
                .describe(
                  "true: over a table whose rows each have their own link, every row of a read comes back with it, " +
                    "read by the row's key where the statement did not select it. Pass it when the answer will cite rows.",
                ),
            }
          : {}),
      },
    },
    batched(
      "sql",
      async ({ query, embed: embeds, question, expand, database, table: about, share, links }) => {
        // Read-only mode (INFINO_MCP_READ_ONLY): anything but a read is refused
        // here, before a placeholder is embedded or a request made. So is a
        // write among `queries` in any mode: the statements of a batch run at
        // the same time, so none may depend on what another changed.
        const refused = readOnly || share !== undefined ? writeWord(withoutComments(query)) : null;
        if (refused !== null && readOnly) {
          return fail(
            `sql refused: this server is read-only, so only a read runs (a SELECT, or a WITH that only selects), ` +
              `and this statement names ${refused}. Nothing was sent or run.`,
          );
        }
        if (refused !== null) {
          return fail(
            "sql refused: `queries` runs reads only (a SELECT, or a WITH that only selects), and this " +
              `statement names ${refused}. Send a statement that writes alone, as \`query\`. Nothing was sent or run.`,
          );
        }
        const catalog = catalogRead(withoutComments(query));
        if (catalog !== null) {
          // infino_list_tables and infino_describe_table read the connected
          // database only, so a statement over another one is sent to the
          // tools that take `database`. With the agent tools there is no
          // infino_describe_table: infino_describe_columns reads the columns.
          const elsewhere = account ? otherDatabase(data, database) : undefined;
          const agentic = agentApi !== null && agentTools;
          return fail(
            `sql refused: this statement reads ${catalog}. ` +
              (elsewhere === undefined
                ? agentic
                  ? "Call infino_describe_columns with your question for the cards of the tables it needs, then " +
                    "with a table for its columns"
                  : "List the tables with infino_list_tables, and a table's columns with infino_describe_table"
                : `List the tables of ${elsewhere} with infino_list_databases and \`database\`, and a table's ` +
                  "columns there with `database` and `table`" +
                  (agentic
                    ? " or, for the columns a question needs, infino_describe_columns with `database`"
                    : "")) +
              ". Nothing was sent or run.",
          );
        }
        try {
          const texts = embeds as Record<string, string> | undefined;
          const other = otherDatabase(data, database);
          if (about !== undefined && database === undefined) {
            return fail(
              "sql refused: `table` goes with `database`, naming the table of that database the statement is " +
                "about; pass the database, or drop `table`. Nothing was sent or run.",
            );
          }
          const filled = await applyEmbeds(
            query,
            texts,
            data ? (table, column) => data.serviceEmbeds(other, table, column) : undefined,
          );
          const sql = guardSql(filled.sql);
          // The statement as the service is sent it, when it holds a query the
          // service embeds: such a statement runs over the service's REST
          // routes, never through the binding, which would send the marker.
          const sent = filled.folded.length > 0 ? foldedForService(sql, filled.folded) : sql;
          const overRest = sent !== sql;
          const code = withoutComments(sql);
          // What an account with the agent tools on adds applies to reads alone.
          const reads = agentApi !== null && agentTools && READ_STATEMENT.test(code);
          const extras: Parameters<typeof readResult>[0] = {
            statement: query,
            code,
            embeds: texts,
            expand,
            share,
            links: links === true,
          };
          if (other !== undefined) return await readOnDatabase(other, extras, sent, question, about);
          if (agentApi && agentTools) {
            const verdict = await joinGate(code, knownTables(), keysAmong);
            // A statement joined off the keys runs, a read or a write, and its
            // result names the keys found.
            if (verdict.kind === "offKey") extras.offKey = verdict;
          }
          // Every read over a table is checked on an account with the agent
          // tools; elsewhere only a statement's own text search is.
          const searched = agentApi
            ? agentTools
              ? await checkedColumn(code, knownTables)
              : searchedTextColumn(code)
            : null;
          // The grader orders a read for its question, in the call that runs it:
          // every query is a question, so a read without one is ordered for the
          // texts its statement embeds.
          const asked = reads ? question?.trim() || embedQuestion(texts) : undefined;
          if (agentApi && (searched || asked)) {
            const t0 = performance.now();
            try {
              const checked = await agentApi.querySqlChecked(
                sent,
                searched ? { ...searched, ...(question ? { question } : {}) } : null,
                asked ? { question: asked } : undefined,
              );
              const tookMs = Math.round((performance.now() - t0) * 1000) / 1000;
              if (reads) {
                return await readResult(extras, checked.rows, tookMs, {
                  ...(searched ? { validation: checked.validation ?? {} } : {}),
                  rerank: checked.rerank,
                });
              }
              return ok(
                pageRows(
                  {
                    rows: checked.rows,
                    validation: checked.validation ?? {},
                    took_ms: tookMs,
                    ...(extras.offKey ? { join_keys: offKeyNote(extras.offKey, null) } : {}),
                  },
                  RESULT_CHAR_BUDGET / (share ?? 1),
                  { code, ...(share === undefined ? {} : { inBatch: query }) },
                ),
              );
            } catch (err) {
              // A statement with no text search of its own (checked against its
              // table's text column, or sent for its order alone): whatever kept
              // that from answering, it runs below as it always has.
              if (searchedTextColumn(code) && !validationUnavailable(err)) {
                return fail(`sql failed: ${agentErr(err)}`);
              }
              // A deployment that cannot check results runs the query unchecked.
            }
          }
          const t0 = performance.now();
          const { value: rows, tookMs } = overRest
            ? {
                value: await data!.client().querySql(sent),
                tookMs: Math.round((performance.now() - t0) * 1000) / 1000,
              }
            : timed(() => db.querySql(sql));
          if (reads) return await readResult(extras, rows as RowRecord[], tookMs);
          if (READ_STATEMENT.test(code)) {
            const linked =
              links === true ? await withLinks(code, rows as RowRecord[]) : { rows: rows as RowRecord[] };
            return ok(
              pageRows(
                { rows: linked.rows, ...(linked.links ? { links: linked.links } : {}), took_ms: tookMs },
                RESULT_CHAR_BUDGET / (share ?? 1),
                { code, ...(share === undefined ? {} : { inBatch: query }) },
              ),
            );
          }
          return ok(
            pageRows(
              {
                rows: rows as unknown[],
                took_ms: tookMs,
                ...(extras.offKey ? { join_keys: offKeyNote(extras.offKey, null) } : {}),
              },
              RESULT_CHAR_BUDGET / (share ?? 1),
              {
                code,
                ...(share === undefined ? {} : { inBatch: query }),
              },
            ),
          );
        } catch (err) {
          return fail(`sql failed: ${errText(err)}`);
        }
      },
      // On an account with the agent tools, a batch of reads is one ask: the
      // service runs the statements as written, together, merges their rows
      // and grades them once for the question, or returns them ungraded when
      // the call carries none. A statement that writes, reads the catalog or
      // another database, or asks for `expand`, `links` or `table` sends the
      // batch one statement at a time, as before.
      agentApi && agentTools
        ? {
            ask: (request) => agentApi.ask(request),
            call: async ({ embed: embeds, expand, database, table: about, links }, query) => {
              const code = withoutComments(query);
              if (expand || links || about !== undefined || otherDatabase(data, database) !== undefined)
                return null;
              if (!READ_STATEMENT.test(code) || writeWord(code) !== null || catalogRead(code) !== null)
                return null;
              const filled = await applyEmbeds(
                query,
                embeds as Record<string, string> | undefined,
                data ? (table, column) => data.serviceEmbeds(undefined, table, column) : undefined,
              );
              const sql = guardSql(filled.sql);
              return {
                tool: "query_sql",
                args: { sql: filled.folded.length > 0 ? foldedForService(sql, filled.folded) : sql },
              };
            },
            question: ({ question }) => question,
          }
        : null,
    ),
  );
}
