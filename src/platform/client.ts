// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// A client for one Infino Cloud database over the service's REST routes,
// `/v1/<op>/<database>`, with the same API key the binding uses. This file
// owns the wire: request shapes (field names as the service spells them),
// auth, the retry loop for a database that is not ready yet, error decoding,
// and exact parsing of integers too large for a JavaScript number. Nothing
// here knows about tools; each call's telemetry (`PlatformCallInfo`) goes to
// the caller's `onCall`, never into what a model sees.

import { jsonify } from "./json.js";

// --- constants ------------------------------------------------------------------

/** Per-call wall clock before a request is abandoned, when the caller sets
 * none: a cold read against a large table can take tens of seconds; a minute
 * leaves room without hiding a hung connection. */
export const DEFAULT_TIMEOUT_MS = 60_000;

/** How long the retry loop keeps re-issuing a retryable "not ready yet"
 * answer before giving up. Two minutes covers a database coming up without
 * stalling a session; a `Retry-After` longer than the budget is refused rather
 * than waited out. */
export const DEFAULT_COLD_START_SECS = 120;

/** Seconds to wait before a retry when the server sent no `Retry-After`. */
const DEFAULT_RETRY_AFTER_SECS = 5;

/** What a call says when its client's deadline (`PlatformOptions.deadlineMs`)
 * ended it: never made, or abandoned in flight. */
const PAST_DEADLINE = "no answer before this client's deadline";

/** Milliseconds per second, named so the unit conversions read as such. */
const MS_PER_SEC = 1000;

/** Wall clock for one file's `PUT` to its upload session: an hour, so a
 * multi-gigabyte file on a slow link completes, while a connection that
 * hangs does not hold a hydrate forever. */
const UPLOAD_TIMEOUT_MS = 60 * 60 * MS_PER_SEC;

/** The status the service answers a read whose body it does not take. */
const HTTP_BAD_REQUEST = 400;
/** The key was not accepted: absent, malformed, unknown, or revoked. The
 * service does not distinguish between those, deliberately. Terminal: a
 * retry with the same key gets the same answer. */
const HTTP_UNAUTHORIZED = 401;
/** The account cannot spend: its balance is gone, or it never had one because
 * billing details were never completed. Terminal, and the one failure whose
 * fix is neither a retry nor a different key (it is a person adding their
 * details and a card), so callers with a user to tell say so specifically. */
const HTTP_PAYMENT_REQUIRED = 402;
/** The status of a key the account's rights do not cover. */
const HTTP_FORBIDDEN = 403;
/** A write lost a race (retryable when it carries `Retry-After`) or a name
 * already exists (terminal, no `Retry-After`). */
const HTTP_CONFLICT = 409;
/** The service is at capacity: its model pool or a provider's quota has no
 * room for this call right now, and it says so at once rather than holding
 * the call. Retryable, with backoff, for as long as the call's own budget
 * allows. */
const HTTP_TOO_MANY_REQUESTS = 429;
/** Not implemented: a deployment that runs no rerank says so with this. */
const HTTP_NOT_IMPLEMENTED = 501;
/** The database is not ready to answer yet; retryable. */
const HTTP_SERVICE_UNAVAILABLE = 503;
/** The service is declining for now; retryable when it says when. */
const HTTP_OVERWHELMED = 529;

/** The path every route of Infino Cloud's API lives under: `/v1/<op>/<db>`. */
export const API_PREFIX = "/v1";

/** The path the same routes live under on an OpenSearch cluster that runs
 * the Infino plugin: `/_plugins/_infino/v1/<op>/<db>`, the same requests and
 * answers, each index the caller may read served as a table, under the
 * caller's own OpenSearch roles. */
export const OPENSEARCH_PREFIX = "/_plugins/_infino/v1";

/** Response and request encodings the service negotiates on. */
const JSON_CONTENT_TYPE = "application/json";
const ARROW_STREAM_CONTENT_TYPE = "application/vnd.apache.arrow.stream";

/** The metering headers the service returns on every response: decimal
 * tokens (`"0.050"`), one for reads and one for writes, and the response's
 * bytes as its egress meter recorded them (an integer). */
const READ_TOKENS_HEADER = "x-infino-read-tokens";
const WRITE_TOKENS_HEADER = "x-infino-write-tokens";
const RESULT_BYTES_HEADER = "x-infino-result-bytes";

/** The budget a checked read has before its statement is resent plain: the
 * check rides on the statement, so a check that is slow holds the rows, and
 * past this the rows are worth more than the verdict. */
const CHECKED_READ_TIMEOUT_MS = 15_000;

/** How long an ask may take when the caller sets no budget of its own: the
 * service runs a model loop, and stops it at its own cap before this. */
const ASK_TIMEOUT_MS = 600_000;

/** Wall clock an ask gets past its own budget: the loop may run right up to
 * the budget, and the answer still has to travel back. */
const ASK_MARGIN_SECS = 60;

// --- public types ---------------------------------------------------------------

/** Where the API is served and who is calling it. Infino Cloud names an
 * API key, sent as a bearer credential under `/v1`; another server of the
 * same routes (an OpenSearch cluster, `OPENSEARCH_PREFIX`) names its own
 * prefix and the whole `authorization` header its caller signs in with. */
export interface ApiTarget {
  baseUrl: string;
  /** The Infino Cloud API key. Sent as `Bearer <apiKey>` when the target
   * names no `authorization`. */
  apiKey?: string;
  /** The `authorization` header every call carries, in place of the bearer
   * API key: `Basic …` or `Bearer …` for an OpenSearch user. */
  authorization?: string;
  /** The path in front of every route (`API_PREFIX` when absent). */
  prefix?: string;
  /** Refuse a redirect rather than follow it: a call answered with one
   * fails. Set for an OpenSearch cluster, so a request body is never resent
   * to, and an answer never taken from, an address the person did not name. */
  refuseRedirects?: boolean;
}

/** An Infino Cloud database (or a server of the same routes): where it is,
 * which database, and the credential that opens it. */
export interface PlatformTarget extends ApiTarget {
  database: string;
}

/** The `authorization` header a call to `target` carries, or undefined when
 * it names no credential. */
export function authorizationOf(target: ApiTarget): string | undefined {
  if (target.authorization) return target.authorization;
  return target.apiKey ? `Bearer ${target.apiKey}` : undefined;
}

/** The path in front of `target`'s routes. */
export const prefixOf = (target: ApiTarget): string => target.prefix ?? API_PREFIX;

/** The `redirect` mode of a fetch to `target`. */
export const redirectOf = (target: ApiTarget): RequestRedirect =>
  target.refuseRedirects ? "error" : "follow";

/** What a fetch that threw says, with the reasons beneath it: fetch reports
 * every network failure as "fetch failed" and keeps the reason (a
 * certificate refused, a connection refused, a redirect refused) in its
 * `cause`, with the system's code where there is one. */
export function fetchFailure(err: unknown): string {
  const said: string[] = [];
  let at: unknown = err;
  for (let depth = 0; at instanceof Error && depth < 4; depth++) {
    const code = (at as { code?: unknown }).code;
    let line = at.message;
    if (typeof code === "string" && !line.includes(code)) line = line ? `${line} (${code})` : code;
    if (line && !said.includes(line)) said.push(line);
    at = at.cause;
  }
  return said.length > 0 ? said.join(": ") : String(err);
}

/** What one logical call cost: the final status, the round trip of the
 * attempt that answered, how many retries the loop took, the tokens the
 * service billed and the bytes its egress meter recorded for the response
 * (all from its response headers, when present). */
export interface PlatformCallInfo {
  op: string;
  status: number;
  rttMs: number;
  retries: number;
  readTokens?: number;
  writeTokens?: number;
  resultBytes?: number;
}

/** One line for the server's log per logical call: what the service billed
 * for it (its read and write tokens) and the bytes it returned, as its
 * response headers said, so a session's metered work can be added up from
 * the log. The tool results the model reads do not carry it. */
