// INFINO_MCP_ALLOW_HTTP, end to end on the built server: a hosted http://
// address on another host is refused at startup unless the setting is on.
// 192.0.2.1 is a documentation address (RFC 5737) that nothing answers on;
// the connection is opened lazily, so the server starts without reaching it.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const URI = "http://192.0.2.1:9/db";

/** Start the server with the setting; resolve with its stderr once it is
 * ready or has exited. */
function start(allowHttp) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, INFINO_MCP_URI: URI, INFINO_API_KEY: "k", INFINO_MCP_ALLOW_HTTP: allowHttp },
    stdio: ["pipe", "ignore", "pipe"],
  });
  let stderr = "";
  return new Promise((resolve) => {
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (/ready on stdio/.test(stderr)) child.kill();
    });
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

test("a hosted http:// address on another host is refused, and the refusal names the setting", async () => {
  for (const value of ["", "0", "maybe"]) {
    const { code, stderr } = await start(value);
    assert.equal(code, 1, value);
    assert.match(stderr, /http:\/\/ is only allowed for loopback/);
    assert.match(stderr, /set INFINO_MCP_ALLOW_HTTP=1 to allow it/);
  }
});

test("with the setting on the server starts", async () => {
  for (const value of ["1", "on"]) {
    const { stderr } = await start(value);
    assert.match(stderr, /ready on stdio/, value);
    assert.doesNotMatch(stderr, /only allowed for loopback/);
  }
});
