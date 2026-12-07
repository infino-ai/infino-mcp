// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Settings of the code index: paths, caps and tuning constants, and the
// Infino Cloud database an index is also written to when one is configured.

import { join, resolve } from "node:path";
import { DEFAULT_COLD_START_SECS, DEFAULT_TIMEOUT_MS, type HostedTarget } from "./hosted.js";
import type { Analyzer } from "./analyzer.js";

/** Directory name of the on-disk code index, created in the repository root. */
export const INDEX_DIR_NAME = ".infino";

/** Spellings that turn a default-on setting off. */
const OFF_VALUES = ["0", "false", "no"];
/** Spellings that turn a default-off setting on. */
const ON_VALUES = ["1", "true", "yes"];

// --- the platform database -----------------------------------------------------------
//
// A platform database holds the same repository's chunks table beside the
// local index, reached over HTTPS: every build and sync then writes both.
// Whoever starts the process installs the settings once with
// configureHosted(); every layer below reads them through the accessors.
// With none installed there is the local index alone.

/** Who fills the platform table's vectors: `platform` (its embedding column
 * is filled and queried server-side with the platform's own model) or `local`
 * (the in-process model's vectors, shipped with the rows). */
export type EmbedProvider = "local" | "platform";

/** The default provider for the platform table. */
export const DEFAULT_HOSTED_EMBED_PROVIDER: EmbedProvider = "platform";

/** The account a platform target came from, when the database was derived
 * from it and not named: the base URL every repository's database hangs off,
 * and the key. */
export interface AccountSettings {
  baseUrl: string;
  apiKey: string;
}

/** Everything the platform database is configured with. */
export interface HostedSettings {
  target: HostedTarget;
  /** Set when the database was derived from the account, so a build registers it. */
  account?: AccountSettings;
  embedProvider: EmbedProvider;
  /** Per-request wall clock, in milliseconds. */
  timeoutMs: number;
  /** How long retryable "not ready yet" answers are re-issued, in seconds. */
  coldStartSecs: number;
  /** The analyzer the platform table's content index is created with, when
   * one was asked for. Absent, a build keeps the analyzer the table has. */
  analyzer?: Analyzer;
}

let hosted: HostedSettings | null = null;

export function configureHosted(settings: HostedSettings | null): void {
  hosted = settings;
}

/** The Infino Cloud database named by INFINO_MCP_CODE_DATABASE, or undefined
 * when it is unset or a placeholder the host did not fill in. */
export function codeDatabaseFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const database = env.INFINO_MCP_CODE_DATABASE?.trim();
  // A placeholder a host left unfilled (`${...}`) names no database: code
  // must not leave the machine on a setting nobody made.
  if (!database || database.startsWith("${")) return undefined;
  return database;
}

/** Install the platform database from the environment. A repository's code
 * leaves the machine only when INFINO_MCP_CODE_DATABASE names the database of
 * the account its index is also written to: naming it is the consent, and
 * with it unset nothing is installed. The account is the one the server is
 * connected to (INFINO_MCP_URI, INFINO_API_KEY). Returns what is missing when
 * the database is named and the account is not there to hold it, else null. */
export function configureHostedFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const database = codeDatabaseFromEnv(env);
  if (!database) return null;
  const apiKey = env.INFINO_API_KEY?.trim();
  let base: string | undefined;
  try {
    const url = new URL(env.INFINO_MCP_URI?.trim() ?? "");
    // The address names a database of the account as its last segment; the
    // account's own address is what stands before it.
    const before = url.pathname
      .split("/")
      .filter((s) => s !== "")
      .slice(0, -1);
    if (/^https?:$/.test(url.protocol)) base = `${url.origin}${before.map((s) => `/${s}`).join("")}`;
  } catch {
    // not an address: reported below
  }
  if (!base || !apiKey) {
    return (
      `INFINO_MCP_CODE_DATABASE=${database} names the Infino Cloud database the code index is also written to, ` +
      "which takes INFINO_MCP_URI set to an https:// address of the account and INFINO_API_KEY set to its key"
    );
  }
  configureHosted({
    target: { baseUrl: base, database, apiKey },
    account: { baseUrl: base, apiKey },
    embedProvider: DEFAULT_HOSTED_EMBED_PROVIDER,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    coldStartSecs: DEFAULT_COLD_START_SECS,
  });
  return null;
}