export function callLine(info: PlatformCallInfo): string {
  return (
    `platform call ${info.op}: status ${info.status}, ${Math.round(info.rttMs)} ms` +
    `${info.retries ? `, ${info.retries} retries` : ""}` +
    `${info.readTokens !== undefined ? `, read_tokens ${info.readTokens}` : ""}` +
    `${info.writeTokens !== undefined ? `, write_tokens ${info.writeTokens}` : ""}` +
    `${info.resultBytes !== undefined ? `, result_bytes ${info.resultBytes}` : ""}`
  );
}

export interface PlatformOptions {
  /** The fetch every call goes through; defaults to the global fetch, and
   * tests inject their own. Node's global fetch gives up on a response whose
   * headers take longer than 300 s to arrive, whatever signal the call
   * carries, so a caller whose calls may run longer than that (an `ask`
   * without a budget) passes a fetch without that limit. */
  fetch?: typeof fetch;
  /** The budget of a checked read's checked attempt
   * (CHECKED_READ_TIMEOUT_MS by default). */
  checkedReadTimeoutMs?: number;
  /** Per-call timeout (default 60 s). */
  timeoutMs?: number;
  /** How long retryable failures are re-issued before giving up (default
   * 120 s). 0 retries none of them: the failure is reported at once, with
   * when the service said to try again. */
  coldStartSecs?: number;
  /** An instant (`Date.now()` milliseconds) past which no call through this
   * client runs: one made after it fails at once without reaching the
   * service, and one in flight then is abandoned, a wait before a retry
   * included. Every other budget of a call ends at it too. Absent, a call has
   * only its own budgets. For reads made while something else waits a fixed
   * time for all of them, such as a server's start-up. */
  deadlineMs?: number;
  /** Called once per logical call with its telemetry. */
  onCall?: (info: PlatformCallInfo) => void;
}

export type RowRecord = Record<string, unknown>;

/** What a card is asked for beyond its tier (`PlatformDb.tableCard`): laid
 * out within a budget (`whole` columns listed whole, most rows with a value
 * first, and a map of at most `families` name families for the rest), or the
 * entries matching a `pattern` (a column name; `*` for any run of
 * characters, as in `name*` or `*word*`; or `*` alone), whole, most rows
 * first, `limit` of them, with `matched` on the record saying how many there
 * were. The two forms do not go together. */
export interface TableCardOptions {
  whole?: number;
  families?: number;
  pattern?: string;
  limit?: number;
  /** With `pattern`: what the caller needs the columns for, so the ones it
   * needs come first. */
  question?: string;
}

/** What a read asks the service to do to its rows before they come back:
 * check them against the question (`validate`) and order them by its grader
 * for the question, keeping the top `k` (`rerank`). */
export interface ReadChecks {
  validate?: { table_name: string; field_name: string; question?: string };
  rerank?: { question: string; k?: number };
}

/** A read's rows with what the service said of them. */
export interface CheckedRows {
  rows: RowRecord[];
  validation?: RowRecord;
  rerank?: RowRecord;
}

/** A search's rows with the score that orders them. Reranked, that is the
 * grader's, in percent (`rerank.scores`, beside the rows), and the search's
 * own score comes off: the rows do not follow it, so the best one can carry
 * the lowest. A row the service sent no grade for carries no score. */
function gradedRows({ rows, rerank }: CheckedRows): RowRecord[] {
  if (!rerank) return rows;
  const scores: unknown[] = Array.isArray(rerank.scores) ? rerank.scores : [];
  return rows.map((row, i) => {
    const graded = { ...row };
    delete graded.score;
    if (typeof scores[i] === "number") graded.score = scores[i];
    return graded;
  });
}

/** Several tables' cards as the service's loop carries them in its prompt
 * (`GET /v1/table_card/{db}?tables=`): one rendering for the model inside
 * the loop and the one outside it. */
export interface TableCards {
  /** The cards' JSON text, as the loop's prompt carries it. */
  cards: string;
  /** The tables' search vocabulary, as the prompt carries it; "" when none. */
  vocabulary: string;
  /** The tables whose cards `cards` shows, best first. */
  shown: string[];
  /** The tables `cards` names in a line each, without their cards. */
  listed: string[];
  /** The tables asked for that have no card yet. */
  missing: string[];
  tier: string;
  /** Whether the cards were ranked for a question rather than shown as
   * they are, and whether the service's grader ranked them. */
  ranked: boolean;
  graded: boolean;
  /** The note the loop puts under the question when the cards are ranked
   * for one: the tables in the ranking's order and the columns judged to
   * hold what it asks. Absent otherwise. */
  note?: string;
}

/** What a retrieval searched by: a search's words, or the statement whose
 * keyword search's terms the service reads off it. The facts matching them
 * come back from every document, not only from the rows returned
 * (`PlatformDb.graphExpand`). */
export interface Searched {
  query?: string;
  statement?: string;
}

/** One column of a `createTable` schema. A scalar is the service's type
 * spelling (`"large_utf8"`, `"i32"`, ...); a vector column names its width;
 * an embedding column names the text columns the service embeds for it (the
 * caller never sends its values). */
export interface JsonColumn {
  name: string;
  type: string | { type: "vector"; dim: number } | { type: "embedding"; source: string[] };
  nullable?: boolean;
}

/** The indexes a `createTable` asks for: full-text ones by column (and
 * analyzer), vector ones by column and metric. */
export interface PlatformIndexes {
  fts: Array<{ column: string; analyzer?: string }>;
  vector?: Array<{ column: string; metric: "cosine" | "l2sq" | "negdot" }>;
}

/** One ask: a question about the database, and how wide and how long. */
export interface AskRequest {
  /** The question, in the caller's words. Empty only beside `calls`, for
   * queries no question came with. */
  question: string;
  /** Text the service's model reads beside the question, not as part of it. */
  context?: string;
  /** The one table the question is about. */
  table?: string;
  /** The few tables the question is about, which the loop may join. */
  tables?: string[];
  /** Rows to return at most. */
  k?: number;
  /** A shorter wall-clock budget than the service allows, in seconds. */
  maxWallSecs?: number;
  /** Retrieval calls the service runs together before its model's first
   * turn, their rows one result graded once for the question. */
  calls?: AskCall[];
  /** The columns each search or find fact carries in place of its table's
   * keys, applied to the tables that have them: a batch asked for `links`
   * names the key, link and title columns here. */
  projection?: string[];
}

/** One retrieval call of an ask (`AskRequest.calls`): a tool of the
 * service's sub-agent (`hybrid_search`, `vector_search`, `bm25_search`,
 * `query_sql`, `find`) with the arguments its model would give it. */
export interface AskCall {
  tool: string;
  args: Record<string, unknown>;
}

/** A 400 that says the deployment does not offer validation on a read: the
 * statement is fine, the check is not available here. */
export function validationUnavailable(err: unknown): boolean {
  return (
    err instanceof PlatformError &&
    err.status === HTTP_BAD_REQUEST &&
    /\bvalidat(e|ion)\b/i.test(err.message) &&
    /not (available|supported|enabled)|unknown field|unsupported/i.test(err.message)
  );
}

/** A refusal that would be the same for the plain statement: the key, the
 * account's balance or its rights (401, 402, 403). Any other failure of a
 * checked read, a 400 about the check's own arguments as much as a timeout
 * or a 5xx, may be the check's, so the statement is resent plain, and a
 * statement the service refuses outright is refused again there, in its own
 * words. */
function refusedEitherWay(err: unknown): boolean {
  return (
    err instanceof PlatformError &&
    (err.unauthenticated || err.paymentRequired || err.status === HTTP_FORBIDDEN)
  );
}

/** Whether a read's status, beside a message naming `rerank`, is the
 * service saying it offers no rerank: a 400 from one that does not know the
 * field, a 501 from one that runs no grader. */
