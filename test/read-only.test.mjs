// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Read-only mode (INFINO_MCP_READ_ONLY), end to end: the built server spawned
// over stdio on a local catalog and against a local stand-in for Infino
// Cloud, so what a client is offered and what a refused write leaves behind
// are checked as a client sees them. Requires `npm run build` first (the
// pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn as spawnProcess } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

const WRITE_TOOLS = [
  "infino_create_database",
  "infino_create_table",
  "infino_drop_table",
  "infino_add_documents",
  "infino_update_documents",
  "infino_delete_documents",
];

/** The built server over stdio with `env`, and what it wrote to stderr. */
async function spawn(env) {
  const client = new Client({ name: "read-only", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, ...env },
    stderr: "pipe",
  });
  const log = { stderr: "" };
  transport.stderr.on("data", (chunk) => (log.stderr += chunk));
  await client.connect(transport);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    return { ok: !result.isError, text, body: result.isError ? null : JSON.parse(text) };
  };
  return { client, call, log };
}

test("on a local catalog the write tools are gone, a write through SQL is refused and a read works", async () => {
  const dir = mkdtempSync(join(tmpdir(), "infino-mcp-read-only-"));
  after(() => rmSync(dir, { recursive: true, force: true }));

  // The catalog is filled by a server as it is by default, then served read-only.
  const writer = await spawn({ INFINO_MCP_URI: dir });
  try {
    const made = await writer.call("infino_create_table", {
      table: "notes",
      columns: { id: "utf8", body: "large_utf8" },
    });
    assert.ok(made.ok, made.text);
    const added = await writer.call("infino_add_documents", {
      table: "notes",
      documents: [
        { id: "a", body: "the first note" },
        { id: "b", body: "the second note" },
      ],
    });
    assert.ok(added.ok, added.text);
    assert.match(writer.log.stderr, /read-only: off/);
  } finally {
    await writer.client.close();
  }

  const reader = await spawn({ INFINO_MCP_URI: dir, INFINO_MCP_READ_ONLY: "1" });
  try {
    const { tools } = await reader.client.listTools();
    const names = tools.map((t) => t.name);
    for (const name of WRITE_TOOLS) assert.ok(!names.includes(name), `${name} is offered`);
    for (const name of [
      "infino_list_tables",
      "infino_describe_table",
      "infino_keyword_search",
      "infino_sql",
    ]) {
      assert.ok(names.includes(name), `${name} is missing`);
    }
    // Everything still offered says it only reads.
    for (const tool of tools) {
      assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} is not annotated read-only`);
      assert.equal(tool.annotations.destructiveHint, false, `${tool.name} is annotated destructive`);
    }
    const sql = tools.find((t) => t.name === "infino_sql");
    assert.match(sql.description, /This server is read-only/);
    assert.doesNotMatch(sql.description, /DDL\/DML included/);

    const instructions = reader.client.getInstructions();
    assert.match(instructions, /This server is read-only/);
    assert.doesNotMatch(instructions, /Writing data/);
    assert.doesNotMatch(instructions, /infino_(?:create|add|update|delete|drop)_/);
    assert.match(reader.log.stderr, /read-only: on/);

    const count = () => reader.call("infino_sql", { query: "SELECT COUNT(*) AS n FROM notes" });
    const before = await count();
    assert.ok(before.ok, before.text);
    assert.equal(Number(before.body.rows[0].n), 2);

    for (const [query, word] of [
      ["DELETE FROM notes WHERE id = 'a'", "DELETE"],
      ["INSERT INTO notes (id, body) VALUES ('c', 'a third')", "INSERT"],
      ["DROP TABLE notes", "DROP"],
      ["CREATE TABLE more AS SELECT * FROM notes", "CREATE"],
      ["/* a read */ UPDATE notes SET body = 'x'", "UPDATE"],
      ["WITH gone AS (SELECT id FROM notes) DELETE FROM notes WHERE id IN (SELECT id FROM gone)", "DELETE"],
      ["SELECT * INTO copy FROM notes", "INTO"],
    ]) {
      const refused = await reader.call("infino_sql", { query });
      assert.ok(!refused.ok, `${query} ran`);
      assert.match(refused.text, /sql refused: this server is read-only/);
      assert.ok(refused.text.includes(`names ${word}.`), refused.text);
      assert.match(refused.text, /Nothing was sent or run/);
    }

    // The table is as it was, and a write word inside quoted text is no write.
    const afterwards = await count();
    assert.equal(Number(afterwards.body.rows[0].n), 2);
    assert.deepEqual((await reader.call("infino_list_tables", {})).body.tables, ["notes"]);
    const quoted = await reader.call("infino_sql", {
      query: "SELECT id FROM notes WHERE body = 'delete me'",
    });
    assert.ok(quoted.ok, quoted.text);
    assert.deepEqual(quoted.body.rows, []);

    // A tool that is not listed cannot be called by name either.
    const dropped = await reader.client
      .callTool({ name: "infino_drop_table", arguments: { table: "notes" } })
      .then(
        (r) => r,
        (err) => ({ isError: true, content: [{ text: String(err) }] }),
      );
    assert.ok(dropped.isError);
    assert.deepEqual((await reader.call("infino_list_tables", {})).body.tables, ["notes"]);
  } finally {
    await reader.client.close();
  }
});

test("off, 0 and a blank value leave the server as it is by default", async () => {
  for (const value of ["off", "0", " No ", ""]) {
    const off = await spawn({ INFINO_MCP_URI: "memory://", INFINO_MCP_READ_ONLY: value });
    try {
      const names = (await off.client.listTools()).tools.map((t) => t.name);
      for (const name of WRITE_TOOLS) assert.ok(names.includes(name), `${name} is missing with "${value}"`);
      assert.match(off.client.getInstructions(), /Writing data, in order/);
      assert.match(off.log.stderr, /read-only: off/);
    } finally {
      await off.client.close();
    }
  }
});

test("on turns it on, as 1, true and yes do", async () => {
  for (const value of ["on", " ON ", "yes"]) {
    const on = await spawn({ INFINO_MCP_URI: "memory://", INFINO_MCP_READ_ONLY: value });
    try {
      const names = (await on.client.listTools()).tools.map((t) => t.name);
      for (const name of WRITE_TOOLS) assert.ok(!names.includes(name), `${name} is offered with "${value}"`);
      assert.match(on.client.getInstructions(), /This server is read-only/);
      assert.match(on.log.stderr, /read-only: on/);
    } finally {
      await on.client.close();
    }
  }
});

test("a value that is neither on nor off stops the server at startup and says why", async () => {
  // No client: the server must exit before it serves anything, never start with writes on.
  const child = spawnProcess(process.execPath, [SERVER], {
    env: { ...process.env, INFINO_MCP_URI: "memory://", INFINO_MCP_READ_ONLY: "enabled" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 1);
  assert.match(stderr, /INFINO_MCP_READ_ONLY=enabled is not understood: set it to 1, true, yes or on/);
  assert.match(stderr, /0, false, no or off/);
  assert.doesNotMatch(stderr, /ready on stdio/);
  assert.equal(stdout, "");
});

/** A stand-in for Infino Cloud with the account's features on, recording
 * every request made of it. */
async function standIn() {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://stand-in");
      const route = url.pathname.replace(/^\/v1\//, "").replace(/\/catalog$/, "");
      seen.push({ method: req.method, route });
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (route === "account/features") return send(200, { agent_apis: true });
      if (route === "list_tables") return send(200, ["notes"]);
      if (route === "query_sql") return send(200, [{ n: 2 }]);
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, server, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

test("on an Infino Cloud account a load and its cancel are gone and a write through SQL makes no request", async () => {
  const svc = await standIn();
  const reader = await spawn({
    INFINO_MCP_URI: svc.uri,
    INFINO_API_KEY: "inf_test",
    INFINO_MCP_READ_ONLY: "true",
  });
  after(() => svc.server.close());
  try {
    const { tools } = await reader.client.listTools();
    const names = tools.map((t) => t.name);
    for (const name of [...WRITE_TOOLS, "infino_hydrate", "infino_hydrate_cancel"])
      assert.ok(!names.includes(name), `${name} is offered`);
    // The account's read tools are all still there, the status of a load among them.
    for (const name of [
      "infino_hydrate_status",
      "infino_list_databases",
      "infino_find",
      "infino_read",
      "infino_join_keys",
      "infino_sql",
    ]) {
      assert.ok(names.includes(name), `${name} is missing`);
    }
    for (const tool of tools) {
      assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} is not annotated read-only`);
    }
    assert.match(reader.client.getInstructions(), /This server is read-only/);

    const asked = svc.seen.length;
    for (const args of [
      { query: "DELETE FROM notes" },
      { query: "INSERT INTO notes SELECT * FROM {{q}}", embed: { q: "anything" } },
      { query: "DROP TABLE notes", database: "archive" },
    ]) {
      const refused = await reader.call("infino_sql", args);
      assert.ok(!refused.ok, `${args.query} ran`);
      assert.match(refused.text, /sql refused: this server is read-only/);
    }
    assert.equal(svc.seen.length, asked, "a refused write reached the service");
  } finally {
    await reader.client.close();
  }
});

test("on an Infino Cloud account a batch of writes through SQL makes no request either", async () => {
  const svc = await standIn();
  const reader = await spawn({
    INFINO_MCP_URI: svc.uri,
    INFINO_API_KEY: "inf_test",
    INFINO_MCP_READ_ONLY: "true",
  });
  after(() => svc.server.close());
  try {
    const asked = svc.seen.length;
    for (const database of [undefined, "archive"]) {
      const batch = await reader.call("infino_sql", {
        queries: ["DELETE FROM notes", "INSERT INTO notes SELECT * FROM {{q}}", "DROP TABLE notes"],
        embed: { q: "anything" },
        ...(database ? { database } : {}),
      });
      assert.ok(batch.ok, batch.text);
      assert.equal(batch.body.results.length, 3);
      for (const entry of batch.body.results) {
        assert.deepEqual(Object.keys(entry), ["query", "error"]);
        assert.match(entry.error, /sql refused: this server is read-only/);
        assert.match(entry.error, /Nothing was sent or run/);
      }
    }
    assert.equal(svc.seen.length, asked, "a refused write reached the service");
  } finally {
    await reader.client.close();
  }
});
