// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The local model's load, observed from outside: the server downloads it from
// a stub host (INFINO_MCP_EMBED_REMOTE_HOST) that records each request and
// answers none, as a stalled download would. A download is cut at its
// deadline and the next call asks again; a call waits for the model only so
// long; the warm-up asks for the model before any call. No model is ever
// served, so nothing here downloads 90 MB.
// Requires `npm run build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { positiveSeconds } from "../dist/embedding.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const cleanup = [];
after(async () => {
  for (const undo of cleanup.reverse()) await undo();
});

/** A model host that answers nothing, counting the requests it hangs on. */
async function stalledHost() {
  const host = { requests: 0 };
  const held = [];
  const server = createServer((req, res) => {
    host.requests += 1;
    held.push(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  host.url = `http://127.0.0.1:${server.address().port}/`;
  cleanup.push(async () => {
    held.forEach((res) => res.destroy());
    await new Promise((r) => server.close(r));
  });
  return host;
}

async function serverWith(env) {
  const dir = mkdtempSync(join(tmpdir(), "infino-mcp-local-load-"));
  const client = new Client({ name: "local-load", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...process.env, INFINO_MCP_URI: dir, INFINO_MCP_EMBED_CACHE: join(dir, "models"), ...env },
      stderr: "ignore",
    }),
  );
  cleanup.push(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return client;
}

const vectorTable = (client, table) =>
  client.callTool({
    name: "infino_create_table",
    arguments: { table, columns: { key: "utf8", body: "large_utf8" }, vector: true },
  });

test("a stalled download is cut at its deadline, and the next call downloads again", async () => {
  const host = await stalledHost();
  const client = await serverWith({
    INFINO_MCP_EMBED_REMOTE_HOST: host.url,
    INFINO_MCP_EMBED_DOWNLOAD_TIMEOUT_S: "1",
    INFINO_MCP_EMBED_LOAD_WAIT_S: "30",
  });
  const started = Date.now();
  const first = await vectorTable(client, "a");
  assert.ok(first.isError, "the cut download fails the call");
  assert.ok(Date.now() - started < 20_000, "cut at the deadline, not left hanging");
  const asked = host.requests;
  assert.ok(asked > 0);
  const second = await vectorTable(client, "b");
  assert.ok(second.isError);
  assert.ok(host.requests > asked, "the second call asked the host again");
});

test("a call waits for the model only so long, then says it is still loading", async () => {
  const host = await stalledHost();
  const client = await serverWith({
    INFINO_MCP_EMBED_REMOTE_HOST: host.url,
    INFINO_MCP_EMBED_DOWNLOAD_TIMEOUT_S: "60",
    INFINO_MCP_EMBED_LOAD_WAIT_S: "1",
  });
  const started = Date.now();
  const res = await vectorTable(client, "a");
  assert.ok(res.isError);
  assert.match(res.content[0].text, /still loading/);
  assert.ok(Date.now() - started < 10_000, "answered at the wait's bound");
});

test("the warm-up asks for the model as the server starts, before any call", async () => {
  const host = await stalledHost();
  await serverWith({ INFINO_MCP_EMBED_REMOTE_HOST: host.url, INFINO_MCP_EMBED_WARM: "yes" });
  for (let i = 0; i < 50 && host.requests === 0; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(host.requests > 0, "the model was asked for with no call made");
});

test("a wait that is not a positive number of seconds falls back to the default", () => {
  for (const bad of [undefined, "", " ", "abc", "0", "-5", "NaN", "Infinity"]) {
    assert.equal(positiveSeconds(bad, 120), 120, `${JSON.stringify(bad)} falls back`);
  }
  assert.equal(positiveSeconds("2.5", 120), 2.5);
});