function rerankRefusal(status: number): boolean {
  return status === HTTP_BAD_REQUEST || status === HTTP_NOT_IMPLEMENTED;
}

/** A read's failure that is the service refusing its `rerank`: a
 * `rerankRefusal` status with a message naming the field. */
function refusesRerank(err: unknown): err is PlatformError {
  return err instanceof PlatformError && rerankRefusal(err.status) && /\brerank\b/.test(err.message);
}

/** The fields `checks` adds to a read's body: none for a check not asked. */
function readChecks(checks: ReadChecks): RowRecord {
  return {
    ...(checks.validate ? { validate: checks.validate } : {}),
    ...(checks.rerank ? { rerank: checks.rerank } : {}),
  };
}

/** A failure the service reported (or a transport failure, `status` 0). The
 * message carries the op, the status, and the service's own words, never the
 * request headers, so a credential cannot leak through an error. */
export class PlatformError extends Error {
  /** Whether the service was at capacity (429) for the whole of the call's
   * budget: the answer may well come on a later try, and a caller that has a
   * user to tell should say so. */
  get atCapacity(): boolean {
    return this.status === HTTP_TOO_MANY_REQUESTS;
  }

  /** Whether the account is out of credit, or never completed the billing
   * details that give it any. No retry and no other key fixes this: someone
   * has to add a payment method to this account, so a caller with a user to
   * tell says that instead of showing them a status code. */
  get paymentRequired(): boolean {
    return this.status === HTTP_PAYMENT_REQUIRED;
  }

  /** Whether the key itself was refused: absent, malformed, unknown or
   * revoked. Distinct from `paymentRequired`: this one is fixed by a working
   * key, that one by paying. */
  get unauthenticated(): boolean {
    return this.status === HTTP_UNAUTHORIZED;
  }

  readonly status: number;
  readonly op: string;
  /** The server's own words (or the transport's), without the op and status
   * the message leads with. */
  readonly detail: string;
  /** The server's `Retry-After`, in seconds, when the failure carried one. */
  readonly retryAfterSecs?: number;
  /** Whether the call ran out of its client's deadline (`deadlineMs`) rather
   * than failing on its own: not made at all, or abandoned in flight. The
   * service said nothing about the database; the caller ran out of time. */
  readonly pastDeadline: boolean;

  constructor(
    op: string,
    status: number,
    message: string,
    options?: { retryAfterSecs?: number; cause?: unknown; pastDeadline?: boolean },
  ) {
    super(
      status > 0 ? `${op}: the service answered ${status}: ${message}` : `${op}: ${message}`,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "PlatformError";
    this.op = op;
    this.status = status;
    this.detail = message;
    if (options?.retryAfterSecs !== undefined) this.retryAfterSecs = options.retryAfterSecs;
    this.pastDeadline = options?.pastDeadline === true;
  }
}

// --- headers --------------------------------------------------------------------

/** The wait a `Retry-After` header asks for, in milliseconds: delta-seconds or
 * an HTTP-date, with a 5 s default standing in when the header is absent or
 * unreadable. Never negative: a date already past means "now". */
export function retryAfterMs(value: string | null): number {
  if (value !== null) {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed) * MS_PER_SEC;
    const at = Date.parse(trimmed);
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  }
  return DEFAULT_RETRY_AFTER_SECS * MS_PER_SEC;
}

/** A decimal token header (`"0.050"`) as a number, or undefined when absent
 * or not numeric: a missing meter is not a zero bill. */
function tokensHeader(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/** The most of an error body that is quoted when it is not the service's
 * JSON envelope: enough for a sentence of plain text, and short enough that
 * a proxy's HTML error page does not land whole in an error message. */
const ERROR_TEXT_MAX_CHARS = 500;

/** What a call says when the service answered success with no body where
 * one was due. */
export const EMPTY_RESPONSE = "the service sent an empty response";

/** The server's message out of an error body: plain text, or a JSON
 * `{"error": "..."}` or `{"message": "..."}`. Anything else comes back as the
 * raw text, cut to ERROR_TEXT_MAX_CHARS. */
export function serverMessage(status: number, body: string): string {
  const text = body.trim();
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (typeof parsed.error === "string") return parsed.error;
      if (typeof parsed.message === "string") return parsed.message;
      // OpenSearch's envelope: `{"error": {"type", "reason", "root_cause"}, "status"}`.
      const reason = (parsed.error as { reason?: unknown } | null | undefined)?.reason;
      if (typeof reason === "string") return reason;
    } catch {
      // not JSON after all: fall through to the raw text
    }
  }
  return text.length > 0 ? text.slice(0, ERROR_TEXT_MAX_CHARS) : `HTTP ${status}`;
}

// --- the client -------------------------------------------------------------------

/** One HTTP exchange's outcome, before the op-specific decoding. */
interface Exchange {
  status: number;
  headers: Headers;
  text: string;
}

interface CallSpec {
  /** The call's name in errors and telemetry, and its route unless `route`
   * names another. */
  op: string;
  /** The route's path segment, when it is not the op. */
  route?: string;
  method: "GET" | "POST" | "DELETE";
  /** A path segment after the database (`/uploads` under `hydrate`), for the
   * few routes that nest one. */
  suffix?: string;
  /** Query-string parameters, appended after the database segment. */
  query?: Record<string, string>;
  body?: string | Uint8Array;
  contentType?: string;
  /** Whether the response is rows/JSON we want as JSON rather than Arrow. */
  acceptJson: boolean;
  timeoutMs: number;
  /** The cold-start budget for this call in place of the client's: 0 for an
   * attempt that has somewhere cheaper to fall back to. */
  coldStartMs?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** An integer the service wrote in full. */
const WHOLE_DIGITS = /^-?\d+$/;

/** The JSON reviver that keeps a large integer exact. The engine's `_id` is
 * a 128-bit integer, and the service writes it as a JSON number with every
 * digit (`33023604937666786634178324594870`); JSON.parse alone rounds any
 * integer past 2^53 to the nearest double, and a row's id comes back as
 * 3.3023604937666788e+31, a number no statement can name the row by. With
 * the source text of the number (which Node hands a reviver), an integer
 * past the safe range becomes a bigint; everything else, and a number
 * written with a point or an exponent, parses as before. */
function keepBigIntegers(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    const source = context?.source;
    if (typeof source === "string" && WHOLE_DIGITS.test(source)) return BigInt(source);
  }
  return value;
}

/** `PUT` one file's bytes to the upload session `url` an `openUploads`
 * answer gave for it: `size` bytes, as the session was opened for (the
 * storage refuses any other length), streamed from `body`. No bearer key:
 * the session URL is itself the capability, and the key must not reach the
 * storage host. The one request this client makes to a host other than the
 * service's. Fails with the storage's own words. */
export async function uploadBytes(
  url: string,
  body: ReadableStream<Uint8Array>,
  size: number,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "PUT",
      headers: { "content-length": String(size) },
      body,
      // A streamed request body is sent half-duplex: the whole body goes up
      // before the answer is read. fetch requires the mode to be named for
      // any stream body; the typing does not spell the field, hence the
      // cast.
      ...({ duplex: "half" } as Record<string, unknown>),
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new PlatformError(
      "upload",
      0,
      timedOut ? `no response within ${UPLOAD_TIMEOUT_MS} ms` : `request failed: ${(err as Error).message}`,
      { cause: err },
    );
  }
  if (!response.ok) {
    throw new PlatformError("upload", response.status, serverMessage(response.status, await response.text()));
  }
}

/** One `createTable` column as the service spells a schema field. An
 * embedding column carries no `nullable`: the service fills every row, and
 * declares such a column never nullable itself. */
function toSchemaField(column: JsonColumn): RowRecord {
  const nullable = column.nullable === undefined ? {} : { nullable: column.nullable };
  if (typeof column.type === "string") return { name: column.name, type: column.type, ...nullable };
  if (column.type.type === "vector") {
    return { name: column.name, type: "vector", dim: column.type.dim, ...nullable };
  }
  return { name: column.name, type: "embedding", source: column.type.source };
}

