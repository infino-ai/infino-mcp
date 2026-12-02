// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The text column a full-text search reads when the call names none, end to
// end on a local catalog: the table's full-text indexed column, never a text
// column picked by its type alone. Requires `npm run build` first (the
// pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

/** A folder holding two tables: logs, whose first text columns (a utf8 and a
 * large_utf8) are not indexed and whose indexed one comes last, and counts,
 * which indexes no column. */
const dir = mkdtempSync(join(tmpdir(), "infino-mcp-text-column-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const client = new Client({ name: "default-text-column", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: {
      ...process.env,
      INFINO_MCP_URI: dir,
      INFINO_API_KEY: "",
      INFINO_MCP_TABLE: "",
      INFINO_MCP_SCOPE: "",
    },
    stderr: "ignore",
  }),
);
after(() => client.close());
const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content[0].text;
  return { ok: !result.isError, text, body: result.isError ? null : JSON.parse(text) };
};
for (const [name, args] of [
  [
    "infino_create_table",
    {
      table: "logs",
      columns: { account: "utf8", raw: "large_utf8", summary: "large_utf8" },
      fts: ["summary"],
    },
  ],
  [
    "infino_add_documents",
    {
      table: "logs",
      documents: [
        { account: "a1", raw: "{}", summary: "the deploy failed on a timeout" },
        { account: "a2", raw: "{}", summary: "the deploy went through" },
      ],
    },
  ],
  ["infino_create_table", { table: "counts", columns: { name: "utf8", n: "int64" } }],
]) {
  const made = await call(name, args);
  assert.ok(made.ok, made.text);
}

test("a search that names no column reads the indexed one, not the first text column", async () => {
  const found = await call("infino_keyword_search", { table: "logs", query: "timeout" });
  assert.ok(found.ok, found.text);
  assert.equal(found.body.results.length, 1);
  assert.equal(found.body.results[0].summary, "the deploy failed on a timeout");

  const matched = await call("infino_token_match", { table: "logs", query: "deploy" });
  assert.ok(matched.ok, matched.text);
  assert.equal(matched.body.column, "summary");

  const counted = await call("infino_count", { table: "logs", query: "deploy" });
  assert.ok(counted.ok, counted.text);
  assert.deepEqual([counted.body.column, counted.body.count], ["summary", 2]);
});

test("a table that indexes no text column is refused with the way on, not guessed at", async () => {
  for (const [name, op] of [
    ["infino_keyword_search", "keyword_search"],
    ["infino_hybrid_search", "hybrid_search"],
    ["infino_token_match", "token_match"],
    ["infino_count", "count"],
  ]) {
    const refused = await call(name, { table: "counts", query: "deploy" });
    assert.ok(!refused.ok, name);
    assert.equal(
      refused.text,
      `${op}: no column of 'counts' is full-text indexed, so there is no column to search by default. ` +
        "Pass 'column' to name one, or query the table with infino_sql.",
    );
  }
});

test("a column the call names is searched as named, indexed or not", async () => {
  const named = await call("infino_keyword_search", { table: "logs", query: "timeout", column: "summary" });
  assert.ok(named.ok, named.text);
  assert.equal(named.body.results.length, 1);
  // One no index covers goes to the engine as asked, which says so itself.
  for (const [table, column] of [
    ["logs", "raw"],
    ["counts", "name"],
  ]) {
    const unindexed = await call("infino_keyword_search", { table, query: "timeout", column });
    assert.ok(!unindexed.ok, column);
    assert.match(unindexed.text, /^keyword_search failed: /);
    assert.doesNotMatch(unindexed.text, /no column of/);
  }
});
