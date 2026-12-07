// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The code tools end to end: the built server, started over stdio with
// INFINO_MCP_CODE_ROOT naming a repository, builds that repository's index on
// the first call and answers find, read and SQL over it; a file edited
// afterwards is in the index a moment later. Requires `npm run build` first
// (the pretest script handles that).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const CODE_TOOLS = ["infino_code_find", "infino_code_read", "infino_code_sql"];

let tmp;
let repo;
let other;
let client;

/** A client on a server started with `env` over the test's catalog. */
async function start(env) {
  const c = new Client({ name: "code-tools", version: "0.0.0" });
  await c.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...process.env, INFINO_MCP_URI: join(tmp, "catalog"), ...env },
      stderr: "ignore",
    }),
  );
  return c;
}

/** Start the server with `env` over the test's catalog, and resolve with its
 * stderr once it is ready. */
function startCaptured(env) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, INFINO_MCP_URI: join(tmp, "catalog"), ...env },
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

const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  return { text: result.content[0].text, isError: result.isError === true };
};

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "infino-mcp-code-"));
  repo = join(tmp, "repo");
  other = join(tmp, "other");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(other);
  writeFileSync(
    join(repo, "src", "alpha.ts"),
    "// The quokka counter.\nexport function countQuokkas(n: number): number {\n  return n + 1;\n}\n",
  );
  writeFileSync(join(repo, "src", "beta.ts"), "import { countQuokkas } from './alpha';\ncountQuokkas(2);\n");
  writeFileSync(join(other, "gamma.py"), "def wombat():\n    return 'elsewhere'\n");
  client = await start({ INFINO_MCP_CODE_ROOT: repo, INFINO_MCP_CODE_SYNC_INTERVAL_SECS: "0" });
});

after(async () => {
  await client.close();
  rmSync(tmp, { recursive: true, force: true });
});

test("the code tools are offered with a code root, and not without one", async () => {
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const tool of CODE_TOOLS) assert.ok(names.includes(tool), `${tool} is listed`);
  assert.match(client.getInstructions(), /infino_code_find/);

  const plain = await start({ INFINO_MCP_CODE_ROOT: "" });
  try {
    const plainNames = (await plain.listTools()).tools.map((t) => t.name);
    for (const tool of CODE_TOOLS) assert.ok(!plainNames.includes(tool), `${tool} is not listed`);
    assert.doesNotMatch(plain.getInstructions(), /infino_code_find/);
  } finally {
    await plain.close();
  }
});

test("a code root with the switch off lists no code tools", async () => {
  for (const off of ["0", "${user_config.code_search}"]) {
    const c = await start({ INFINO_MCP_CODE_ROOT: repo, INFINO_MCP_CODE_TOOLS: off });
    try {
      const names = (await c.listTools()).tools.map((t) => t.name);
      assert.deepEqual(
        names.filter((name) => name.startsWith("infino_code_")),
        [],
        `no code tool is listed with INFINO_MCP_CODE_TOOLS=${off}`,
      );
      assert.doesNotMatch(c.getInstructions(), /infino_code_find/);
    } finally {
      await c.close();
    }
  }
});

test("an unfilled code database is not reported as ignored", async () => {
  for (const off of ["0", "${user_config.code_search}"]) {
    const { stderr } = await startCaptured({
      INFINO_MCP_CODE_ROOT: repo,
      INFINO_MCP_CODE_TOOLS: off,
      INFINO_MCP_CODE_DATABASE: "${user_config.code_database}",
    });
    assert.match(stderr, /ready on stdio/);
    assert.doesNotMatch(stderr, /INFINO_MCP_CODE_DATABASE/);
  }
});

test("a code database set with the switch off says the switch, not the root", async () => {
  for (const off of ["0", "${user_config.code_search}"]) {
    const { stderr } = await startCaptured({
      INFINO_MCP_CODE_ROOT: repo,
      INFINO_MCP_CODE_TOOLS: off,
      INFINO_MCP_CODE_DATABASE: "my-repo",
    });
    assert.match(stderr, /INFINO_MCP_CODE_DATABASE is ignored: INFINO_MCP_CODE_TOOLS is off\./);
    assert.doesNotMatch(stderr, /INFINO_MCP_CODE_ROOT names no repository/);
  }
});

test("a code database with no Infino Cloud account to hold it leaves the server up and the code local", async () => {
  const env = { INFINO_MCP_CODE_ROOT: repo, INFINO_MCP_CODE_DATABASE: "my-repo" };
  const { stderr } = await startCaptured(env);
  assert.match(stderr, /INFINO_MCP_CODE_DATABASE=my-repo names .*\. The code index stays on this machine\./);
  assert.match(stderr, /ready on stdio/);

  const c = await start(env);
  try {
    const names = (await c.listTools()).tools.map((t) => t.name);
    for (const tool of [...CODE_TOOLS, "infino_semantic_search"])
      assert.ok(names.includes(tool), `${tool} is listed`);
    assert.ok(!names.includes("infino_code_search"), "search by meaning needs the database");
  } finally {
    await c.close();
  }
});

test("a code database set with no code root still names the root", async () => {
  for (const root of ["", "${CLAUDE_PROJECT_DIR}"]) {
    const { stderr } = await startCaptured({
      INFINO_MCP_CODE_ROOT: root,
      INFINO_MCP_CODE_TOOLS: "1",
      INFINO_MCP_CODE_DATABASE: "my-repo",
    });
    assert.match(stderr, /INFINO_MCP_CODE_DATABASE is ignored: INFINO_MCP_CODE_ROOT names no repository\./);
  }
});

