// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The `infino-mcp` command, end to end on the built entry point: `chunk` cuts
// the text on stdin without starting the server, and a command it does not
// know is refused rather than taken for a server start.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

test("an unknown command is refused with exit 2", () => {
  const { status, stderr } = run(["serve-please"], "");
  assert.equal(status, 2);
  assert.match(stderr, /unknown command "serve-please"/);
});
