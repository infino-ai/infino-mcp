// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// INFINO_MCP_TABLE on a local catalog, end to end: the built server spawned
// over stdio on a folder, with no service behind it. The fixed table is the
// default, the descriptions and instructions are written from its schema,
// infino_find and infino_read run over the engine's binding, and the `table`
// scope holds the session to it. Without the setting a local catalog is
// served as it always was. Requires `npm run build` first (the pretest
// script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LocalTables } from "../dist/local.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

/** The built server over stdio on `dir`, with `env`. */
async function serve(dir, env = {}) {
  const client = new Client({ name: "local-table", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: {
      ...process.env,
      INFINO_MCP_URI: dir,
      INFINO_API_KEY: "",
      INFINO_MCP_TABLE: "",
      INFINO_MCP_SCOPE: "",
      ...env,
    },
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

/** A folder holding three tables: notes (a key, a label, one full-text
 * column), messages (a session's rows, with text in two columns, one of them
 * not indexed) and counts (no text at all). Made once, through the server's
 * own write tools, and served by every test below. */
const dir = mkdtempSync(join(tmpdir(), "infino-mcp-local-"));
after(() => rmSync(dir, { recursive: true, force: true }));
{
  const { call, client } = await serve(dir);
  const must = async (name, args) => {
    const made = await call(name, args);
    assert.ok(made.ok, made.text);
  };
  await must("infino_create_table", {
    table: "notes",
    columns: { note_id: "utf8", topic: "utf8", body: "large_utf8" },
  });
  await must("infino_add_documents", {
    table: "notes",
    documents: [
      { note_id: "n1", topic: "legal", body: "the indemnity cap is twelve months of fees" },
      { note_id: "n2", topic: "legal", body: "fees are invoiced quarterly" },
      { note_id: "n3", topic: "ops", body: "the runbook for a failed deploy" },
    ],
  });
  await must("infino_create_table", {
    table: "messages",
    columns: { session_id: "utf8", role: "utf8", content: "large_utf8", raw: "large_utf8" },
    fts: ["content"],
  });
  await must("infino_add_documents", {
    table: "messages",
    documents: [
      { session_id: "s1", role: "user", content: "where is the runbook?", raw: "{}" },
      { session_id: "s1", role: "assistant", content: "in the ops folder", raw: "{}" },
      { session_id: "s2", role: "user", content: "another session", raw: "{}" },
    ],
  });
  await must("infino_create_table", { table: "counts", columns: { name: "utf8", n: "int64" } });
  await client.close();
}

const NOTES = { INFINO_MCP_TABLE: "notes" };

test("without the setting a local catalog offers neither find nor read, as before", async () => {
  const { tools, log } = await serve(dir);
  assert.ok(!tools.has("infino_find") && !tools.has("infino_read"));
  assert.ok(tools.get("infino_hybrid_search").inputSchema.required.includes("table"));
  assert.match(log.stderr, /ready on stdio .*table: none\)/);
});

test("on a local catalog the fixed table is the default, and find and read run over the binding", async () => {
  const { tools, call, log } = await serve(dir, NOTES);
  assert.match(log.stderr, /ready on stdio .*mode: embedded, .*table: notes\)/);
  assert.doesNotMatch(log.stderr, /is ignored/);
  // The tools the fixed table adds, after the binding's; nothing of the service's.
  assert.deepEqual([...tools.keys()].slice(-2), ["infino_find", "infino_read"]);
  for (const absent of [
    "infino_table_card",
    "infino_validate",
    "infino_describe_columns",
    "infino_join_keys",
    "infino_page",
    "infino_list_databases",
    "infino_hydrate",
  ]) {
    assert.ok(!tools.has(absent), absent);
  }
  for (const name of ["infino_find", "infino_read", "infino_hybrid_search"]) {
    const { properties, required = [] } = tools.get(name).inputSchema;
    assert.ok(!required.includes("table"), name);
    assert.match(properties.table.description, /Absent, notes, the table this server is set to\./, name);
    assert.ok(!("database" in properties), name);
  }
  // The service's grader is not here to order a find, and nothing checks a statement's rows.
  assert.ok(!("question" in tools.get("infino_find").inputSchema.properties));
  assert.deepEqual(Object.keys(tools.get("infino_sql").inputSchema.properties), [
    "query",
    "queries",
    "embed",
  ]);

  // Every row holding every word, with the table-wide total, from the fixed table.
  const found = await call("infino_find", { query: "fees" });
  assert.ok(found.ok, found.text);
  assert.equal(found.body.table, "notes");
  assert.equal(found.body.column, "body");
  assert.equal(found.body.key, "note_id");
  assert.equal(found.body.total, 2);
  assert.deepEqual(found.body.matches.map((m) => m.note_id).sort(), ["n1", "n2"]);
  assert.match(found.body.matches.find((m) => m.note_id === "n1").body, /indemnity cap/);
  const both = await call("infino_find", { query: "indemnity fees", limit: 1 });
  assert.equal(both.body.total, 1);
  // Several finds in one call, and another table by name.
  const several = await call("infino_find", { queries: ["runbook", "nothing-holds-this"] });
  assert.deepEqual(
    several.body.results.map((r) => [r.query, r.total]),
    [
      ["runbook", 1],
      ["nothing-holds-this", 0],
    ],
  );
  const other = await call("infino_find", { table: "messages", query: "runbook" });
  assert.equal(other.body.total, 1);
  assert.equal(other.body.column, "content");

  // A table of records with no path column holds no documents; one with a
  // session column reads a whole session back, in the order it was written.
  const none = await call("infino_read", { paths: ["n1"] });
  assert.ok(!none.ok);
  assert.match(none.text, /^read failed: notes has no document column/);
  const session = await call("infino_read", { table: "messages", paths: ["s1", "s9"] });
  assert.ok(session.ok, session.text);
  const [s1, s9] = session.body.files;
  assert.equal(s1.path, "s1");
  assert.equal(s1.lines, "1: where is the runbook?\n2: in the ops folder");
  assert.equal(s9.path, "s9");
  assert.ok(!("lines" in s9), "a session the table does not hold is a miss");

  // A table with no full-text column, or one that is not there, is said so.
  const flat = await call("infino_find", { table: "counts", query: "x" });
  assert.match(flat.text, /^find failed: no column of counts is full-text indexed/);
  const gone = await call("infino_find", { table: "nowhere", query: "x" });
  assert.ok(!gone.ok);
  assert.match(gone.text, /^find failed: /);
});

test("on a local catalog the descriptions and instructions are written from the schema, with no card", async () => {
  const plain = await serve(dir);
  const { tools, instructions } = await serve(dir, NOTES);
  const sql = tools.get("infino_sql").description;
  assert.match(
    sql,
    /^SQL over notes\(note_id utf8, topic utf8, body large_utf8\), the table this server is set to/,
  );
  // The indexes are the schema's own, not a guess from the column types.
  assert.match(sql, /Full-text indexed: body\. /);
  assert.doesNotMatch(
    sql,
    /inferred from the schema|measured shape|Infino Cloud|infino_join_keys|infino_describe_columns/,
  );
  assert.match(sql, /No vector column: rank by terms alone\./);
  // The tables beside it, each with its columns; messages indexes one of its two long-text columns.
  assert.match(
    sql,
    /Also in this database, and joinable with notes in one statement: .*messages\(session_id utf8, role utf8, content large_utf8, raw large_utf8\)/,
  );
  assert.match(sql, /counts\(name utf8, n i64\)/);
  assert.match(sql, /one that touches two is one JOIN, never one query per table\./);

  assert.match(tools.get("infino_find").description, /^Every row of notes whose body holds every word/);
  assert.match(
    tools.get("infino_hybrid_search").description,
    /^Ranked search over the rows of notes, the table this server is set to: notes has no vector column, so there is no semantic half: it is ranked by exact keyword matching \(BM25\) over body alone, /,
  );
  assert.match(
    tools.get("infino_read").description,
    / notes, the table this server is set to, holds no documents/,
  );

  assert.match(
    instructions,
    /^Infino is serving the notes table, one row per record, and the 2 other tables of its database/,
  );
  assert.match(instructions, /\n- infino_find - every row whose body holds every word/);
  assert.match(instructions, /\n- infino_keyword_search - .*\(pass table "notes"\)/);
  assert.match(instructions, /Cite no row by an id: its note_id or _id looks a row up/);
  const writing = plain.instructions.slice(plain.instructions.indexOf("Writing data, in order"));
  assert.ok(instructions.endsWith(`\n\n${writing}`));
  for (const [name] of instructions.matchAll(/\binfino_[a-z_]+\b/g)) assert.ok(tools.has(name), name);
});

test("a fixed table the catalog does not hold leaves the general text, and is still the default", async () => {
  const plain = await serve(dir);
  const served = await serve(dir, { INFINO_MCP_TABLE: "nowhere" });
  assert.match(
    served.log.stderr,
    /INFINO_MCP_TABLE: nowhere could not be described \(.*\); the tool descriptions stay/,
  );
  assert.equal(served.instructions, plain.instructions);
  assert.equal(served.tools.get("infino_sql").description, plain.tools.get("infino_sql").description);
  assert.ok(!(served.tools.get("infino_find").inputSchema.required ?? []).includes("table"));
  const found = await served.call("infino_find", { query: "x" });
  assert.match(found.text, /^find failed: /);
});

test("the table scope holds a local catalog to its fixed table", async () => {
  const { tools, call, instructions, log } = await serve(dir, { ...NOTES, INFINO_MCP_SCOPE: "table" });
  assert.match(log.stderr, /scope: table, table: notes\)/);
  for (const name of ["infino_find", "infino_hybrid_search"]) {
    assert.ok(!("table" in tools.get(name).inputSchema.properties), name);
  }
  // notes holds no documents, and held to it no other table is in reach.
  assert.ok(!tools.has("infino_read"));
  const sql = tools.get("infino_sql").description;
  assert.doesNotMatch(sql, /Also in this database|messages|another table of the database joins/);
  assert.match(
    sql,
    /held to the notes table: a statement that names another table of its database is refused\./,
  );
  assert.match(instructions, /^Infino is serving the notes table, one row per record\. /);
  assert.match(instructions, / This server is held to the notes table: every tool reads it alone, /);
  assert.doesNotMatch(instructions, /other tables/);

  assert.deepEqual((await call("infino_list_tables", {})).body, { tables: ["notes"] });
  // A `table` sent to a tool that takes none is dropped, and the fixed table read.
  const found = await call("infino_find", { query: "runbook", table: "messages" });
  assert.equal(found.body.table, "notes");
  assert.equal(found.body.total, 1);
  // The tools that name their table refuse another, and so does a statement.
  const refused = await call("infino_keyword_search", { table: "messages", query: "runbook" });
  assert.ok(!refused.ok);
  assert.match(refused.text, /refused: this server is held to the notes table \(INFINO_MCP_SCOPE=table\)/);
  const statement = await call("infino_sql", { query: "SELECT * FROM messages" });
  assert.match(statement.text, /^sql refused: this server is held to the notes table/);
  const own = await call("infino_sql", { query: "SELECT COUNT(*) AS n FROM notes" });
  assert.ok(own.ok, own.text);
  assert.equal(Number(own.body.rows[0].n), 3);
});

