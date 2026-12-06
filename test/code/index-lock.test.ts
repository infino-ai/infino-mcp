// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// One writer per index across processes: the lock file itself.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IndexBusyError,
  holderAlive,
  lockIndex,
  lockPath,
  tryLockIndex,
  type LockHolder,
} from "../../src/code/index-lock.js";
import { indexCmd } from "../../src/code/index-cmd.js";
import { readManifest } from "../../src/code/manifest.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cx-lock-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A process id that was this host's and has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  return child.pid!;
}

function plant(path: string, holder: Partial<LockHolder> | string): void {
  writeFileSync(
    path,
    typeof holder === "string"
      ? holder
      : JSON.stringify({ host: hostname(), since: "2026-01-01T00:00:00.000Z", ...holder }),
  );
}

const held = (): LockHolder => JSON.parse(readFileSync(lockPath(dir), "utf8")) as LockHolder;

describe("the index lock", () => {
  it("names the process that holds it, and is gone once released", () => {
    const lock = lockIndex(dir);
    expect(held()).toMatchObject({ pid: process.pid, host: hostname() });
    lock.release();
    expect(existsSync(lockPath(dir))).toBe(false);
  });

  it("refuses a second taker while it is held, and leaves no temporary file behind", () => {
    const lock = lockIndex(dir);
    const second = tryLockIndex(dir);
    expect("heldBy" in second && second.heldBy?.pid).toBe(process.pid);
    expect(() => lockIndex(dir)).toThrow(IndexBusyError);
    lock.release();
    expect("lock" in tryLockIndex(dir)).toBe(true);
    expect(readdirSync(dir)).toEqual(["index.lock"]);
  });

  it("is kept until the last of its owners releases it", () => {
    const lock = lockIndex(dir);
    lock.retain();
    lock.release();
    expect(existsSync(lockPath(dir))).toBe(true);
    lock.release();
    expect(existsSync(lockPath(dir))).toBe(false);
    lock.release(); // past zero: nothing
  });

  it("is taken over from a holder on this host whose process has exited", () => {
    const pid = deadPid();
    plant(lockPath(dir), { pid });
    expect(holderAlive({ pid, host: hostname(), since: "" })).toBe(false);
    const attempt = tryLockIndex(dir);
    expect("lock" in attempt).toBe(true);
    expect(held().pid).toBe(process.pid);
  });

  it("is taken over from this process's id when this process does not hold it (a restarted container's own stale lock)", () => {
    plant(lockPath(dir), { pid: process.pid, since: "2026-01-01T00:00:00.000Z" });
    const attempt = tryLockIndex(dir);
    expect("lock" in attempt).toBe(true);
    expect(held()).toMatchObject({ pid: process.pid });
    expect(held().since).not.toBe("2026-01-01T00:00:00.000Z");
    // The acquisition this process does hold is still refused to a second taker.
    expect("heldBy" in tryLockIndex(dir)).toBe(true);
    if ("lock" in attempt) attempt.lock.release();
    expect(existsSync(lockPath(dir))).toBe(false);
  });

  it("refuses the lock this process holds to a second spelling of the same index dir (a symlink)", () => {
    const link = join(mkdtempSync(join(tmpdir(), "cx-lock-link-")), "index");
    symlinkSync(dir, link);
    try {
      const lock = lockIndex(dir);
      const second = tryLockIndex(link);
      expect("heldBy" in second && second.heldBy?.pid).toBe(process.pid);
      expect(held().since).toBe(lock.holder.since);
      lock.release();
      expect(existsSync(lockPath(dir))).toBe(false);
      // Released, the other spelling takes it, and the first is then refused it.
      const viaLink = lockIndex(link);
      expect("heldBy" in tryLockIndex(dir)).toBe(true);
      viaLink.release();
    } finally {
      rmSync(join(link, ".."), { recursive: true, force: true });
    }
  });

  it("counts a live process, or one on another host, as holding it", () => {
    plant(lockPath(dir), { pid: process.ppid });
    const live = tryLockIndex(dir);
    expect("heldBy" in live && live.heldBy?.pid).toBe(process.ppid);
    plant(lockPath(dir), { pid: deadPid(), host: `not-${hostname()}` });
    expect("heldBy" in tryLockIndex(dir)).toBe(true);
  });

  it("is taken over from a file that names no holder", () => {
    plant(lockPath(dir), "");
    expect("lock" in tryLockIndex(dir)).toBe(true);
  });

  it("gives up one attempt on a takeover guard left by an exited process, then goes ahead", () => {
    plant(lockPath(dir), { pid: deadPid() });
    plant(`${lockPath(dir)}.takeover`, { pid: deadPid() });
    expect("heldBy" in tryLockIndex(dir)).toBe(true);
    expect(existsSync(`${lockPath(dir)}.takeover`)).toBe(false);
    expect("lock" in tryLockIndex(dir)).toBe(true);
  });

  it("leaves alone a lock that is no longer its own when released", () => {
    const lock = lockIndex(dir);
    plant(lockPath(dir), { pid: process.ppid });
    lock.release();
    expect(held().pid).toBe(process.ppid);
  });
});

describe("index under another process's lock", () => {
  it("throws IndexBusyError and writes no index; goes ahead once the lock is released", async () => {
    const root = mkdtempSync(join(tmpdir(), "cx-lock-repo-"));
    try {
      writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
      const indexDir = join(root, ".infino");
      mkdirSync(indexDir);
      plant(lockPath(indexDir), { pid: process.ppid });
      await expect(indexCmd(root, { json: true })).rejects.toBeInstanceOf(IndexBusyError);
      expect(readManifest(indexDir)).toBeUndefined();
      rmSync(lockPath(indexDir));
      await indexCmd(root, { json: true });
      expect(readManifest(indexDir)?.files).toBe(1);
      expect(existsSync(lockPath(indexDir))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
