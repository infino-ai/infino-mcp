// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// A fixed table (INFINO_MCP_TABLE) on Infino Cloud, end to end: the built
// server spawned over stdio against a local stand-in for the service that
// answers the binding too (it speaks Arrow), so a call is followed through
// both ways the server reaches the service. Covers what the host can say of
// the fixed table (its main text column, INFINO_MCP_TEXT_COLUMN) and where
// infino_read is offered, on an account with the agent tools on. Requires
// `npm run build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn as spawnProcess } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// The Arrow the binding itself reads with.
const require = createRequire(import.meta.url);
const arrow = createRequire(require.resolve("@infino-ai/infino"))("apache-arrow");

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

// --- the stand-in service ---------------------------------------------------------

/** The tables the stand-in can hold, each column as [name, type, index?]:
 * traces, whose words sit in two full-text columns and whose card calls
 * `content` its prose; docs, which holds documents (rows sharing a `path`);
 * and accounts, with no text at all. None has a vector column. */
const TABLES = {
  traces: {
    columns: [
      ["trace_id", "utf8"],
      ["content", "large_utf8", "fts"],
      ["tool_result", "large_utf8", "fts"],
    ],
    textColumn: "content",
  },
  docs: {
    columns: [
      ["path", "utf8"],
      ["body", "large_utf8", "fts"],
    ],
  },
  accounts: {
    columns: [
      ["account_id", "utf8"],
      ["kind", "utf8"],
    ],
  },
};

/** A table's columns as the service's schema route describes them. */
const descriptors = (name) => TABLES[name].columns.map(([column, type]) => ({ name: column, type }));
/** A table's schema document, as the binding reads it. */
const schemaDocument = (name) => ({
  schema_id: 1,
  last_field_id: TABLES[name].columns.length,
  max_fields: 1000,
  max_depth: 4,
  tombstoned: [],
  fields: TABLES[name].columns.map(([column, type, index], i) => ({
    id: i + 1,
    name: column,
    type,
    nullable: false,
    ...(index ? { index: { kind: index } } : {}),
  })),
});
/** A table's Arrow schema, as the binding opens it. */
const arrowSchema = (name) =>
  new arrow.Schema(
    TABLES[name].columns.map(
      ([column, type]) =>
        new arrow.Field(column, type === "large_utf8" ? new arrow.LargeUtf8() : new arrow.Utf8(), false),
    ),
  );
/** A table's card, for a table the optimizer has described. */
const cardOf = (name) => ({
  table: name,
  rows: 3,
  ...(TABLES[name].textColumn ? { text_column: TABLES[name].textColumn } : {}),
  schema: TABLES[name].columns.map(([column, , index], i) => ({
    name: column,
    index: index ?? (i === 0 ? "key" : "scalar"),
    count: 3,
  })),
});

/** The routes an account reaches only with its agent tools on. */
const AGENT_ROUTES = new Set([
  "table_card",
  "join_keys",
  "hydrate",
  "validate",
  "page",
  "fetch",
  "sub_agent",
  "graph_expand",
  "graph_facts",
  "cite",
  "remember",
  "recall",
]);

