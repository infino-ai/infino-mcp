// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The Infino Cloud routes and options the binding does not wrap: the
// account's switched-on features, a SQL query checked against its question,
// and the agent routes an account reaches only when its agent APIs are
// switched on (a table's card, the keys tables join on). Called over plain
// HTTPS with the same API key the binding uses, and only on a hosted
// connection; an embedded catalog has none of these. The wire itself belongs
// to the client under platform/; this file is what the tools ask of it.

import { accountFeatures } from "./platform/account.js";
import { PlatformDb, PlatformError, type AskRequest, type CheckedRows } from "./platform/client.js";
import { GRAPH_TIMEOUT_MS, graphConnector, type GraphConnector } from "./platform/graph-expand.js";
import { fetchCard, resolveTableShape } from "./platform/table-shape.js";
import { AGENT_CARD_TIER } from "./tools/supergrep-text.js";

export type { AskRequest, CheckedRows };

/** Where a hosted database lives: the service's origin (plus any path prefix
 * in front of the database) and the database name, the last path segment of
 * `https://<host>/<database>`. */
export interface HostedEndpoint {
  base: string;
  database: string;
}

/** Split a hosted URI into its service base and database, or `null` when the
 * URI names no database. */
export function hostedEndpoint(uri: string): HostedEndpoint | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  const segments = url.pathname.split("/").filter((s) => s.length > 0);
  const database = segments.pop();
  if (!database) return null;
  const prefix = segments.length > 0 ? `/${segments.join("/")}` : "";
  return { base: `${url.origin}${prefix}`, database: decodeURIComponent(database) };
}

/** A failed call to the service: the HTTP status (0 when no answer came),
 * the service's own words, and when it said to try again, if it did. The
 * client's error under the name the tools know it by. */
export const AgentApiError = PlatformError;
export type AgentApiError = PlatformError;

/** How long one call may take before it is given up on. A card or a join is a
 * read of state the service keeps; the first join over a pair of tables counts
 * it on the data, which is the slow case this allows for. */
export const CALL_TIMEOUT_MS = 120_000;

/** The budgets of a search the service runs. An MCP client commonly gives a
 * tool call a minute, so a search that waits out a database coming up and
 * is then answered has to fit inside that: up to 15 s of retries on "not
 * ready yet", then 40 s for the answer. */
const ROWS_TIMEOUT_MS = 40_000;
const ROWS_COLD_START_SECS = 15;

/** The startup check of the account's features: how long each try waits,
 * and the pauses between them. The first try waits as long as a metadata
 * read is given (10 s), for a service that is slow to answer; the two after
 * it are short, for a failure the next try may not repeat (a dropped
 * connection, a 503 while the service restarts). A server must come up
 * within its client's startup budget (commonly 30 s, tools/pages.ts): the
 * tries and pauses take 17.5 s at most. */
const FEATURES_TIMEOUTS_MS = [10_000, 3_000, 3_000];
const FEATURES_PAUSES_MS = [500, 1_000];
export const FEATURES_ATTEMPTS = FEATURES_TIMEOUTS_MS.length;

/** Network error codes a later try may not repeat: a connection reset,
 * refused or timed out, or a name lookup that failed for now. A name that
 * does not resolve or a certificate refused is no such failure. */
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** Whether `err` is a failure a later try may not repeat: no answer in time,
 * a connection dropped or refused (TRANSIENT_NETWORK_CODES), the service at
 * capacity (429) or failing (5xx). A refusal (401, 403, 404, ...) is the
 * service's answer; a missing credential, a name that does not resolve and a
 * certificate refused are not transient either. */
