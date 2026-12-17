// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// A fixed table (INFINO_MCP_TABLE) on Infino Cloud, end to end: the built
// server spawned over stdio against a local stand-in for the service that
// answers the binding too (it speaks Arrow), so a call is followed through
// both ways the server reaches the service. Covers what the host can say of
// the fixed table (its main text column, INFINO_MCP_TEXT_COLUMN), where
// infino_read is offered, a fixed table on an account without the agent
// tools (served through the binding, with no agent route asked for), and the
// tool list each kind of connection offers by default. Requires `npm run
// build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn as spawnProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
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

/** The one statement a find sends for traces, whose words can sit in either
 * of two full-text columns: each column's matches by row id, grouped so a
 * row counts once with a flag per column that held the words, joined to the
 * table for the first `limit` rows, in a fixed order. */
const findInBoth = (terms, limit) =>
  "WITH __infino_matched AS (" +
  "SELECT _id AS __infino_id, 0 AS __infino_at, 1 AS __infino_in_0, 0 AS __infino_in_1 " +
  `FROM token_match('traces', 'content', '${terms}', 'and') UNION ALL ` +
  "SELECT _id AS __infino_id, 1 AS __infino_at, 0 AS __infino_in_0, 1 AS __infino_in_1 " +
  `FROM token_match('traces', 'tool_result', '${terms}', 'and')), ` +
  "__infino_found AS (SELECT __infino_id, MIN(__infino_at) AS __infino_at, " +
  "MAX(__infino_in_0) AS __infino_in_0, MAX(__infino_in_1) AS __infino_in_1 " +
  "FROM __infino_matched GROUP BY __infino_id) " +
  "SELECT COUNT(*) OVER () AS __infino_total, f.__infino_in_0, f.__infino_in_1, " +
  'r."trace_id", r."content", r."tool_result" ' +
  'FROM __infino_found f JOIN "traces" r ON r._id = f.__infino_id ' +
  `ORDER BY f.__infino_at, f.__infino_id LIMIT ${limit}`;
/** What the stand-in answers that statement with: two rows of two in all,
 * one holding the words in both columns and one in the second alone. */
