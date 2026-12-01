// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// infino_sql: one statement, with the search functions callable inside it. On
// Infino Cloud its rows can be checked against the question, and a join held
// to the keys the service found.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { searchedTextColumn, validationUnavailable } from "../agent-api.js";
import { embed } from "../embedding.js";
import { guardSql } from "../guards.js";
import { joinGate, joinRefusal, withoutComments, type Join } from "../join-gate.js";
import {
  agentErrFor,
  annotations,
  errTextFor,
  fail,
  ok,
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

export function registerSqlTool(
  server: McpServer,
  { db, hosted }: ToolContext,
  agent: AgentContext | null,
): void {
  const { DESTRUCTIVE } = annotations(hosted);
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
  // on stderr.
  const keysAsked = new Map<string, Promise<Join[]>>();
  function keysAmong(tables: string[]): Promise<Join[]> {
    const set = [...tables].sort().join(",");
    let pending = keysAsked.get(set);
    if (!pending) {
      pending = agentApi!
        .joinKeys(tables)
        .then((record) =>
          ((record.joins as Join[] | undefined) ?? []).filter((j) => typeof j?.predicate === "string"),
        )
        .catch((err) => {
          console.error(`join_keys for ${set} failed; the statement runs unchecked: ${agentErr(err)}`);
          keysAsked.delete(set);
          return [] as Join[];
        });
      keysAsked.set(set, pending);
    }
    return pending;
  }

  server.registerTool(
    "infino_sql",
    {
      title: "SQL over Infino",
      annotations: DESTRUCTIVE,
      description:
        "Use for structural or analytical questions — counts, GROUP BY, joins, aggregates, filtering by column value — " +
        "returning result rows. The engine's search functions are callable as table-valued relations, so a single query " +
        "can rank AND aggregate: bm25_search('table','text_col','terms', k) — also bm25_search_prefix / token_match / " +
        "exact_match — need no embedding. vector_search('table','vec_col', {{q}}, k) and " +
        "hybrid_search('table','text_col','terms','vec_col', {{q}}, k) need a query vector: put a {{name}} placeholder " +
        'where the vector goes and pass embed:{"name":"query text"} — the server embeds the text and substitutes the ' +
        "vector in. Example: SELECT path, SUM(end_line - start_line + 1) AS lines FROM " +
        "bm25_search('docs','body','error timeout', 300) GROUP BY path ORDER BY lines DESC. " +
        "Any single statement is allowed, DDL/DML included." +
        (agentApi
          ? " On Infino Cloud a query that searches a text column has its rows checked against `question`: the " +
            "result's `validation` says whether they answer it, and what the column holds nowhere if not. A GROUP BY " +
            "over a search function with a k under 300 is refused, since its totals rank a share of the top k rather " +
            "than the table."
          : "") +
        (agentTools
          ? " A statement that joins tables must join them on a key infino_join_keys found; one that does not is " +
            "refused with the keys."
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
                    "rows against it; put nothing else here.",
                ),
            }
          : {}),
      },
    },
    async ({ query, embed: embeds, question }) => {
      try {
        const sql = guardSql(await applyEmbeds(query, embeds as Record<string, string> | undefined));
        const code = withoutComments(sql);
        if (agentApi && agentTools) {
          const verdict = await joinGate(code, knownTables(), keysAmong);
          if (verdict.kind === "refuse") return fail(joinRefusal("sql", verdict));
        }
        const searched = agentApi ? searchedTextColumn(code) : null;
        if (agentApi && searched) {
          const t0 = performance.now();
          try {
            const { rows, validation } = await agentApi.querySqlValidated(sql, {
              ...searched,
              ...(question ? { question } : {}),
            });
            return ok({ rows, validation, took_ms: Math.round((performance.now() - t0) * 1000) / 1000 });
          } catch (err) {
            if (!validationUnavailable(err)) return fail(`sql failed: ${agentErr(err)}`);
            // A deployment that cannot check results runs the query unchecked.
          }
        }
        const { value: rows, tookMs } = timed(() => db.querySql(sql));
        return ok({ rows, took_ms: tookMs });
      } catch (err) {
        return fail(`sql failed: ${errText(err)}`);
      }
    },
  );
}
