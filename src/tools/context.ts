// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What every tool module is handed, and the helpers they share.

import type { connect } from "@infino-ai/infino";
import { AgentApiError, type AgentApi } from "../agent-api.js";
import { errText as translate } from "../guards.js";
import type { PlatformDb } from "../platform/client.js";
import type { TableShape } from "../platform/table-shape.js";

/** A catalog opened with the binding's `connect`. */
export type Db = ReturnType<typeof connect>;

export interface ToolContext {
  /** The catalog the tools act on, opened once at startup. */
  db: Db;
  /** Whether `db` is a hosted Infino Cloud database rather than a local path or bucket. */
  hosted: boolean;
  /** The Infino Cloud client for the hosted database's REST routes, for the
   * tools that read through it; absent on a local or bucket connection, and
   * on a hosted one without an API key. */
  platform?: PlatformDb;
  /** What the process remembers of each table's shape, by table name, shared
   * by the tools over `platform` so one that changes a table can drop its entry. */
  shapes?: Map<string, Promise<TableShape>>;
}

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

// `_id` comes back as a bigint, which JSON can't serialize — render it as a string.
const toText = (value: unknown) =>
  JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);

export const ok = (value: unknown) => ({ content: [{ type: "text" as const, text: toText(value) }] });

export const fail = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  isError: true,
});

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