test("a whole number comes back as a number, and a find cut at its limit pages by skip", async () => {
  const { call } = await serve(dir, NOTES);
  // The binding returns a 64-bit integer as a bigint: written as the number.
  const counted = await call("infino_sql", { query: "SELECT COUNT(*) AS n FROM notes" });
  assert.ok(counted.ok, counted.text);
  assert.match(counted.text, /"n": 3\b/);
  assert.strictEqual(counted.body.rows[0].n, 3);

  // Two notes hold "fees": one a page, in the same order every time.
  const first = await call("infino_find", { query: "fees", limit: 1 });
  assert.ok(first.ok, first.text);
  assert.deepEqual([first.body.total, first.body.truncated, first.body.next_skip], [2, true, 1]);
  const second = await call("infino_find", { query: "fees", limit: 1, skip: first.body.next_skip });
  assert.ok(second.ok, second.text);
  assert.deepEqual([second.body.total, second.body.skip, second.body.truncated], [2, 1, undefined]);
  assert.deepEqual([...first.body.matches, ...second.body.matches].map((m) => m.note_id).sort(), [
    "n1",
    "n2",
  ]);
  const past = await call("infino_find", { query: "fees", limit: 1, skip: 5 });
  assert.ok(past.ok, past.text);
  assert.deepEqual([past.body.matches, "total" in past.body], [[], false]);
});

