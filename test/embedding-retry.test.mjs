// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// An embedder that fails once must not fail for the rest of the process: the
// server learns the embedder's width once and reuses it, and a first call
// that fails (the local model still downloading, a provider's passing 500)
// is dropped, so the next call learns it again. Observed from outside with an
// OpenAI-compatible stub that refuses its first request.
// Requires `npm run build` first (the pretest script handles that).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
// The engine's smallest vector width.
const DIM = 16;
// How many requests the stub refuses before it answers.
const REFUSED = 1;

let dir;
let client;
let stub;
let seen = 0;

before(async () => {
  stub = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen += 1;
      if (seen <= REFUSED) {
        res.statusCode = 500;
        res.end("warming up");
        return;
      }
      const body = JSON.parse(raw);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      const data = inputs.map((_, index) => ({ index, embedding: new Array(DIM).fill(1 / Math.sqrt(DIM)) }));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data }));
    });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  dir = mkdtempSync(join(tmpdir(), "infino-mcp-embed-retry-"));
  client = new Client({ name: "embed-retry", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: {
        ...process.env,
        INFINO_MCP_URI: dir,
        INFINO_MCP_EMBED_PROVIDER: "openai",
        INFINO_MCP_EMBED_BASE_URL: `http://127.0.0.1:${stub.address().port}/v1`,
        INFINO_MCP_EMBED_MODEL: "stub",
      },
      stderr: "ignore",
    }),
  );
});

after(async () => {
  await client.close();
  await new Promise((r) => stub.close(r));
  rmSync(dir, { recursive: true, force: true });
});

test("a failed first embedding is tried again on the next call, not kept", async () => {
  const args = { table: "notes", columns: { key: "utf8", body: "large_utf8" }, vector: true };
  const first = await client.callTool({ name: "infino_create_table", arguments: args });
  assert.ok(first.isError, "the refused request fails the call");
  const second = await client.callTool({ name: "infino_create_table", arguments: args });
  assert.ok(!second.isError, second.content?.[0]?.text);
  assert.ok(seen > REFUSED, "the second call asked the embedder again");
});