/** The platform target, or null when none is configured. The key travels only
 * inside the returned object; callers log `hostedLabel(target)`, never the
 * target. */
export function hostedTarget(): HostedTarget | null {
  return hosted?.target ?? null;
}

/** The account the platform target came from, or null. */
export function hostedAccount(): AccountSettings | null {
  return hosted?.account ?? null;
}

/** Who fills the platform table's embedding column. */
export function embedProvider(): EmbedProvider {
  return hosted?.embedProvider ?? DEFAULT_HOSTED_EMBED_PROVIDER;
}

/** The loggable name of a platform database: `https://host/<database>`, no key. */
export function hostedLabel(target: { baseUrl: string; database: string }): string {
  return `${target.baseUrl.replace(/\/+$/, "")}/${target.database}`;
}

/** The platform client's tuning, in the shape its options take. */
export function hostedClientOptions(): { timeoutMs: number; coldStartSecs: number } {
  return {
    timeoutMs: hosted?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    coldStartSecs: hosted?.coldStartSecs ?? DEFAULT_COLD_START_SECS,
  };
}

/** The analyzer asked for the platform table's `content` index, or undefined. */
export function hostedAnalyzer(): Analyzer | undefined {
  return hosted?.analyzer;
}

/** Whether this process leaves the platform table as it is and writes only
 * its local index (INFINO_MCP_CODE_CLOUD_READ_ONLY): for a checkout that
 * reads an index another process keeps current. */
export function platformReadOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  return ON_VALUES.includes((env.INFINO_MCP_CODE_CLOUD_READ_ONLY ?? "").trim().toLowerCase());
}

/** Whether a first query on an unindexed repository builds the index
 * (INFINO_MCP_CODE_AUTO_INDEX, default on). */
export function autoIndexEnabled(): boolean {
  return !OFF_VALUES.includes((process.env.INFINO_MCP_CODE_AUTO_INDEX ?? "").toLowerCase());
}

/** The repository the code tools answer over, or undefined when they are not
 * offered: INFINO_MCP_CODE_ROOT names it. INFINO_MCP_CODE_TOOLS is the switch
 * for a host that always passes a root, such as a plugin handing over the
 * project folder: set to anything but an on value it turns the tools off, so
 * a setting the host could not fill in reads as off. Unset, the root alone
 * decides. */
export function codeRootFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = env.INFINO_MCP_CODE_ROOT?.trim();
  if (!root || root.startsWith("${")) return undefined;
  const tools = env.INFINO_MCP_CODE_TOOLS?.trim().toLowerCase();
  if (tools !== undefined && !ON_VALUES.includes(tools)) return undefined;
  return resolve(root);
}

/** Whether the walk honours `.gitignore`: not when INFINO_MCP_CODE_NO_IGNORE
 * is set (to anything). The command and the server both read it here, so a
 * tree indexed with its ignored files is not diffed away by the server's
 * next sync. */
export function respectGitignoreFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return !env.INFINO_MCP_CODE_NO_IGNORE;
}

/** Patterns that re-admit gitignored paths (INFINO_MCP_CODE_INCLUDE, a
 * comma-separated list), read by the command and the server alike. */
export function includeFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.INFINO_MCP_CODE_INCLUDE ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
}

/** Whether a query also brings the index up to date with the files, in the
 * background (INFINO_MCP_CODE_AUTO_SYNC, default on). */
export function autoSyncEnabled(): boolean {
  return !OFF_VALUES.includes((process.env.INFINO_MCP_CODE_AUTO_SYNC ?? "").toLowerCase());
}

/** The least time between two background syncs of one repository, in
 * milliseconds (INFINO_MCP_CODE_SYNC_INTERVAL_SECS, default 30). */
export function syncIntervalMs(): number {
  const secs = Number(process.env.INFINO_MCP_CODE_SYNC_INTERVAL_SECS ?? 30);
  return (Number.isFinite(secs) && secs >= 0 ? secs : 30) * 1000;
}

// --- the index -------------------------------------------------------------------------

/** The one table of a code index. Stable across index stages: the keyword
 * build and the build with vectors use the same name, so SQL written against
 * `chunks` keeps working as vectors arrive. */