/** The table a statement's search function names, else its first FROM. */
const tableIn = (query) =>
  /(?:token_match|bm25_search)\('(\w+)'/.exec(query)?.[1] ?? /from\s+"?(\w+)/i.exec(query)?.[1];

/** A stand-in for the service holding `tables`, recording every request with
 * whether the binding made it (it asks for Arrow). With the agent tools off
 * (`features`), an agent route answers 403 as the service does. */
async function standIn({ features = { agent_apis: true }, tables = Object.keys(TABLES) } = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://stand-in");
      const route = url.pathname.replace(/^\/v1\//, "").replace(/\/catalog$/, "");
      const binding = /arrow/.test(req.headers.accept ?? "");
      const body = raw ? JSON.parse(raw) : null;
      const table =
        body?.table_name ?? body?.table ?? url.searchParams.get("table") ?? tableIn(body?.query ?? "");
      seen.push({ route, binding, table, body });
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      /** Rows, as Arrow to the binding and as JSON to everyone else. */
      const rows = (found, wrap = (r) => r) => {
        if (!binding) return send(200, wrap(found));
        res.writeHead(200, { "content-type": "application/vnd.apache.arrow.stream" });
        res.end(arrow.tableToIPC(arrow.tableFromJSON(found), "stream"));
      };
      if (route === "account/features") return send(200, features);
      if (AGENT_ROUTES.has(route) && !features.agent_apis) {
        return send(403, { error: "the agent APIs are not enabled for this account" });
      }
      if (route === "list_tables") return send(200, tables);
      const held = table !== undefined && tables.includes(table);
      if (route === "schema") {
        if (!held) return send(404, { error: `table ${table} not found` });
        if (!binding) return send(200, descriptors(table));
        if (body.encoding === "document") return send(200, schemaDocument(table));
        res.writeHead(200, { "content-type": "application/vnd.apache.arrow.stream" });
        return res.end(arrow.tableToIPC(new arrow.Table(arrowSchema(table)), "stream"));
      }
      if (route === "table_card") {
        return held && TABLES[table].textColumn
          ? send(200, { card: cardOf(table) })
          : send(404, { error: `no card for table ${table}: it has not been optimized yet` });
      }
      if (route === "hydrate") return send(404, { error: "no hydrate job for the table" });
      if (route === "join_keys") return send(200, { joins: [] });
      if (route === "validate") return send(200, { valid: true });
      if (route === "count") return send(200, { count: 2 });
      if (["bm25_search", "hybrid_search", "token_match", "exact_match"].includes(route)) {
        return rows([{ trace_id: "t1", [body.field_name ?? body.text_field]: "a hit", score: 1.5 }]);
      }
      if (route === "query_sql") {
        const found = body.query.includes("token_match(")
          ? [{ __infino_total: 1, trace_id: "t1", content: "held", tool_result: "held" }]
          : body.query.includes(" path ") || body.query.includes('"path"')
            ? []
            : [{ served: table ?? "none" }];
        return rows(found, (r) =>
          body.validate || body.rerank ? { rows: r, validation: { valid: true } } : r,
        );
      }
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => server.close());
  return { seen, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

const ENV = {
  INFINO_API_KEY: "inf_test",
  INFINO_MCP_TABLE: "",
  INFINO_MCP_SCOPE: "",
  INFINO_MCP_TEXT_COLUMN: "",
  INFINO_MCP_API_TOOLS: "",
  INFINO_MCP_READ_ONLY: "",
};

/** The server spawned with `env` against a stand-in made with `options`. */
async function serve(env = {}, options = {}) {
  const svc = await standIn(options);
  const client = new Client({ name: "hosted-fixed-table", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, ...ENV, INFINO_MCP_URI: svc.uri, ...env },
    stderr: "pipe",
  });
  const log = { stderr: "" };
  transport.stderr.on("data", (chunk) => (log.stderr += chunk));
  await client.connect(transport);
  after(() => client.close());
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  /** One tool call, and what the service was asked by it. */
  const call = async (name, args) => {
    const before = svc.seen.length;
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    const ok = !result.isError;
    return { ok, text, body: ok ? JSON.parse(text) : null, asked: svc.seen.slice(before) };
  };
  return { client, svc, call, log, tools, instructions: client.getInstructions() };
}

/** The server started with `env` against a stand-in, which must stop before
 * it serves: its exit code and what it said. */
async function stopped(env, options = {}) {
  const svc = await standIn(options);
  const child = spawnProcess(process.execPath, [SERVER], {
    env: { ...process.env, ...ENV, INFINO_MCP_URI: svc.uri, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { code, stdout, stderr };
}

const TRACES = { INFINO_MCP_TABLE: "traces" };
const BY_RESULT = { ...TRACES, INFINO_MCP_TEXT_COLUMN: "tool_result" };
/** The last request a call made of `route`. */
const last = (made, route) => made.asked.findLast((r) => r.route === route);

// --- the main text column, with the agent tools on -----------------------------------

test("with the agent tools on, the default column is the card's unless the host names one", async () => {
  const carded = await serve(TRACES);
  const counted = await carded.call("infino_count", { table: "traces", query: "timeout" });
  assert.ok(counted.ok, counted.text);
  assert.equal(last(counted, "count").body.field_name, "content");

  const { call, tools, instructions } = await serve({ ...BY_RESULT, INFINO_MCP_API_TOOLS: "1" });
  for (const [name, args, route] of [
    ["infino_count", { table: "traces", query: "timeout" }, "count"],
    ["infino_token_match", { table: "traces", query: "timeout" }, "token_match"],
    ["infino_keyword_search", { table: "traces", query: "timeout" }, "bm25_search"],
    ["infino_exact_match", { table: "traces", value: "timeout" }, "exact_match"],
  ]) {
    const made = await call(name, args);
    assert.ok(made.ok, `${name}: ${made.text}`);
    assert.equal(last(made, route).body.field_name, "tool_result", name);
  }
  // A find, the search the service runs for a question, and the check of a
  // result all read the same column.
  const found = await call("infino_find", { query: "timeout" });
  assert.equal(found.body.column, "tool_result");
  assert.match(
    last(found, "query_sql").body.query,
    /token_match\('traces', 'tool_result', 'timeout', 'and'\)/,
  );
  const asked = await call("infino_hybrid_search", { query: "timeout", question: "what timed out?" });
  assert.ok(asked.ok, asked.text);
  assert.equal(last(asked, "bm25_search").body.field_name, "tool_result");
  const checked = await call("infino_validate", { question: "what timed out?", statement: "s", rows: [] });
  assert.ok(checked.ok, checked.text);
  assert.match(JSON.stringify(last(checked, "validate").body), /"tool_result"/);

  assert.match(
    tools.get("infino_find").description,
    /^Every row of traces whose tool_result holds every word/,
  );
  assert.match(tools.get("infino_sql").description, /token_match\('traces','tool_result','terms','and'\)/);
  assert.match(instructions, /infino_find - every row whose tool_result holds every word/);

  // Another table of the database keeps the column its own shape picks.
  const other = await call("infino_count", { table: "docs", query: "timeout" });
  assert.equal(last(other, "count").body.field_name, "body");
});

test("with the agent tools on, a column the fixed table cannot search by stops the server", async () => {
  const { code, stdout, stderr } = await stopped({ ...TRACES, INFINO_MCP_TEXT_COLUMN: "trace_id" });
  assert.equal(code, 1, stderr);
  assert.match(
    stderr,
    /INFINO_MCP_TEXT_COLUMN=trace_id names a column of traces that is not full-text indexed: its full-text indexed columns are content, tool_result\. The server did not start\./,
  );
  assert.doesNotMatch(stderr, /ready on stdio/);
  assert.equal(stdout, "");
});

// --- infino_read, with the agent tools on --------------------------------------------

/** What a server tells a client names infino_read only where it is offered. */
function assertReadNamedOnlyIfOffered({ tools, instructions }, where) {
  const told = [instructions, ...[...tools.values()].map((t) => t.description)].join("\n");
  if (!tools.has("infino_read")) assert.doesNotMatch(told, /infino_read/, where);
}

test("with the agent tools on, infino_read is offered only where a table in reach holds documents", async () => {
  // A database none of whose tables holds documents.
  const records = { tables: ["traces", "accounts"] };
  for (const scope of ["", "database", "table"]) {
    const served = await serve({ ...TRACES, INFINO_MCP_SCOPE: scope }, records);
    assert.ok(served.tools.has("infino_find"), scope);
    assert.ok(!served.tools.has("infino_read"), scope);
    assertReadNamedOnlyIfOffered(served, scope);
  }
  // A table beside the fixed one holds them: offered, but not to a session
  // held to the fixed table.
  for (const [scope, offered] of [
    ["", true],
    ["database", true],
    ["table", false],
  ]) {
    const served = await serve({ ...TRACES, INFINO_MCP_SCOPE: scope });
    assert.equal(served.tools.has("infino_read"), offered, scope);
    assertReadNamedOnlyIfOffered(served, scope);
  }
  // The fixed table holds them: offered in every scope.
  for (const scope of ["", "database", "table"]) {
    const served = await serve({ INFINO_MCP_TABLE: "docs", INFINO_MCP_SCOPE: scope });
    assert.ok(served.tools.has("infino_read"), scope);
    assert.match(served.instructions, /\n- infino_read - A whole document - every row sharing a path/);
  }
});

// --- a hybrid search of a table with no vectors ---------------------------------------

test("on Infino Cloud a hybrid search of a table with no vector column ranks by keyword and says so", async () => {
  const NOTE = "traces has no vector column, so this is ranked by keyword matching alone";
  for (const features of [{ agent_apis: true }, { agent_apis: false }]) {
    const where = JSON.stringify(features);
    const { call } = await serve({}, { features });
    const hybrid = await call("infino_hybrid_search", { table: "traces", query: "timeout", mode: "and" });
    assert.ok(hybrid.ok, `${where}: ${hybrid.text}`);
    assert.deepEqual(
      [hybrid.body.column, hybrid.body.ranking, hybrid.body.note, hybrid.body.score_kind],
      ["content", "keyword", NOTE, "bm25 relevance: higher is better"],
      where,
    );
    assert.equal(hybrid.body.results.length, 1, where);
    // The keyword half alone, run by the binding with the call's own mode;
    // nothing was embedded and no search by meaning was asked for.
    const search = last(hybrid, "bm25_search");
    assert.ok(search.binding, where);
    assert.deepEqual([search.body.field_name, search.body.mode], ["content", "and"], where);
    assert.ok(!hybrid.asked.some((r) => ["hybrid_search", "vector_search"].includes(r.route)), where);

    const several = await call("infino_hybrid_search", { table: "traces", queries: ["a", "b"] });
    assert.deepEqual(
      several.body.results.map((r) => [r.query, r.ranking, r.note]),
      [
        ["a", "keyword", NOTE],
        ["b", "keyword", NOTE],
      ],
      where,
    );
  }
});

test("a keyword-only ranking is reported in the field the search for a question already uses", async () => {
  const { call } = await serve();
  const args = { table: "traces", query: "timeout" };
  // The search the service runs for a question, unchanged: `ranking` says
  // the keyword half ran alone.
  const asked = await call("infino_hybrid_search", { ...args, question: "what timed out?" });
  assert.ok(asked.ok, asked.text);
  assert.ok(!last(asked, "bm25_search").binding);
  assert.deepEqual(Object.keys(asked.body), [
    "table",
    "query",
    "score_kind",
    "ranking",
    "results",
    "took_ms",
  ]);
  // The search this server runs says it in the same field, with the same
  // value and the same kind of score, and adds why.
  const plain = await call("infino_hybrid_search", args);
  assert.equal(plain.body.ranking, asked.body.ranking);
  assert.equal(plain.body.ranking, "keyword");
  assert.ok(asked.body.score_kind.endsWith(plain.body.score_kind), asked.body.score_kind);
});

test("with no fixed table the tables' columns are not read at startup, so infino_read stays offered", async () => {
  for (const scope of ["", "database"]) {
    const { tools, svc } = await serve({ INFINO_MCP_SCOPE: scope }, { tables: ["traces", "accounts"] });
    assert.ok(tools.has("infino_read"), scope);
    // Deciding would take a schema read per table that startup does not make.
    assert.ok(!svc.seen.some((r) => r.route === "schema"), scope);
  }
});