export class PlatformDb {
  /** Whether the service refused a read's `rerank`: one whose read requests
   * take no field they do not know, or one that runs no grader. Set by the
   * first such refusal (not by one of a `k` over the pool, see withRerank);
   * from then on a read goes out without it. */
  private rerankUnsupported = false;
  /** Set once this deployment refuses `validate` on a read: no later read
   * asks for it. */
  private validateUnsupported = false;
  /** Whether this deployment may still validate on a read: false once it
   * has said it does not. */
  get validatesOnRead(): boolean {
    return !this.validateUnsupported;
  }
  /** Whether a read that asks for a rerank may still get one: false once
   * the service has said it offers none, so a caller sizing a read for the
   * grader asks for only the rows it will return. */
  get reranksOnRead(): boolean {
    return !this.rerankUnsupported;
  }

  readonly target: PlatformTarget;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly coldStartMs: number;
  private readonly deadlineMs: number;
  private readonly onCall?: (info: PlatformCallInfo) => void;
  private readonly checkedReadTimeoutMs: number;
  private last: PlatformCallInfo | null = null;

  constructor(target: PlatformTarget, opts: PlatformOptions = {}) {
    if (!authorizationOf(target)) {
      // Every route needs a credential; failing here names the problem
      // instead of letting the first call come back as an opaque 401.
      throw new Error("an Infino Cloud database needs an API key");
    }
    this.target = { ...target, baseUrl: target.baseUrl.replace(/\/+$/, "") };
    this.fetchImpl = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.coldStartMs = (opts.coldStartSecs ?? DEFAULT_COLD_START_SECS) * MS_PER_SEC;
    this.deadlineMs = opts.deadlineMs ?? Number.POSITIVE_INFINITY;
    this.onCall = opts.onCall;
    this.checkedReadTimeoutMs = opts.checkedReadTimeoutMs ?? CHECKED_READ_TIMEOUT_MS;
  }

  /** The fetch this client's calls go through (a test's scripted one), for
   * an account call (account.ts) about this client's database. */
  fetchFn(): typeof fetch {
    return this.fetchImpl;
  }

  /** `PUT` one file's bytes to the upload session `url` that `openUploads`
   * opened for it (`uploadBytes`), through this client's fetch. */
  async upload(url: string, body: ReadableStream<Uint8Array>, size: number): Promise<void> {
    await uploadBytes(url, body, size, this.fetchImpl);
  }

  /** Telemetry of the most recent logical call, or null before the first. */
  lastCall(): PlatformCallInfo | null {
    return this.last;
  }

  // --- tables ---

  /** `POST /v1/list_tables/{db}`: the database's table names. */
  async listTables(): Promise<string[]> {
    const exchange = await this.call({
      op: "list_tables",
      method: "POST",
      acceptJson: true,
      timeoutMs: this.timeoutMs,
    });
    return (this.parseJson(exchange, "list_tables", true) ?? []) as string[];
  }

  /** `POST /v1/schema/{db}` with `{table_name}`: the service's JSON column
   * descriptors (`[{name, type, nullable, ...}]`), parsed as they came. */
  async schema(table: string): Promise<RowRecord> {
    const exchange = await this.postJson("schema", { table_name: table }, true);
    return this.parseJson(exchange, "schema") as RowRecord;
  }

  /** `POST /v1/create_table/{db}`: `{table_name, schema, indexes}`. A bare
   * `{column}` fts entry takes the service's default analyzer (`standard`). */
  async createTable(table: string, columns: JsonColumn[], indexes: PlatformIndexes): Promise<void> {
    const body: RowRecord = {
      table_name: table,
      schema: columns.map(toSchemaField),
      indexes: {
        fts: indexes.fts.map((f) =>
          f.analyzer === undefined ? { column: f.column } : { column: f.column, analyzer: f.analyzer },
        ),
        ...(indexes.vector
          ? { vector: indexes.vector.map((v) => ({ column: v.column, metric: v.metric })) }
          : {}),
      },
    };
    await this.postJson("create_table", body, false);
  }

  /** `POST /v1/drop_table/{db}`: `{table_name, purge}`. The service defaults
   * purge to true; it is sent explicitly so the request says what it does. */
  async dropTable(table: string, purge = true): Promise<void> {
    await this.postJson("drop_table", { table_name: table, purge }, false);
  }

  /** `POST /v1/validate/{db}`: did this result answer this question? The
   * check the service's own answering loop gates every query on, over the
   * caller's statement, rows and (optionally) question.
   *
   * A refusal is diagnosed against the index: which of the question's terms
   * occur nowhere in `column`, so no query will find them. That lookup is
   * what the call meters, with the billed tokens on the response header like
   * every other call. Sent with no rows, it is the diagnosis alone: the
   * check to make before a query.
   *
   * `valid: true` means the result would be accepted as the answer, NOT that
   * the answer is correct: rows that name the question's terms and say
   * something false pass. */
  async validate(req: {
    table: string;
    column: string;
    statement: string;
    rows: readonly object[];
    question?: string;
  }): Promise<RowRecord> {
    const body: RowRecord = {
      table_name: req.table,
      field_name: req.column,
      statement: req.statement,
      rows: req.rows,
    };
    if (req.question !== undefined) body.question = req.question;
    const exchange = await this.postJson("validate", body, true);
    return this.parseJson(exchange, "validate") as RowRecord;
  }

  /** `POST /v1/cite/{db}`: an answer's `path:line` and `path:start-end`
   * citations checked against a table, repaired where the index says where
   * they belong, and, on a deployment that runs the grading model, each
   * cited sentence graded against its lines. The response carries the
   * answer as it stands after the pass (`answer`), the counts (`citations`,
   * `held`), what was `repaired`, `unplaced`, `unheld` and why, and `graded`
   * when a model ran. The pass the service runs on its own written answers,
   * offered here to a caller whose answer its own model wrote. */
  async cite(req: { table: string; column: string; answer: string; question?: string }): Promise<RowRecord> {
    const body: RowRecord = { table_name: req.table, field_name: req.column, answer: req.answer };
    if (req.question !== undefined) body.question = req.question;
    const exchange = await this.postJson("cite", body, true);
    return this.parseJson(exchange, "cite") as RowRecord;
  }

  /** `POST /v1/graph_expand/{db}`: the rows of the other tables the
   * service's graph links to these rows of `table` (the rows a verified
   * join reaches from their key values, the definitions of the names a row
   * uses, the rows the service read as mentioning the same entities), by
   * table, strongest first, each row as that table's search shows it. The
   * service's own answering loop runs the same expansion on its own
   * retrievals; this is how a caller driving retrieval itself gets it.
   * `seeds` is how many of the rows seeded the walk, `note` why nothing was
   * reached when nothing was. Rows carry the engine's `_id` when the caller
   * has it, else their place or key. With `searched`, the facts matching the
   * words searched come back too, from every document. An answer with no
   * body is nothing reached: `{}`. */
  async graphExpand(table: string, rows: readonly object[], searched?: Searched): Promise<RowRecord> {
    const exchange = await this.postJson(
      "graph_expand",
      {
        table_name: table,
        rows,
        ...(searched?.query ? { query: searched.query } : {}),
        ...(searched?.statement ? { statement: searched.statement } : {}),
      },
      true,
    );
    return (this.parseJson(exchange, "graph_expand", true) as RowRecord | null) ?? {};
  }

  /** `POST /v1/graph_facts/{db}`: one read statement over the facts the
   * service's graph read from this database's text, its `facts` table, kept
   * beside the database and never in its catalog, so no statement over the
   * database can name it. Its rows, and a note when the deployment builds no
   * graph. An answer with no body is no facts: `{}`. */
  async graphFacts(sql: string): Promise<RowRecord> {
    const exchange = await this.postJson("graph_facts", { sql }, true);
    return (this.parseJson(exchange, "graph_facts", true) as RowRecord | null) ?? {};
  }

