// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// INFINO_MCP_TEXT_COLUMN: the host names the fixed table's main text column.
// The shape takes it ahead of a card's and of a pick by name, and refuses a
// column the table cannot search by; end to end on a local catalog, the
// searches, the count, the matches and the descriptions follow it, another
// table is left alone, and a value that cannot apply stops the server.
// Requires `npm run build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn as spawnProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DataPlane } from "../dist/platform/data.js";
import { TextColumnError, tableShapeFrom } from "../dist/platform/table-shape.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

// --- the shape -------------------------------------------------------------------

/** A table of traces as the service describes it: two full-text columns, and
 * a card that calls `content` the table's prose. */
const TRACES = [
  { name: "trace_id", type: "utf8" },
  { name: "content", type: "large_utf8" },
  { name: "tool_result", type: "large_utf8" },
  { name: "raw", type: "large_utf8" },
];
const TRACES_CARD = {
  table: "traces",
  text_column: "content",
  schema: [
    { name: "trace_id", index: "key" },
    { name: "content", index: "fts" },
    { name: "tool_result", index: "fts" },
    { name: "raw", index: "scalar" },
  ],
};

test("the column the host names is the main text column, ahead of the card's and of a pick by name", () => {
  assert.equal(tableShapeFrom("traces", TRACES, TRACES_CARD).primaryText, "content");
  assert.equal(tableShapeFrom("traces", TRACES).primaryText, "content");
  for (const card of [TRACES_CARD, undefined]) {
    const shape = tableShapeFrom("traces", TRACES, card, null, { textColumn: "tool_result" });
    assert.equal(shape.primaryText, "tool_result");
    // What is built on the main text column follows it.
    assert.ok(shape.textColumns.includes("content"));
  }
});

test("a column the table cannot search by is refused with the columns it can", () => {
  const named =
    (textColumn, card = TRACES_CARD) =>
    () =>
      tableShapeFrom("traces", TRACES, card, null, { textColumn });
  assert.throws(named("tool_results"), (err) => {
    assert.ok(err instanceof TextColumnError);
    assert.equal(
      err.message,
      "INFINO_MCP_TEXT_COLUMN=tool_results names no column of traces: its full-text indexed columns are " +
        "content, tool_result.",
    );
    return true;
  });
  // A column of the table with no full-text index, by the card and by the type.
  assert.throws(
    named("raw"),
    /INFINO_MCP_TEXT_COLUMN=raw names a column of traces that is not full-text indexed: .* content, tool_result\./,
  );
  assert.throws(named("trace_id", undefined), /names a column of traces that is not full-text indexed/);
});

test("the host's column is the connected database's table's, and no other table's or database's", async () => {
  const fetchImpl = async (input, init) => {
    const route = new URL(input).pathname.split("/")[2];
    const body = init?.body ? JSON.parse(init.body) : {};
    const table = body.table_name ?? new URL(input).searchParams.get("table");
    const json = (status, value) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (route === "schema") return json(200, TRACES);
    if (route === "table_card") return json(200, { card: { ...TRACES_CARD, table } });
    return json(404, { error: "no such route" });
  };
  const data = new DataPlane({
    account: { baseUrl: "https://stand-in.test", apiKey: "inf_test" },
    database: "main",
    clientOptions: { fetch: fetchImpl },
    textColumn: { table: "traces", column: "tool_result" },
  });
  assert.equal((await data.shape(undefined, "traces")).primaryText, "tool_result");
  assert.equal((await data.shape("main", "traces")).primaryText, "tool_result");
  assert.equal((await data.shape(undefined, "spans")).primaryText, "content");
  assert.equal((await data.shape("archive", "traces")).primaryText, "content");
});

// --- a local catalog, end to end --------------------------------------------------

const ENV = { INFINO_API_KEY: "", INFINO_MCP_TABLE: "", INFINO_MCP_SCOPE: "", INFINO_MCP_TEXT_COLUMN: "" };

