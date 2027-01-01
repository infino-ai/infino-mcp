// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What every tool module is handed, and the helpers they share.

import type { connect } from "@infino-ai/infino";
import { z } from "zod";
import { AgentApiError, type AgentApi } from "../agent-api.js";
import type { AskCall, AskRequest } from "../platform/client.js";
import type { Scope } from "../config.js";
import { errText as translate } from "../guards.js";
import type { DataPlane } from "../platform/data.js";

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
  /** Whether startup heard the service say a table of the connected
   * database has pages (tools/pages.ts, `anyTablePaged`): it decides whether
   * infino_page is offered. Absent where the tables are not read: a
   * connection with no `DataPlane`. */
  paged?: boolean;
}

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

/** The characters one tool result may take as sent. An MCP client keeps a
 * result past about 50,000 characters in a file and hands the model only its
 * path (Claude Code and Hermes both do, at 50,000), and a client may count the
 * result after wrapping it: Hermes escapes it into a JSON string inside a
 * notice, which took a 42,539-character result to 46,135. So a result is held
 * to 40,000 as escaped (sentSize), and what it leaves out is named with the
 * call that fetches it. */
export const RESULT_CHAR_BUDGET = 40_000;

/** A result's size as a client that escapes it into a JSON string counts it
 * (every quote and line break doubled), never less than its size as sent, so
 * a result held to RESULT_CHAR_BUDGET by this measure stays under it however
 * the client wraps it. */
export const sentSize = (value: unknown) => JSON.stringify(toText(value)).length;

// A took_ms as wide as any a batch carries, so an entry is never measured
// short of what is sent.
const WIDEST_TOOK_MS = 9_999_999.999;

/** The size of `value` as sent: alone, or, with `query`, as one entry of a
 * batch's `results` (`batched`), nested one level deeper under its query.
 * An entry is measured inside a batch's whole wrapper, which the entries of
 * one batch share, so entries each held to their share of the budget by this
 * measure stay within the budget together. */
export const sentSizeIn = (value: object, query?: string) =>
  query === undefined
    ? sentSize(value)
    : sentSize({ results: [{ query, ...value }], took_ms: WIDEST_TOOK_MS });

// The lists of a result that hold its rows, in the names the tools use.
const ROW_LISTS = ["rows", "hits", "matches", "results", "files", "columns", "tables"] as const;

/** What a result cut by `fitTo` says it left out. `LEFT_OUT` reads the counts
 * back, so an entry cut again keeps counting from what the tool returned.
 * With none shown, the first alone passes the budget: no smaller page
 * returns it, so the note asks for a narrower call instead. */
const leftOutNote = (key: string, left: number, total: number, batch: boolean, none: boolean) =>
  `${left} of ${total} ${key} were left out to keep the result under ${RESULT_CHAR_BUDGET} characters, ` +
  "the size an agent client shows whole. " +
  (none
    ? "The first of them alone passes that, so no smaller page returns it: call again narrower " +
      "(a filter, fewer columns)."
    : "Call again for the rest: fewer at a time (a smaller k or limit, " +
      `or skip where the tool takes it${batch ? ", or fewer `queries` in one call" : ""}) or narrower ` +
      "(a filter, fewer columns).");
const LEFT_OUT = /^(\d+) of (\d+) (\w+) were left out to keep the result under /;

// The longest `more` a cut result carries, as room kept for it while the
// fields past the budget are found (shedFields).
const MORE_ROOM = 800;

// Fields shedFields never leaves out: what names the result and what it cut.
const KEPT_FIELDS = new Set(["more", "query", "too_large"]);

/** `body` with the fields that alone keep it past `budget` beside an empty
 * list of rows (`key`) left out, largest first, and `too_large` naming each
 * with its size: no page of rows makes such a field smaller, so a result
 * names it rather than offering a page that would come back no smaller. */
export function shedFields<B extends Record<string, unknown>>(
  body: B,
  key: string,
  budget: number,
  size: (value: object) => number,
): B & { too_large?: string } {
  const lean: Record<string, unknown> = { ...body };
  const shed: string[] = [];
  const room = { too_large: "t".repeat(MORE_ROOM / 2), more: "m".repeat(MORE_ROOM) };
  while (size({ ...lean, [key]: [], ...room }) > budget) {
    const fields = Object.keys(lean).filter((f) => f !== key && !KEPT_FIELDS.has(f));
    if (fields.length === 0) break;
    const widths = fields.map((f) => toText(lean[f] ?? null).length);
    const at = widths.indexOf(Math.max(...widths));
    shed.push(`\`${fields[at]}\` (${widths[at]} characters)`);
    delete lean[fields[at]!];
  }
  if (shed.length === 0) return body;
  const one = shed.length === 1;
  const named = one ? shed[0] : `${shed.slice(0, -1).join(", ")} and ${shed.at(-1)}`;
  return {
    ...(lean as B),
    too_large:
      `${named} ${one ? "was" : "were"} left out to keep the result under ${RESULT_CHAR_BUDGET} characters, ` +
      `the size an agent client shows whole: no smaller page of rows would make room for ${one ? "it" : "them"}.`,
  };
}

/** `value` held to `budget` characters as sent: past it, the first entries of
 * its longest list of rows that fit, with `more` saying how many were left
 * out and how to ask for them, and any field too large to fit beside them
 * left out and named in `too_large` (shedFields). A result with no such
 * list comes as it is. `batch` says the result is one query's entry of a
 * batch. */