  /** `POST /v1/join_keys/{db}`: the keys two or more tables join on, found
   * on their values by the service, never by matching column names. Each
   * join comes with the two sides, the share of the referencing side's values
   * found on the other, whether a statement counted it, and `predicate`, the
   * `ON` clause ready to paste (`logs.instance_id = issues.instance_id`).
   * The first call over a pair counts it on the data and the service
   * remembers the verdict; later calls read it back. What an agent calls
   * before it writes a JOIN. */
  async joinKeys(tables: readonly string[]): Promise<RowRecord> {
    const exchange = await this.postJson("join_keys", { tables }, true);
    return this.parseJson(exchange, "join_keys") as RowRecord;
  }

  /** `GET /v1/table_card/{db}?table=[&tier=]`: the table's card, its schema
   * with each column's index role, per-column statistics (min, max, distinct)
   * and sample rows, as the service's optimizer last computed them from the
   * table itself. A tier asks for a particular depth (`lean` is the measured
   * shape; `enriched` adds column descriptions and synonyms; `semantic` adds
   * the semantic map and is large); absent, the service serves the best it
   * has. `options` ask for the card in another form (TableCardOptions):
   * laid out within a budget, or the entries matching a pattern. Nothing
   * about keys: those are `joinKeys`'s to return. A GET because the card is
   * a read of stored state, not a query, and the service routes it that
   * way. */
  async tableCard(table: string, tier?: string, options: TableCardOptions = {}): Promise<RowRecord> {
    const query: Record<string, string> = { table, ...(tier ? { tier } : {}) };
    for (const [name, value] of Object.entries(options)) {
      if (value !== undefined) query[name] = String(value);
    }
    const exchange = await this.call({
      op: "table_card",
      method: "GET",
      query,
      acceptJson: true,
      timeoutMs: this.timeoutMs,
    });
    return this.parseJson(exchange, "table_card") as RowRecord;
  }

  /** `GET /v1/table_card/{db}?tables=[&tier=][&question=][&overview=true]`:
   * with `overview` and no question, every table in one line instead of its
   * card (what describes a database whose cards do not fit); otherwise the
   * cards of `tables` rendered exactly as the service's loop carries them
   * in its prompt (the same tables, joins, layout and character budget,
   * ranked for `question` when one is given and the cards do not fit as
   * they are), for the caller to fold into its own text unchanged rather
   * than lay the cards out itself. A service that does not know the form
   * refuses it (it asks for `table`). */
  async tableCards(
    tables: readonly string[],
    tier?: string,
    question?: string,
    overview = false,
  ): Promise<TableCards> {
    const query: Record<string, string> = {
      tables: tables.join(","),
      ...(tier ? { tier } : {}),
      ...(question ? { question } : {}),
      ...(overview && !question ? { overview: "true" } : {}),
    };
    const exchange = await this.call({
      op: "table_card",
      method: "GET",
      query,
      acceptJson: true,
      timeoutMs: this.timeoutMs,
    });
    const rendered = this.parseJson(exchange, "table_card") as RowRecord | null;
    // A service that does not know the form answers with something else:
    // only the rendering itself is folded in.
    if (
      typeof rendered?.cards !== "string" ||
      !Array.isArray(rendered.shown) ||
      !Array.isArray(rendered.listed)
    ) {
      throw new PlatformError(
        "table_card",
        0,
        "the service did not render the cards (no `cards` in its answer)",
      );
    }
    return {
      cards: rendered.cards,
      vocabulary: typeof rendered.vocabulary === "string" ? rendered.vocabulary : "",
      shown: rendered.shown as string[],
      listed: rendered.listed as string[],
      missing: Array.isArray(rendered.missing) ? (rendered.missing as string[]) : [],
      tier: typeof rendered.tier === "string" ? rendered.tier : "",
      ranked: rendered.ranked === true,
      graded: rendered.graded === true,
      ...(typeof rendered.note === "string" ? { note: rendered.note } : {}),
    };
  }

  // --- hydrate ---

  /** `GET /v1/hydrate/{db}?table=`: the record of the hydrate job that loaded
   * the table: its request (the columns it indexed and embedded, and how it
   * cut a long text column into passages), state and progress. A 404 for a
   * table no hydrate job loaded. */
  async hydrateJob(table: string): Promise<RowRecord> {
    const exchange = await this.call({
      op: "hydrate",
      method: "GET",
      query: { table },
      acceptJson: true,
      timeoutMs: this.timeoutMs,
    });
    return this.parseJson(exchange, "hydrate") as RowRecord;
  }

  /** `POST /v1/hydrate/{db}`: admit a hydrate job from `request`, the
   * service's own request shape (`table`, `source`, `format`, `fts`,
   * `embed`, `chunk`, `if_exists`, `dry_run`, ...; the service refuses a
   * field it does not know, so nothing is added here). `202` with the job's
   * name and state (or, naming no table, one job per folder of the source)
   * and `200` for a dry run, which checks the job's admission and writes
   * nothing. */
  async hydrateSubmit(request: RowRecord): Promise<RowRecord> {
    const exchange = await this.postJson("hydrate", request, true);
    return this.parseJson(exchange, "hydrate") as RowRecord;
  }

  /** `DELETE /v1/hydrate/{db}?table=`: cancel the table's live job (`202`,
   * the job now `cancelling`, returned) or clear an ended one so the table
   * can be hydrated again (`200`, no body: null). */
  async hydrateCancel(table: string): Promise<RowRecord | null> {
    const exchange = await this.call({
      op: "hydrate",
      method: "DELETE",
      query: { table },
      acceptJson: true,
      timeoutMs: this.timeoutMs,
    });
    return this.parseJson(exchange, "hydrate", true) as RowRecord | null;
  }

  /** `POST /v1/hydrate/{db}/uploads`: open an upload of files that are in
   * no bucket yet into the database's storage. `files` are each file's path
   * under the upload's root and its size; `origin` is the web origin the
   * service lists as allowed to upload (the sessions are issued for it).
   * The answer carries the upload's id, the `prefix` under the database
   * root a hydrate request then loads from, and one session URL per file,
   * which the file's bytes are `PUT` to (`uploadBytes`), straight to the
   * storage the database lives on. */
  async openUploads(
    origin: string,
    files: Array<{ name: string; size: number }>,
    upload?: string,
  ): Promise<RowRecord> {
    const body: RowRecord = { origin, files };
    if (upload !== undefined) body.upload = upload;
    const exchange = await this.call({
      op: "hydrate",
      suffix: "/uploads",
      method: "POST",
      body: jsonify(body),
      contentType: JSON_CONTENT_TYPE,
      acceptJson: true,
      timeoutMs: this.timeoutMs,
    });
    return this.parseJson(exchange, "uploads") as RowRecord;
  }

  // --- writes ---

  /** `POST /v1/append/{db}?table=T` with an Arrow IPC stream body, the only
   * append encoding that can carry a vector column. The bytes go out as
   * given; encoding them is the caller's. */
  async appendIpc(table: string, ipc: Uint8Array): Promise<void> {
    await this.call({
      op: "append",
      method: "POST",
      query: { table },
      body: ipc,
      contentType: ARROW_STREAM_CONTENT_TYPE,
      acceptJson: true,
      timeoutMs: this.timeoutMs,
    });
  }

  /** `POST /v1/append/{db}?table=T` with the JSON `{"data": [...]}` envelope.
   * Rows are decoded server-side against the table's schema; a vector column
   * cannot ride this path (use `appendIpc`). */
  async appendRows(table: string, rows: RowRecord[]): Promise<void> {
    await this.call({
      op: "append",
      method: "POST",
      query: { table },
      body: jsonify({ data: rows }),
      contentType: JSON_CONTENT_TYPE,
      acceptJson: true,
      timeoutMs: this.timeoutMs,
    });
  }

