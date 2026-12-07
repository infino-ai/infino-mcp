// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The code tools: infino_code_find, infino_code_read and infino_code_sql over
// the index of a repository on this machine (src/code/). Offered when
// INFINO_MCP_CODE_ROOT names the repository. The index is built on the first
// call that finds none and brought up to date in the background on later
// ones, under the same lock `infino-mcp index` takes, so a server and a
// command line beside it never write one index at once.

import { existsSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { connect } from "@infino-ai/infino";
import { analyzerOf, builtByEarlierVersion } from "../code/analyzer.js";
import {
  autoIndexEnabled,
  autoSyncEnabled,
  DEFAULT_CAPS,
  DEFAULT_FIND_LIMIT,
  DEFAULT_SEARCH_K,
  embedProvider,
  includeFromEnv,
  MAX_FIND_LIMIT,
  platformReadOnly,
  respectGitignoreFromEnv,
  syncIntervalMs,
  TABLE,
} from "../code/config.js";
import {
  localDb,
  newHostedMemo,
  platformLabel,
  platformTableReady,
  type IndexHandle,
} from "../code/context.js";
import { ensureIndexed, type EnsureResult } from "../code/ensure.js";
import { renderFind } from "../code/find-text.js";
import type { HostedDb } from "../code/hosted.js";
import { otherHolder, tryLockIndex, type IndexLock, type LockAttempt } from "../code/index-lock.js";
import {
  indexRepoStaged,
  syncRepo,
  type IndexOptions,
  type IndexStats,
  type StagedIndexRun,
} from "../code/indexer.js";
import { readManifest, readPlatformManifest } from "../code/manifest.js";
import { RepoRegistry, type RepoCtx } from "../code/repos.js";
import {
  AUTO_CHUNK_CONTEXT,
  embedsAQuery,
  find,
  guardSql,
  MAX_FIND_CONTEXT,
  MAX_FIND_PAGES,
  normalizeQueryPlaceholders,
  numberRowLines,
  partialIndex,
  READ_LINES_CAP,
  READ_PATHS_MAX,
  readFiles,
  readNextCalls,
  readRanges,
  runSql,
  runSqlRows,
  searchHosted,
  withoutComments,
} from "../code/searcher.js";
import { budgetSqlRows, rankRows, sqlBudgetHint } from "../platform/facts.js";
import { topKAggregateRefusal } from "../platform/topk-aggregate.js";
import { BATCH_MAX, fail, queriesArg, toText } from "./context.js";
import { lineOrLines } from "./platform.js";

const FIND = "infino_code_find";
const READ = "infino_code_read";
const SQL = "infino_code_sql";
const SEARCH = "infino_code_search";

// The index is on this machine and a call changes no file of the repository:
// what it may write is the index itself, which the tools keep current.
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** The bytes a read's numbered lines may take as sent, before each path's
 * share: under the size past which a client writes a result to a file the
 * model never sees. */
const READ_BUDGET_BYTES = 45_000;

/** What one file of a read carries besides its lines and its path, as sent. */
const READ_FILE_FIELDS_BYTES = 320;

/** The bytes the numbered lines of a read of `paths` may take: the budget
 * less each path's share (its fields, and the path twice, in its file and in
 * `next`), so a read naming sixteen long paths stays as small as one naming two. */
export function readBudget(paths: readonly string[]): number {
  return paths.reduce(
    (left, path) => left - READ_FILE_FIELDS_BYTES - 2 * Buffer.byteLength(JSON.stringify(path)),
    READ_BUDGET_BYTES,
  );
}

const FIND_BY_BARE_NAME =
  "Find a definition by its bare name with defines - `refresh(` lists every refresh declared - never by " +
  "a signature you have composed: the tool matches characters, so a guessed line matches nothing.";

const PER_PROJECT_COUNT =
  `SELECT split_part(path,'/',1) AS project, count(*) AS lines FROM token_match('${TABLE}','content','<the ` +
  "term>','and') GROUP BY 1 ORDER BY 2 DESC (GROUP BY path for the count per file).";

/** The form a find carries its matches in, from what the caller set. Given
 * neither chunks nor context, each match comes in its block trimmed to
 * AUTO_CHUNK_CONTEXT lines around it: a question about what each match does is
 * answered by those lines, where the bare lines cost a read per match. Either
 * option set is the caller's choice and stands. `aroundByDefault` is set when
 * the default applied, so the result can say so. */
export function findForm(
  chunks: boolean | undefined,
  context: number | undefined,
): { chunks?: boolean; context?: number; aroundByDefault?: number } {
  if (chunks === undefined && context === undefined) {
    return { chunks: true, context: AUTO_CHUNK_CONTEXT, aroundByDefault: AUTO_CHUNK_CONTEXT };
  }
  return { chunks, context };
}

/** What a find's result says to do next, or null when it needs nothing:
 * where the following pages start, how to reach the text of matches the
 * budget listed by place only, and, on an empty find, that a phrase or a
 * signature may never sit on one line. A bare identifier that is simply
 * absent gets no hint: zero is the answer. */
export function findHint(
  query: string,
  total: number,
  defines: boolean,
  withText = total,
  listed = total,
  blocks = false,
  pages?: number[],
  skip = 0,
): string | null {
  if (pages && pages.length > 0) {
    const tail = pages.length >= MAX_FIND_PAGES ? " The last of them names where the next pages start." : "";
    return (
      `This result carried ${withText} of the ${total} matching lines${blocks ? " with their blocks" : " with their text"}. ` +
      `For the rest, call ${FIND} again with the same query and options and skip set to each of ${pages.join(", ")} - all ` +
      "of them in the same reply, one call each; together they carry every remaining match, so no call per file " +
      `is needed.${tail} A saved result is not for the shell to read.`
    );
  }
  // A page from `skip` answers for the matches from there on.
  const from = Math.min(Math.max(0, skip), total);
  if (total - from > withText) {
    const beyond =
      total - from > listed
        ? ` ${total - from - listed} more are in the total and the per-file counts but not listed.`
        : "";
    if (blocks) {
      return (
        `${withText} of ${total} matching lines came with their block; the rest are listed by path and line after ` +
        `them.${beyond} For their blocks, call ${FIND} again with chunks and skip. A saved result is not for the shell to read.`
      );
    }
    return (
      `${withText} of ${total} lines carry their text; the rest are listed by path and line after them.${beyond} ` +
      `For a line's text, ${SQL}: SELECT start_line, content FROM ${TABLE} WHERE path = '...' AND start_line <= ` +
      "<line> AND end_line >= <line>. To see less, narrow the terms or add under; to count per file or per " +
      `project, ${SQL}: ${PER_PROJECT_COUNT} A saved result is not for the shell to read.`
    );
  }
  if (total > 0) return null;
  if (query.trim().split(/\s+/).length > 1) {
    const name = /[A-Za-z_][A-Za-z0-9_]*\s*\(/.exec(query)?.[0].replace(/\s+/g, "") ?? null;
    return (
      "No line holds this exact text. " +
      (name
        ? `For the declaration, find the bare name with defines: query "${name}", defines: true. `
        : "For a definition, find the bare name with defines. ") +
      `For words that may not sit on one line, rank with ${SQL}: SELECT path, start_line, content FROM ` +
      `bm25_search('${TABLE}','content','<the words>', 10).`
    );
  }
  if (defines) {
    return `Nothing declares "${query}". Check the name: find it without defines to see where it is used.`;
  }
  return null;
}

const PATH_ARG =
  "Absolute path to the root of another repository on this machine. Defaults to the repository the server " +
  "was started for; set it when a session spans more than one. This is a different index";

const FIND_DESCRIPTION =
  "Every line in the repository containing an exact string, like grep -n: complete and " +
  "unranked, written as grep writes it (path:line:text, one line per match, the enclosing " +
  "definition in brackets when known), with the repo-wide total and the per-file counts after " +
  "the matches (the grep -c answer). " +
  "Literal text within one line, case-sensitive unless ignoreCase. Use it where you would " +
  "grep: every use or definition of an identifier, an error message, a config key. Set defines " +
  "to get only where a name is defined rather than everywhere it appears. " +
  `${FIND_BY_BARE_NAME} ` +
  `Each match comes in the block of code it sits in, with the ${AUTO_CHUNK_CONTEXT} lines around it - the ` +
  "comment above it, the lines below - numbered as a file read is and merged where they meet, so what each " +
  "match does or relies on is in the result and no file need be opened. chunks: true carries whole blocks; " +
  "chunks: false the matching line alone, as grep -n does, and with context the lines before and after it " +
  "(grep -B/-A). When a result names further pages, ask for every one of them in the same reply with skip. " +
  `Never follow a find with a read per match. ` +
  "A wide result lists every matching place: the first lines with their text, the rest by path and " +
  `line after them; a line's text is one ${SQL} statement away, and the per-file counts count them all. ` +
  `A count per project or per file - which projects use X, how many times each - is one ${SQL} statement, ` +
  `never a shell pipeline: ${PER_PROJECT_COUNT} ` +
  `Not for a file you already know: read it, with every other file you need, in one ${READ} call. ` +
  `For the code about a topic, ranked, use ${SQL} with bm25_search. Several finds at once: pass queries.`;

const READ_DESCRIPTION =
  "The numbered lines of the files named - several files in one call, from the index, each line " +
  `under its number in the file. Use it after ${FIND} or ${SQL} have named the files you want, for every ` +
  "file at once, in place of one Read per file. " +
  "from and to cut every file to a line range; lists in both name several ranges in one call, paired in order " +
  "(from [559, 1938], to [610, 1975] reads 559-610 and 1938-1975), for the windows around several places in a " +
  `file - never one read per range. A file over ${READ_LINES_CAP} lines, or past the result's budget, comes ` +
  "back a page at a time, with more saying where its next page starts, and the result's next lists the " +
  "calls that fetch the rest of every file cut short - make them, all in one reply. A path the index " +
  "does not hold comes back as a miss beside the others.";

const SQL_DESCRIPTION =
  "Read-only SQL, one SELECT or WITH, over " +
  `${TABLE}(path, start_line, end_line, lang, symbol, content) - one row per block of a file, lang the ` +
  "file extension, e.g. 'rs' - for counts, rankings, and GROUP BY across the whole repository. " +
  "The search functions are table-valued: a ranked search is a relation, so WHERE, GROUP BY, " +
  "ORDER BY and joins compose with it in one pass, and one statement replaces the several round " +
  "trips of searching, then filtering, then counting. Rank through a search relation rather " +
  "than scanning the whole table with ILIKE, LIKE or regexp_like: a scan has no relevance ranking and reads " +
  "every row. " +
  `bm25_search('${TABLE}','content','terms', k) is the top k rows for the terms, best first: SELECT path, ` +
  `start_line, content FROM bm25_search('${TABLE}','content','merge small files', 20) WHERE lang = 'rs'. ` +
  `token_match('${TABLE}','content','the terms','and') is every row holding every WORD given, unranked and ` +
  `complete - a count a reader can check: SELECT count(*) FROM token_match('${TABLE}','content','<the words>','and'). ` +
  "Its unit is the word: in_bulk is the two words in and bulk. An identifier, an error text, an exact phrase " +
  `is ${FIND}'s, never token_match's. ` +
  "A total over a search relation is over its top k rows - the lines that ranked for the topic - and never a " +
  "file's length or the repository's count. A question with no topic in it - a file's length, the largest " +
  `files, a count over everything - comes from ${TABLE} with no search function: SELECT path, MAX(end_line) ` +
  `AS lines FROM ${TABLE} WHERE lang IN ('rs','ts','py') GROUP BY path ORDER BY lines DESC. Name the languages ` +
  "you mean on any question about code: an unfiltered ranking is topped by generated data, fixtures and " +
  "vendored files. " +
  `The lines of a file are one statement away: SELECT start_line, content FROM ${TABLE} WHERE path = 'src/x.rs' ` +
  `ORDER BY start_line; whole files go through ${READ}, several in one call. Rows overlap by a few lines, so a ` +
  "per-line count runs a little high. Several statements at once: pass queries.";

/** What the SQL tool says of ranking by meaning: refused on the index of this
 * machine alone, and the way to rank where the index is also on Infino Cloud. */
const SQL_KEYWORD_ONLY =
  " This index ranks by keyword alone: hybrid_search and vector_search, and the {{name}} placeholders they " +
  "take, are refused.";

const SQL_WITH_CLOUD =
  ` For the code about a concept, rank with hybrid_search('${TABLE}','content','terms','embedding', {{q}}, k), ` +
  "which fuses exact terms with meaning and so reaches the code whether or not the question's words are the " +
  "code's: SELECT path, SUM(end_line - start_line + 1) AS ranked_lines FROM " +
  `hybrid_search('${TABLE}','content','merge small files','embedding', {{q}}, 300) WHERE lang = 'rs' GROUP BY ` +
  'path ORDER BY ranked_lines DESC LIMIT 15, with embed {"q":"how small files are merged into larger ones"}. ' +
  `vector_search('${TABLE}','embedding', {{q}}, k) is meaning alone. The {{name}} placeholders are filled from ` +
  "the embed map by the service. A statement with one runs on the copy of the index in Infino Cloud, for the " +
  "repository the server was started for; any other runs on this machine.";

const SEARCH_DESCRIPTION =
  "Ranked code search fusing exact keyword matching with meaning, so it works whether or not you know the " +
  "words. Use it for 'how does X work', 'where is Y handled', code by meaning, context before a change, " +
  "similar implementations. Each hit carries path, line range and the block's content, each line under its " +
  "number in the file: answer from the hits, and cite from those numbers, not the hit's whole range. Set " +
  "lines to get each hit as only the lines carrying your query's words, with two lines of context, for logs " +
  `and other long records. For every occurrence of an exact string use ${FIND}; for counts and rankings ` +
  `${SQL}; for the whole files the hits name ${READ}. Several searches at once: pass queries. It runs on the ` +
  "copy of the index in Infino Cloud, for the repository the server was started for.";

/** The paragraph of the server's instructions that routes code questions;
 * `cloud` when the index is also on Infino Cloud and the search tool is offered. */
export const codeInstructions = (cloud: boolean): string =>
  "The code of the repository this server was started for is indexed on this machine: every file's lines are " +
  "in the index, so begin a code question with these tools, not with ls, cat, Grep or Read.\n" +
  `- ${FIND} - every line containing an exact string, where you would grep.\n` +
  (cloud ? `- ${SEARCH} - how does X work, where is Y handled, code by meaning.\n` : "") +
  `- ${SQL} - counts, rankings and aggregates across the repository` +
  (cloud ? ".\n" : ", and the code about a topic through bm25_search.\n") +
  `- ${READ} - the numbered lines of the files the index named, several paths in one call.\n` +
  "Independent calls go in one reply: several finds or statements as one call with queries, and every file " +
  "in one read. Cite a place as path:line from the numbers a result shows. A 'partial' marker means files " +
  "over the index cap were left out, so a missing match is not proof of absence.";

type Ok = { content: Array<{ type: "text"; text: string }> };
type ToolResult = Ok | ReturnType<typeof fail>;

/** The code tools, over the repository at `defaultRoot` and any other a call
 * names with `path`. */
export function registerCodeTools(server: McpServer, defaultRoot: string, cloud?: HostedDb): void {
  const registry = new RepoRegistry(defaultRoot, { connect: (dir) => connect(dir) });
  const autoIndex = autoIndexEnabled();
  const autoSync = autoSyncEnabled();
  const syncEvery = syncIntervalMs();

  // A result's value and, where it is written as text and not JSON, its
  // text: kept beside the result so several queries in one call are put
  // together from them without parsing what was just written.
  const values = new WeakMap<object, unknown>();
  const texts = new WeakMap<object, string>();
  const ok = (value: unknown, text?: string): Ok => {
    const result: Ok = { content: [{ type: "text", text: text ?? toText(value) }] };
    values.set(result, value);
    if (text !== undefined) texts.set(result, text);
    return result;
  };

  /** One call, several queries: each runs through `single` at the same time
   * and the results come back in the same order, each under its query, a
   * failed one as its message beside the others. `single` is told how many
   * queries the call carries (`share`), to divide a size budget. */
  const batched = async <A extends { query?: string; queries?: string[] }>(
    tool: string,
    args: A,
    single: (args: A & { query: string; share?: number }) => Promise<ToolResult>,
  ): Promise<ToolResult> => {
    const { queries, query } = args;
    if (queries && queries.length > 0) {
      const t0 = performance.now();
      const results = await Promise.all(
        queries.map((q) => single({ ...args, query: q, share: queries.length })),
      );
      const errorOf = (r: ToolResult) => r.content[0]?.text ?? "failed";
      const each = results.map((r, i) =>
        "isError" in r
          ? { query: queries[i], error: errorOf(r) }
          : { query: queries[i], ...(values.get(r) as object) },
      );
      const tookMs = Math.round((performance.now() - t0) * 1000) / 1000;
      const written = results.every((r) => "isError" in r || texts.has(r));
      const text = written
        ? results
            .map(
              (r, i) =>
                `== ${tool} "${queries[i]}"\n${"isError" in r ? `error: ${errorOf(r)}` : texts.get(r)}`,
            )
            .join("\n\n") + `\n\ntook ${tookMs} ms`
        : undefined;
      return ok({ results: each, took_ms: tookMs }, text);
    }
    if (typeof query !== "string" || query.length === 0) {
      return fail(`${tool}: give query, or queries for several at once`);
    }
    return single({ ...args, query });
  };

  /** The repository's index, or null when there is none this version reads. */
  const getHandle = (ctx: RepoCtx): IndexHandle | null => {
    if (!existsSync(ctx.dir)) return null;
    const manifest = readManifest(ctx.dir);
    if (!manifest || builtByEarlierVersion(manifest)) return null;
    return { root: ctx.root, dir: ctx.dir, target: ctx.dir, db: ctx.db, manifest };
  };

  /** Run a build or sync of a repository alone; null when one is running,
   * here or in another process (`infino-mcp index` holds the same lock file). */
  const exclusive = <T>(ctx: RepoCtx, fn: (lock: IndexLock) => Promise<T>): Promise<T> | null => {
    if (ctx.mutation) return null;
    let attempt: LockAttempt;
    try {
      attempt = tryLockIndex(ctx.dir);
    } catch (err) {
      return Promise.reject(err as Error); // an index directory that cannot be written: the caller reports it
    }
    if (!("lock" in attempt)) return null;
    const { lock } = attempt;
    const p = fn(lock).finally(() => {
      ctx.mutation = null;
      lock.release();
    });
    ctx.mutation = p.catch(() => undefined);
    return p;
  };

  /** The Infino Cloud database a repository's index is also written to: the
   * configured one for the repository the server was started for, none for
   * one a call names with `path`, since the database holds one chunks table. */
  const cloudOf = (ctx: RepoCtx): HostedDb | undefined => (ctx.root === defaultRoot ? cloud : undefined);
  const cloudMemo = newHostedMemo();

  /** What a build or sync of a repository writes: the local index always,
   * and the Cloud table with it unless this checkout leaves that to another. */
  const targets = (ctx: RepoCtx): IndexOptions => {
    const hosted = platformReadOnly() ? undefined : cloudOf(ctx);
    return {
      root: ctx.root,
      db: localDb(ctx),
      indexDirPath: ctx.dir,
      caps: DEFAULT_CAPS,
      embedder: null,
      // The same walk `infino-mcp index` takes, or a sync here reads the files
      // that command admitted as deleted.
      respectGitignore: respectGitignoreFromEnv(),
      include: includeFromEnv(),
      ...(hosted ? { hosted, embedProvider: embedProvider(), registerDatabase: true } : {}),
    };
  };

  /** Hold the lock until the rest of a build is done (the Cloud table's
   * load, when there is one), on `ctx.completion`, so no sync starts under
   * it. Nothing on this chain may reject: an unhandled rejection would stop
   * the server. A failed load is logged, and the next sync asks for the
   * build that retries it. */
  const finishInBackground = (ctx: RepoCtx, run: StagedIndexRun, lock: IndexLock) => {
    lock.retain();
    const held: Promise<unknown> = run.completion
      .then((stats) => {
        if (stats.hostedError) {
          console.error(
            `loading the code index of ${ctx.root} into Infino Cloud failed: ${stats.hostedError}`,
          );
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (ctx.completion === held) ctx.completion = null;
        lock.release();
      });
    ctx.completion = held;
  };

  /** Build the index; resolves when keyword search is live. */
  const buildIndex = (ctx: RepoCtx): Promise<IndexStats> | null =>
    exclusive(ctx, async (lock) => {
      const run = await indexRepoStaged(targets(ctx));
      finishInBackground(ctx, run, lock);
      return run.text;
    });

  /** Bring the index up to date with the files, in the background, at most
   * once per interval: the call that triggers it answers from the index as
   * it is, and the next one sees the change. */
  const maybeAutoSync = (ctx: RepoCtx) => {
    if (!autoSync || ctx.completion || performance.now() - ctx.lastSyncCheck < syncEvery) return;
    ctx.lastSyncCheck = performance.now();
    setImmediate(() => {
      const p = exclusive(ctx, async (lock) => {
        const outcome = await syncRepo(targets(ctx));
        if (outcome.action === "rebuild-required")
          finishInBackground(ctx, await indexRepoStaged(targets(ctx)), lock);
      });
      p?.catch((err: unknown) =>
        console.error(`code index sync failed for ${ctx.root}: ${(err as Error).message}`),
      );
    });
  };

  // The builds that replaced an index an earlier version built, so the call
  // that made one says so rather than that no index existed.
  const replaced = new WeakSet<IndexStats>();

  const builtNote = (stats: IndexStats) => ({
    files: stats.files,
    chunks: stats.chunks,
    note: replaced.has(stats)
      ? "rebuilt an index an earlier version built, which this version cannot read, on this call"
      : "no index existed - built one on this call",
  });

  const noIndex = (ctx: RepoCtx) => {
    const other = otherHolder(ctx.dir);
    return other
      ? fail(
          `no index for ${ctx.root} yet - another process (pid ${other.pid}) is indexing it now; retry when it finishes.`,
        )
      : fail(`no index for ${ctx.root} yet - run \`infino-mcp index ${ctx.root}\` once.`);
  };

  /** The repository a call names, or the failure to hand back: a path that is
   * not a directory. */
  const ctxFor = (path: string | undefined): { ctx: RepoCtx } | { failed: ToolResult } => {
    try {
      return { ctx: registry.get(path) };
    } catch (err) {
      return { failed: fail((err as Error).message) };
    }
  };

  /** The index a call runs over, built on this call when there is none, with
   * a background sync started when it was already there. */
  const indexFor = async (
    path: string | undefined,
  ): Promise<
    { ctx: RepoCtx; handle: IndexHandle; built?: ReturnType<typeof builtNote> } | { failed: ToolResult }
  > => {
    const resolved = ctxFor(path);
    if ("failed" in resolved) return resolved;
    const { ctx } = resolved;
    const before = existsSync(ctx.dir) ? readManifest(ctx.dir) : null;
    let ensured: EnsureResult;
    try {
      ensured = await ensureIndexed(ctx, { autoIndexEnabled: autoIndex, getHandle, build: buildIndex });
    } catch (err) {
      return { failed: fail(`indexing failed: ${(err as Error).message}`) };
    }
    if ("needsIndex" in ensured) return { failed: noIndex(ctx) };
    const { handle, autoIndexed } = ensured;
    if (!autoIndexed) {
      maybeAutoSync(ctx); // a fresh build is already current
      return { ctx, handle };
    }
    if (before && builtByEarlierVersion(before)) replaced.add(autoIndexed);
    return { ctx, handle, built: builtNote(autoIndexed) };
  };

  /** Why a call that runs on the Cloud copy cannot: the repository is not the
   * one the server was started for, or no Cloud database is configured. */
  const cloudUnavailable = (tool: string, ctx: RepoCtx): ToolResult =>
    fail(
      cloud
        ? `${tool}: only the repository the server was started for is also on Infino Cloud; over ${ctx.root}, ` +
            `rank by keyword with ${SQL} and bm25_search`
        : `${tool}: this statement embeds a query (hybrid_search or vector_search), and the code index on ` +
            "this machine has no vectors. Rank by keyword with bm25_search, or count with token_match. " +
            "Setting INFINO_MCP_CODE_DATABASE also writes the index to Infino Cloud, which ranks by meaning.",
    );

  /** The same refusal before a call builds anything: null when the Cloud copy
   * serves the repository the call names. */
  const cloudRefusalBeforeBuild = (tool: string, path: string | undefined): ToolResult | null => {
    const resolved = ctxFor(path);
    if ("failed" in resolved) return resolved.failed;
    return cloudOf(resolved.ctx) ? null : cloudUnavailable(tool, resolved.ctx);
  };

  /** The Cloud copy of a repository's index, for a call that runs there, or
   * why there is none to ask: the repository is not the one the server was
   * started for, or its table is not loaded yet. */
  const cloudFor = async (tool: string, ctx: RepoCtx): Promise<{ db: HostedDb } | { failed: ToolResult }> => {
    const db = cloudOf(ctx);
    if (!db) return { failed: cloudUnavailable(tool, ctx) };
    try {
      if (await platformTableReady(db, cloudMemo)) return { db };
    } catch (err) {
      return { failed: fail(`${tool} failed: ${(err as Error).message}`) };
    }
    const label = platformLabel(db);
    return {
      failed: fail(
        ctx.mutation || ctx.completion
          ? `${tool}: the ${TABLE} table at ${label} is being loaded by the index build in progress - retry when it finishes`
          : platformReadOnly()
            ? `${tool}: no ${TABLE} table at ${label} yet, and this server leaves it to whatever keeps that ` +
              "database current (INFINO_MCP_CODE_CLOUD_READ_ONLY); check that INFINO_MCP_CODE_DATABASE names it"
            : `${tool}: no ${TABLE} table at ${label} yet - the background sync loads it; retry shortly, or run ` +
              `\`infino-mcp index ${ctx.root}\``,
      ),
    };
  };

  const took = (t0: number) => Math.round((performance.now() - t0) * 1000) / 1000;

  server.registerTool(
    FIND,
    {
      title: "Find exact text in the code (every occurrence, like grep -n)",
      annotations: READ_ONLY,
      description: FIND_DESCRIPTION,
      inputSchema: {
        query: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The exact text to find, as it appears in the code - an identifier, a string, a key. Never a " +
              "signature or a line you have not read: one character off and nothing matches.",
          ),
        queries: queriesArg(
          "Several exact strings in one call, found at the same time; the results come back in the " +
            "same order, each under its query. Use it in place of one call per string.",
        ),
        ignoreCase: z
          .boolean()
          .optional()
          .describe("Match regardless of letter case. Default false: case-sensitive, like grep."),
        defines: z
          .boolean()
          .optional()
          .describe(
            "Keep only lines inside a definition of the query - where the name is declared, not every " +
              "place it is used. The result reports definedFrom, how many matching lines there were before the filter.",
          ),
        under: z
          .string()
          .optional()
          .describe(
            "Repo-relative path prefix to scope to - one subtree of a monorepo, one directory. The total and " +
              "the per-file counts then describe that subtree, and the result echoes `under`. Reach for it when " +
              "a common name would return thousands of lines across everything.",
          ),
        limit: z
          .number()
          .int()
          .positive()
          .max(MAX_FIND_LIMIT)
          .default(DEFAULT_FIND_LIMIT)
          .describe(
            "Matching lines one result carries at most: a page, not a cap on the find. With more than this, the " +
              "result names the skip of each following page; the result reports the total either way.",
          ),
        context: z
          .number()
          .int()
          .min(0)
          .max(MAX_FIND_CONTEXT)
          .optional()
          .describe(
            `Lines around each match to carry. Unset, each match comes in its block with ${AUTO_CHUNK_CONTEXT} lines ` +
              "around it. With chunks true, each block keeps this many lines around its matches; given alone or " +
              "with chunks false, the matching line comes with this many lines before and after it, as grep -B/-A shows.",
          ),
        chunks: z
          .boolean()
          .optional()
          .describe(
            `Unset, each match comes in the block of code it sits in, trimmed to ${AUTO_CHUNK_CONTEXT} lines around ` +
              "it, its lines numbered. true: the whole block. false: the matching line alone, as grep -n writes " +
              "it - for a list of places or a count. A block holding several matches comes once.",
          ),
        skip: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Matching lines to pass over before this result starts: the next page of a find its budget cut. A " +
              "result that could not carry every match names the skip of each following page; ask for all of " +
              "them in one reply, one call each.",
          ),
        path: z.string().optional().describe(`${PATH_ARG}; \`under\` narrows within one.`),
      },
    },
    (args) =>
      batched(
        FIND,
        args,
        async ({ query, ignoreCase, defines, under, limit, context, chunks, skip, path, share }) => {
          const index = await indexFor(path);
          if ("failed" in index) return index.failed;
          try {
            const t0 = performance.now();
            const form = findForm(chunks, context);
            const result = await find(index.handle, query, {
              ignoreCase,
              defines,
              under,
              limit,
              context: form.context,
              chunks: form.chunks,
              skip,
              share,
            });
            const listed =
              result.matches.length + (result.more ?? []).reduce((n, m) => n + m.lines.length, 0);
            const hint =
              findHint(
                query,
                result.total,
                Boolean(defines),
                result.matches.length,
                listed,
                Boolean(result.blocks),
                result.pages,
                result.skip,
              ) ?? undefined;
            const tookMs = took(t0);
            return ok(
              {
                ...result,
                ...(hint ? { hint } : {}),
                ...(index.built ? { auto_indexed: index.built } : {}),
                took_ms: tookMs,
              },
              renderFind(result, {
                hint,
                autoIndexed: index.built?.note,
                tookMs,
                aroundByDefault: form.aroundByDefault,
              }),
            );
          } catch (err) {
            return fail(`${FIND} failed: ${(err as Error).message}`);
          }
        },
      ),
  );

  server.registerTool(
    READ,
    {
      title: "Read files of the code index (several at once)",
      annotations: READ_ONLY,
      description: READ_DESCRIPTION,
      inputSchema: {
        paths: z
          .array(z.string().min(1))
          .min(1)
          .max(READ_PATHS_MAX)
          .describe(
            `Repo-relative paths, as ${FIND} and ${SQL} cite them - every file you want, in one call.`,
          ),
        from: lineOrLines
          .optional()
          .describe(
            "First line to return, in every file named - or a list, one per range, paired with to. Default 1.",
          ),
        to: lineOrLines
          .optional()
          .describe(
            "Last line to return, in every file named - or a list, one per range, paired with from. Default the end.",
          ),
        path: z.string().optional().describe(`${PATH_ARG}.`),
      },
    },
    async ({ paths, from, to, path }) => {
      let ranges: ReturnType<typeof readRanges>;
      try {
        ranges = readRanges(from, to);
      } catch (err) {
        return fail(`${READ} failed: ${(err as Error).message}`);
      }
      const index = await indexFor(path);
      if ("failed" in index) return index.failed;
      try {
        const t0 = performance.now();
        const files = await readFiles(index.handle, paths, { ranges, budget: readBudget(paths) });
        const next = readNextCalls(files);
        return ok({
          files,
          ...(next.length > 0 ? { next } : {}),
          ...(index.built ? { auto_indexed: index.built } : {}),
          took_ms: took(t0),
        });
      } catch (err) {
        return fail(`${READ} failed: ${(err as Error).message}`);
      }
    },
  );

  server.registerTool(
    SQL,
    {
      title: "SQL over the code index (counts, rankings, aggregates)",
      annotations: READ_ONLY,
      description: SQL_DESCRIPTION + (cloud ? SQL_WITH_CLOUD : SQL_KEYWORD_ONLY),
      inputSchema: {
        query: z.string().optional().describe("A single read-only SELECT or WITH statement."),
        queries: z
          .array(z.string().min(1))
          .max(BATCH_MAX)
          .optional()
          .describe(
            "Several statements in one call, run at the same time; the results come back in the same order, " +
              "each under its statement. Use it in place of one call per statement.",
          ),
        ...(cloud
          ? {
              embed: z
                .record(z.string(), z.string())
                .optional()
                .describe(
                  'Map of placeholder name to query text, embedded by the service: {"q":"vector indexing"} fills {{q}}.',
                ),
            }
          : {}),
        path: z.string().optional().describe(`${PATH_ARG}.`),
      },
    },
    (args: { query?: string; queries?: string[]; path?: string; embed?: Record<string, string> }) =>
      batched(SQL, args, async ({ query: written, path, embed }) => {
        // Where the index is also on Infino Cloud, a placeholder may be
        // written in more than one form; the service takes one.
        const query = cloud ? normalizeQueryPlaceholders(written) : written;
        const code = withoutComments(query);
        try {
          guardSql(query);
        } catch (err) {
          return fail(`${SQL} failed: ${(err as Error).message}`);
        }
        const topK = topKAggregateRefusal(SQL, code);
        if (topK) return fail(topK);
        const embeds = embedsAQuery(query);
        // A statement that embeds a query runs on the Cloud copy, which serves
        // only the repository the server was started for: refuse any other
        // before building its index.
        if (embeds) {
          const refusal = cloudRefusalBeforeBuild(SQL, path);
          if (refusal) return refusal;
        }
        const index = await indexFor(path);
        if ("failed" in index) return index.failed;
        const partial = partialIndex(index.handle.manifest);
        const result = (rows: Array<Record<string, unknown>>, t0: number, onCloud: boolean) => {
          const ranked = rankRows(rows.map(numberRowLines), code);
          const held = budgetSqlRows(ranked, (row) => toText(row).length);
          const hint = sqlBudgetHint(ranked.length, held.budget);
          return ok({
            rows: held.rows,
            ...(hint ? { hint } : {}),
            ...(onCloud ? { index: "cloud" } : {}),
            ...(partial ? { partial } : {}),
            ...(index.built ? { auto_indexed: index.built } : {}),
            took_ms: took(t0),
          });
        };
        try {
          // A statement that embeds a query runs where the vectors are.
          if (embeds) {
            const there = await cloudFor(SQL, index.ctx);
            if ("failed" in there) return there.failed;
            const t0 = performance.now();
            return result((await runSqlRows(there.db, query, embed)).rows, t0, true);
          }
          const t0 = performance.now();
          return result(await runSql(index.handle, null, query), t0, false);
        } catch (err) {
          return fail(`${SQL} failed: ${(err as Error).message}`);
        }
      }),
  );

  // Ranking by meaning needs the vectors, which only the Cloud copy has.
  if (!cloud) return;
  server.registerTool(
    SEARCH,
    {
      title: "Search the code by keyword and meaning (ranked)",
      annotations: { ...READ_ONLY, openWorldHint: true },
      description: SEARCH_DESCRIPTION,
      inputSchema: {
        query: z.string().optional().describe("What you're looking for - terms, a phrase, or a description."),
        queries: queriesArg(
          "Several queries in one call, run at the same time; the results come back in the same order, each " +
            "under its query. Use it in place of one call per query.",
        ),
        k: z.number().int().positive().max(50).default(DEFAULT_SEARCH_K).describe("Maximum hits."),
        lines: z
          .boolean()
          .optional()
          .describe(
            "Return each hit as only the lines of its block that carry one of the query's words, with two lines " +
              "of context. A hit reporting matchedLines 0 ranked on meaning alone and comes back whole.",
          ),
        path: z.string().optional().describe(`${PATH_ARG}, which this tool does not reach.`),
      },
    },
    (args) =>
      batched(SEARCH, args, async ({ query, k, lines, path }) => {
        // The Cloud copy serves only the repository the server was started
        // for: refuse any other before building its index.
        const refusal = cloudRefusalBeforeBuild(SEARCH, path);
        if (refusal) return refusal;
        const index = await indexFor(path);
        if ("failed" in index) return index.failed;
        const there = await cloudFor(SEARCH, index.ctx);
        if ("failed" in there) return there.failed;
        try {
          const t0 = performance.now();
          const analyzer = analyzerOf(readPlatformManifest(index.ctx.dir) ?? { origin: "hosted" });
          const found = await searchHosted(there.db, query, k, { lines, analyzer });
          return ok({
            ...found,
            index: "cloud",
            ...(index.built ? { auto_indexed: index.built } : {}),
            took_ms: took(t0),
          });
        } catch (err) {
          return fail(`${SEARCH} failed: ${(err as Error).message}`);
        }
      }),
  );
}