const FOUND_IN_BOTH = [
  {
    __infino_total: 2,
    __infino_in_0: 1,
    __infino_in_1: 1,
    trace_id: "t1",
    content: "hit a timeout",
    tool_result: "timeout again",
  },
  {
    __infino_total: 2,
    __infino_in_0: 0,
    __infino_in_1: 1,
    trace_id: "t2",
    content: "ran the build",
    tool_result: "timeout after 30 s",
  },
];
/** How the infino_find description of traces as the fixed table opens. */
const IN_BOTH =
  /^Every row of traces that holds every word of an exact string in one of its full-text columns \(content, tool_result\)/;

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
 * (`features`), an agent route answers 403 as the service does; with
 * `features: null` the features route itself fails. */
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
      if (route === "account/features") {
        return features ? send(200, features) : send(500, { error: "the service is not answering" });
      }
      if (AGENT_ROUTES.has(route) && !features?.agent_apis) {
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
        const found = body.query.includes("__infino_matched")
          ? FOUND_IN_BOTH
          : body.query.includes("token_match(")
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

  const { call, tools, instructions } = await serve(BY_RESULT);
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
  // The search the service runs for a question and the check of a result
  // read the same column. A find names it as the main one, and still
  // matches in every full-text column of the table.
  const found = await call("infino_find", { query: "timeout" });
  assert.equal(found.body.column, "tool_result");
  assert.deepEqual(found.body.columns, ["content", "tool_result"]);
  assert.equal(last(found, "query_sql").body.query, findInBoth("timeout", 500));
  const asked = await call("infino_hybrid_search", { query: "timeout", question: "what timed out?" });
  assert.ok(asked.ok, asked.text);
  assert.equal(last(asked, "bm25_search").body.field_name, "tool_result");
  const checked = await call("infino_validate", { question: "what timed out?", statement: "s", rows: [] });
  assert.ok(checked.ok, checked.text);
  assert.match(JSON.stringify(last(checked, "validate").body), /"tool_result"/);

  assert.match(tools.get("infino_find").description, IN_BOTH);
  assert.match(tools.get("infino_sql").description, /token_match\('traces','tool_result','terms','and'\)/);
  assert.match(
    instructions,
    /infino_find - every row holding every word of an exact phrase in one of content, tool_result,/,
  );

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

// --- a fixed table without the agent tools ---------------------------------------------

const OFF = { features: { agent_apis: false } };
/** The tools that take the agent routes: offered on no account without them,
 * whatever the settings ask for. */
const AGENT_TOOLS = [
  "infino_describe_columns",
  "infino_join_keys",
  "infino_ask",
  "infino_list_databases",
  "infino_hydrate",
  "infino_hydrate_status",
  "infino_hydrate_cancel",
  "infino_page",
  "infino_web_fetch",
  "infino_table_card",
  "infino_validate",
];
/** Every request made of an agent route. On an account without the agent
 * tools each is a 403 at call time, so there must be none. */
const agentRequests = (svc) => svc.seen.filter((r) => AGENT_ROUTES.has(r.route)).map((r) => r.route);
/** Every tool a server names, in its instructions and its descriptions. */
const toolsNamed = ({ tools, instructions }) =>
  new Set(
    [instructions, ...[...tools.values()].map((t) => t.description)].join("\n").match(/\binfino_[a-z_]+\b/g),
  );

test("without the agent tools a fixed table is the default, described from its columns, with no agent route asked", async () => {
  const everything = { INFINO_MCP_ASK: "1", INFINO_MCP_WEB_FETCH: "1" };
  const plain = await serve({}, OFF);
  const served = await serve({ ...TRACES, ...everything }, OFF);
  const { call, tools, instructions, log, svc } = served;

  assert.match(log.stderr, /INFINO_MCP_TABLE=traces is on without the agent tools/);
  assert.doesNotMatch(log.stderr, /INFINO_MCP_TABLE=traces is ignored/);
  assert.match(log.stderr, /ready on stdio .*mode: hosted, .*agent tools: off, .*table: traces\)/);
  // Startup asked the account's features and read the one table, by the
  // binding's schema document, and nothing else.
  assert.deepEqual(
    svc.seen.map((r) => [r.route, r.binding, r.body?.encoding ?? null]),
    [
      ["account/features", false, null],
      ["schema", true, "document"],
    ],
  );

  // The base tools, and the two that read a table by its shape; nothing
  // that takes the agent routes, offered or named.
  assert.deepEqual([...tools.keys()], [...plain.tools.keys(), "infino_find", "infino_read"]);
  for (const name of AGENT_TOOLS) assert.ok(!tools.has(name), name);
  for (const name of toolsNamed(served)) assert.ok(tools.has(name), `${name} is named and not offered`);
  const told = [instructions, ...[...tools.values()].map((t) => t.description)].join("\n");
  assert.doesNotMatch(told, /measured shape|`budget`|`expand`|`database`|grader|Infino Cloud embeds/);

  // The fixed table is the default where a table is read by its shape.
  for (const name of ["infino_find", "infino_read", "infino_hybrid_search"]) {
    const { properties, required = [] } = tools.get(name).inputSchema;
    assert.ok(!required.includes("table"), name);
    assert.match(properties.table.description, /Absent, traces, the table this server is set to\./, name);
    for (const absent of ["question", "expand", "database", "budget"])
      assert.ok(!(absent in properties), name);
  }
  assert.deepEqual(
    Object.keys(tools.get("infino_sql").inputSchema.properties),
    Object.keys(plain.tools.get("infino_sql").inputSchema.properties),
  );
  // Every other tool is as it is without the setting.
  for (const [name, tool] of plain.tools) {
    if (["infino_sql", "infino_hybrid_search"].includes(name)) continue;
    assert.deepEqual(tools.get(name), tool, name);
  }

  // The descriptions and the instructions are written from its columns.
  assert.match(
    tools.get("infino_sql").description,
    /^SQL over traces\(trace_id utf8, content large_utf8, tool_result large_utf8\), the table this server is set to/,
  );
  assert.match(tools.get("infino_sql").description, /Full-text indexed: content, tool_result\. /);
  assert.match(tools.get("infino_find").description, IN_BOTH);
  assert.match(tools.get("infino_hybrid_search").description, /^Ranked search over the rows of traces/);
  assert.match(instructions, /^Infino is serving the traces table, one row per record\. /);

  // A find is one statement through plain SQL, over every full-text column
  // of the table; a read is plain statements too.
  const found = await call("infino_find", { query: "timeout" });
  assert.ok(found.ok, found.text);
  assert.deepEqual([found.body.table, found.body.column, found.body.total], ["traces", "content", 2]);
  assert.deepEqual(found.body.columns, ["content", "tool_result"]);
  assert.deepEqual(
    found.asked.map((r) => [r.route, r.binding]),
    [
      ["schema", true],
      ["query_sql", true],
    ],
  );
  assert.equal(found.asked.at(-1).body.query, findInBoth("timeout", 500));
  const read = await call("infino_read", { table: "docs", paths: ["a.md"] });
  assert.ok(read.ok, read.text);
  assert.ok(read.asked.every((r) => r.binding));

  // The searches, the count and a statement read it by default or by name.
  const hybrid = await call("infino_hybrid_search", { query: "timeout" });
  assert.deepEqual(
    [hybrid.body.table, hybrid.body.column, hybrid.body.ranking],
    ["traces", "content", "keyword"],
  );
  const counted = await call("infino_count", { table: "traces", query: "timeout" });
  assert.equal(last(counted, "count").body.field_name, "content");
  const other = await call("infino_find", { table: "docs", query: "timeout" });
  assert.ok(other.ok, other.text);
  assert.equal(other.body.column, "body");
  for (const query of [
    "SELECT COUNT(*) AS n FROM traces",
    "SELECT * FROM token_match('traces','content','x','and')",
  ]) {
    const rows = await call("infino_sql", { query, question: "how many?" });
    assert.ok(rows.ok, rows.text);
  }
  const listed = await call("infino_list_tables", {});
  assert.ok(listed.ok, listed.text);
  const columns = await call("infino_describe_table", { table: "traces" });
  assert.ok(columns.ok, columns.text);

  assert.deepEqual(agentRequests(svc), []);
});

