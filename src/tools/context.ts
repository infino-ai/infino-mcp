// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What every tool module is handed, and the helpers they share.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { connect } from "@infino-ai/infino";
import { z } from "zod";
import { AgentApiError, type AgentApi } from "../agent-api.js";
import type { Scope } from "../config.js";
import { errText as translate } from "../guards.js";
import type { RowRecord } from "../platform/client.js";
import type { CompanionVectors, LocalTables } from "../local.js";
import type { DataPlane } from "../platform/data.js";
import type { TableShape } from "../platform/table-shape.js";

/** A catalog opened with the binding's `connect`. */
export type Db = ReturnType<typeof connect>;

export interface ToolContext {
  /** The catalog the tools act on, opened once at startup. */
  db: Db;
  /** Whether `db` is a hosted Infino Cloud database rather than a local path or bucket. */
  hosted: boolean;
  /** Whether the server is in read-only mode (INFINO_MCP_READ_ONLY): the
   * tools that write are not registered, and infino_sql runs reads only.
   * Absent reads as off. */
  readOnly?: boolean;
  /** The account's data over the service's REST routes, on an Infino Cloud
   * account with the features on: the one owner of the clients (one per
   * database, the connected one the default) and of what the process
   * remembers of each table's shape, by database, shared by the tools so one
   * that changes a table can drop its entry. Absent everywhere else. */
  data?: DataPlane;
  /** How much of the account the tools reach (INFINO_MCP_SCOPE). Absent
   * reads as `account`. */
  scope?: Scope;
  /** The fixed table (INFINO_MCP_TABLE): the table of the connected database
   * the tools that read a table by its shape read when a call names none.
   * Set only where there is a `DataPlane`, or `local`; absent, every tool
   * names its table as ever. */
  table?: string;
  /** The column of the fixed table a search, count or find reads when a
   * call names none, where the host named it (INFINO_MCP_TEXT_COLUMN); set
   * only with `table`. Absent, the table's shape picks it. */
  textColumn?: string;
  /** What startup read of the fixed table, for the tool descriptions. Absent
   * with no fixed table, or when it could not be described in time. */
  described?: FixedTable;
  /** Whether infino_table_card and infino_validate are offered
   * (INFINO_MCP_API_TOOLS), on an Infino Cloud account with the features on:
   * infino_sql then folds in no card and asks for no check of its rows.
   * Absent reads as off. */
  apiTools?: boolean;
  /** What startup read of the connected database's tables (tools/table-text.ts):
   * whether any has pages, and, with a fixed table outside the `table`
   * scope, the columns of the tables beside it. Absent where the tables are
   * not read: a hosted connection with no `DataPlane`, a local catalog with
   * no fixed table or held to it. */
  tables?: DatabaseTables;
  /** A catalog's tables read by the binding as the Infino Cloud tools read
   * theirs (local.ts), for infino_find and infino_read over a path or a
   * bucket, and over an Infino Cloud database whose account has no agent
   * tools. Set only with a fixed table; never beside `data`. */
  local?: LocalTables;
}

/** The fixed table as startup read it. */
export interface FixedTable {
  shape: TableShape;
  /** Its card, laid out within the card budget, when the service has one. */
  card?: RowRecord;
  /** Whether the service embeds a query for its vector column. Absent when
   * startup could not learn it (the service's embedding server was down or
   * starting): the descriptions then name no embedder. */
  serviceEmbeds?: boolean;
  /** Whether the table is read by its schema alone, through the binding: a
   * local catalog's, or an Infino Cloud account's without the agent tools.
   * The tools that read cards and join keys are then not offered, so its
   * descriptions name neither. */
  local?: boolean;
  /** A local table's vectors, when a table beside it holds them
   * (`<table>_vectors`, local.ts): its searches by meaning rank those, and
   * the descriptions say so. */
  vectors?: CompanionVectors;
}

/** The connected database's tables as startup read them. */
export interface DatabaseTables {
  /** Whether the service says any table read has pages. */
  pages: boolean;
  /** The tables beside the fixed one whose columns were read, each with its
   * columns as `name type` pairs in one string (empty when its schema could
   * not be read); empty with no fixed table. */
  others: { table: string; columns: string; documents?: boolean }[];
  /** How many tables beside the fixed one the database holds, read or not. */
  otherCount: number;
  /** Whether any table beside the fixed one holds documents (rows a path
   * column groups, which infino_read reads whole). Absent where startup
   * cannot say: the tables beside it were not listed, or none read holds
   * documents and one was left unread. */
  documents?: boolean;
}

/** Whether infino_read is offered: where a table the session reaches may
 * hold documents. Decided from what startup read, like infino_page, and
 * never by asking again: with a fixed table that was described, when it
 * holds documents or, outside the `table` scope, when a table beside it
 * does; everywhere startup could not tell (no fixed table, one that was not
 * described, tables beside it left unread), it is offered as ever. */
