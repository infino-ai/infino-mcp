// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// `infino-mcp status` over an index an earlier version built (`ascii_lower`),
// which this engine does not open: status says so, in its report and its
// JSON, and does not describe it as ready. A current index reads as before.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { connect } from "@infino-ai/infino";
import { indexRepo } from "../../src/code/indexer.js";
import { readManifest, writeManifest, type Manifest } from "../../src/code/manifest.js";
import { statusCmd } from "../../src/code/status-cmd.js";

let root: string;
let dir: string;
let current: Manifest;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "cx-status-"));
  dir = join(root, ".infino");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const answer = 42;\n");
  await indexRepo({ root, db: connect(dir), indexDirPath: dir, embedder: null });
  current = readManifest(dir)!;
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  writeManifest(dir, current);
  vi.restoreAllMocks();
});

/** What statusCmd printed. */
async function printed(opts: { json?: boolean }): Promise<string> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
  await statusCmd({ ...opts, path: root });
  return lines.join("\n");
}

describe("status over an index an earlier version built", () => {
  for (const [why, analyzer] of [
    ["records ascii_lower", "ascii_lower"],
    ["records no analyzer", undefined],
  ] as const) {
    it(`says to rebuild it when its manifest ${why}`, async () => {
      writeManifest(dir, { ...current, analyzer });
      const report = await printed({});
      expect(report).toContain("built by an earlier version (analyzer ascii_lower)");
      expect(report).toContain("run `infino-mcp index` here to rebuild it");
      expect(report).toContain("the MCP server rebuilds it on its first query");
      expect(JSON.parse(await printed({ json: true })).rebuild).toContain("analyzer ascii_lower");
    });
  }

  it("with INFINO_MCP_CODE_AUTO_INDEX=0 says only to run index: the server would not rebuild it", async () => {
    writeManifest(dir, { ...current, analyzer: "ascii_lower" });
    process.env.INFINO_MCP_CODE_AUTO_INDEX = "0";
    try {
      const report = await printed({});
      expect(report).toContain("run `infino-mcp index` here to rebuild it");
      expect(report).not.toContain("the MCP server rebuilds it");
    } finally {
      delete process.env.INFINO_MCP_CODE_AUTO_INDEX;
    }
  });

  it("describes a current index as before", async () => {
    const report = await printed({});
    expect(report).toContain("1 files");
    expect(report).not.toContain("rebuild");
    expect(JSON.parse(await printed({ json: true })).rebuild).toBeUndefined();
  });
});