export function transientFailure(err: unknown): boolean {
  if (!(err instanceof AgentApiError)) return false;
  if (err.status === 429 || err.status >= 500) return true;
  if (err.status !== 0) return false;
  for (let at: unknown = err.cause, depth = 0; at instanceof Error && depth < 4; depth++) {
    if (at.name === "TimeoutError" || at.name === "AbortError") return true;
    const code = (at as { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_NETWORK_CODES.has(code)) return true;
    at = at.cause;
  }
  return false;
}

/** What a SQL result is checked against: the question, and the
 * full-text-indexed column of the table the statement searched, where the
 * question's terms are looked up when the rows do not answer it. */
export interface SqlValidation {
  table: string;
  column: string;
  question?: string;
}

/** A checked SQL result: the rows, and the service's verdict beside them. */
export interface ValidatedRows {
  rows: unknown[];
  validation: Record<string, unknown>;
}

/** The search functions whose second argument is a full-text-indexed column:
 * the ones a result can be checked against. `vector_search` searches a
 * vector column and has none. */
const TEXT_SEARCH_CALL =
  /\b(?:bm25_search_prefix|bm25_search|hybrid_search|token_match|exact_match)\s*\(\s*'([^']+)'\s*,\s*'([^']+)'/i;

/** The table and text column the first text search in a read-only statement
 * runs over, or `null` when it runs none (or writes): what its result is
 * checked against. */
export function searchedTextColumn(sql: string): { table: string; column: string } | null {
  if (!/^\s*(?:select|with)\b/i.test(sql)) return null;
  const m = TEXT_SEARCH_CALL.exec(sql);
  return m ? { table: m[1], column: m[2] } : null;
}

/** The service's words when its workers cannot check a result: the query is
 * then sent again without the check. */
const VALIDATION_UNAVAILABLE = "validation is not available on this deployment";

/** Whether `err` says the deployment cannot check results, as opposed to a
 * refusal of the statement itself. */
export function validationUnavailable(err: unknown): boolean {
  return err instanceof AgentApiError && err.status === 400 && err.message.includes(VALIDATION_UNAVAILABLE);
}

/** Options for a table card read as a column lookup. */
export interface ColumnLookup {
  pattern: string;
  limit?: number;
  /** What the caller needs the columns for: the service then puts the
   * matching columns that question needs first. */
  question?: string;
}

/** Column entries a lookup lists when it names no `limit`, the service's own
 * default. */
export const DESCRIBE_COLUMNS_LIMIT = 40;

/** Whether `err` is the service's 404 on a card or join route: the table has
 * no card yet (it has not been optimized since it was created), or the
 * service does not know it. The caller then answers from the regular API, as
 * it would on an account without the agent routes. */
export function noCard(err: unknown): boolean {
  return err instanceof AgentApiError && err.status === 404;
}

/** A test of column names against a lookup's pattern, as the service reads
 * it: the name matched whole, `*` for any run of characters, case ignored. */
export function columnMatcher(pattern: string): (name: string) => boolean {
  const literal = (part: string) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${pattern.split("*").map(literal).join(".*")}$`, "i");
  return (name) => re.test(name);
}

type Fetch = typeof fetch;

/** The agent-route client for one hosted database. */
export class AgentApi {
  private readonly db: PlatformDb;

  /** The client a search the service runs goes through, and the read of the
   * searched table's shape before it (`ROWS_TIMEOUT_MS`). */
  readonly rows: PlatformDb;

  /** What the service's graph links to a retrieval's rows, for the tools
   * that add it to a result. One per connection, so a row is walked from
   * and shown once a session whichever tool retrieved it. */
  readonly connected: GraphConnector;

  /** Each table's main full-text column, read once (`primaryText`). */
  private readonly textColumns = new Map<string, Promise<string>>();

  constructor(
    private readonly endpoint: HostedEndpoint,
    private readonly apiKey: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {
    const target = { baseUrl: endpoint.base, database: endpoint.database, apiKey };
    // No cold-start wait: a busy answer (503, 529) is reported at once, with
    // when the service said to try again, and the caller decides.
    this.db = new PlatformDb(target, { fetch: fetchImpl, timeoutMs: CALL_TIMEOUT_MS, coldStartSecs: 0 });
    this.rows = new PlatformDb(target, {
      fetch: fetchImpl,
      timeoutMs: ROWS_TIMEOUT_MS,
      coldStartSecs: ROWS_COLD_START_SECS,
    });
    // An expansion adds to a result already in hand: a short budget and no
    // cold-start wait, so a slow graph never holds that result for long.
    this.connected = graphConnector(
      new PlatformDb(target, { fetch: fetchImpl, timeoutMs: GRAPH_TIMEOUT_MS, coldStartSecs: 0 }),
      (line) => console.error(line),
    );
  }

  /** The main full-text column of `table` in the connected database, as its
   * shape names it: what a read over the table is checked against. "" when
   * the table has none. Read once and kept; a read that failed is not kept,
   * so the next call asks again. */
  primaryText(table: string): Promise<string> {
    let pending = this.textColumns.get(table);
    if (!pending) {
      const reading = resolveTableShape(this.db, table).then((shape) => shape.primaryText);
      pending = reading;
      this.textColumns.set(table, reading);
      reading.catch(() => {
        if (this.textColumns.get(table) === reading) this.textColumns.delete(table);
      });
    }
    return pending;
  }

  /** Whether the account has the agent routes switched on. A service that
   * does not know the features route (404) predates it and has none to
   * offer. A transient failure (`transientFailure`) is tried again, up to
   * FEATURES_ATTEMPTS tries; the last failure, or any other, is reported to
   * the caller, which decides. `pause` waits between tries. */
  async agentApisEnabled(
    pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        const features = await accountFeatures(
          { baseUrl: this.endpoint.base, apiKey: this.apiKey },
          { fetch: this.fetchImpl, timeoutMs: FEATURES_TIMEOUTS_MS[attempt - 1] },
        );
        return features.agentApis;
      } catch (err) {
        if (err instanceof AgentApiError && err.status === 404) return false;
        if (attempt >= FEATURES_ATTEMPTS || !transientFailure(err)) throw err;
        await pause(FEATURES_PAUSES_MS[attempt - 1]!);
      }
    }
  }

  /** Run `sql` and have the service check its rows against the question:
   * any account may ask, and the check's engine work is metered with the
   * query. A GROUP BY over a search function's small top k is refused before
   * it runs (a 400 naming the shapes that rank the whole table). */
  async querySqlValidated(sql: string, validation: SqlValidation): Promise<ValidatedRows> {
    const checked = await this.db.querySqlValidated(sql, {
      table_name: validation.table,
      field_name: validation.column,
      ...(validation.question !== undefined ? { question: validation.question } : {}),
    });
    return { rows: checked.rows, validation: checked.validation ?? {} };
  }

  /** Run `sql` with what the service does to its rows in the same call:
   * the check against the question (`validation`, as `querySqlValidated`
   * asks it) and, with `rerank`, the order its grader gives them for the
   * question. Either may be absent. A service that offers no rerank is
   * asked again without one; `rerank` on the result is what it said of the
   * order when it gave one. Any other refusal is thrown as it came. */
  async querySqlChecked(
    sql: string,
    validation: SqlValidation | null,
    rerank?: { question: string },
  ): Promise<CheckedRows> {
    return this.db.querySqlValidated(
      sql,
      validation
        ? {
            table_name: validation.table,
            field_name: validation.column,
            ...(validation.question !== undefined ? { question: validation.question } : {}),
          }
        : undefined,
      rerank,
    );
  }

  /** The column entries of `table`'s card whose names match `pattern`, most
   * populated first, as the service's optimizer last described them. */
  async describeColumns(table: string, lookup: ColumnLookup): Promise<Record<string, unknown>> {
    return fetchCard(this.db, table, AGENT_CARD_TIER, (line) => console.error(line), {
      pattern: lookup.pattern,
      limit: lookup.limit,
      question: lookup.question,
    });
  }

  /** The keys two or more tables join on, found by the service on their
   * values: each join's two sides, how much of one side's values the other
   * holds, and the ON clause to paste. */
  async joinKeys(tables: readonly string[]): Promise<Record<string, unknown>> {
    return this.db.joinKeys(tables);
  }

  /** Ask the service's retrieval loop a question about the database: it
   * chooses and runs the searches and SQL itself and returns the rows it
   * found (`facts`), the statement whose rows answer the question
   * (`statement`), and how many rows that returned (`coverage`); a loop that
   * found no answer still returns, with `terminate` saying why. Only the
   * fields given are sent, since the service refuses unknown ones. */
  async ask(request: AskRequest): Promise<Record<string, unknown>> {
    return this.db.ask(request);
  }
}