export function readOffered({
  described,
  tables,
  table,
  scope,
}: Pick<ToolContext, "described" | "tables" | "table" | "scope">): boolean {
  if (!described || described.shape.document) return true;
  if (heldTable({ table, scope }) !== undefined) return false;
  return tables?.documents ?? true;
}

/** The table the session is held to: the fixed table in the `table` scope
 * (INFINO_MCP_SCOPE), else undefined. */
export const heldTable = ({ table, scope }: Pick<ToolContext, "table" | "scope">): string | undefined =>
  scope === "table" ? table : undefined;

/** Hold every tool registered on `server` after this to `table`, for the
 * `table` scope: a call whose `table` argument names another table is
 * refused before its handler runs, with nothing sent. One gate in front of
 * every tool rather than a check in each, so a tool added later is held
 * without being remembered here. The Infino Cloud tools take no `table` in
 * this scope (`tableArg`), so one sent to them never reaches a handler; this
 * is what holds the tools the binding runs, whose `table` stays. */
export function holdToTable(server: McpServer, table: string): void {
  const register = server.registerTool.bind(server) as (...registration: unknown[]) => unknown;
  server.registerTool = ((name: string, config: unknown, handler: (...call: unknown[]) => unknown) =>
    register(name, config, (...call: unknown[]) => {
      const named = (call[0] as { table?: unknown } | undefined)?.table;
      if (named !== undefined && named !== table) {
        return fail(
          `${name.replace(/^infino_/, "")} refused: this server is held to the ${table} table ` +
            `(INFINO_MCP_SCOPE=table), and the call names ${String(named)}. Nothing was sent or run.`,
        );
      }
      return handler(...call);
    })) as typeof server.registerTool;
}

/** The `table` argument of an Infino Cloud tool, to spread into its schema:
 * `named`, the argument as the tool has always declared it, where there is
 * no fixed table; with one, the same argument made optional, its
 * description saying what a call that leaves it out reads; and in the
 * `table` scope no argument at all, so one sent anyway is dropped with the
 * rest of what a schema does not name. */
export function tableArg(
  { table, scope }: Pick<ToolContext, "table" | "scope">,
  named: z.ZodString,
): { table?: z.ZodOptional<z.ZodString> } {
  // Typed optional either way, so one handler serves both: where the
  // argument is required the schema has already refused a call without it.
  if (table === undefined) return { table: named as unknown as z.ZodOptional<z.ZodString> };
  if (scope === "table") return {};
  return {
    table: named
      .optional()
      .describe(`${named.description} Absent, ${table}, the table this server is set to.`),
  };
}

/** The table a call acts on: the one it named, else the fixed table; in the
 * `table` scope the fixed table whatever it named. */
export const tableOf =
  ({ table, scope }: Pick<ToolContext, "table" | "scope">) =>
  (named: string | undefined): string =>
    ((scope === "table" ? undefined : named) ?? table) as string;

/** Whether the tools reach the account's other databases: where there is a
 * `DataPlane` and the scope is the whole account. Only then is `database`
 * in a tool's schema and its description, and infino_list_databases
 * registered. In any narrower scope a `database` sent anyway is not in the
 * schema, so it is dropped before the handler and the call acts on the
 * connected database, as on an account without the features. */
export const reachesAccount = ({ data, scope }: Pick<ToolContext, "data" | "scope">): boolean =>
  data !== undefined && (scope ?? "account") === "account";

/** The `database` argument of the Infino Cloud read tools, offered only where
 * there is a `DataPlane`. Any non-empty name: the service says, in its own
 * words, when the account has no such database. */
export const databaseArg = (
  description = "Another database of the account to read instead of the connected one, by the name " +
    "infino_list_databases gives. Absent, the connected database.",
) => z.string().min(1).optional().describe(description);

/** The sentence a read tool's description gains where it takes `database`. */
export const DATABASE_NOTE =
  " With `database`, it reads that database of the account instead of the connected one; " +
  "infino_list_databases names them.";

/** The database a call named when it is not the connected one, else
 * undefined: naming the connected database is the same as naming none. */
export const otherDatabase = (data: DataPlane | undefined | null, database: unknown): string | undefined =>
  data && typeof database === "string" && database !== data.database ? database : undefined;

/** The Infino Cloud agent routes, for a hosted connection with an API key. */
export interface AgentContext {
  /** The client for the routes the binding does not wrap. */
  api: AgentApi;
  /** Whether the account has the agent tools on, asked once at startup. */
  tools: boolean;
}