test("a local table's shape is read from the indexes its schema declares", () => {
  const fields = [
    { id: 1, name: "session_id", type: "utf8", nullable: false },
    { id: 2, name: "content", type: "large_utf8", nullable: false, index: { kind: "fts" } },
    { id: 3, name: "tool_result", type: "large_utf8", nullable: false, index: { kind: "fts" } },
    { id: 4, name: "raw", type: "large_utf8", nullable: false },
    { id: 5, name: "embedding", type: "vector", dim: 384, nullable: false, index: { kind: "vector" } },
  ];
  const asked = [];
  const local = new LocalTables({
    listTables: () => ["turns"],
    schema: (table) => (asked.push(table), { fields }),
    querySql: () => [],
  });
  assert.deepEqual(local.names(), ["turns"]);
  const shape = local.shape("turns");
  // Long text no index covers is not taken for searchable.
  assert.deepEqual(shape.textColumns, ["content", "tool_result"]);
  assert.equal(shape.textColumnsInferred, false);
  assert.equal(shape.primaryText, "content");
  // The vector column is the one the schema indexes: this server's embedder embeds a query for it.
  assert.equal(shape.vectorColumn, "embedding");
  // A session is a document, each row's line read from every full-text column.
  assert.deepEqual(shape.document, {
    pathColumn: "session_id",
    textColumn: "content",
    orderColumn: null,
    textColumns: ["content", "tool_result"],
  });
  // Read afresh on every call, so a table changed since is read as it is.
  local.shape("turns");
  assert.deepEqual(asked, ["turns", "turns"]);
  assert.equal(local.reranksOnRead, false);
});
