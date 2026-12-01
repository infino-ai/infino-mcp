// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// infino_sql: one statement, with the search functions callable inside it. On
// Infino Cloud its rows can be checked against the question, and a join held
// to the keys the service found. On an account with the agent tools on, a
// read is also ordered for its question by the service's grader, and, when
// the caller asks, held to a size budget (`budget`) and joined by the rows
// the service's graph links to it (`expand`).

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { searchedTextColumn, validationUnavailable, type CheckedRows } from "../agent-api.js";
import { embed } from "../embedding.js";
import { guardSql } from "../guards.js";
import {
  joinGate,
  joinRefusal,
  tablesNamed,
  withoutComments,
  withoutGraphCalls,
  type Join,
} from "../join-gate.js";
import type { RowRecord } from "../platform/client.js";
import { budgetSqlRows, foldValidationFacts, sqlBudgetHint } from "../platform/facts.js";
import { jsonify } from "../platform/json.js";
import { overPool, overPoolNote } from "../platform/rows.js";
import {
  agentErrFor,
  annotations,
  databaseArg,
  errTextFor,
  fail,
  ok,
  otherDatabase,
  reachesAccount,
  timed,
  type AgentContext,
  type ToolContext,
} from "./context.js";

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

// Substitute `{{name}}` placeholders in a SQL string with a query vector: embed
// each `embeds[name]` text with the server's embedder and inline it as a
// comma-separated float literal. This is what lets the vector_search /
// hybrid_search TVFs run from SQL (the engine itself never embeds). The
// injected values are model-generated floats, so there's no injection surface;
// a referenced placeholder with no supplied text is a hard error.
async function applyEmbeds(sql: string, embeds: Record<string, string> | undefined): Promise<string> {
  const referenced = new Set<string>();
  for (const m of sql.matchAll(PLACEHOLDER)) referenced.add(m[1]);
  if (referenced.size === 0) return sql;
  if (!embeds) {
    throw new Error(
      `query has placeholder(s) {{${[...referenced].join("}}, {{")}}} but no 'embed' map was provided`,
    );
  }
  const literals = new Map<string, string>();
  for (const name of referenced) {
    const text = embeds[name];
    if (typeof text !== "string" || text.length === 0) {
      throw new Error(`no 'embed' text supplied for placeholder {{${name}}}`);
    }
    const vec = await embed(text);
    literals.set(name, `'${Array.from(vec).join(",")}'`);
  }
  return sql.replace(PLACEHOLDER, (full, name) => literals.get(name) ?? full);
}