// Tool annotations, per the MCP spec: the client reads these to decide what to
// confirm with its user. With no server-side write gate they are the safety
// signal, so every tool carries one. `openWorldHint` says whether the call
// leaves the machine, which on a hosted connection every one of them does.
export function annotations(hosted: boolean) {
  const READ_ONLY = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: hosted,
  } as const;
  // Adds data without replacing or removing any: a repeat is a duplicate, not a loss.
  const ADDITIVE = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: hosted,
  } as const;
  const ADDITIVE_IDEMPOTENT = { ...ADDITIVE, idempotentHint: true } as const;
  // May replace or remove data.
  const DESTRUCTIVE = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: hosted,
  } as const;
  return { READ_ONLY, ADDITIVE, ADDITIVE_IDEMPOTENT, DESTRUCTIVE };
}

// The engine's binding returns every 64-bit integer as a bigint (a count, a
// sum, a millisecond timestamp), and the service's client the integers past
// 2^53 (`_id`). JSON.stringify refuses a bigint. One a double holds exactly
// is written as the number it is; a larger one, which a reader parsing the
// JSON would round to another value, as the string of its digits.
export const toText = (value: unknown) =>
  JSON.stringify(
    value,
    (_k, v) =>
      typeof v === "bigint"
        ? v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(v)
          : v.toString()
        : v,
    2,
  );

export const ok = (value: unknown) => ({ content: [{ type: "text" as const, text: toText(value) }] });

export const fail = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  isError: true,
});

type ToolResult = ReturnType<typeof ok> | ReturnType<typeof fail>;

/** The most queries one find, search or SQL call carries in `queries`. */
export const BATCH_MAX = 16;

/** The `queries` argument of a tool that takes several queries in one call. */
export const queriesArg = (description: string) =>
  z.array(z.string().min(1)).max(BATCH_MAX).optional().describe(description);

/** The `query` argument of a tool that takes several queries in one call,
 * and `queries` beside it, on every kind of connection: either one is given,
 * so neither is required by the schema (`batched` refuses a call with neither). */
export const queryArgs = (
  query: string,
  queries: string,
): { query: z.ZodOptional<z.ZodString>; queries: ReturnType<typeof queriesArg> } => ({
  query: z.string().optional().describe(query),
  queries: queriesArg(queries),
});

/** One call, several queries. With `queries`, each runs through `single` at
 * the same time, exactly as it would alone, and the results come back in the
 * same order, each under its query: `{results: [{query, ...result}], took_ms}`,
 * a failed one as `{query, error}` beside the others rather than in place of
 * them. `single` is told how many queries the call carries (`share`), so a
 * tool with a size budget can divide it. With `queries`, `query` is not
 * read. Without it (or with an empty list), `query` runs alone and its
 * result is returned as it is. Neither is a refusal that says so. The cap
 * on `queries` is the schema's (`queriesArg`). Returns the tool's handler. */
export function batched<A extends { query?: string; queries?: string[] }>(
  tool: string,
  single: (args: Omit<A, "query" | "queries"> & { query: string; share?: number }) => Promise<ToolResult>,
): (args: A) => Promise<ToolResult> {
  return async ({ queries, query, ...rest }) => {
    if (queries && queries.length > 0) {
      const t0 = performance.now();
      const results = await Promise.all(
        queries.map((q) => single({ ...rest, query: q, share: queries.length })),
      );
      return ok({
        results: results.map((r, i) =>
          "isError" in r
            ? { query: queries[i], error: r.content[0].text }
            : { query: queries[i], ...(JSON.parse(r.content[0].text) as object) },
        ),
        took_ms: Math.round((performance.now() - t0) * 1000) / 1000,
      });
    }
    if (typeof query !== "string") return fail(`${tool}: give query, or queries for several at once`);
    return single({ ...rest, query });
  };
}

// Wall-clock of a synchronous engine call, so results can carry the true engine
// time (`took_ms`) — this excludes query embedding and the MCP/stdio transport,
// which the client can't isolate from its own round-trip timing.
export function timed<T>(fn: () => T): { value: T; tookMs: number } {
  const t0 = performance.now();
  const value = fn();
  return { value, tookMs: Math.round((performance.now() - t0) * 1000) / 1000 };
}

// Error translation lives in guards.ts; this binds the connection mode so call
// sites only say what kind of operation failed.
export const errTextFor = (hosted: boolean) => (err: unknown, op?: "create" | "write") =>
  translate(err, { op, hosted });

// The service's own words for a refusal on a route the binding does not wrap:
// errText's readings are for the binding's data routes, where a 403 means a
// key without write.
export const agentErrFor = (hosted: boolean) => {
  const errText = errTextFor(hosted);
  return (err: unknown) => (err instanceof AgentApiError ? err.message : errText(err));
};