  /** `POST /v1/delete/{db}?table=T&predicate=P` (no body): the mutation's
   * `{matched, n_tombstoned, n_not_found}`. An answer with no body is `{}`,
   * never an error: the delete has been made by then. */
  async deleteWhere(table: string, predicate: string): Promise<RowRecord> {
    const exchange = await this.call({
      op: "delete",
      method: "POST",
      query: { table, predicate },
      acceptJson: true,
      timeoutMs: this.timeoutMs,
    });
    return (this.parseJson(exchange, "delete", true) as RowRecord | null) ?? {};
  }

  // --- memory ---

  /** `POST /v1/remember/{db}` with `{"data": [...]}`: rows for the database's
   * memory, which the service keeps in a store of its own under the
   * database's root and lists in no table listing. Each row is `{kind,
   * content, question?, path?, session_id?, created_at?}`; the service
   * creates the store on the first write and embeds `question` and `content`
   * where the account embeds. */
  async remember(rows: RowRecord[]): Promise<void> {
    await this.postJson("remember", { data: rows }, true);
  }

  /** `POST /v1/recall/{db}`: the `k` memory rows nearest `query`, best first,
   * each `{kind, question, content, path, session_id, created_at, score}`;
   * none before anything was remembered. `kinds` keeps the recall to the
   * rows of those kinds. */
  async recall(query: string, k: number, kinds?: readonly string[]): Promise<RowRecord[]> {
    const body: RowRecord = { query, k };
    if (kinds?.length) body.kinds = [...kinds];
    return this.rows(await this.postJson("recall", body, true), "recall");
  }

  // --- pages ---

  /** `POST /v1/page/{db}`: the page a row of `table` came from (the row's
   * `document` and a page counted from 1) as its scanned image:
   * `{media_type, data, width, height}`, `data` base64. Where the table's
   * documents lie is the deployment's to say (its card's `pages`); the
   * service reads the document there, with the database's own credential,
   * and refuses a page drawn rather than scanned by name. */
  async page(table: string, document: string, page: number): Promise<RowRecord> {
    return this.parseJson(await this.postJson("page", { table, document, page }, true), "page") as RowRecord;
  }

  /** `POST /v1/fetch/{db}`: the text of the web page at `url`, from
   * character `offset` on: `{url, content_type, text, offset, total_chars,
   * next_offset}`. The service reads the page, and refuses an address that
   * is not on the public internet. */
  async webFetch(url: string, offset: number): Promise<RowRecord> {
    return this.parseJson(await this.postJson("fetch", { url, offset }, true), "fetch") as RowRecord;
  }

  // --- reads ---

  /** `POST /v1/query_sql/{db}` with `{query}`: rows as a JSON array. */
  async querySql(sql: string): Promise<RowRecord[]> {
    return this.rows(await this.postJson("query_sql", { query: sql }, true), "query_sql");
  }

  /** `POST /v1/query_sql/{db}` with `{query, validate?, rerank?}`: the rows
   * with what the service did to them in the same call, checked against
   * the question (`validate`) and ordered by its grader (`rerank`) where
   * they lie, so no row travels back up to be checked or ranked. */
  async querySqlChecked(sql: string, checks: ReadChecks): Promise<CheckedRows> {
    const plain = (asked: ReadChecks, coldStartMs?: number, timeoutMs?: number) =>
      this.withRerank(asked, (c) =>
        this.postJson("query_sql", { query: sql, ...readChecks(c) }, true, coldStartMs, timeoutMs).then(
          (exchange) => this.checkedRows(exchange, "query_sql"),
        ),
      );
    if (!checks.validate || this.validateUnsupported) return plain({ ...checks, validate: undefined });
    try {
      // The checked attempt waits out no cold start and has a budget of its
      // own (CHECKED_READ_TIMEOUT_MS): a database coming up, or a check that
      // will not answer, is left to the plain statement below, which has the
      // rows to give. So the worst case is that budget plus one plain read.
      return await plain(checks, 0, this.checkedReadTimeoutMs);
    } catch (err) {
      if (refusedEitherWay(err)) throw err;
      // A deployment without validation says so; no later statement asks.
      if (validationUnavailable(err)) this.validateUnsupported = true;
      // Whatever kept the check from answering, the rows still come.
      return plain({ ...checks, validate: undefined });
    }
  }

  /** `POST /v1/query_sql/{db}` with `{query, validate}`, sent once, on the
   * client's own budgets: a refusal is thrown as it came, never answered by
   * resending the statement plain as `querySqlChecked` does. For a caller
   * that decides for itself what a refused check means. With `rerank`, the
   * rows are also ordered by the service's grader, and a service that
   * offers no rerank is asked again without it (`withRerank`): the one
   * resend this makes, and the check still travels on it. */
  async querySqlValidated(
    sql: string,
    validate: ReadChecks["validate"],
    rerank?: ReadChecks["rerank"],
  ): Promise<CheckedRows> {
    return this.withRerank({ validate, rerank }, (asked) =>
      this.postJson("query_sql", { query: sql, ...readChecks(asked) }, true).then((exchange) =>
        this.checkedRows(exchange, "query_sql"),
      ),
    );
  }

  /** `read` with `checks`, and, when the service refuses the `rerank`
   * because it does not know the field or runs no grader (a 400 or 501
   * naming the field, `rerankRefusal`), again without it, remembering the
   * refusal so no later read asks. Any other failure is the read's own.
   *
   * A 400 to a rerank that names its `k` may be about that `k` alone: a
   * deployment refuses a `k` over the pool it grades. That read is first
   * sent again with the question and no `k` (the caller cuts the rows to
   * what it wants), and only a refusal of that turns the rerank off for the
   * session, so one read asking for more than the pool does not end the
   * reranking of every later one. */
  private async withRerank<T>(checks: ReadChecks, read: (checks: ReadChecks) => Promise<T>): Promise<T> {
    if (!checks.rerank || this.rerankUnsupported) return read({ ...checks, rerank: undefined });
    try {
      return await read(checks);
    } catch (err) {
      if (!refusesRerank(err)) throw err;
      if (checks.rerank.k !== undefined && err.status === HTTP_BAD_REQUEST) {
        try {
          return await read({ ...checks, rerank: { question: checks.rerank.question } });
        } catch (again) {
          if (!refusesRerank(again)) throw again;
        }
      }
      this.rerankUnsupported = true;
      return read({ ...checks, rerank: undefined });
    }
  }

  /** `POST /v1/hybrid_search/{db}`: BM25 and the vector leg fused, returned
   * as rows. The query travels as `vector_text`: the service embeds it with
   * the column's own model, so a caller needs no embedder and no vectors of
   * its own, and the query is embedded by the same recipe that embedded the
   * rows. With `rerank`, the rows are ordered by the service's grader
   * (`withRerank`). `mode` is the keyword leg's: any term (the default) or
   * every term. */
  async hybridSearch(
    table: string,
    textField: string,
    vectorField: string,
    query: string,
    k: number,
    projection: string[],
    rerank?: ReadChecks["rerank"],
    mode: "Or" | "And" = "Or",
  ): Promise<RowRecord[]> {
    return this.withRerank({ rerank }, (asked) =>
      this.postJson(
        "hybrid_search",
        {
          table_name: table,
          text_field: textField,
          text_query: query,
          // The engine's Or: a row need not carry every term. The service's
          // own loop searches the same way.
          mode,
          vector_field: vectorField,
          vector_text: query,
          k,
          projection,
          ...readChecks(asked),
        },
        true,
      ).then((exchange) => gradedRows(this.checkedRows(exchange, "hybrid_search"))),
    );
  }

