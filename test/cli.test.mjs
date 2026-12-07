// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The `infino-mcp` command, end to end on the built entry point: `chunk` cuts
// the text on stdin without starting the server, `index` and `status` build
// and report a repository's code index, and a command it does not know is
// refused rather than taken for a server start.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const run = (args, input) => spawnSync(process.execPath, [CLI, ...args], { input, encoding: "utf8" });

test("chunk writes one JSON line per chunk and never starts the server", () => {
  const text = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
  const { status, stdout, stderr } = run(["chunk"], `${JSON.stringify({ id: "a", path: "a.txt", text })}\n`);
  assert.equal(status, 0, stderr);
  assert.doesNotMatch(stderr, /ready on stdio/);
  const chunks = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(chunks.length > 1);
  assert.deepEqual(
    chunks.map((c) => c.chunk),
    chunks.map((_, i) => i),
  );
  assert.equal(chunks[0].start_line, 1);
  assert.equal(chunks.at(-1).end_line, 300);
});

test("chunk exits 1 on a line that is not JSON, naming the line", () => {
  const { status, stderr } = run(["chunk"], "{not json\n");
  assert.equal(status, 1);
  assert.match(stderr, /line 1 of stdin is not JSON/);
});

test("index builds a repository's index, a second run syncs it, and status reports it", () => {
  const root = mkdtempSync(join(tmpdir(), "infino-mcp-cli-"));
  try {
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    const built = JSON.parse(run(["index", root, "--json"], "").stdout);
    assert.equal(built.files, 1);
    assert.ok(existsSync(join(root, ".infino")));

    writeFileSync(join(root, "b.ts"), "export const b = 2;\n");
    const synced = JSON.parse(run(["index", root, "--json"], "").stdout);
    assert.equal(synced.action, "synced");
    assert.equal(synced.filesAdded, 1);

    const status = run(["status", root, "--json"], "");
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).files, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("index of a repository the Cloud database was not named for stays on this machine", () => {
  const tmp = mkdtempSync(join(tmpdir(), "infino-mcp-cli-"));
  try {
    const [named, other] = [join(tmp, "named"), join(tmp, "other")];
    for (const dir of [named, other]) {
      mkdirSync(dir);
      writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    }
    // An address nothing answers on: a build that reached for it would fail.
    const env = {
      ...process.env,
      INFINO_MCP_CODE_ROOT: named,
      INFINO_MCP_CODE_DATABASE: "named-repo",
      INFINO_MCP_URI: "http://127.0.0.1:9/main",
      INFINO_API_KEY: "k",
    };
    const there = spawnSync(process.execPath, [CLI, "index", other, "--json"], { encoding: "utf8", env });
    assert.equal(there.status, 0, there.stderr);
    const built = JSON.parse(there.stdout);
    assert.equal(built.files, 1);
    assert.equal(built.hostedError, undefined);
    assert.match(
      there.stderr,
      /INFINO_MCP_CODE_DATABASE holds the index of .*named: .*other is indexed on this machine only/,
    );

    // The named repository's own build does reach for the database.
    const here = spawnSync(process.execPath, [CLI, "index", "--json"], { encoding: "utf8", env });
    assert.match(JSON.parse(here.stdout).hostedError, /request failed/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("status of a folder with no index exits 1 and says how to build one", () => {
  const root = mkdtempSync(join(tmpdir(), "infino-mcp-cli-"));
  try {
    const { status, stderr } = run(["status", root], "");
    assert.equal(status, 1);
    assert.match(stderr, /no index found under .* run `infino-mcp index` there first/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unknown command is refused with exit 2", () => {
  const { status, stderr } = run(["serve-please"], "");
  assert.equal(status, 2);
  assert.match(stderr, /unknown command "serve-please"/);
});

// The path every `npx -y @infino-ai/mcp-server` client takes: no subcommand,
// the CLI imports the server, which announces itself on stderr and serves on
// stdio until the client goes away.
test("no command starts the MCP server on stdio", async () => {
  const dir = mkdtempSync(join(tmpdir(), "infino-mcp-cli-"));
  const child = spawn(process.execPath, [CLI], {
    env: { ...process.env, INFINO_MCP_URI: dir },
    stdio: ["pipe", "ignore", "pipe"],
  });
  let stderr = "";
  try {
    await new Promise((resolve) => {
      // A server that starts but never announces itself would otherwise hang
      // the run; the kill turns that into a failed assertion below.
      const timer = setTimeout(() => child.kill(), 15_000);
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        if (/ready on stdio/.test(stderr)) child.kill();
      });
      child.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    assert.match(stderr, /ready on stdio/);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
