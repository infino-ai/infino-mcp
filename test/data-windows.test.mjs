// The instructions say how a window relative to now is read: back from the
// newest row, with the dates stated. End to end on the built server.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DATA_WINDOWS_TEXT } from "../dist/data-windows.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

test("the instructions count a relative window back from the newest row not after today", async () => {
  const client = new Client({ name: "data-windows", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...process.env, INFINO_MCP_URI: "memory://", INFINO_API_KEY: "" },
      stderr: "pipe",
    }),
  );
  after(() => client.close());
  const instructions = client.getInstructions();
  assert.match(instructions, /newest row/);
  assert.match(instructions, /time column the question filters on/);
  assert.match(instructions, /largest value not after today's date/);
  assert.match(instructions, /no value not after today's date/);
  assert.match(instructions, /rather than from today/);
  assert.match(instructions, /state the dates/);
  assert.doesNotMatch(instructions, /largest value of their time column/);
  // Once, after what the tables are and before the paragraph on writing.
  assert.equal(instructions.split(DATA_WINDOWS_TEXT).length, 2);
  assert.ok(instructions.indexOf(DATA_WINDOWS_TEXT) < instructions.indexOf("Writing data, in order"));
});