test("without the agent tools the table scope holds the session to the fixed table", async () => {
  const held = await serve({ ...TRACES, INFINO_MCP_SCOPE: "table", INFINO_MCP_ASK: "1" }, OFF);
  const { call, tools, instructions, log, svc } = held;
  assert.match(log.stderr, /scope: table, table: traces\)/);
  assert.match(instructions, / This server is held to the traces table: every tool reads it alone, /);
  for (const name of toolsNamed(held)) assert.ok(tools.has(name), `${name} is named and not offered`);
  // traces holds no documents, so there is nothing to read.
  assert.ok(tools.has("infino_find") && !tools.has("infino_read"));
  for (const name of ["infino_find", "infino_hybrid_search"]) {
    assert.ok(!("table" in tools.get(name).inputSchema.properties), name);
  }

  // A `table` sent to a tool that takes none is dropped, and the fixed table read.
  const found = await call("infino_find", { query: "timeout", table: "docs" });
  assert.equal(found.body.table, "traces");
  assert.deepEqual((await call("infino_list_tables", {})).body, { tables: ["traces"] });
  // The tools that name their table refuse another, and so does a statement,
  // before anything is sent.
  const refused = /refused: this server is held to the traces table \(INFINO_MCP_SCOPE=table\)/;
  for (const [name, args] of [
    ["infino_keyword_search", { table: "docs", query: "x" }],
    ["infino_count", { table: "docs", query: "x" }],
    ["infino_describe_table", { table: "docs" }],
  ]) {
    const made = await call(name, args);
    assert.ok(!made.ok, name);
    assert.match(made.text, refused, name);
    assert.deepEqual(made.asked, [], name);
  }
  const joined = await call("infino_sql", {
    query: "SELECT * FROM traces t JOIN docs d ON d.path = t.trace_id",
  });
  assert.match(
    joined.text,
    /^sql refused: this server is held to the traces table .* the statement names docs/,
  );
  assert.ok(!joined.asked.some((r) => r.route === "query_sql"));
  const own = await call("infino_sql", { query: "SELECT COUNT(*) AS n FROM traces" });
  assert.ok(own.ok, own.text);

  // Held to a table of documents, the read is offered and runs.
  const docs = await serve({ INFINO_MCP_TABLE: "docs", INFINO_MCP_SCOPE: "table" }, OFF);
  assert.ok(docs.tools.has("infino_read"));
  assert.ok(!("table" in docs.tools.get("infino_read").inputSchema.properties));
  const read = await docs.call("infino_read", { paths: ["a.md"] });
  assert.ok(read.ok, read.text);

  assert.deepEqual(agentRequests(svc), []);
  assert.deepEqual(agentRequests(docs.svc), []);
});