  /** `POST /v1/vector_search/{db}` with `query_text`: the `k` rows nearest
   * `text` by `field`, the text embedded by the service. The service embeds
   * it only for an embedding column of the model it embeds queries with, and
   * refuses any other column with a 400 saying why (for a column filled
   * under another model, both models named). With no projection each row
   * comes back as the engine's `_id` and `score`; with one, as its columns.
   * `filter` ranks only among the rows whose full-text column matches. */
  async vectorSearchText(
    table: string,
    field: string,
    text: string,
    k: number,
    opts: { projection?: string[]; filter?: { column: string; query: string; mode?: "Or" | "And" } } = {},
  ): Promise<RowRecord[]> {
    const { projection, filter } = opts;
    return this.rows(
      await this.postJson(
        "vector_search",
        {
          table_name: table,
          field_name: field,
          query_text: text,
          k,
          ...(projection ? { projection } : {}),
          ...(filter
            ? { filter: { field_name: filter.column, query: filter.query, mode: filter.mode ?? "Or" } }
            : {}),
        },
        true,
      ),
      "vector_search",
    );
  }

  /** `POST /v1/bm25_search/{db}`: the keyword leg alone, returned as rows.
   * The search a table without an embedding column gets: there is no vector
   * to fuse, and asking `hybrid_search` for one is a 400. Same `Or` as the
   * hybrid search, for the same reason. */
  async bm25Search(
    table: string,
    field: string,
    query: string,
    k: number,
    projection: string[],
    rerank?: ReadChecks["rerank"],
    mode: "Or" | "And" = "Or",
  ): Promise<RowRecord[]> {
    return this.withRerank({ rerank }, (asked) =>
      this.postJson(
        "bm25_search",
        { table_name: table, field_name: field, query, k, mode, projection, ...readChecks(asked) },
        true,
      ).then((exchange) => gradedRows(this.checkedRows(exchange, "bm25_search"))),
    );
  }

  /** `POST /v1/vector_search/{db}` with `query`: the `k` rows nearest
   * `vector` by `field`, nearest first, each with its distance as `score`,
   * for a caller that embedded the query itself. `filter` ranks only among
   * the rows whose full-text column matches. */
  async vectorSearch(
    table: string,
    field: string,
    vector: readonly number[],
    k: number,
    opts: { projection?: string[]; filter?: { column: string; query: string; mode?: "Or" | "And" } } = {},
  ): Promise<RowRecord[]> {
    const { projection, filter } = opts;
    return this.rows(
      await this.postJson(
        "vector_search",
        {
          table_name: table,
          field_name: field,
          query: Array.from(vector),
          k,
          ...(projection ? { projection } : {}),
          ...(filter
            ? { filter: { field_name: filter.column, query: filter.query, mode: filter.mode ?? "Or" } }
            : {}),
        },
        true,
      ),
      "vector_search",
    );
  }

  /** `POST /v1/hybrid_search/{db}` with `vector_query`: BM25 over
   * `textField` fused with the rows nearest `vector` by `vectorField`, for a
   * caller that embedded the query itself (`hybridSearch` has the service
   * embed it). */
  async hybridSearchVector(
    table: string,
    textField: string,
    textQuery: string,
    vectorField: string,
    vector: readonly number[],
    k: number,
    projection: string[],
    mode: "Or" | "And" = "Or",
  ): Promise<RowRecord[]> {
    return this.rows(
      await this.postJson(
        "hybrid_search",
        {
          table_name: table,
          text_field: textField,
          text_query: textQuery,
          mode,
          vector_field: vectorField,
          vector_query: Array.from(vector),
          k,
          projection,
        },
        true,
      ),
      "hybrid_search",
    );
  }

  /** `POST /v1/token_match/{db}`: every row whose `field` holds any (`Or`)
   * or every (`And`) token of `query`, unranked. */
  async tokenMatch(
    table: string,
    field: string,
    query: string,
    opts: { mode?: "Or" | "And"; projection?: string[] } = {},
  ): Promise<RowRecord[]> {
    return this.rows(
      await this.postJson(
        "token_match",
        {
          table_name: table,
          field_name: field,
          query,
          mode: opts.mode ?? "Or",
          ...(opts.projection ? { projection: opts.projection } : {}),
        },
        true,
      ),
      "token_match",
    );
  }

  /** `POST /v1/exact_match/{db}`: every row whose `field` is `value` whole. */
  async exactMatch(
    table: string,
    field: string,
    value: string,
    opts: { projection?: string[] } = {},
  ): Promise<RowRecord[]> {
    return this.rows(
      await this.postJson(
        "exact_match",
        {
          table_name: table,
          field_name: field,
          value,
          ...(opts.projection ? { projection: opts.projection } : {}),
        },
        true,
      ),
      "exact_match",
    );
  }

  /** `POST /v1/count/{db}`: how many rows `tokenMatch` would return. */
  async count(table: string, field: string, query: string, mode: "Or" | "And" = "Or"): Promise<number> {
    const exchange = await this.postJson(
      "count",
      { table_name: table, field_name: field, query, mode },
      true,
    );
    const count = (this.parseJson(exchange, "count") as { count?: unknown } | null)?.count;
    if (typeof count === "bigint") return Number(count);
    if (typeof count !== "number") {
      throw new PlatformError(
        "count",
        exchange.status,
        `expected a numeric "count", got ${exchange.text.slice(0, 200)}`,
      );
    }
    return count;
  }

  // --- the service's own retrieval loop ---

  /** `POST /v1/sub_agent/{db}`: ask the service's retrieval loop a question
   * about the database. It chooses and runs the searches and SQL itself and
   * returns the rows it found (`facts`), the statement whose rows answer the
   * question (`statement`), and how many rows that returned (`coverage`); a
   * loop that found no answer still returns, with `terminate` saying why.
   * Only the fields given are sent, since the service refuses unknown ones.
   * The call's budget is the ask's own plus a margin, or ten minutes when it
   * names none. */
  async ask(request: AskRequest): Promise<RowRecord> {
    const body: RowRecord = {};
    if (request.question.trim() !== "") body.question = request.question;
    if (request.context !== undefined) body.context = request.context;
    if (request.table !== undefined) body.table = request.table;
    if (request.tables !== undefined && request.tables.length > 0) body.tables = request.tables;
    if (request.k !== undefined) body.k = request.k;
    if (request.maxWallSecs !== undefined) body.max_wall_secs = request.maxWallSecs;
    if (request.calls !== undefined && request.calls.length > 0) body.calls = request.calls;
    if (request.projection !== undefined && request.projection.length > 0)
      body.projection = request.projection;
    const timeoutMs =
      request.maxWallSecs !== undefined
        ? (request.maxWallSecs + ASK_MARGIN_SECS) * MS_PER_SEC
        : ASK_TIMEOUT_MS;
    const exchange = await this.call({
      op: "ask",
      route: "sub_agent",
      method: "POST",
      body: jsonify(body),
      contentType: JSON_CONTENT_TYPE,
      acceptJson: true,
      timeoutMs,
    });
    return this.parseJson(exchange, "ask") as RowRecord;
  }

  // --- plumbing ---

  /** A JSON request body. Through jsonify, as every body here: a value the
   * caller took from one of the service's answers may carry a bigint
   * (`keepBigIntegers`), which JSON.stringify refuses and Number() rounds. */
  private postJson(
    op: string,
    body: RowRecord,
    acceptJson: boolean,
    coldStartMs?: number,
    timeoutMs?: number,
  ): Promise<Exchange> {
    return this.call({
      op,
      method: "POST",
      body: jsonify(body),
      contentType: JSON_CONTENT_TYPE,
      acceptJson,
      timeoutMs: timeoutMs ?? this.timeoutMs,
      ...(coldStartMs !== undefined ? { coldStartMs } : {}),
    });
  }

  /** A read's body must be JSON. The service answers Arrow unless asked for
   * JSON, so a body that came back as Arrow means the negotiation failed:
   * said so, rather than handed to JSON.parse. */
  private refuseArrow(exchange: Exchange, op: string): void {
    const contentType = exchange.headers.get("content-type") ?? "";
    if (contentType.includes(ARROW_STREAM_CONTENT_TYPE)) {
      throw new PlatformError(
        op,
        exchange.status,
        "expected JSON rows but the server answered an Arrow stream",
      );
    }
  }