export const TABLE = "chunks";

/** Manifest file inside the index dir: the record of what the local index
 * holds (the engine ignores foreign files in its catalog root). */
export const MANIFEST_NAME = "codecontext.json";

/** The platform table's manifest, beside the local one: what the chunks table
 * on the configured database holds, as loaded from this machine. Two files
 * because the two tables share nothing but the directory. */
export const PLATFORM_MANIFEST_NAME = "platform.json";

/** Resolve the repository root a command operates on. */
export function resolveRoot(path?: string): string {
  return resolve(path ?? process.env.INFINO_MCP_CODE_ROOT ?? process.cwd());
}

/** Index directory for a repository root (override with INFINO_MCP_CODE_INDEX_DIR). */
export function indexDir(root: string): string {
  return process.env.INFINO_MCP_CODE_INDEX_DIR ?? join(root, INDEX_DIR_NAME);
}

export interface IndexCaps {
  /** Max indexable files per repository. */
  maxFiles: number;
  /** Max size of a single file, in bytes. */
  maxFileBytes: number;
}

const DEFAULT_MAX_FILES = 500_000;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;

/** A positive finite number setting, else `fallback`: an empty, misspelled,
 * zero or negative value must not turn a cap into "index nothing". */
function positiveNumber(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** The file cap is not a memory bound: chunks and vectors spool to disk, so
 * no stage holds the tree at once. It is a stop on the wrong target: an
 * `index` aimed at a home directory would otherwise read everything it can
 * reach, for hours, and only say so afterwards. A tree that reaches the cap
 * says so on every build and every sync, with the number to raise. */
export const DEFAULT_CAPS: IndexCaps = {
  maxFiles: positiveNumber(process.env.INFINO_MCP_CODE_MAX_FILES, DEFAULT_MAX_FILES),
  maxFileBytes: positiveNumber(process.env.INFINO_MCP_CODE_MAX_FILE_BYTES, DEFAULT_MAX_FILE_BYTES),
};

/** Rows per engine append. Each append is one atomic commit, so the table
 * becomes searchable as soon as the first batch lands. */
export const APPEND_BATCH = 512;

/** The fewest chunks a write to a platform-embedded table sends by one load
 * job and not by appends (INFINO_MCP_CODE_LOAD_JOB_MIN_CHUNKS). An append
 * answers at once but embeds a batch at a time; a load job takes longer to
 * start, then embeds across the platform's hosts. They cross at about 700
 * chunks. */
export const DEFAULT_LOAD_JOB_MIN_CHUNKS = 700;

export function loadJobMinChunks(): number {
  const n = Number(process.env.INFINO_MCP_CODE_LOAD_JOB_MIN_CHUNKS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LOAD_JOB_MIN_CHUNKS;
}

/** Default number of search hits (INFINO_MCP_CODE_SEARCH_K). */
export const DEFAULT_SEARCH_K = Number(process.env.INFINO_MCP_CODE_SEARCH_K ?? 10);

/** The most matching lines one `find` result carries: a page, not a cap on
 * the find. */
export const MAX_FIND_LIMIT = 500;

/** Matching lines a `find` returns when the call names no limit
 * (INFINO_MCP_CODE_FIND_LIMIT). The tool schema takes this as its default and
 * requires a positive integer up to MAX_FIND_LIMIT, so an empty, non-numeric
 * or out-of-range value falls back rather than failing every call. */
export const DEFAULT_FIND_LIMIT = findLimitFromEnv();

function findLimitFromEnv(): number {
  const n = Number(process.env.INFINO_MCP_CODE_FIND_LIMIT);
  return Number.isInteger(n) && n > 0 && n <= MAX_FIND_LIMIT ? n : MAX_FIND_LIMIT;
}

/** Chunks embedded per model call. */
export const EMBED_BATCH = 32;

/** Character cap on the text handed to the embedding model per chunk. The
 * model truncates to its token window anyway, so anything past a few thousand
 * characters never influences the vector, but it does size the tokenizer's
 * buffers. Capping here bounds their growth on pathological inputs (minified
 * bundles, single-line data files) without changing retrieval. */
export const EMBED_MAX_CHARS = Number(process.env.INFINO_MCP_CODE_EMBED_MAX_CHARS || 8000);