test("the first call builds the index and says so, then finds every line", async () => {
  assert.equal(existsSync(join(repo, ".infino")), false);
  const first = await call("infino_code_find", { query: "countQuokkas", chunks: false });
  assert.equal(first.isError, false, first.text);
  assert.match(first.text, /^3 matching lines in 2 files for "countQuokkas"/);
  assert.match(first.text, /src\/alpha\.ts:2:export function countQuokkas/);
  assert.match(first.text, /no index existed - built one on this call/);
  assert.equal(existsSync(join(repo, ".infino", "codecontext.json")), true);

  const again = await call("infino_code_find", { query: "countQuokkas", defines: true, chunks: false });
  assert.match(again.text, /^1 matching line in 1 file/);
  assert.doesNotMatch(again.text, /built one on this call/);
});

test("several finds in one call come back each under its query", async () => {
  const { text, isError } = await call("infino_code_find", { queries: ["quokka", "no_such_name_here"] });
  assert.equal(isError, false, text);
  assert.match(text, /== infino_code_find "quokka"\n1 matching line/);
  assert.match(text, /== infino_code_find "no_such_name_here"\n0 matching lines/);
});

test("read returns the numbered lines of several files, and a miss beside them", async () => {
  const { text, isError } = await call("infino_code_read", {
    paths: ["src/alpha.ts", "src/beta.ts", "src/missing.ts"],
  });
  assert.equal(isError, false, text);
  const { files } = JSON.parse(text);
  assert.equal(files.length, 3);
  assert.equal(files[0].path, "src/alpha.ts");
  assert.match(files[0].lines, /^2: export function countQuokkas/m);
  assert.match(files[1].lines, /^2: countQuokkas\(2\);/m);
  assert.equal(files[2].lines, undefined);
});

test("sql counts over the index, and refuses a write and a statement that embeds a query", async () => {
  const count = await call("infino_code_sql", {
    query: "SELECT lang, count(*) AS n FROM chunks GROUP BY lang ORDER BY lang",
  });
  assert.equal(count.isError, false, count.text);
  assert.deepEqual(JSON.parse(count.text).rows, [{ lang: "ts", n: 2 }]);

  const ranked = await call("infino_code_sql", {
    query: "SELECT path FROM bm25_search('chunks','content','quokka counter', 5)",
  });
  assert.equal(JSON.parse(ranked.text).rows[0].path, "src/alpha.ts");

  const write = await call("infino_code_sql", { query: "DELETE FROM chunks" });
  assert.equal(write.isError, true);
  assert.match(write.text, /only read-only SELECT \/ WITH/);

  const embeds = await call("infino_code_sql", {
    query: "SELECT path FROM vector_search('chunks','embedding', {{q}}, 5)",
  });
  assert.equal(embeds.isError, true);
  assert.match(embeds.text, /has no vectors/);
});

test("a file written after the build is in the index once the background sync has run", async () => {
  writeFileSync(join(repo, "src", "delta.ts"), "export const numbat = 'new';\n");
  let text = "";
  // Each call answers from the index as it is and starts a sync behind it.
  for (let i = 0; i < 50 && !/^1 matching line/.test(text); i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    ({ text } = await call("infino_code_find", { query: "numbat", chunks: false }));
  }
  assert.match(text, /src\/delta\.ts:1:export const numbat/);
});

test("path names another repository, with its own index; a path that is not a directory is refused", async () => {
  const there = await call("infino_code_find", { query: "wombat", path: other, chunks: false });
  assert.equal(there.isError, false, there.text);
  assert.match(there.text, /gamma\.py:1:def wombat\(\):/);
  assert.equal(existsSync(join(other, ".infino", "codecontext.json")), true);

  const here = await call("infino_code_find", { query: "wombat", chunks: false });
  assert.match(here.text, /^0 matching lines/);

  const missing = await call("infino_code_find", { query: "wombat", path: join(tmp, "nowhere") });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /path does not exist/);
});

test("the server walks gitignored files when the environment says to, as `infino-mcp index` does", async () => {
  const ignoring = join(tmp, "ignoring");
  mkdirSync(join(ignoring, "gen"), { recursive: true });
  writeFileSync(join(ignoring, ".gitignore"), "gen/\nbuilt/\n");
  writeFileSync(join(ignoring, "gen", "made.ts"), "export const bilby = 1;\n");
  mkdirSync(join(ignoring, "built"));
  writeFileSync(join(ignoring, "built", "out.ts"), "export const bilby = 2;\n");
  const find = async (env) => {
    rmSync(join(ignoring, ".infino"), { recursive: true, force: true });
    const c = await start({ INFINO_MCP_CODE_ROOT: ignoring, ...env });
    try {
      const result = await c.callTool({
        name: "infino_code_find",
        arguments: { query: "bilby", chunks: false },
      });
      return result.content[0].text;
    } finally {
      await c.close();
    }
  };
  assert.match(await find({}), /^0 matching lines/);
  assert.match(await find({ INFINO_MCP_CODE_NO_IGNORE: "1" }), /^2 matching lines in 2 files/);
  const included = await find({ INFINO_MCP_CODE_INCLUDE: "gen/" });
  assert.match(included, /^1 matching line in 1 file/);
  assert.match(included, /gen\/made\.ts:1:/);
});

test("with auto-index off, a repository with no index says how to build one", async () => {
  const bare = join(tmp, "bare");
  mkdirSync(bare);
  writeFileSync(join(bare, "a.ts"), "export const a = 1;\n");
  const manual = await start({ INFINO_MCP_CODE_ROOT: bare, INFINO_MCP_CODE_AUTO_INDEX: "0" });
  try {
    const result = await manual.callTool({ name: "infino_code_find", arguments: { query: "a" } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /no index for .*bare yet - run `infino-mcp index/);
  } finally {
    await manual.close();
  }
});