test("without the agent tools the host's text column is the fixed table's default, checked at startup", async () => {
  const { call, tools, svc } = await serve(BY_RESULT, OFF);
  const counted = await call("infino_count", { table: "traces", query: "timeout" });
  assert.equal(last(counted, "count").body.field_name, "tool_result");
  const hybrid = await call("infino_hybrid_search", { query: "timeout" });
  assert.equal(last(hybrid, "bm25_search").body.field_name, "tool_result");
  const found = await call("infino_find", { query: "timeout" });
  assert.equal(found.body.column, "tool_result");
  assert.deepEqual(found.body.columns, ["content", "tool_result"]);
  assert.equal(last(found, "query_sql").body.query, findInBoth("timeout", 500));
  assert.match(tools.get("infino_find").description, IN_BOTH);
  assert.deepEqual(agentRequests(svc), []);

  const { code, stderr } = await stopped({ ...TRACES, INFINO_MCP_TEXT_COLUMN: "trace_id" }, OFF);
  assert.equal(code, 1, stderr);
  assert.match(
    stderr,
    /INFINO_MCP_TEXT_COLUMN=trace_id names a column of traces that is not full-text indexed/,
  );
  assert.match(stderr, /The server did not start\./);
});

test("an account whose features could not be asked is served the fixed table the same way", async () => {
  const { tools, log, svc } = await serve({ ...TRACES, INFINO_MCP_SCOPE: "table" }, { features: null });
  assert.match(log.stderr, /Could not ask whether this account has the agent tools/);
  assert.match(log.stderr, /INFINO_MCP_TABLE=traces is on without the agent tools/);
  assert.match(log.stderr, /scope: table, table: traces\)/);
  assert.ok(tools.has("infino_find"));
  assert.deepEqual(agentRequests(svc), []);
});

// --- a find across a table's full-text columns --------------------------------------------

test("on Infino Cloud a find matches in every full-text column, with one statement, on both kinds of account", async () => {
  for (const [where, options] of [
    ["agent tools", {}],
    ["no agent tools", OFF],
  ]) {
    const { call, svc } = await serve(TRACES, options);
    const statements = (made) => made.asked.filter((r) => r.route === "query_sql");

    const found = await call("infino_find", { query: "timeout" });
    assert.ok(found.ok, `${where}: ${found.text}`);
    // One statement, over the service's own route or through the binding.
    assert.equal(statements(found).length, 1, where);
    assert.equal(statements(found)[0].body.query, findInBoth("timeout", 500), where);
    assert.equal(statements(found)[0].binding, options === OFF, where);
    // Each row once, with the columns that held the words; the total counts
    // rows, and the main column is still named.
    assert.deepEqual(
      found.body,
      {
        query: "timeout",
        table: "traces",
        column: "content",
        columns: ["content", "tool_result"],
        key: "trace_id",
        matches: [
          {
            trace_id: "t1",
            content: "hit a timeout",
            tool_result: "timeout again",
            matched_in: ["content", "tool_result"],
          },
          {
            trace_id: "t2",
            content: "ran the build",
            tool_result: "timeout after 30 s",
            matched_in: ["tool_result"],
          },
        ],
        total: 2,
      },
      where,
    );
    const cut = await call("infino_find", { query: "timeout", limit: 1 });
    assert.equal(statements(cut)[0].body.query, findInBoth("timeout", 1), where);
    assert.deepEqual([cut.body.matches.length, cut.body.total, cut.body.truncated], [1, 2, true], where);

    // A table with one full-text column gets the statement and the result it
    // always had.
    const one = await call("infino_find", { table: "docs", query: "timeout" });
    assert.ok(one.ok, `${where}: ${one.text}`);
    assert.equal(
      statements(one)[0].body.query,
      'SELECT COUNT(*) OVER () AS __infino_total, "_id", "path", "body" ' +
        "FROM token_match('docs', 'body', 'timeout', 'and') ORDER BY _id LIMIT 500",
      where,
    );
    assert.deepEqual(Object.keys(one.body), ["query", "table", "column", "key", "matches", "total"], where);
    assert.ok(!("matched_in" in one.body.matches[0]), where);

    if (options === OFF) assert.deepEqual(agentRequests(svc), [], where);
  }
});

test("with a question the grader orders a pool drawn from every full-text column", async () => {
  const { call } = await serve(TRACES);
  const asked = await call("infino_find", { query: "timeout", limit: 1, question: "what timed out?" });
  assert.ok(asked.ok, asked.text);
  const sent = last(asked, "query_sql");
  assert.ok(!sent.binding);
  // The same statement, cut at the service's rerank pool rather than at the
  // limit, and the grader asked for the limit.
  assert.equal(sent.body.query, findInBoth("timeout", 1000));
  assert.deepEqual(sent.body.rerank, { question: "what timed out?", k: 1 });
  assert.deepEqual(asked.body.matches[0].matched_in, ["content", "tool_result"]);
  assert.deepEqual(asked.body.columns, ["content", "tool_result"]);
});

// --- the tool list each kind of connection offers by default ----------------------------

