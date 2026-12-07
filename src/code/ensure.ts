// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The index a code tool runs over: the one there is, or the one its first
// call builds. Kept apart from the tools so the decision is tested without a
// server.

import type { RepoCtx } from "./repos.js";
import type { IndexHandle } from "./context.js";
import type { IndexStats } from "./indexer.js";

export interface EnsureDeps {
  /** Whether a call on an unindexed repository builds the index. */
  autoIndexEnabled: boolean;
  /** The repository's index, or null when there is none to read. */
  getHandle(ctx: RepoCtx): IndexHandle | null | Promise<IndexHandle | null>;
  /** Start a build; null when one is already running, here or in another process. */
  build(ctx: RepoCtx): Promise<IndexStats> | null;
}

export type EnsureResult = { handle: IndexHandle; autoIndexed?: IndexStats } | { needsIndex: true };

/** The repository's index, built on this call when there is none and
 * auto-index is on. A build this call started is awaited and its failure
 * propagates; one already running in this process is awaited instead, and the
 * index it leaves is the one returned. With a build running in another
 * process there is nothing to await: the caller says to retry. */
export async function ensureIndexed(ctx: RepoCtx, deps: EnsureDeps): Promise<EnsureResult> {
  const existing = await deps.getHandle(ctx);
  if (existing) return { handle: existing };
  if (!deps.autoIndexEnabled) return { needsIndex: true };

  const build = deps.build(ctx);
  let stats: IndexStats | undefined;
  if (build) {
    stats = await build;
  } else if (ctx.mutation) {
    await ctx.mutation;
  }

  const handle = await deps.getHandle(ctx);
  if (!handle) return { needsIndex: true };
  return { handle, autoIndexed: stats };
}
