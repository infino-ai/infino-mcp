// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The Infino Cloud routes that belong to an account rather than to one of its
// databases, so their URLs carry no database segment and PlatformDb, which
// always addresses one database, cannot express them.
//
//   GET  /v1/databases          the account's databases. Also the cheapest
//                               proof that a key works at all.
//   POST /v1/databases          register a database.
//   GET  /v1/account/features   what the account may use beyond its
//                               databases: the agent routes are offered only
//                               where it says so.
//
// All authenticate with the same bearer key as a database's routes. None is
// retried: every failure here is one a person has to act on (a refused key,
// an account with no billing details, a name already taken) rather than one
// that passes.

import { type KeyRef, keyGeneration, keyValue, renewedSince } from "../api-key.js";
import { EMPTY_RESPONSE, PlatformError, serverMessage } from "./client.js";

/** Per-call wall clock. Short on purpose: a service that cannot answer a
 * metadata read in ten seconds is a failure to report rather than one to
 * wait out. */
const ACCOUNT_TIMEOUT_MS = 10_000;

/** The API version prefix, as on a database's routes. */
const API_PREFIX = "/v1";

/** `POST /v1/databases` on a name the account already has. Not a failure for
 * our purposes: the caller wanted the database to exist, and it does. */
const HTTP_CONFLICT = 409;
/** A key the service does not take: tried again when the key file has another. */
const HTTP_UNAUTHORIZED = 401;

/** Who to talk to. The base URL carries no database: one account holds many. */
export interface AccountTarget {
  baseUrl: string;
  /** A fixed key, or one read from a file that a 401 reads again (api-key.ts). */
  apiKey: KeyRef;
}

export interface AccountApiOptions {
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** One of the account's databases, as the service reports it. */
export interface AccountDatabase {
  name: string;
  /** `registered` (usable), `purging`, or `unreachable`. */
  state: string;
}

/** Whether `createDatabase` had to make it, or found it already there. */
export type CreateOutcome = "created" | "exists";

/** The account's databases. Doubles as the key check: it is the lightest
 * authenticated call on the account's routes, and its failure statuses are
 * the ones a person needs to hear about: 401 the key, 402 the billing
 * details. */
export async function listDatabases(
  target: AccountTarget,
  opts: AccountApiOptions = {},
): Promise<AccountDatabase[]> {
  const body = await accountCall("list_databases", target, { method: "GET" }, opts);
  const parsed: unknown = JSON.parse(body);
  const databases = (parsed as { databases?: unknown }).databases;
  if (!Array.isArray(databases)) {
    throw new PlatformError("list_databases", 0, `expected a "databases" array, got ${body.slice(0, 200)}`);
  }
  return databases.map((d) => {
    const row = d as { name?: unknown; state?: unknown };
    return { name: String(row.name ?? ""), state: String(row.state ?? "") };
  });
}

/** What the account may use beyond its databases, as `GET
 * /v1/account/features` reports it. `agentApis` is the switch for the agent
 * routes, which an account without them answers 403. */
export interface AccountFeatures {
  agentApis: boolean;
}

/** The account's features. Only an answer saying `agent_apis: true` turns
 * them on; a refusal, a service that does not know the route or a timeout is
 * thrown, and the caller treats it as an account without them, so a tool is
 * never offered that would answer 403. */
export async function accountFeatures(
  target: AccountTarget,
  opts: AccountApiOptions = {},
): Promise<AccountFeatures> {
  const body = await accountCall("account_features", target, { method: "GET" }, opts, "/account/features");
  const parsed: unknown = JSON.parse(body);
  return { agentApis: (parsed as { agent_apis?: unknown } | null)?.agent_apis === true };
}

/** Register `name` for this account, reporting whether it had to be made. A
 * name the account already holds answers 409, which is the outcome the caller
 * wanted, so it is a result and not an error. */
export async function createDatabase(
  target: AccountTarget,
  name: string,
  opts: AccountApiOptions = {},
): Promise<CreateOutcome> {
  try {
    await accountCall(
      "create_database",
      target,
      { method: "POST", body: JSON.stringify({ name }), contentType: "application/json", emptyOk: true },
      opts,
    );
  } catch (err) {
    if (err instanceof PlatformError && err.status === HTTP_CONFLICT) return "exists";
    throw err;
  }
  return "created";
}

/** One account request. Shares PlatformError with a database's routes so a
 * caller can read `status`, `paymentRequired` and `unauthenticated` off
 * either without knowing which refused it. */
async function accountCall(
  op: string,
  target: AccountTarget,
  // `emptyOk`: the caller reads nothing from the answer, so a success with no
  // body is still one. Every other call is owed a body and says so without.
  request: { method: string; body?: string; contentType?: string; emptyOk?: boolean },
  opts: AccountApiOptions,
  route = "/databases",
): Promise<string> {
  const fetchImpl = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? ACCOUNT_TIMEOUT_MS;
  const url = `${target.baseUrl.replace(/\/+$/, "")}${API_PREFIX}${route}`;
  const send = async (): Promise<Response> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${keyValue(target.apiKey)}`,
      accept: "application/json",
    };
    if (request.contentType) headers["content-type"] = request.contentType;
    try {
      return await fetchImpl(url, {
        method: request.method,
        headers,
        ...(request.body !== undefined ? { body: request.body } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new PlatformError(
        op,
        0,
        timedOut ? `no response within ${timeoutMs} ms` : `request failed: ${(err as Error).message}`,
        { cause: err },
      );
    }
  };

  const keyAt = keyGeneration(target.apiKey);
  let response = await send();
  // A key refused as unauthenticated is tried once more when a newer one is
  // there to try (the host rotated it, and wrote it to the key file).
  if (response.status === HTTP_UNAUTHORIZED && renewedSince(target.apiKey, keyAt)) {
    await response.body?.cancel();
    response = await send();
  }

  const text = await response.text();
  if (!response.ok) throw new PlatformError(op, response.status, serverMessage(response.status, text));
  if (!request.emptyOk && text.trim().length === 0) {
    throw new PlatformError(op, response.status, EMPTY_RESPONSE);
  }
  return text;
}
