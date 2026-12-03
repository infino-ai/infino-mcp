// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Where infino_read is offered: only where a table the session reaches may
// hold documents, decided from what startup already read. The rule itself,
// and then end to end on a local catalog, where the fixed table and the
// tables beside it are read from their schemas. Requires `npm run build`
// first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DataPlane } from "../dist/platform/data.js";
import { tableShapeFrom } from "../dist/platform/table-shape.js";
import { readOffered } from "../dist/tools/context.js";
import { OTHER_TABLES_LISTED, readDatabaseTables } from "../dist/tools/table-text.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

// --- the rule ---------------------------------------------------------------------

const RECORDS = [
  { name: "note_id", type: "utf8" },
  { name: "body", type: "large_utf8" },
];
const DOCUMENTS = [
  { name: "path", type: "utf8" },
  { name: "body", type: "large_utf8" },
];
const described = (fields) => ({ shape: tableShapeFrom("t", fields) });
const tables = (documents) => ({ pages: false, others: [], otherCount: 1, documents });

test("infino_read is offered where a table in reach may hold documents, and wherever that is not known", () => {
  // No fixed table, or one startup could not describe: not known.
  assert.equal(readOffered({}), true);
  assert.equal(readOffered({ table: "t", scope: "table" }), true);
  // The fixed table holds documents.
  assert.equal(readOffered({ described: described(DOCUMENTS), table: "t", scope: "table" }), true);
  assert.equal(readOffered({ described: described(DOCUMENTS), tables: tables(false), table: "t" }), true);
  // It holds none: held to it, there is nothing to read.
  assert.equal(readOffered({ described: described(RECORDS), table: "t", scope: "table" }), false);
  assert.equal(
    readOffered({ described: described(RECORDS), tables: tables(true), table: "t", scope: "table" }),
    false,
  );
  // Outside the table scope the tables beside it decide, where they were read.
  for (const scope of [undefined, "account", "database"]) {
    assert.equal(
      readOffered({ described: described(RECORDS), tables: tables(true), table: "t", scope }),
      true,
    );
    assert.equal(
      readOffered({ described: described(RECORDS), tables: tables(false), table: "t", scope }),
      false,
    );
    assert.equal(
      readOffered({ described: described(RECORDS), tables: tables(undefined), table: "t", scope }),
      true,
    );
    assert.equal(readOffered({ described: described(RECORDS), table: "t", scope }), true);
  }
});

/** A DataPlane over a stand-in holding `schemas` (a table whose schema is
 * null cannot be read), counting its requests. */
function plane(schemas) {
  const asked = [];
  const fetchImpl = async (input, init) => {
    const route = new URL(input).pathname.split("/")[2];
    const body = init?.body ? JSON.parse(init.body) : {};
    asked.push(route);
    const json = (status, value) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (route === "list_tables") return json(200, Object.keys(schemas));
    if (route === "schema") {
      return schemas[body.table_name] ? json(200, schemas[body.table_name]) : json(500, { error: "down" });
    }
    return json(404, { error: "no card" });
  };
  const data = new DataPlane({
    account: { baseUrl: "https://stand-in.test", apiKey: "inf_test" },
    database: "main",
    clientOptions: { fetch: fetchImpl },
  });
  return { data, asked };
}
const why = (err) => String(err?.message ?? err);

test("the read of the tables beside the fixed one says whether any holds documents, when it can", async () => {
  const beside = async (schemas, fixedDescribed = true) => {
    const { data } = plane({ fixed: RECORDS, ...schemas });
    return (await readDatabaseTables(data, "fixed", Promise.resolve(fixedDescribed), why))?.documents;
  };
  assert.equal(await beside({}), false);
  assert.equal(await beside({ a: RECORDS, b: RECORDS }), false);
  assert.equal(await beside({ a: RECORDS, b: DOCUMENTS }), true);
  // A table that could not be read may hold them: not known, unless another does.
  assert.equal(await beside({ a: RECORDS, b: null }), undefined);
  assert.equal(await beside({ a: DOCUMENTS, b: null }), true);
  // So may a table past the ones whose columns are read.
  const many = Object.fromEntries(
    Array.from({ length: OTHER_TABLES_LISTED + 1 }, (_, i) => [`t${String(i).padStart(2, "0")}`, RECORDS]),
  );
  assert.equal(await beside(many), undefined);
  assert.equal(await beside({ ...many, t00: DOCUMENTS }), true);
  // Where the tables beside it are not listed, nothing is said, and no
  // schema is read to find out.
  assert.equal(await beside({ a: DOCUMENTS }, false), undefined);
  const unlisted = plane({ a: DOCUMENTS, b: RECORDS });
  await readDatabaseTables(unlisted.data, undefined, Promise.resolve(false), why);
  assert.ok(!unlisted.asked.includes("schema"), unlisted.asked.join(", "));
});

