// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Tables on Infino Cloud, end to end: the built server spawned over stdio
// against a local stand-in for the service that answers the binding too (it
// speaks Arrow), so a call is followed through both ways the server reaches
// the service. Covers the column a search reads when a call names none, a
// hybrid search of a table with no vectors, a find over every full-text
// column, infino_sql with and without the card and check tools, and the
// tool list each kind of connection offers by default. Requires `npm run
// build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TASK_CHECKLIST_SENTENCE } from "../dist/tools/supergrep-text.js";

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
      if (route === "sub_agent") {
        return send(200, { facts: (body.calls ?? []).map((c) => ({ row: { tool: c.tool, ...c.args } })) });
      }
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
  INFINO_MCP_SCOPE: "",
  INFINO_MCP_READ_ONLY: "",
};

/** The server spawned with `env` against a stand-in made with `options`. */
async function serve(env = {}, options = {}) {
  const svc = await standIn(options);
  const client = new Client({ name: "hosted-tables", version: "0.0.0" });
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

/** The last request a call made of `route`. */
const last = (made, route) => made.asked.findLast((r) => r.route === route);

// --- the main text column, with the agent tools on -----------------------------------

test("with the agent tools on, a search that names no column reads the card's main text column", async () => {
  const { call } = await serve();
  for (const [name, args, route] of [
    ["infino_count", { table: "traces", query: "timeout" }, "count"],
    ["infino_token_match", { table: "traces", query: "timeout" }, "token_match"],
    ["infino_keyword_search", { table: "traces", query: "timeout" }, "bm25_search"],
  ]) {
    const made = await call(name, args);
    assert.ok(made.ok, `${name}: ${made.text}`);
    assert.equal(last(made, route).body.field_name, "content", name);
  }
  // Another table reads the column its own shape picks.
  const other = await call("infino_count", { table: "docs", query: "timeout" });
  assert.equal(last(other, "count").body.field_name, "body");
});

// --- infino_sql beside the card, check and cite tools -----------------------------------

test("the card, the check and cite are tools, and infino_sql still checks a search's rows", async () => {
  const query = "SELECT trace_id FROM bm25_search('traces', 'content', 'timeout', 10)";
  const question = "what timed out?";
  const on = await serve();
  for (const name of ["infino_table_card", "infino_validate", "infino_cite"])
    assert.ok(on.tools.has(name), name);
  assert.match(on.instructions, /Before giving the answer, check the draft with infino_cite/);
  // How a row is cited is said once, in SuperGrep's words; the paragraph beside it adds the link and the check.
  assert.equal(on.instructions.split("Cite a row as a markdown link").length, 2);
  assert.match(on.instructions, /Pass `links: true` to a search or infino_sql/);
  assert.match(
    on.instructions,
    /A row's link - a message's permalink, a page's URL - is in the column infino_describe_columns names as `link_column`/,
  );
  assert.match(on.tools.get("infino_sql").description, /Pass the question you are answering as 'question'/);
  const checked = await on.call("infino_sql", { query, question });
  assert.ok(checked.ok, checked.text);
  assert.deepEqual(last(checked, "query_sql").body.validate, {
    table_name: "traces",
    field_name: "content",
    question,
  });
  assert.ok("validation" in checked.body);
});

test("the API tool lines sit inside the routing list", async () => {
  const { instructions } = await serve();
  const checklist = instructions.indexOf(TASK_CHECKLIST_SENTENCE);
  assert.notEqual(checklist, -1);
  for (const name of ["infino_table_card", "infino_join_keys", "infino_validate"]) {
    const at = instructions.indexOf(`- ${name} -`);
    assert.notEqual(at, -1, `${name} is not in the instructions`);
    assert.ok(at < checklist, `${name} comes after the task checklist`);
  }
});

test("with the agent tools on, the routing names infino_join_keys, which infino_sql sends the model to", async () => {
  const { instructions, tools } = await serve();
  assert.ok(tools.has("infino_join_keys"));
  assert.ok(
    tools
      .get("infino_sql")
      .description.includes("call infino_join_keys with them before querying the second"),
  );
  // Nothing in it sends the model away from a join: no graph over the tables to use instead.
  assert.doesNotMatch(tools.get("infino_sql").description, /graph_walk|graph_rank|NOT A JOIN|keeps a graph/);
  assert.ok(instructions.includes("- infino_join_keys - "), "infino_join_keys is not in the routing");
  // infino_table_card and infino_validate are offered beside it, and named in the routing too.
  assert.match(instructions, /- infino_table_card - /);
  assert.match(instructions, /- infino_validate - /);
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
    if (features.agent_apis) {
      // With the agent tools the batch is one ask of keyword searches, graded once.
      assert.deepEqual(several.body.queries, ["a", "b"], where);
      assert.deepEqual(
        last(several, "sub_agent").body.calls,
        [
          { tool: "bm25_search", args: { table: "traces", query: "a" } },
          { tool: "bm25_search", args: { table: "traces", query: "b" } },
        ],
        where,
      );
    } else {
      assert.deepEqual(
        several.body.results.map((r) => [r.query, r.ranking, r.note]),
        [
          ["a", "keyword", NOTE],
          ["b", "keyword", NOTE],
        ],
        where,
      );
    }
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
  // value, and adds why. No grader ordered it, so its score is the search's.
  const plain = await call("infino_hybrid_search", args);
  assert.equal(plain.body.ranking, asked.body.ranking);
  assert.equal(plain.body.ranking, "keyword");
  assert.match(asked.body.score_kind, /^ordered by the service's grader/);
  assert.equal(plain.body.score_kind, "bm25 relevance: higher is better");
});

test("the tables' columns are not read at startup, and infino_read is offered", async () => {
  for (const scope of ["", "database"]) {
    const { tools, svc } = await serve({ INFINO_MCP_SCOPE: scope }, { tables: ["traces", "accounts"] });
    assert.ok(tools.has("infino_read"), scope);
    // Deciding would take a schema read per table that startup does not make.
    assert.ok(!svc.seen.some((r) => r.route === "schema"), scope);
  }
});

// --- a find across a table's full-text columns --------------------------------------------

test("on Infino Cloud a find matches in every full-text column, with one statement", async () => {
  const where = "agent tools";
  const { call } = await serve();
  const statements = (made) => made.asked.filter((r) => r.route === "query_sql");

  const found = await call("infino_find", { table: "traces", query: "timeout" });
  assert.ok(found.ok, `${where}: ${found.text}`);
  // One statement, over the service's own route.
  assert.equal(statements(found).length, 1, where);
  assert.equal(statements(found)[0].body.query, findInBoth("timeout", 500), where);
  assert.equal(statements(found)[0].binding, false, where);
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
  const cut = await call("infino_find", { table: "traces", query: "timeout", limit: 1 });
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
});

test("with a question the grader orders a pool drawn from every full-text column", async () => {
  const { call } = await serve();
  const asked = await call("infino_find", {
    table: "traces",
    query: "timeout",
    limit: 1,
    question: "what timed out?",
  });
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

/** A stand-in for an account without the agent tools. */
const OFF = { features: { agent_apis: false } };

/** A server's tools as `name(argument, optional?)`, in the order it lists them. */
const signatures = (tools) =>
  [...tools.values()].map(({ name, inputSchema: { properties = {}, required = [] } }) => {
    const args = Object.keys(properties).map((arg) => (required.includes(arg) ? arg : `${arg}?`));
    return `${name}(${args.join(", ")})`;
  });

/** The tools the binding runs, in the order they are listed. The hybrid
 * search and infino_sql are the two whose arguments differ by connection:
 * each gains `more`. */
const bindingTools = ({ hybrid = "", sql = "" } = {}) => [
  "infino_list_tables()",
  "infino_describe_table(table)",
  "infino_create_database()",
  "infino_create_table(table, columns, fts?, vector?)",
  "infino_drop_table(table, purge?)",
  "infino_semantic_search(table, query?, queries?, k?, column?, vectorColumn?, columns?, links?, filter?)",
  "infino_keyword_search(table, query?, queries?, k?, column?, mode?, columns?, links?)",
  `infino_hybrid_search(table, query?, queries?, k?, column?, vectorColumn?, mode?, columns?, links?${hybrid})`,
  "infino_token_match(table, query, column?, mode?, limit?)",
  "infino_exact_match(table, value, column?, limit?)",
  "infino_count(table, query, column?, mode?)",
  `infino_sql(query?, queries?, embed?${sql})`,
  "infino_add_documents(table, documents)",
  "infino_update_documents(table, predicate, documents)",
  "infino_delete_documents(table, predicate)",
];

/** What each kind of connection offers with nothing but its address set:
 * every tool, in order, with its arguments. A change here is a change to what every client of that kind of
 * connection is offered: make it on purpose, and say so in the release notes. */
const PINNED = {
  "in-process": bindingTools(),
  local: bindingTools(),
  "hosted, agent tools": [
    // A table is read from its card here: infino_describe_columns replaces
    // infino_list_tables and infino_describe_table, and a question may name no table.
    ...bindingTools({
      hybrid: ", question?, expand?, database?",
      sql: ", question?, expand?, database?, table?, links?",
    }).filter((tool) => tool !== "infino_list_tables()" && tool !== "infino_describe_table(table)"),
    "infino_describe_columns(question?, table?, tables?, pattern?, limit?, database?)",
    "infino_join_keys(tables, database?)",
    "infino_list_databases(database?, table?)",
    "infino_hydrate(database?, table?, kind, bucket?, prefix?, format?, fts?, embed?, no_embed?, chunk?, " +
      "if_exists?, json_mode?, dry_run?, notify_email?, options?)",
    "infino_hydrate_status(table, database?)",
    "infino_hydrate_cancel(table, database?)",
    "infino_find(table, query?, queries?, limit?, skip?, question?, database?)",
    "infino_read(table, paths, from?, to?, database?)",
    "infino_table_card(table, tier?, whole?, families?, database?)",
    "infino_validate(table, question, statement, rows, database?)",
    "infino_cite(table, answer, question?, database?)",
  ],
  "hosted, no agent tools": bindingTools({ sql: ", question?" }),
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
      "hosted, agent tools": await offered({}),
      "hosted, no agent tools": await offered({}, OFF),
    },
    PINNED,
  );
});