/** A server's tools as `name(argument, optional?)`, in the order it lists them. */
const signatures = (tools) =>
  [...tools.values()].map(({ name, inputSchema: { properties = {}, required = [] } }) => {
    const args = Object.keys(properties).map((arg) => (required.includes(arg) ? arg : `${arg}?`));
    return `${name}(${args.join(", ")})`;
  });

/** The tools the binding runs, in the order they are listed. The hybrid
 * search and infino_sql are the two whose arguments differ by connection:
 * `table` is `table?` with a fixed table, and each gains `more`. */
const bindingTools = ({ table = "table", hybrid = "", sql = "" } = {}) => [
  "infino_list_tables()",
  "infino_describe_table(table)",
  "infino_create_database()",
  "infino_create_table(table, columns, fts?, vector?)",
  "infino_drop_table(table, purge?)",
  "infino_semantic_search(table, query?, queries?, k?, column?, vectorColumn?, columns?, links?, filter?)",
  "infino_keyword_search(table, query?, queries?, k?, column?, mode?, columns?, links?)",
  `infino_hybrid_search(${table}, query?, queries?, k?, column?, vectorColumn?, mode?, columns?, links?${hybrid})`,
  "infino_token_match(table, query, column?, mode?, limit?)",
  "infino_exact_match(table, value, column?, limit?)",
  "infino_count(table, query, column?, mode?)",
  `infino_sql(query?, queries?, embed?${sql})`,
  "infino_add_documents(table, documents)",
  "infino_update_documents(table, predicate, documents)",
  "infino_delete_documents(table, predicate)",
];

/** What each kind of connection offers with nothing but its address set
 * (and, where it says so, a fixed table): every tool, in order, with its
 * arguments. A change here is a change to what every client of that kind of
 * connection is offered: make it on purpose, and say so in the release notes. */
const PINNED = {
  "in-process": bindingTools(),
  local: bindingTools(),
  // A table of records: infino_read is one more where a table holds documents.
  "local, fixed table": [
    ...bindingTools({ table: "table?" }),
    "infino_find(table?, query?, queries?, limit?, skip?)",
  ],
  "hosted, agent tools": [
    ...bindingTools({
      hybrid: ", question?, expand?, database?",
      sql: ", question?, budget?, expand?, database?, table?, links?",
    }),
    "infino_describe_columns(table, pattern?, question?, limit?, database?)",
    "infino_join_keys(tables, database?)",
    "infino_list_databases(database?, table?)",
    "infino_hydrate(database?, table?, kind, bucket?, prefix?, format?, fts?, embed?, no_embed?, chunk?, " +
      "if_exists?, dry_run?, notify_email?, options?)",
    "infino_hydrate_status(table, database?)",
    "infino_hydrate_cancel(table, database?)",
    "infino_find(table, query?, queries?, limit?, skip?, question?, database?)",
    "infino_read(table, paths, from?, to?, database?)",
    "infino_table_card(table, tier?, whole?, families?, database?)",
    "infino_validate(table, question, statement, rows, database?)",
    "infino_cite(table, answer, question?, database?)",
  ],
  "hosted, no agent tools": bindingTools({ sql: ", question?" }),
  // Outside the table scope the other tables are not read, so infino_read
  // stays offered.
  "hosted, no agent tools, fixed table": [
    ...bindingTools({ table: "table?", sql: ", question?" }),
    "infino_find(table?, query?, queries?, limit?, skip?)",
    "infino_read(table?, paths, from?, to?)",
  ],
};

test("the tools each kind of connection offers by default, and their arguments, are the pinned ones", async () => {
  // A folder holding one table of records, made through the server's own tools.
  const dir = mkdtempSync(join(tmpdir(), "infino-mcp-tool-list-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const local = { INFINO_API_KEY: "", INFINO_MCP_URI: dir };
  const made = await (
    await serve(local)
  ).call("infino_create_table", { table: "notes", columns: { note_id: "utf8", body: "large_utf8" } });
  assert.ok(made.ok, made.text);

  const offered = async (env, options) => signatures((await serve(env, options)).tools);
  assert.deepEqual(
    {
      "in-process": await offered({ INFINO_API_KEY: "", INFINO_MCP_URI: "memory://" }),
      local: await offered(local),
      "local, fixed table": await offered({ ...local, INFINO_MCP_TABLE: "notes" }),
      "hosted, agent tools": await offered({}),
      "hosted, no agent tools": await offered({}, OFF),
      "hosted, no agent tools, fixed table": await offered(TRACES, OFF),
    },
    PINNED,
  );
});