// The database's tables, for the join check: listed at most once a minute,
// since a statement may name a table created a moment ago.
const TABLES_TTL_MS = 60_000;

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

  // A read's result on an account with the agent tools on. As it came, unless
  // the caller asked for more: with `budget`, the verdict's facts about a
  // ranked aggregate's groups are folded into the rows and the rows held to
  // the size budget; with `expand`, and a statement over one table, the rows
  // the service's graph links to them are added, at the cost of one more
  // request. `checked` is what the service said of the rows when it was
  // asked to check or order them.
  async function readResult(
    asked: {
      statement: string;
      code: string;
      embeds?: Record<string, string>;
      budget?: boolean;
      expand?: boolean;
    },
    rows: RowRecord[],
    tookMs: number,
    checked: Pick<CheckedRows, "validation" | "rerank"> = {},
    // The other database the rows were read from, said beside them.
    other?: string,
  ) {
    let connected = null;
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
        connected = await agentApi!.connected(named[0], rows, {
          statement: asked.statement,
          ...(embedded ? { query: embedded } : {}),
        });
      }
    }
    let out: Record<string, unknown>[] = rows;
    let validation = checked.validation;
    let hint: string | null = null;
    if (asked.budget) {
      const folded = foldValidationFacts(rows, validation);
      const held = budgetSqlRows(folded.rows, (row) => jsonify(row).length);
      out = held.rows;
      validation = folded.verdict;
      hint = sqlBudgetHint(folded.rows.length, held.budget);
    }
    // Rows the grader's pool left out are said, so the rows returned are not
    // taken for every row there is.
    const reranked = checked.rerank !== undefined && checked.rerank.skipped === undefined;
    const cut = reranked ? overPool(checked.rerank) : 0;
    return ok({
      ...(other === undefined ? {} : { database: other }),
      rows: out,
      ...(hint ? { hint } : {}),
      ...(cut > 0 ? { over_pool: `${overPoolNote(cut)}. ${OVER_POOL_SQL_HINT}` } : {}),
      ...(connected ? { connected } : {}),
      ...(validation ? { validation } : {}),
      took_ms: tookMs,
    });
  }

  // A statement over another database of the account, named on the call. Only
  // a read runs there, over the service's REST routes (the binding reaches the
  // connected database alone): held to that database's join keys among that
  // database's tables, checked against its question where it searches a text
  // column, ordered for the question, and, when the checked read cannot
  // answer for a statement with no text search, run plain. A write is refused
  // before anything is sent, and so is `expand`, whose graph is the connected
  // database's.
  async function readOnDatabase(
    other: string,
    asked: Parameters<typeof readResult>[0],
    sql: string,
    question: string | undefined,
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
    const verdict = await joinGate(asked.code, names, (tables) => keysAmong(tables, other));
    if (verdict.kind === "refuse") return fail(joinRefusal("sql", verdict));
    const searched = searchedTextColumn(asked.code);
    const order = question?.trim() || undefined;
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
        if (searched && !validationUnavailable(err)) return fail(`sql failed: ${agentErr(err)}`);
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
        "Use for structural or analytical questions — counts, GROUP BY, joins, aggregates, filtering by column value — " +
        "returning result rows. The engine's search functions are callable as table-valued relations, so a single query " +
        "can rank AND aggregate: bm25_search('table','text_col','terms', k) — also bm25_search_prefix / token_match / " +
        "exact_match — need no embedding. vector_search('table','vec_col', {{q}}, k) and " +
        "hybrid_search('table','text_col','terms','vec_col', {{q}}, k) need a query vector: put a {{name}} placeholder " +
        'where the vector goes and pass embed:{"name":"query text"} — the server embeds the text and substitutes the ' +
        "vector in. Example: SELECT path, SUM(end_line - start_line + 1) AS lines FROM " +
        "bm25_search('docs','body','error timeout', 300) GROUP BY path ORDER BY lines DESC. " +
        (readOnly
          ? "This server is read-only: one SELECT, or a WITH that only selects, per call; any other statement is refused."
          : "Any single statement is allowed, DDL/DML included.") +
        (agentApi
          ? " On Infino Cloud a query that searches a text column has its rows checked against `question`: the " +
            "result's `validation` says whether they answer it, and what the column holds nowhere if not. A GROUP BY " +
            "over a search function with a k under 300 is refused, since its totals rank a share of the top k rather " +
            "than the table."
          : "") +
        (agentTools
          ? " A statement that joins tables must join them on a key infino_join_keys found; one that does not is " +
            "refused with the keys. With `question`, a read's rows are also ordered for it by the service's " +
            "grader, unless the statement groups them or orders them by anything but a search's score; " +
            "`over_pool` then says when rows past the grader's pool were left out. Two optional arguments " +
            "change a read's result, and without them nothing changes: `budget: true` keeps every row but " +
            "cuts long text cells and, past a size budget, leaves rows their short cells only (`hint` says " +
            "so), and puts `file_lines` and `term_lines` on the rows of a ranking grouped by a column where " +
            "the service measured them; `expand: true` adds `connected`, the rows of other tables and facts " +
            "the service's graph links to the result of a read over one table, for one more request to the " +
            "service, which may be metered."
          : "") +
        (account
          ? " With `database`, a read runs over that database of the account instead of the connected one " +
            "(infino_list_databases names them), held to that database's join keys; a statement that writes " +
            "is refused there, and `expand` does not go with it."
          : ""),
      inputSchema: {
        query: z
          .string()
          .describe("A single SQL statement. May use search TVFs and {{name}} vector placeholders."),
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
                  "The question these rows are meant to answer, in the words it was asked. Used only to check the " +
                    "rows against it; put nothing else here." +
                    (agentTools
                      ? " On this account the service's grader also orders a read's rows for it."
                      : ""),
                ),
            }
          : {}),
        ...(agentApi && agentTools
          ? {
              budget: z
                .boolean()
                .optional()
                .describe(
                  "Reads only. true holds the result to a size budget: every row is kept, a text cell over " +
                    "12,000 characters is cut, and once the result passes 24,000 characters the remaining rows " +
                    "carry their short cells only, with `hint` saying what was cut. It also moves the facts the " +
                    "check reports about a ranked aggregate's groups from `validation.groups` onto the rows, as " +
                    "`file_lines` and `term_lines`. Absent or false, rows and `validation` come back whole, as " +
                    "the service sent them.",
                ),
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
      },
    },
    async ({ query, embed: embeds, question, budget, expand, database }) => {
      // Read-only mode (INFINO_MCP_READ_ONLY): anything but a read is refused
      // here, before a placeholder is embedded or a request made.
      const refused = readOnly ? writeWord(withoutComments(query)) : null;
      if (refused !== null) {
        return fail(
          `sql refused: this server is read-only, so only a read runs (a SELECT, or a WITH that only selects), ` +
            `and this statement names ${refused}. Nothing was sent or run.`,
        );
      }
      try {
        const texts = embeds as Record<string, string> | undefined;
        const sql = guardSql(await applyEmbeds(query, texts));
        const code = withoutComments(sql);
        // What an account with the agent tools on adds applies to reads alone.
        const reads = agentApi !== null && agentTools && READ_STATEMENT.test(code);
        const extras = { statement: query, code, embeds: texts, budget, expand };
        const other = otherDatabase(data, database);
        if (other !== undefined) return await readOnDatabase(other, extras, sql, question);
        if (agentApi && agentTools) {
          const verdict = await joinGate(code, knownTables(), keysAmong);
          if (verdict.kind === "refuse") return fail(joinRefusal("sql", verdict));
        }
        const searched = agentApi ? searchedTextColumn(code) : null;
        // The grader orders a read for its question, in the call that runs it.
        const asked = reads ? question?.trim() || undefined : undefined;
        if (agentApi && (searched || asked)) {
          const t0 = performance.now();
          try {
            const checked = await agentApi.querySqlChecked(
              sql,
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
            return ok({ rows: checked.rows, validation: checked.validation ?? {}, took_ms: tookMs });
          } catch (err) {
            // A statement with no text search was sent for its order alone:
            // whatever kept that from answering, it runs below as it always has.
            if (searched && !validationUnavailable(err)) return fail(`sql failed: ${agentErr(err)}`);
            // A deployment that cannot check results runs the query unchecked.
          }
        }
        const { value: rows, tookMs } = timed(() => db.querySql(sql));
        if (reads) return await readResult(extras, rows as RowRecord[], tookMs);
        return ok({ rows, took_ms: tookMs });
      } catch (err) {
        return fail(`sql failed: ${errText(err)}`);
      }
    },
  );
}