// --- a local catalog, end to end --------------------------------------------------

/** The built server over stdio on `dir`, with `env`. */
async function serve(dir, env = {}) {
  const client = new Client({ name: "read-offered", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: {
      ...process.env,
      INFINO_MCP_URI: dir,
      INFINO_API_KEY: "",
      INFINO_MCP_TABLE: "",
      INFINO_MCP_SCOPE: "",
      INFINO_MCP_TEXT_COLUMN: "",
      ...env,
    },
    stderr: "pipe",
  });
  await client.connect(transport);
  after(() => client.close());
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    return { ok: !result.isError, text, body: result.isError ? null : JSON.parse(text) };
  };
  return { client, tools, call, instructions: client.getInstructions() };
}

const dir = mkdtempSync(join(tmpdir(), "infino-mcp-read-offered-"));
after(() => rmSync(dir, { recursive: true, force: true }));
/** Make `table` in the folder, through the server's own write tools. */
async function make(table, columns, documents) {
  const { call, client } = await serve(dir);
  for (const [name, args] of [
    ["infino_create_table", { table, columns }],
    ["infino_add_documents", { table, documents }],
  ]) {
    const made = await call(name, args);
    assert.ok(made.ok, made.text);
  }
  await client.close();
}
await make("notes", { note_id: "utf8", body: "large_utf8" }, [{ note_id: "n1", body: "a note on fees" }]);
await make("counts", { name: "utf8", kind: "utf8" }, [{ name: "a", kind: "b" }]);

const NOTES = { INFINO_MCP_TABLE: "notes" };
/** Every tool a server names in what it tells a client is one it offers. */
function assertNamesOnlyOffered({ tools, instructions }) {
  const told = [instructions, ...[...tools.values()].map((t) => t.description)].join("\n");
  for (const [name] of told.matchAll(/\binfino_[a-z_]+\b/g)) {
    // The writes are named in the general text whether or not they are in
    // this list; what matters here is the read.
    if (name === "infino_read") assert.ok(tools.has(name), "infino_read is named and not offered");
  }
}

test("on a catalog where no table holds documents infino_read is not offered, and nothing names it", async () => {
  for (const env of [NOTES, { ...NOTES, INFINO_MCP_SCOPE: "table" }, { INFINO_MCP_TABLE: "counts" }]) {
    const served = await serve(dir, env);
    assert.ok(served.tools.has("infino_find"), JSON.stringify(env));
    assert.ok(!served.tools.has("infino_read"), JSON.stringify(env));
    assertNamesOnlyOffered(served);
  }
});

test("once a table holds documents infino_read is offered, except to a session held to a table without any", async () => {
  await make("pages", { path: "utf8", body: "large_utf8" }, [
    { path: "a.md", body: "first line" },
    { path: "a.md", body: "second line" },
  ]);
  // The fixed table has none, a table beside it does.
  const beside = await serve(dir, NOTES);
  assert.ok(beside.tools.has("infino_read"));
  assert.match(
    beside.tools.get("infino_read").description,
    / notes, the table this server is set to, holds no documents/,
  );
  const read = await beside.call("infino_read", { table: "pages", paths: ["a.md"] });
  assert.ok(read.ok, read.text);
  assert.equal(read.body.files[0].lines, "1: first line\n2: second line");
  // The fixed table has them, in either scope.
  for (const scope of ["", "table"]) {
    const fixed = await serve(dir, { INFINO_MCP_TABLE: "pages", INFINO_MCP_SCOPE: scope });
    assert.ok(fixed.tools.has("infino_read"), scope);
    assert.match(fixed.instructions, /\n- infino_read - A whole document - every row sharing a path/);
  }
  // Held to a table without any, the table beside it is out of reach.
  const held = await serve(dir, { ...NOTES, INFINO_MCP_SCOPE: "table" });
  assert.ok(!held.tools.has("infino_read"));
  assertNamesOnlyOffered(held);
});