function fitTo(value: unknown, budget: number, batch = false): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  if (sentSize(value) <= budget) return value;
  const whole = value as Record<string, unknown>;
  const lists = ROW_LISTS.filter((key) => Array.isArray(whole[key]) && (whole[key] as unknown[]).length > 1);
  if (lists.length === 0) return value;
  const key = lists.reduce((a, b) => (toText(whole[a]).length >= toText(whole[b]).length ? a : b));
  const all = whole[key] as unknown[];
  // A list the tool already cut is counted from what it held before.
  const before = typeof whole.more === "string" ? LEFT_OUT.exec(whole.more) : null;
  const earlier = before && before[3] === key ? Number(before[1]) : 0;
  const total = before && before[3] === key ? Number(before[2]) : all.length;
  const body = shedFields(whole, key, budget, sentSize);
  if (sentSize(body) <= budget) return body;
  const shaped = (shown: number) => ({
    ...body,
    [key]: all.slice(0, shown),
    more: leftOutNote(key, earlier + all.length - shown, total, batch, shown === 0),
  });
  let lo = 0;
  let hi = all.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (sentSize(shaped(mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return shaped(lo);
}

/** `value` held to RESULT_CHAR_BUDGET as sent, for every tool: a tool that
 * holds its own result to the budget (infino_sql, infino_describe_columns)
 * comes as it is, and any other result past it keeps the first entries of its
 * longest list of rows that fit, with `more` saying how many were left out
 * and how to ask for them. A result with no such list comes as it is. */
export function fitResult(value: unknown): unknown {
  return fitTo(value, RESULT_CHAR_BUDGET);
}

/** A batch's results held to RESULT_CHAR_BUDGET as sent, every query keeping
 * its entry: an entry that fits a fair share comes whole, and the others are
 * each cut to the largest share that lets the whole batch fit, within the
 * entry (`fitTo`), never by leaving an entry out. */
export function fitBatch(results: Record<string, unknown>[], tookMs: number) {
  const whole = { results, took_ms: tookMs };
  if (sentSize(whole) <= RESULT_CHAR_BUDGET) return whole;
  const sizes = results.map((r) => sentSize(r));
  const capped = (cap: number) => ({
    results: results.map((r, i) => (sizes[i]! <= cap ? r : (fitTo(r, cap, true) as Record<string, unknown>))),
    took_ms: tookMs,
  });
  let lo = 0;
  let hi = Math.max(...sizes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (sentSize(capped(mid)) <= RESULT_CHAR_BUDGET) lo = mid;
    else hi = mid - 1;
  }
  return capped(lo);
}

export const ok = (value: unknown) => ({
  content: [{ type: "text" as const, text: toText(fitResult(value)) }],
});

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
/** How a tool sends a batch of several queries to the service's sub-agent
 * as one ask (`batched`): the client to ask, each query as one call of the
 * sub-agent's (null for a query that must run alone, which sends the whole
 * batch one query at a time), and the question and `k` the call carries.
 * The sub-agent runs the queries as written, with no model turn, merges
 * their rows and grades them once for the question. A batch sent with no
 * question goes with none: the service reranks the union once for the
 * queries' own texts together. */
export interface BatchAsk<R> {
  ask: (request: AskRequest) => Promise<Record<string, unknown>>;
  call: (args: R, query: string) => Promise<AskCall | null> | AskCall | null;
  question: (args: R) => string | undefined;
  k?: (args: R) => number | undefined;
  /** The columns each fact carries, for a batch that asked for them
   * (`links`): sent as the ask's `projection`. */
  projection?: (args: R) => Promise<string[] | undefined> | string[] | undefined;
}

export function batched<A extends { query?: string; queries?: string[] }>(
  tool: string,
  single: (args: Omit<A, "query" | "queries"> & { query: string; share?: number }) => Promise<ToolResult>,
  merged?: BatchAsk<Omit<A, "query" | "queries">> | null,
): (args: A) => Promise<ToolResult> {
  return async ({ queries, query, ...rest }) => {
    if (merged && queries && queries.length > 1) {
      const calls = await Promise.all(
        queries.map((q) => Promise.resolve(merged.call(rest, q)).catch(() => null)),
      );
      if (calls.every((call): call is AskCall => call !== null)) {
        const t0 = performance.now();
        try {
          const projection = await merged.projection?.(rest);
          const answer = await merged.ask({
            question: merged.question(rest)?.trim() ?? "",
            calls,
            ...(merged.k?.(rest) !== undefined ? { k: merged.k(rest) } : {}),
            ...(projection && projection.length > 0 ? { projection } : {}),
          });
          return ok({ queries, ...answer, took_ms: Math.round((performance.now() - t0) * 1000) / 1000 });
        } catch (err) {
          return fail(`${tool} failed: ${translate(err, { hosted: true })}`);
        }
      }
    }
    if (queries && queries.length > 0) {
      const t0 = performance.now();
      const results = await Promise.all(
        queries.map((q) => single({ ...rest, query: q, share: queries.length })),
      );
      // Held to the budget within each query's entry (fitBatch), so no
      // query's result is left out whole.
      const fitted = fitBatch(
        results.map((r, i) =>
          "isError" in r
            ? { query: queries[i], error: r.content[0].text }
            : { query: queries[i], ...(JSON.parse(r.content[0].text) as object) },
        ),
        Math.round((performance.now() - t0) * 1000) / 1000,
      );
      return { content: [{ type: "text" as const, text: toText(fitted) }] };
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