  /** A read response as rows. An empty body is an empty result. */
  private rows(exchange: Exchange, op: string): RowRecord[] {
    this.refuseArrow(exchange, op);
    if (exchange.text.trim().length === 0) return [];
    return this.parseJson(exchange, op) as RowRecord[];
  }

  /** A read response that may be the service's envelope (`{rows,
   * validation?, rerank?}`, what a read that asked for a check or a rerank
   * gets) or the bare rows a read that asked for neither does. */
  private checkedRows(exchange: Exchange, op: string): CheckedRows {
    this.refuseArrow(exchange, op);
    const parsed = this.parseJson(exchange, op, true);
    if (parsed === null) return { rows: [] };
    if (Array.isArray(parsed)) return { rows: parsed as RowRecord[] };
    const envelope = parsed as RowRecord;
    return {
      rows: Array.isArray(envelope.rows) ? (envelope.rows as RowRecord[]) : [],
      ...(envelope.validation && typeof envelope.validation === "object"
        ? { validation: envelope.validation as RowRecord }
        : {}),
      ...(envelope.rerank && typeof envelope.rerank === "object"
        ? { rerank: envelope.rerank as RowRecord }
        : {}),
    };
  }

  /** A response's JSON body. A route that returns a record is owed one, so
   * an empty success there is the service failing to answer and is thrown,
   * never handed on as `null`; a read of rows or names, where no body is no
   * result, passes `emptyOk` and gets `null`. */
  private parseJson(exchange: Exchange, op: string, emptyOk = false): unknown {
    if (exchange.text.trim().length === 0) {
      if (emptyOk) return null;
      throw new PlatformError(op, exchange.status, EMPTY_RESPONSE);
    }
    try {
      return JSON.parse(
        exchange.text,
        keepBigIntegers as (this: unknown, key: string, value: unknown) => unknown,
      );
    } catch (err) {
      throw new PlatformError(op, exchange.status, `response is not JSON: ${(err as Error).message}`);
    }
  }

  private url(route: string, query?: Record<string, string>, suffix = ""): string {
    let url = `${this.target.baseUrl}${prefixOf(this.target)}/${route}/${encodeURIComponent(this.target.database)}${suffix}`;
    if (query) url += `?${new URLSearchParams(query).toString()}`;
    return url;
  }

  /** One logical call: issue the request, re-issue it while the service says
   * "not yet" (503 / 529, and a 409 that carries `Retry-After`, a write that
   * lost a race; a 409 without one is a name collision and terminal) until
   * the cold-start budget is spent, or while it says "at capacity" (429)
   * until the call's own budget is spent, then record the telemetry and
   * either return the exchange or throw the server's error. Two budgets
   * because they are two different waits: a database coming up is bounded by
   * the cold-start budget whatever the call; a pool with no room is worth
   * waiting on for exactly as long as the caller would wait for the answer
   * itself. A client with a deadline (`deadlineMs`) ends both budgets there:
   * no request starts after it, the one in flight is abandoned at it, and a
   * wait that would outlive it is not taken. */
  private async call(spec: CallSpec): Promise<Exchange> {
    const headers: Record<string, string> = { authorization: authorizationOf(this.target)! };
    if (spec.acceptJson) headers.accept = JSON_CONTENT_TYPE;
    if (spec.contentType) headers["content-type"] = spec.contentType;
    const url = this.url(spec.route ?? spec.op, spec.query, spec.suffix);
    const started = Date.now();
    const coldStartMs = spec.coldStartMs ?? this.coldStartMs;
    const coldStartDeadline = Math.min(started + coldStartMs, this.deadlineMs);
    const capacityDeadline = Math.min(started + spec.timeoutMs, this.deadlineMs);
    let retries = 0;

    for (;;) {
      // The attempt's own timeout, or what is left of the client's deadline
      // when that comes first.
      const left = this.deadlineMs - Date.now();
      if (left <= 0) throw new PlatformError(spec.op, 0, PAST_DEADLINE, { pastDeadline: true });
      const cutByDeadline = left < spec.timeoutMs;
      const t0 = performance.now();
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: spec.method,
          headers,
          // fetch takes a Uint8Array body; the typing only spells it as
          // BodyInit, hence the cast.
          ...(spec.body !== undefined ? { body: spec.body as BodyInit } : {}),
          redirect: redirectOf(this.target),
          signal: AbortSignal.timeout(cutByDeadline ? left : spec.timeoutMs),
        });
      } catch (err) {
        const rttMs = performance.now() - t0;
        this.record({ op: spec.op, status: 0, rttMs, retries });
        const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        const pastDeadline = timedOut && cutByDeadline;
        throw new PlatformError(
          spec.op,
          0,
          pastDeadline
            ? PAST_DEADLINE
            : timedOut
              ? `no response within ${spec.timeoutMs} ms`
              : `request failed: ${fetchFailure(err)}`,
          { cause: err, pastDeadline },
        );
      }
      const text = await response.text();
      const rttMs = performance.now() - t0;
      const info: PlatformCallInfo = { op: spec.op, status: response.status, rttMs, retries };
      const readTokens = tokensHeader(response.headers, READ_TOKENS_HEADER);
      const writeTokens = tokensHeader(response.headers, WRITE_TOKENS_HEADER);
      const resultBytes = tokensHeader(response.headers, RESULT_BYTES_HEADER);
      if (readTokens !== undefined) info.readTokens = readTokens;
      if (writeTokens !== undefined) info.writeTokens = writeTokens;
      if (resultBytes !== undefined) info.resultBytes = resultBytes;

      if (response.ok) {
        this.record(info);
        return { status: response.status, headers: response.headers, text };
      }

      const retryAfter = response.headers.get("retry-after");
      const atCapacity = response.status === HTTP_TOO_MANY_REQUESTS;
      const busy = response.status === HTTP_SERVICE_UNAVAILABLE || response.status === HTTP_OVERWHELMED;
      const notReady = busy || (response.status === HTTP_CONFLICT && retryAfter !== null);
      if (atCapacity || notReady) {
        const waitMs = retryAfterMs(retryAfter);
        const deadline = atCapacity ? capacityDeadline : coldStartDeadline;
        // A wait that would outlive the budget is not taken: the caller learns
        // now that the answer is not coming in time.
        if (Date.now() + waitMs <= deadline) {
          retries++;
          await sleep(waitMs);
          continue;
        }
      }

      this.record(info);
      const message = serverMessage(response.status, text);
      const retryAfterSecs = retryAfter !== null ? retryAfterMs(retryAfter) / MS_PER_SEC : undefined;
      // Whether it was the client's deadline, earlier than the call's own
      // budget, that left no room for another try.
      const ownBudgetEnd = atCapacity ? started + spec.timeoutMs : started + coldStartMs;
      const pastDeadline = (atCapacity || notReady) && this.deadlineMs < ownBudgetEnd;
      let tail = "";
      if (busy && coldStartMs === 0) {
        // Nothing was waited out because nothing was to be: the caller is
        // told when the service said to come back, if it said.
        if (retryAfterSecs !== undefined && retryAfterSecs > 0) {
          tail = `; it is busy, so try again in ${Math.ceil(retryAfterSecs)} s`;
        }
      } else if (atCapacity || notReady) {
        const budget = pastDeadline
          ? "this client's deadline"
          : atCapacity
            ? `the call's ${spec.timeoutMs / MS_PER_SEC} s budget`
            : `the ${coldStartMs / MS_PER_SEC} s cold-start budget`;
        tail = ` (gave up after ${retries} retr${retries === 1 ? "y" : "ies"} within ${budget})`;
      }
      throw new PlatformError(spec.op, response.status, `${message}${tail}`, {
        ...(retryAfterSecs !== undefined ? { retryAfterSecs } : {}),
        pastDeadline,
      });
    }
  }

  private record(info: PlatformCallInfo): void {
    this.last = info;
    this.onCall?.(info);
    console.error(callLine(info));
  }
}