/** The built server over stdio on `dir`, with `env`. */
async function serve(dir, env = {}) {
  const client = new Client({ name: "text-column", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, ...ENV, INFINO_MCP_URI: dir, ...env },
    stderr: "pipe",
  });
  const log = { stderr: "" };
  transport.stderr.on("data", (chunk) => (log.stderr += chunk));
  await client.connect(transport);
  after(() => client.close());
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    return { ok: !result.isError, text, body: result.isError ? null : JSON.parse(text) };
  };
  return { client, tools, call, log, instructions: client.getInstructions() };
}

/** The server started with `env`, which must stop before it serves: its
 * exit code and what it said. */
async function stopped(env) {
  const child = spawnProcess(process.execPath, [SERVER], {
    env: { ...process.env, ...ENV, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { code, stdout, stderr };
}

/** A folder holding traces, whose words sit in two full-text columns ("timeout"
 * once in `content`, twice in `tool_result`) beside a long-text column with
 * no index, and notes, with one full-text column. */
const dir = mkdtempSync(join(tmpdir(), "infino-mcp-text-setting-"));
after(() => rmSync(dir, { recursive: true, force: true }));
{
  const { call, client } = await serve(dir);
  const must = async (name, args) => {
    const made = await call(name, args);
    assert.ok(made.ok, made.text);
  };
  await must("infino_create_table", {
    table: "traces",
    columns: { trace_id: "utf8", content: "large_utf8", tool_result: "large_utf8", raw: "large_utf8" },
    fts: ["content", "tool_result"],
  });
  await must("infino_add_documents", {
    table: "traces",
    documents: [
      { trace_id: "t1", content: "the call hit a timeout", tool_result: "exit 0", raw: "{}" },
      { trace_id: "t2", content: "run the build", tool_result: "timeout after 30 s", raw: "{}" },
      { trace_id: "t3", content: "run it again", tool_result: "timeout after 60 s", raw: "{}" },
    ],
  });
  await must("infino_create_table", { table: "notes", columns: { note_id: "utf8", body: "large_utf8" } });
  await must("infino_add_documents", {
    table: "notes",
    documents: [{ note_id: "n1", body: "a timeout is a kind of failure" }],
  });
  await client.close();
}

const TRACES_TABLE = { INFINO_MCP_TABLE: "traces" };
const BY_RESULT = { ...TRACES_TABLE, INFINO_MCP_TEXT_COLUMN: "tool_result" };

test("without the setting the fixed table's default column is the one its shape picks", async () => {
  const { call, tools } = await serve(dir, TRACES_TABLE);
  const counted = await call("infino_count", { table: "traces", query: "timeout" });
  assert.deepEqual([counted.body.column, counted.body.count], ["content", 1]);
  assert.match(tools.get("infino_sql").description, /token_match\('traces','content','terms','and'\)/);
});

test("with the setting every default reads the named column, and the descriptions name it", async () => {
  const { call, tools, instructions, log } = await serve(dir, BY_RESULT);
  assert.doesNotMatch(log.stderr, /INFINO_MCP_TEXT_COLUMN/);

  const counted = await call("infino_count", { table: "traces", query: "timeout" });
  assert.deepEqual([counted.body.column, counted.body.count], ["tool_result", 2]);
  const matched = await call("infino_token_match", { table: "traces", query: "timeout" });
  assert.deepEqual([matched.body.column, matched.body.matched], ["tool_result", 2]);
  const ranked = await call("infino_keyword_search", { table: "traces", query: "timeout" });
  assert.equal(ranked.body.column, "tool_result");
  assert.equal(ranked.body.results.length, 2);
  const exact = await call("infino_exact_match", { table: "traces", value: "exit 0" });
  assert.ok(exact.ok, exact.text);
  assert.equal(exact.body.column, "tool_result");

  // A find on a local catalog still reads every full-text column; the one
  // it names as the main one is the host's.
  const found = await call("infino_find", { query: "timeout" });
  assert.equal(found.body.column, "tool_result");
  assert.equal(found.body.total, 3);

  // A column the call names is read as named.
  const named = await call("infino_count", { table: "traces", query: "timeout", column: "content" });
  assert.deepEqual([named.body.column, named.body.count], ["content", 1]);

  const sql = tools.get("infino_sql").description;
  assert.match(sql, /token_match\('traces','tool_result','terms','and'\)/);
  assert.match(sql, /bm25_search\('traces','tool_result','terms', k\)/);
  assert.doesNotMatch(sql, /'traces','content'/);
  assert.match(tools.get("infino_hybrid_search").description, /exact keyword matching .*over tool_result/);
  assert.match(tools.get("infino_hybrid_search").description, /'columns'; tool_result by default/);
  assert.match(instructions, /ranked by exact keyword matching over tool_result/);
});

test("the setting is the fixed table's alone: another table keeps the column its shape picks", async () => {
  const { call } = await serve(dir, BY_RESULT);
  const counted = await call("infino_count", { table: "notes", query: "timeout" });
  assert.deepEqual([counted.body.column, counted.body.count], ["body", 1]);
  const exact = await call("infino_exact_match", { table: "notes", value: "nothing" });
  assert.equal(exact.body.column, "body");
});

test("a value that cannot apply stops the server at startup and says why", async () => {
  for (const [env, said] of [
    [
      { INFINO_MCP_URI: dir, INFINO_MCP_TEXT_COLUMN: "tool_result" },
      /INFINO_MCP_TEXT_COLUMN=tool_result names a column of the fixed table and INFINO_MCP_TABLE names none/,
    ],
    [
      { INFINO_MCP_URI: dir, ...TRACES_TABLE, INFINO_MCP_TEXT_COLUMN: "tool_results" },
      /INFINO_MCP_TEXT_COLUMN=tool_results names no column of traces: its full-text indexed columns are content, tool_result\./,
    ],
    [
      { INFINO_MCP_URI: dir, ...TRACES_TABLE, INFINO_MCP_TEXT_COLUMN: "raw" },
      /INFINO_MCP_TEXT_COLUMN=raw names a column of traces that is not full-text indexed/,
    ],
  ]) {
    const { code, stdout, stderr } = await stopped(env);
    assert.equal(code, 1, stderr);
    assert.match(stderr, said);
    assert.match(stderr, /The server did not start\./);
    assert.doesNotMatch(stderr, /ready on stdio/);
    assert.equal(stdout, "");
  }
});

test("blank is unset, and a table that cannot be read at startup is checked when a call reads it", async () => {
  const blank = await serve(dir, { ...TRACES_TABLE, INFINO_MCP_TEXT_COLUMN: "  " });
  const counted = await blank.call("infino_count", { table: "traces", query: "timeout" });
  assert.equal(counted.body.column, "content");

  // The table is not there yet, so the column cannot be checked: the server
  // serves, and says so.
  const early = await serve(dir, { INFINO_MCP_TABLE: "later", INFINO_MCP_TEXT_COLUMN: "summary" });
  assert.match(early.log.stderr, /INFINO_MCP_TABLE: later could not be described/);
  const made = await early.call("infino_create_table", {
    table: "later",
    columns: { later_id: "utf8", body: "large_utf8" },
  });
  assert.ok(made.ok, made.text);
  for (const [name, args, op] of [
    ["infino_count", { table: "later", query: "x" }, "count"],
    ["infino_find", { query: "x" }, "find"],
  ]) {
    const refused = await early.call(name, args);
    assert.ok(!refused.ok, name);
    assert.equal(
      refused.text,
      `${op} failed: INFINO_MCP_TEXT_COLUMN=summary names no column of later: its full-text indexed ` +
        "columns are body.",
    );
  }
  const dropped = await early.call("infino_drop_table", { table: "later" });
  assert.ok(dropped.ok, dropped.text);
});
