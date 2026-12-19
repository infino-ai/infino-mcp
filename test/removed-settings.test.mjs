// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The settings this server no longer has: a fixed table (INFINO_MCP_TABLE),
// its text column (INFINO_MCP_TEXT_COLUMN) and the scope held to it
// (INFINO_MCP_SCOPE=table). A host that still sets one gets a server that
// stops at startup with one line naming it, never one that serves as if it
// were unset. Requires `npm run build` first (the pretest script handles
// that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

/** The settings under test, blank: each case sets its own. */
const BLANK = { INFINO_MCP_TABLE: "", INFINO_MCP_TEXT_COLUMN: "", INFINO_MCP_SCOPE: "" };

/** The server started on the in-process catalog with `env`: its exit code,
 * what it wrote to stdout, and the lines it wrote to stderr (Node's own
 * warnings left out). It must stop by itself. */
async function started(env) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, ...BLANK, INFINO_MCP_URI: "memory://", INFINO_API_KEY: "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  const lines = stderr
    .split("\n")
    .filter((line) => line.trim() !== "" && !/^\(node:\d+\)|^\(Use `node --trace-/.test(line));
  return { code, stdout, lines };
}

test("each removed setting stops the server with one line naming it", async () => {
  for (const [env, named] of [
    [{ INFINO_MCP_TABLE: "tickets" }, "INFINO_MCP_TABLE is set"],
    [{ INFINO_MCP_TEXT_COLUMN: "body" }, "INFINO_MCP_TEXT_COLUMN is set"],
    [{ INFINO_MCP_SCOPE: "table" }, "INFINO_MCP_SCOPE=table is set"],
    [{ INFINO_MCP_SCOPE: " Table " }, "INFINO_MCP_SCOPE=table is set"],
  ]) {
    const where = JSON.stringify(env);
    const { code, stdout, lines } = await started(env);
    assert.equal(code, 1, where);
    assert.equal(stdout, "", where);
    assert.equal(lines.length, 1, `${where}: ${lines.join("\n")}`);
    assert.ok(lines[0].startsWith(`${named}, and that setting was removed: `), `${where}: ${lines[0]}`);
    assert.match(lines[0], /the model lists and describes a table itself/, where);
    assert.match(lines[0], /The server did not start\.$/, where);
  }
});

test("several removed settings are named together, in one line", async () => {
  const { code, lines } = await started({
    INFINO_MCP_TABLE: "tickets",
    INFINO_MCP_TEXT_COLUMN: "body",
    INFINO_MCP_SCOPE: "table",
  });
  assert.equal(code, 1);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.ok(
    lines[0].startsWith(
      "INFINO_MCP_TABLE, INFINO_MCP_TEXT_COLUMN, INFINO_MCP_SCOPE=table are set, and those settings were removed: ",
    ),
    lines[0],
  );
});

test("blank, the removed settings read as unset and the server starts", async () => {
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      ...BLANK,
      INFINO_MCP_TABLE: "  ",
      INFINO_MCP_URI: "memory://",
      INFINO_API_KEY: "",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  const ready = new Promise((resolve) => {
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (/ready on stdio/.test(stderr)) resolve();
    });
  });
  const closed = new Promise((resolve) => child.on("close", resolve));
  await Promise.race([ready, closed]);
  assert.match(stderr, /ready on stdio/);
  assert.doesNotMatch(stderr, /removed/);
  child.kill();
  await closed;
});
