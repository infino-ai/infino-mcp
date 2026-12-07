// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The repositories one server answers over: the root it was started for, and
// any other a call names with `path`. Each has its own index directory, its
// own connection and its own lock state.

import { statSync } from "node:fs";
import { join } from "node:path";
import type { Connection } from "@infino-ai/infino";
import { indexDir, resolveRoot, INDEX_DIR_NAME } from "./config.js";

export interface RepoCtx {
  /** Absolute path of the repository root. */
  root: string;
  /** Its index directory. */
  dir: string;
  /** The connection to the index in `dir`. */
  db: Connection;
  /** When the last background sync was started, on the performance clock. */
  lastSyncCheck: number;
  /** The build or sync running on this repository in this process, if any. Never rejects. */
  mutation: Promise<unknown> | null;
  /** What a finished build is still doing in the background, if anything. Never rejects. */
  completion: Promise<unknown> | null;
}

interface StatLike {
  isDirectory(): boolean;
}

export interface RepoRegistryOptions {
  connect: (dir: string) => Connection;
  stat?: (path: string) => StatLike;
  /** Repositories kept open at once; the least recently used is dropped past it. */
  maxOpen?: number;
}

const DEFAULT_MAX_OPEN = 8;

export class RepoRegistry {
  private readonly repos = new Map<string, RepoCtx>();
  private readonly connect: (dir: string) => Connection;
  private readonly stat: (path: string) => StatLike;
  private readonly maxOpen: number;

  constructor(
    private readonly defaultRoot: string,
    opts: RepoRegistryOptions,
  ) {
    this.connect = opts.connect;
    this.stat = opts.stat ?? statSync;
    this.maxOpen = opts.maxOpen ?? DEFAULT_MAX_OPEN;
  }

  /** The index directory of a root: the configured one for the default
   * root, `.infino` inside the repository for any other, so an override meant
   * for one repository is never shared by two. */
  dirFor(root: string): string {
    return root === this.defaultRoot ? indexDir(root) : join(root, INDEX_DIR_NAME);
  }

  openRoots(): string[] {
    return [...this.repos.keys()];
  }

  /** The context of the repository at `requested`, or of the default root.
   * Throws when the path is not a directory. */
  get(requested?: string): RepoCtx {
    const root = requested ? resolveRoot(requested) : this.defaultRoot;
    const existing = this.repos.get(root);
    if (existing) {
      // Re-insert, so the map's order is least recently used first.
      this.repos.delete(root);
      this.repos.set(root, existing);
      return existing;
    }
    let stat: StatLike;
    try {
      stat = this.stat(root);
    } catch {
      throw new Error(`path does not exist: ${root}`);
    }
    if (!stat.isDirectory()) throw new Error(`not a directory: ${root}`);
    const dir = this.dirFor(root);
    const ctx: RepoCtx = {
      root,
      dir,
      db: this.connect(dir),
      // Before any point on the performance clock, so the first call to
      // maybeAutoSync is never inside the first interval.
      lastSyncCheck: -Infinity,
      mutation: null,
      completion: null,
    };
    this.repos.set(root, ctx);
    if (this.repos.size > this.maxOpen) this.repos.delete(this.repos.keys().next().value!);
    return ctx;
  }
}
