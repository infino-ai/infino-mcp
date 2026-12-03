// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// INFINO_MCP_TABLE, end to end: the built server spawned over stdio against a
// local stand-in for an Infino Cloud database, so what a fixed table changes
// (the `table` argument, the tool descriptions, the instructions) and what it
// leaves alone are checked as a client sees them and as the service receives
// them; and the `table` scope (INFINO_MCP_SCOPE=table), which holds a session
// to that table. Requires `npm run build` first (the pretest script handles
// that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn as spawnProcess } from "node:child_process";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tableShapeFrom } from "../dist/platform/table-shape.js";
import {
  OTHER_COLUMNS_LISTED,
  OTHER_TABLES_LISTED,
  TABLES_READ_MAX,
  TABLE_STARTUP_BUDGET_MS,
  fixedTableInstructions,
  otherTablesNote,
  readDatabaseTables,
} from "../dist/tools/table-text.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

/** The tools that read a table over the service's REST routes: with a fixed
 * table their `table` is optional. infino_read is one more where a table
 * holds documents, and none of the stand-in's does. */
const CLOUD_TOOLS = ["infino_find", "infino_describe_columns", "infino_page", "infino_hybrid_search"];
/** The two more of them offered when asked for (INFINO_MCP_API_TOOLS). */
const API_TOOLS = { INFINO_MCP_API_TOOLS: "1" };
const CARD_TOOLS = ["infino_table_card", "infino_validate"];
/** The tools the binding runs: their `table` stays required. */
const BINDING_TOOLS = [
  "infino_describe_table",
  "infino_semantic_search",
  "infino_keyword_search",
  "infino_token_match",
  "infino_exact_match",
  "infino_count",
  "infino_add_documents",
];
/** The tools whose descriptions are written from the fixed table. */
const DESCRIBED = ["infino_sql", "infino_find", "infino_hybrid_search"];

// --- the stand-in service ---------------------------------------------------------

/** A team's conversations, loaded and embedded by the service: a key, a few
 * scalars, a link and a title, a list, one full-text column and its vectors. */
const CONVERSATIONS = [
  { name: "conversation_id", type: "utf8" },
  { name: "channel", type: "utf8" },
  { name: "started_at", type: "utf8" },
  { name: "title", type: "utf8" },
  { name: "url", type: "utf8" },
  { name: "participants", type: "list", item: "utf8" },
  { name: "body", type: "large_utf8" },
  { name: "embedding", type: "vector", dim: 384 },
];
const CONVERSATIONS_CARD = {
  table: "conversations",
  rows: 1200,
  text_column: "body",
  schema: [
    { name: "conversation_id", index: "key", count: 1200, distinct: 1200 },
    { name: "channel", index: "scalar", count: 1200, distinct: 3, top: ["support", "sales", "success"] },
    { name: "started_at", index: "scalar", count: 1200, min: "2025-01-06", max: "2025-06-30" },
    { name: "title", index: "scalar", count: 1200 },
    { name: "url", index: "scalar", count: 1200 },
    { name: "participants", index: "scalar", count: 1188 },
    { name: "body", index: "fts", count: 1200, description: "the conversation's messages, in order" },
    { name: "embedding", index: "vector", count: 1200 },
  ],
};
const CONVERSATIONS_LOAD = {
  state: "succeeded",
  schema: { embed: { column: "embedding", source: ["body"] } },
};

/** Records with full text, no card yet and no vectors. */
const TICKETS = [
  { name: "ticket_id", type: "utf8" },
  { name: "body", type: "large_utf8" },
];
/** A table with no full-text column, no documents and no pages. */
const ACCOUNTS = [
  { name: "account_id", type: "i64" },
  { name: "kind", type: "utf8" },
];
/** Rows parsed from scanned documents: the one table whose card says `pages`,
 * so infino_page is offered on this database. */
const SCANS = [
  { name: "document", type: "utf8" },
  { name: "page", type: "i32" },
  { name: "text", type: "large_utf8" },
];
const SCANS_CARD = { table: "scans", rows: 2, schema: [{ name: "text", index: "fts", count: 2 }] };
const SCHEMAS = { conversations: CONVERSATIONS, tickets: TICKETS, accounts: ACCOUNTS, scans: SCANS };

/** What a statement selecting `AS wide` is answered with: three rows whose
 * text passes the size budget of a read. */
const WIDE_ROWS = ["a", "b", "c"].map((id) => ({ id, wide: id.repeat(13_000) }));

/** The table a statement's search function names, else its first FROM. */
const tableIn = (query) =>
  /(?:token_match|bm25_search)\('(\w+)'/.exec(query)?.[1] ?? /from\s+"?(\w+)/i.exec(query)?.[1];

/** A stand-in for the service, recording every request with the table it
 * names. `features` answers the features route; `schemaDelayMs` holds every
 * schema answer back that long; `schemaStatus` fails the schema route;
 * `embedStatus` fails every search by meaning, as a service whose embedding
 * server is down does. */
async function standIn({
  features = { agent_apis: true },
  schemaDelayMs = 0,
  schemaStatus = 200,
  embedStatus = 200,
} = {}) {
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
      seen.push({ route, binding, table, query: Object.fromEntries(url.searchParams), body });
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (route === "account/features") return send(200, features);
      if (route === "list_tables") return send(200, Object.keys(SCHEMAS));
      if (binding) return send(400, { error: "the stand-in does not speak Arrow" });
      if (route === "schema") {
        const answer = () =>
          schemaStatus !== 200
            ? send(schemaStatus, { error: "the database is not answering" })
            : SCHEMAS[table]
              ? send(200, SCHEMAS[table])
              : send(404, { error: `table ${table} not found` });
        return schemaDelayMs > 0 ? setTimeout(answer, schemaDelayMs) : answer();
      }
      if (route === "table_card" && table === "scans") {
        return send(200, { card: SCANS_CARD, pages: true });
      }
      if (route === "table_card" && url.searchParams.get("tables") !== null) {
        // Several tables' cards, rendered for a question.
        return send(200, {
          cards: JSON.stringify([{ table: "tickets" }]),
          shown: ["tickets"],
          listed: url.searchParams.get("tables").split(","),
          note: `ranked for the question: ${url.searchParams.get("question")}`,
        });
      }
      if (route === "table_card") {
        return table === "conversations"
          ? send(200, { card: CONVERSATIONS_CARD })
          : send(404, { error: `no card for table ${table}: it has not been optimized yet` });
      }
      if (route === "hydrate") {
        return table === "conversations"
          ? send(200, CONVERSATIONS_LOAD)
          : send(404, { error: "no hydrate job for the table" });
      }
      if (route === "join_keys") return send(200, { joins: [] });
      if (route === "vector_search" && embedStatus !== 200) {
        return send(embedStatus, { error: "embedding endpoint unavailable: retry once it is back" });
      }
      if (route === "vector_search") return send(200, [{ _id: 7, score: 0.12 }]);
      if (route === "hybrid_search" || route === "bm25_search") {
        return send(200, [{ _id: 7, body: `a hit in ${table}`, score: 0.03 }]);
      }
      if (route === "validate") return send(200, { valid: true, table });
      if (route === "query_sql") {
        const rows = body.query.includes("token_match(")
          ? [{ __infino_total: 1, _id: 7, body: `held in ${table}` }]
          : / AS wide /.test(body.query)
            ? WIDE_ROWS
            : [{ served: table }];
        return send(200, body.validate || body.rerank ? { rows, validation: { valid: true } } : rows);
      }
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => server.close());
  return { seen, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

/** The server spawned with `env` against a stand-in made with `options`
 * (`env.INFINO_MCP_URI` set serves that instead). */
async function serve(env = {}, options = {}) {
  const svc = await standIn(options);
  const client = new Client({ name: "fixed-table", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, INFINO_MCP_URI: svc.uri, INFINO_API_KEY: "inf_test", ...env },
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
    const asked = svc.seen.slice(before);
    return { ok: !result.isError, text, asked, tables: [...new Set(asked.map((r) => r.table))] };
  };
  return { client, svc, call, log, tools, instructions: client.getInstructions() };
}

const FIXED = { INFINO_MCP_TABLE: "conversations" };
const description = (served, name) => served.tools.get(name).description;

// --- the default table --------------------------------------------------------------

test("with a fixed table the Infino Cloud tools take no `table` and read the fixed one", async () => {
  const { call, tools, log } = await serve(FIXED);
  for (const name of CLOUD_TOOLS) {
    const { properties, required = [] } = tools.get(name).inputSchema;
    assert.ok("table" in properties, `${name} still offers table`);
    assert.ok(!required.includes("table"), `${name} requires table`);
    assert.match(properties.table.description, /Absent, conversations, the table this server is set to\./);
  }
  // The tools the binding runs name their table as ever.
  for (const name of BINDING_TOOLS) {
    assert.ok(tools.get(name).inputSchema.required.includes("table"), `${name} lost its required table`);
  }

  const found = await call("infino_find", { query: "refund" });
  assert.ok(found.ok, found.text);
  assert.deepEqual(found.tables, ["conversations"]);
  assert.match(found.text, /held in conversations/);
  // The shape startup read is the one the tool used: nothing was read again.
  assert.deepEqual(
    found.asked.map((r) => r.route),
    ["query_sql"],
  );

  const columns = await call("infino_describe_columns", { pattern: "*" });
  assert.ok(columns.ok, columns.text);
  assert.equal(JSON.parse(columns.text).table, "conversations");

  const searched = await call("infino_hybrid_search", {
    query: "refund",
    question: "who asked for a refund?",
  });
  assert.ok(searched.ok, searched.text);
  assert.deepEqual(searched.tables, ["conversations"]);
  assert.equal(searched.asked.at(-1).body.text_field, "body");
  assert.equal(searched.asked.at(-1).body.vector_field, "embedding");

  // No table of the database holds documents, so there is no read to offer.
  assert.ok(!tools.has("infino_read"));
  // A tool the fixed table cannot serve answers for it, by name.
  const page = await call("infino_page", { document: "a", page: 1 });
  assert.match(page.text, /page failed: conversations has no pages/);

  assert.match(log.stderr, /ready on stdio .*table: conversations\)/);
});

test("another table of the database can still be named, and is read exactly as without the setting", async () => {
  const plain = await serve();
  const fixed = await serve(FIXED);
  const args = { table: "tickets", query: "refund" };
  const [was, is] = [await plain.call("infino_find", args), await fixed.call("infino_find", args)];
  assert.ok(is.ok, is.text);
  assert.deepEqual(is.tables, ["tickets"]);
  assert.equal(is.text, was.text);
  const requests = (made) => made.asked.map(({ route, query, body }) => ({ route, query, body }));
  assert.deepEqual(requests(is), requests(was));

  const search = { table: "tickets", query: "refund", question: "who asked for a refund?" };
  const [before, now] = [
    await plain.call("infino_hybrid_search", search),
    await fixed.call("infino_hybrid_search", search),
  ];
  assert.deepEqual(now.tables, ["tickets"]);
  assert.deepEqual(requests(now), requests(before));
  assert.equal(now.text.replace(/"took_ms": [\d.]+/, ""), before.text.replace(/"took_ms": [\d.]+/, ""));
});

// --- the descriptions ---------------------------------------------------------------

test("the descriptions of sql, find and hybrid search are written from the fixed table", async () => {
  const plain = await serve();
  const fixed = await serve(FIXED);
  for (const name of DESCRIBED) {
    const text = description(fixed, name);
    assert.notEqual(text, description(plain, name), name);
    assert.match(text, /\bconversations\b/, name);
    assert.match(text, /\bbody\b/, name);
    assert.doesNotMatch(text, /—/, `${name} has an em-dash`);
  }
  const sql = description(fixed, "infino_sql");
  // The columns with their types, the key, the vector column and who embeds it.
  assert.match(sql, /^SQL over conversations\(conversation_id utf8, channel utf8, /);
  assert.match(sql, /participants list<utf8>, body large_utf8, embedding vector<384>\)/);
  assert.match(sql, /Full-text indexed: body\./);
  assert.match(
    sql,
    /Vector column: embedding, Infino Cloud's embedding of body; Infino Cloud embeds a query/,
  );
  assert.match(sql, /hybrid_search\('conversations','body','terms','embedding', \{\{q\}\}, k\)/);
  assert.match(sql, /SELECT conversation_id, channel, score FROM hybrid_search\(/);
  assert.match(sql, /array_has\(participants, /);
  assert.match(sql, /select url and title beside it so a row can be cited as its link/);
  // What the tool says of its arguments still follows, and the card closes it.
  assert.match(sql, /Any single statement is allowed, DDL\/DML included\./);
  assert.match(sql, /must join them on a key infino_join_keys found/);
  assert.ok(sql.endsWith(JSON.stringify(CONVERSATIONS_CARD)), "the card does not close the description");
  assert.match(sql, /"description":"the conversation's messages, in order"/);

  const find = description(fixed, "infino_find");
  assert.match(find, /^Every row of conversations whose body holds every word of an exact string/);
  assert.match(find, /its conversation_id, the scalar columns \(channel, started_at, title, url\)/);

  const search = description(fixed, "infino_hybrid_search");
  assert.match(search, /^Ranked search over the rows of conversations/);
  assert.match(search, /keyword matching over body with semantic similarity over embedding/);
  assert.match(search, /Cite a row as a markdown link to its url, with its title as the text/);
  assert.match(search, /With `question`, Infino Cloud runs the search instead/);

  // Every other tool's description is the one it has without the setting,
  // but for the one that says what the fixed table does not hold.
  for (const [name, tool] of fixed.tools) {
    if (DESCRIBED.includes(name)) continue;
    if (name === "infino_page") {
      assert.match(tool.description, / conversations, the table this server is set to, /, name);
    } else assert.equal(tool.description, description(plain, name), name);
  }
  // The instructions are the table's own routing guide, in place of the
  // general opening and routing; the paragraph on writing follows unchanged.
  const guide = fixed.instructions;
  assert.match(
    guide,
    /^Infino is serving the conversations table, one row per record, and the 3 other tables of its database, named in the infino_sql description\./,
  );
  assert.match(
    guide,
    / Which tool for which question:\n- infino_find - every row whose body holds every word/,
  );
  assert.match(guide, /\n- infino_hybrid_search - which rows are about X: .* over body\.\n/);
  assert.match(guide, /\n- infino_sql - one statement you already know: .* a lookup by conversation_id, /);
  assert.match(guide, /\n- infino_describe_columns - .*the cards of the tables the question needs\.\n/);
  assert.match(
    guide,
    /\n- infino_join_keys - .*Call it before any infino_sql statement that involves more than one table/,
  );
  assert.match(guide, /\n- infino_list_databases - /);
  assert.match(guide, /\n- infino_hydrate - .*Only when asked\.\n/);
  assert.match(guide, /Cite a row as a markdown link to its url, with its title as the text/);
  assert.match(guide, /SELECT \* FROM conversations WHERE conversation_id = '\.\.\.'/);
  assert.match(
    guide,
    /A question that asks how many .* Reading figures from documents: .* Compute every figure/,
  );
  // conversations holds no documents, so no line sends a reader to infino_read.
  assert.doesNotMatch(guide, /infino_read|infino_table_card|infino_validate|held to/);
  const writing = plain.instructions.slice(plain.instructions.indexOf("Writing data, in order"));
  assert.ok(guide.endsWith(`\n\n${writing}`), "the paragraph on writing does not close the instructions");
  assert.doesNotMatch(guide, /Pick a tool by the question shape/);
  // Every tool the instructions name is one the client is offered.
  for (const [name] of guide.matchAll(/\binfino_[a-z_]+\b/g)) assert.ok(fixed.tools.has(name), name);
  // The card was asked for once, laid out within the card budget.
  const cards = fixed.svc.seen.filter((r) => r.route === "table_card" && r.query.whole !== undefined);
  assert.deepEqual(
    cards.map((r) => r.query),
    [{ table: "conversations", tier: "enriched", whole: "200", families: "20" }],
  );
});

test("a fixed table with no card, documents, pages or full text is described from its schema", async () => {
  const plain = await serve();
  const tickets = await serve({ INFINO_MCP_TABLE: "tickets" });
  const sql = description(tickets, "infino_sql");
  assert.match(sql, /^SQL over tickets\(ticket_id utf8, body large_utf8\)/);
  assert.match(sql, /Full-text indexed: body \(inferred from the schema/);
  assert.match(sql, /No vector column: rank by terms alone\./);
  assert.doesNotMatch(sql, /measured shape/);
  assert.match(tickets.log.stderr, /INFINO_MCP_TABLE: no card of tickets in the infino_sql description/);

  const accounts = await serve({ INFINO_MCP_TABLE: "accounts" });
  assert.match(description(accounts, "infino_sql"), /No column here is full-text indexed/);
  // What the general description gains, wherever in it the sentence stands;
  // `lost` is what it no longer says.
  const gained = (name, lacks, lost = "") => {
    const sentence = ` accounts, the table this server is set to, ${lacks}.`;
    const text = description(accounts, name);
    assert.ok(text.includes(sentence), `${name}: ${text}`);
    assert.equal(text.replace(sentence, ""), description(plain, name).replace(lost, ""), name);
  };
  // No table of this database holds documents, so infino_read is not
  // offered, and the find no longer sends a reader to it.
  assert.ok(plain.tools.has("infino_read") && !accounts.tools.has("infino_read"));
  gained(
    "infino_find",
    "has no full-text column, so there is no find over it: filter its columns with infino_sql",
    " Where the table holds documents (a path column), read the ones a find names whole with " +
      "infino_read, never page one through infino_sql.",
  );
  gained("infino_page", "has no pages, so no row of it has a page image");
  // The tools stay: another table of the database may serve them.
  const found = await accounts.call("infino_find", { table: "tickets", query: "refund" });
  assert.ok(found.ok, found.text);
});

// --- when the table cannot be described ---------------------------------------------

/** The descriptions and instructions are the ones without the setting; the
 * fixed table is still the default. */
async function assertGeneral(served, plain) {
  for (const [name, tool] of served.tools) assert.equal(tool.description, description(plain, name), name);
  assert.equal(served.instructions, plain.instructions);
  // With `queries` beside it `query` is optional too, so nothing may be required at all.
  assert.ok(!(served.tools.get("infino_find").inputSchema.required ?? []).includes("table"));
  assert.match(served.log.stderr, /ready on stdio .*table: conversations\)/);
}

test("a table that cannot be read leaves the general descriptions, and the server still serves", async () => {
  const plain = await serve(API_TOOLS);
  const served = await serve({ ...FIXED, ...API_TOOLS }, { schemaStatus: 500 });
  await assertGeneral(served, plain);
  const said = served.log.stderr.split("\n").filter((line) => line.startsWith("INFINO_MCP_TABLE"));
  assert.equal(said.length, 1, served.log.stderr);
  assert.match(
    said[0],
    /conversations could not be described \(.*not answering.*\); the tool descriptions stay/,
  );
  const listed = await served.call("infino_table_card", {});
  assert.ok(listed.ok, listed.text);
});

test("an embedding server that is down at startup leaves who embeds unsaid, and a search fails as temporary", async () => {
  const served = await serve(FIXED, { embedStatus: 503 });
  // The table is described all the same, with no embedder named either way.
  for (const name of ["infino_sql", "infino_hybrid_search"]) {
    const text = description(served, name);
    assert.match(text, /\bconversations\b/, name);
    assert.doesNotMatch(
      text,
      /this server's embedder|Infino Cloud embeds a query|Infino Cloud's embedding/,
      name,
    );
  }
  assert.match(
    description(served, "infino_sql"),
    /Vector column: embedding; a query for it is embedded for you\. /,
  );
  assert.match(description(served, "infino_sql"), /its text embedded for you, so it costs you nothing/);
  const said = served.log.stderr.split("\n").filter((line) => line.startsWith("INFINO_MCP_TABLE"));
  assert.equal(said.length, 1, served.log.stderr);
  assert.match(
    said[0],
    /^INFINO_MCP_TABLE: who embeds a query for conversations\.embedding is not known yet, so the descriptions do not say: .*the service answered 503: embedding endpoint unavailable/,
  );

  // With a question the service runs the search: it is not ranked by
  // keywords alone as if the table had no vector column.
  const asked = await served.call("infino_hybrid_search", { query: "refund", question: "who asked?" });
  assert.ok(!asked.ok);
  assert.match(
    asked.text,
    /^hybrid_search failed: the service cannot embed a query for conversations\.embedding right now \(.*503.*\)\. This is temporary\. .* Retry in a few seconds\.$/,
  );
  assert.ok(!asked.asked.some((r) => r.route === "hybrid_search" || r.route === "bm25_search"));
});

test("a read slower than the startup budget leaves the general descriptions, and the tools then use it", async () => {
  const plain = await serve();
  // Had startup waited the read out, the descriptions would be the table's.
  const served = await serve(FIXED, { schemaDelayMs: TABLE_STARTUP_BUDGET_MS + 1_500 });
  await assertGeneral(served, plain);
  assert.match(served.log.stderr, /conversations was not described within 5 s of startup/);
  // The read went on, and the first call waits for it rather than asking again.
  const found = await served.call("infino_find", { query: "refund" });
  assert.ok(found.ok, found.text);
  assert.deepEqual(found.tables, ["conversations"]);
  assert.equal(served.svc.seen.filter((r) => r.route === "schema").length, 1);
});

// --- where the setting does not apply -----------------------------------------------

test("the setting is ignored, and said to be, on the in-process catalog", async () => {
  // An account without the features honours it through the binding
  // (hosted-fixed-table.test.mjs); only a catalog that starts empty cannot.
  const local = { INFINO_MCP_URI: "memory://", INFINO_API_KEY: "" };
  for (const [where, env, options] of [["the in-process catalog", local, {}]]) {
    const plain = await serve(env, options);
    const served = await serve({ ...env, ...FIXED }, options);
    assert.deepEqual([...served.tools.values()], [...plain.tools.values()], where);
    assert.equal(served.instructions, plain.instructions, where);
    assert.match(served.log.stderr, /INFINO_MCP_TABLE=conversations is ignored: /, where);
    assert.match(served.log.stderr, /ready on stdio .*table: none\)/, where);
    assert.ok(!served.svc.seen.some((r) => r.route === "schema" || r.route === "table_card"), where);
  }
  // Blank is unset.
  const blank = await serve({ INFINO_MCP_TABLE: "  " });
  assert.ok(blank.tools.get("infino_find").inputSchema.required.includes("table"));
  assert.doesNotMatch(blank.log.stderr, /INFINO_MCP_TABLE/);
});

// --- the table scope ----------------------------------------------------------------

const HELD = { ...FIXED, INFINO_MCP_SCOPE: "table" };
const REFUSED = /refused: this server is held to the conversations table \(INFINO_MCP_SCOPE=table\)/;

test("in the table scope no tool takes `table`, and the tools that span tables are not offered", async () => {
  const wide = await serve({ ...FIXED, INFINO_MCP_ASK: "1" });
  const held = await serve({ ...HELD, INFINO_MCP_ASK: "1" });
  const gone = ["infino_join_keys", "infino_list_databases", "infino_ask"];
  assert.deepEqual(
    [...held.tools.keys()],
    [...wide.tools.keys()].filter((name) => !gone.includes(name)),
  );
  for (const name of CLOUD_TOOLS) {
    assert.ok(!("table" in held.tools.get(name).inputSchema.properties), `${name} offers table`);
  }
  for (const [name, tool] of held.tools) {
    const offered = Object.keys(tool.inputSchema.properties ?? {});
    assert.ok(!offered.includes("database") && !offered.includes("expand"), `${name}: ${offered}`);
    assert.doesNotMatch(tool.description, /infino_join_keys|infino_list_databases|`expand`|`database`/, name);
  }
  // The tools the binding runs still name their table, and are held to it below.
  for (const name of BINDING_TOOLS) {
    assert.ok(held.tools.get(name).inputSchema.required.includes("table"), name);
  }
  const sql = description(held, "infino_sql");
  assert.match(sql, /^SQL over conversations\(/);
  assert.match(
    sql,
    /held to the conversations table: a statement that names another table of its database is refused\./,
  );
  assert.ok(sql.endsWith(JSON.stringify(CONVERSATIONS_CARD)));
  assert.match(
    held.instructions,
    / This server is held to the conversations table: every tool reads it alone, /,
  );
  assert.match(held.log.stderr, /INFINO_MCP_ASK is ignored in the table scope/);
  assert.match(held.log.stderr, /ready on stdio .*ask: off, .*scope: table, table: conversations\)/);
});

test("in the table scope a `table` sent anyway is ignored by the Infino Cloud tools", async () => {
  const { call } = await serve({ ...HELD, ...API_TOOLS });
  const other = { table: "tickets" };

  const found = await call("infino_find", { query: "refund", ...other });
  assert.ok(found.ok, found.text);
  assert.deepEqual(found.tables, ["conversations"]);

  const card = await call("infino_table_card", other);
  assert.equal(JSON.parse(card.text).table, "conversations");

  const columns = await call("infino_describe_columns", { pattern: "*", ...other });
  assert.equal(JSON.parse(columns.text).table, "conversations");

  const checked = await call("infino_validate", { question: "q", statement: "s", rows: [], ...other });
  assert.equal(checked.asked.at(-1).body.table_name, "conversations");

  const searched = await call("infino_hybrid_search", { query: "refund", question: "who?", ...other });
  assert.ok(searched.ok, searched.text);
  assert.deepEqual(searched.tables, ["conversations"]);

  const page = await call("infino_page", { document: "a", page: 1, ...other });
  assert.match(page.text, /page failed: conversations has no pages/);
});

test("in the table scope the tools the binding runs refuse another table, and the listing names one", async () => {
  const { call, svc } = await serve(HELD);

  const listed = await call("infino_list_tables", {});
  assert.deepEqual(JSON.parse(listed.text), { tables: ["conversations"] });

  const asked = svc.seen.length;
  for (const [name, args] of [
    ["infino_describe_table", {}],
    ["infino_keyword_search", { query: "refund" }],
    ["infino_semantic_search", { query: "refund" }],
    ["infino_token_match", { query: "refund" }],
    ["infino_exact_match", { value: "refund" }],
    ["infino_count", { query: "refund" }],
    ["infino_add_documents", { documents: [{ body: "x" }] }],
    ["infino_update_documents", { predicate: "ticket_id = '1'", documents: [{ body: "x" }] }],
    ["infino_delete_documents", { predicate: "ticket_id = '1'" }],
    ["infino_create_table", { columns: { body: "large_utf8" } }],
    ["infino_drop_table", {}],
    ["infino_hydrate", { kind: "prefix", prefix: "in/" }],
    ["infino_hydrate_status", {}],
    ["infino_hydrate_cancel", {}],
  ]) {
    const refused = await call(name, { table: "tickets", ...args });
    assert.ok(!refused.ok, `${name} ran`);
    assert.match(refused.text, REFUSED, name);
    assert.match(refused.text, /and the call names tickets\. Nothing was sent or run\./, name);
  }
  // A load that names no table would make one per folder of its source.
  const load = await call("infino_hydrate", { kind: "prefix", prefix: "in/" });
  assert.match(load.text, /hydrate refused: .*pass table "conversations"/);
  assert.equal(svc.seen.length, asked, "a refused call reached the service");

  // The fixed table itself goes through to the binding (which the stand-in
  // does not speak for, so the call fails there and not at the gate).
  const own = await call("infino_describe_table", { table: "conversations" });
  assert.doesNotMatch(own.text, /refused/);
  assert.ok(svc.seen.length > asked);
});

test("read-only in the table scope keeps the status of a load, held to the fixed table", async () => {
  const { call, svc, tools, instructions } = await serve({ ...HELD, INFINO_MCP_READ_ONLY: "1" });
  assert.ok(!tools.has("infino_hydrate") && !tools.has("infino_hydrate_cancel"));
  const status = tools.get("infino_hydrate_status");
  assert.ok(status, "the status of a load is not offered");
  assert.ok(!("database" in status.inputSchema.properties));
  assert.match(instructions, /\n- infino_hydrate_status - /);

  const asked = svc.seen.length;
  const refused = await call("infino_hydrate_status", { table: "tickets" });
  assert.ok(!refused.ok);
  assert.match(refused.text, REFUSED);
  assert.equal(svc.seen.length, asked, "a refused call reached the service");

  const own = await call("infino_hydrate_status", { table: "conversations" });
  assert.ok(own.ok, own.text);
  assert.deepEqual(JSON.parse(own.text), CONVERSATIONS_LOAD);
  assert.deepEqual(
    own.asked.map((r) => [r.route, r.table]),
    [["hydrate", "conversations"]],
  );
});

test("in the table scope infino_sql refuses a statement that reaches another table", async () => {
  const { call } = await serve(HELD);
  for (const query of [
    "SELECT * FROM tickets",
    'SELECT * FROM "tickets" LIMIT 1',
    "SELECT * FROM public.tickets",
    'SELECT * FROM "public"."tickets"',
    "select count(*) from TICKETS",
    "SELECT ticket_id FROM bm25_search('tickets', 'body', 'refund', 10)",
    "SELECT * FROM vector_search('tickets', 'embedding', {{q}}, 5)",
    "SELECT c.title FROM conversations c JOIN tickets t ON t.ticket_id = c.conversation_id",
    "WITH t AS (SELECT * FROM tickets) SELECT * FROM t",
    "INSERT INTO tickets SELECT * FROM conversations",
    "DROP TABLE tickets",
  ]) {
    const refused = await call("infino_sql", { query, embed: { q: "refund" } });
    assert.ok(!refused.ok, `${query} ran`);
    assert.match(refused.text, /^sql refused: this server is held to the conversations table/, query);
    assert.match(refused.text, /the statement names tickets, another table of its database/, query);
    // Only the database's tables were asked for: nothing was embedded, checked or run.
    assert.deepEqual(
      refused.asked.map((r) => r.route),
      ["list_tables"],
      query,
    );
  }
  const both = await call("infino_sql", { query: "SELECT * FROM accounts, tickets" });
  assert.match(both.text, /the statement names tickets, accounts, another table/);

  // Every statement of a batch is held the same way, each on its own.
  const batch = await call("infino_sql", {
    queries: ["SELECT count(*) AS n FROM conversations", "SELECT * FROM tickets"],
  });
  const [mine, theirs] = JSON.parse(batch.text).results;
  // The stand-in answers no plain read; what matters is that it was sent.
  assert.doesNotMatch(mine.error ?? "", /held to/, batch.text);
  assert.match(theirs.error, /^sql refused: this server is held to the conversations table/);

  // A statement over the fixed table alone runs, a mention of another table
  // in a comment included.
  const own = await call("infino_sql", {
    query: "SELECT conversation_id FROM bm25_search('conversations', 'body', 'refund', 10) -- not tickets",
    question: "who asked for a refund?",
  });
  assert.ok(own.ok, own.text);
  assert.deepEqual(JSON.parse(own.text).rows, [{ served: "conversations" }]);
});

test("the table scope without a fixed table, or where one cannot apply, stops the server and says why", async () => {
  for (const [env, said] of [
    [
      { INFINO_MCP_SCOPE: "table" },
      /INFINO_MCP_SCOPE=table holds the server to one table and INFINO_MCP_TABLE names none/,
    ],
    [{ INFINO_MCP_SCOPE: "table", INFINO_MCP_TABLE: " " }, /INFINO_MCP_TABLE names none/],
    // A local catalog has no fixed table to be held to.
    [
      HELD,
      /INFINO_MCP_SCOPE=table holds the server to conversations, which takes an Infino Cloud connection/,
    ],
  ]) {
    // No client: the server must exit before it serves anything.
    const child = spawnProcess(process.execPath, [SERVER], {
      env: { ...process.env, INFINO_MCP_URI: "memory://", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 1, stderr);
    assert.match(stderr, said);
    assert.match(stderr, /The server did not start\./);
    assert.doesNotMatch(stderr, /ready on stdio/);
    assert.equal(stdout, "");
  }
});

test("read-only, the table scope and a fixed table together: one table, reads only", async () => {
  const { call, tools, instructions, log } = await serve({
    ...HELD,
    ...API_TOOLS,
    INFINO_MCP_READ_ONLY: "1",
  });
  assert.deepEqual(
    [...tools.keys()],
    [
      "infino_list_tables",
      "infino_describe_table",
      "infino_semantic_search",
      "infino_keyword_search",
      "infino_hybrid_search",
      "infino_token_match",
      "infino_exact_match",
      "infino_count",
      "infino_sql",
      "infino_describe_columns",
      "infino_hydrate_status",
      "infino_page",
      "infino_find",
      "infino_table_card",
      "infino_validate",
    ],
  );
  for (const [name, tool] of tools) assert.equal(tool.annotations.readOnlyHint, true, name);
  assert.match(instructions, /This server is read-only/);
  assert.match(instructions, /This server is held to the conversations table/);
  const sql = description({ tools }, "infino_sql");
  assert.match(sql, /^SQL over conversations\(/);
  assert.match(sql, /This server is read-only: one SELECT/);
  assert.match(sql, /held to the conversations table/);
  assert.match(log.stderr, /read-only: on, scope: table, table: conversations\)/);

  // A write is refused as a write, a read of another table as another table,
  // and neither reaches the service; a read of the fixed table runs.
  const write = await call("infino_sql", { query: "DELETE FROM conversations" });
  assert.match(write.text, /^sql refused: this server is read-only/);
  assert.deepEqual(write.asked, []);
  const made = await call("infino_sql", { query: "CREATE TABLE copy AS SELECT * FROM conversations" });
  assert.match(made.text, /^sql refused: this server is read-only/);
  const other = await call("infino_sql", { query: "SELECT * FROM tickets" });
  assert.match(other.text, /^sql refused: this server is held to the conversations table/);
  const count = await call("infino_count", { table: "tickets", query: "refund" });
  assert.match(count.text, REFUSED);
  const found = await call("infino_find", { query: "refund" });
  assert.ok(found.ok, found.text);
  assert.deepEqual(found.tables, ["conversations"]);
});

// --- the size budget, on by default -------------------------------------------------

const WIDE = "SELECT conversation_id, body AS wide FROM bm25_search('conversations', 'body', 'refund', 300)";

test("with a fixed table a read is held to the size budget unless the call says budget: false", async () => {
  const plain = await serve();
  const fixed = await serve(FIXED);
  // Without the setting nothing is cut unless the call asks.
  const whole = JSON.parse((await plain.call("infino_sql", { query: WIDE })).text);
  assert.ok(!("hint" in whole));
  assert.deepEqual(
    whole.rows.map((r) => r.wide.length),
    [13_000, 13_000, 13_000],
  );
  assert.match(
    plain.tools.get("infino_sql").inputSchema.properties.budget.description,
    /Absent or false, rows and `validation` come back whole, as the service sent them\.$/,
  );

  // With it, the same statement is cut as `budget: true` cuts it.
  const held = JSON.parse((await fixed.call("infino_sql", { query: WIDE })).text);
  assert.match(held.hint, /./);
  assert.equal(held.rows.length, 3, "every row is kept");
  assert.ok(held.rows[0].wide.length < 13_000, "a long cell is cut");
  assert.deepEqual(held, {
    ...JSON.parse((await plain.call("infino_sql", { query: WIDE, budget: true })).text),
    took_ms: held.took_ms,
  });
  assert.deepEqual(
    JSON.parse((await fixed.call("infino_sql", { query: WIDE, budget: true })).text).rows,
    held.rows,
  );
  // And `budget: false` returns the rows as the service sent them.
  const asked = JSON.parse((await fixed.call("infino_sql", { query: WIDE, budget: false })).text);
  assert.ok(!("hint" in asked));
  assert.deepEqual(asked.rows, whole.rows);

  const sql = fixed.tools.get("infino_sql");
  assert.match(
    sql.inputSchema.properties.budget.description,
    /This server is set to the conversations table, so a read is held to the budget when this is absent too; false returns rows and `validation` whole/,
  );
  assert.match(
    sql.description,
    /`budget`, which is on here unless a call passes `budget: false`, keeps every row/,
  );
  assert.doesNotMatch(sql.description, /without them nothing changes/);
  assert.match(
    plain.tools.get("infino_sql").description,
    /and without them nothing changes: `budget: true` keeps/,
  );

  // A table startup could not describe leaves the budget off, as the descriptions are left general.
  const undescribed = await serve(FIXED, { schemaStatus: 500 });
  const untouched = JSON.parse((await undescribed.call("infino_sql", { query: WIDE })).text);
  assert.ok(!("hint" in untouched));
});

// --- the card and the check as tools -------------------------------------------------

test("with INFINO_MCP_API_TOOLS the card and the check are tools, and infino_sql carries neither", async () => {
  const off = await serve(FIXED);
  const on = await serve({ ...FIXED, ...API_TOOLS });
  for (const name of CARD_TOOLS) {
    assert.ok(!off.tools.has(name), `${name} offered without the setting`);
    const { properties, required = [] } = on.tools.get(name).inputSchema;
    assert.ok(!required.includes("table"), `${name} requires table`);
    assert.match(properties.table.description, /Absent, conversations, the table this server is set to\./);
  }
  assert.deepEqual([...on.tools.keys()].slice(-3), ["infino_find", ...CARD_TOOLS]);
  assert.deepEqual(
    [...off.tools.keys()],
    [...on.tools.keys()].filter((name) => !CARD_TOOLS.includes(name)),
  );

  const card = await on.call("infino_table_card", {});
  assert.ok(card.ok, card.text);
  assert.equal(JSON.parse(card.text).table, "conversations");
  const checked = await on.call("infino_validate", { question: "any refunds?", statement: "s", rows: [] });
  assert.ok(checked.ok, checked.text);
  assert.equal(checked.asked.at(-1).body.table_name, "conversations");

  // The description folds in no card and says where the card and the check are.
  const [was, is] = [description(off, "infino_sql"), description(on, "infino_sql")];
  assert.ok(was.endsWith(JSON.stringify(CONVERSATIONS_CARD)));
  assert.ok(!is.includes(JSON.stringify(CONVERSATIONS_CARD)));
  assert.match(
    is,
    /The result is the rows alone: read a table's measured shape with infino_table_card before your first statement over it, and check a result against the question with infino_validate\.$/,
  );
  assert.match(was, /has its rows checked against `question`/);
  assert.doesNotMatch(is, /has its rows checked against `question`|measured shape, computed from it/);
  assert.match(
    on.tools.get("infino_sql").inputSchema.properties.question.description,
    /Used only by the service's grader/,
  );
  assert.match(
    off.tools.get("infino_sql").inputSchema.properties.question.description,
    /Used only to check the rows against it/,
  );
  // The card was not read for the description either way but once, by startup.
  assert.match(on.instructions, /\n- infino_table_card - .*\n- infino_validate - /);
  assert.doesNotMatch(off.instructions, /infino_table_card|infino_validate/);

  // A statement that searches text is sent with no check, only the order for its question.
  const query = "SELECT conversation_id FROM bm25_search('conversations', 'body', 'refund', 10)";
  const question = "who asked for a refund?";
  const [checkedRows, rowsAlone] = [
    await off.call("infino_sql", { query, question }),
    await on.call("infino_sql", { query, question }),
  ];
  assert.ok(rowsAlone.ok, rowsAlone.text);
  assert.deepEqual(checkedRows.asked.at(-1).body.validate, {
    table_name: "conversations",
    field_name: "body",
    question,
  });
  assert.ok("validation" in JSON.parse(checkedRows.text));
  assert.deepEqual(rowsAlone.asked.at(-1).body, { query, rerank: { question } });
  assert.ok(!("validation" in JSON.parse(rowsAlone.text)));
});

// --- the tables beside the fixed one -------------------------------------------------

test("the infino_sql description lists the columns of the other tables, without their cards", async () => {
  const fixed = await serve(FIXED);
  const sql = description(fixed, "infino_sql");
  assert.match(
    sql,
    /Also in this database, and joinable with conversations in one statement: tickets\(ticket_id utf8, body large_utf8\); accounts\(account_id i64, kind utf8\); scans\(document utf8, page i32, text large_utf8\)\. Their columns are listed without statistics: infino_describe_columns with your question and no table returns the cards/,
  );
  assert.match(
    sql,
    /one that touches two is one JOIN on the predicate infino_join_keys returns, never one query per table\./,
  );
  // No card but the fixed table's own: the others' were asked for at the measured tier, for their pages alone.
  assert.ok(!sql.includes(JSON.stringify(SCANS_CARD)));
  const startup = fixed.svc.seen.filter((r) => r.table !== "conversations");
  assert.deepEqual(startup.map((r) => `${r.route} ${r.table ?? ""}`.trim()).sort(), [
    "account/features",
    "list_tables",
    "schema accounts",
    "schema scans",
    "schema tickets",
    "table_card accounts",
    "table_card scans",
    "table_card tickets",
  ]);
  // The tools still read each table themselves: nothing startup read is kept for them.
  const found = await fixed.call("infino_find", { table: "tickets", query: "refund" });
  assert.deepEqual(
    found.asked.map((r) => r.route),
    ["schema", "table_card", "hydrate", "query_sql"],
  );

  // Not without the setting, and not in the table scope, which reaches one table.
  assert.doesNotMatch(description(await serve(), "infino_sql"), /Also in this database/);
  const held = await serve(HELD);
  assert.doesNotMatch(description(held, "infino_sql"), /Also in this database|tickets|scans/);
  assert.ok(!held.svc.seen.some((r) => r.route === "schema" && r.table !== "conversations"));
});

test("the other tables are capped, and a slow or failed read of them leaves them out with one line", async () => {
  const shape = tableShapeFrom("events", [
    { name: "id", type: "utf8" },
    { name: "body", type: "large_utf8" },
  ]);
  const fixed = { shape, serviceEmbeds: false };
  // Nothing read, nothing said.
  assert.equal(otherTablesNote(fixed, undefined), "");
  assert.equal(otherTablesNote(fixed, { pages: false, others: [], otherCount: 0 }), "");
  // The tables past the cap are counted, and one whose schema could not be read is named alone.
  const note = otherTablesNote(fixed, {
    pages: false,
    others: [
      { table: "a", columns: "x utf8" },
      { table: "b", columns: "" },
    ],
    otherCount: 5,
  });
  assert.match(note, /in one statement: a\(x utf8\); b; and 3 other tables infino_list_tables names\. /);

  const many = Array.from({ length: TABLES_READ_MAX + 10 }, (_, i) => `t${i}`);
  const wide = Array.from({ length: OTHER_COLUMNS_LISTED + 5 }, (_, i) => ({ name: `c${i}`, type: "utf8" }));
  const asked = { cards: 0, schemas: 0 };
  const service = (over = {}) => ({
    database: "catalog",
    quick: () => ({
      listTables: async () => ["events", ...many],
      tableCard: async (table) => {
        asked.cards += 1;
        return { card: {}, pages: table === "t3" };
      },
      schema: async () => {
        asked.schemas += 1;
        return wide;
      },
      ...over,
    }),
  });
  const said = [];
  const error = console.error;
  console.error = (line) => said.push(line);
  try {
    const read = await readDatabaseTables(service(), "events", Promise.resolve(fixed), String);
    assert.deepEqual(asked, { cards: TABLES_READ_MAX, schemas: OTHER_TABLES_LISTED });
    assert.equal(read.pages, true);
    assert.equal(read.otherCount, many.length);
    assert.equal(read.others.length, OTHER_TABLES_LISTED);
    assert.match(read.others[0].columns, /^c0 utf8, .*c39 utf8, and 5 more columns$/);
    // With no fixed table described there is nothing to list them in: pages alone.
    asked.schemas = 0;
    const pagesOnly = await readDatabaseTables(service(), undefined, Promise.resolve(false), String);
    assert.deepEqual(pagesOnly, { pages: true, others: [], otherCount: 0 });
    assert.equal(asked.schemas, 0);
    assert.deepEqual(said, []);

    // Schemas that do not answer within the budget: the pages heard in time stand, no table is listed.
    const slow = await readDatabaseTables(
      service({ schema: () => new Promise(() => {}) }),
      "events",
      Promise.resolve(fixed),
      String,
      50,
    );
    assert.deepEqual(slow, { pages: true, others: [], otherCount: 0 });
    // A listing that does not answer, or fails: nothing is known.
    const stuck = await readDatabaseTables(
      service({ listTables: () => new Promise(() => {}) }),
      "events",
      Promise.resolve(fixed),
      String,
      50,
    );
    assert.equal(stuck, undefined);
    const failed = await readDatabaseTables(
      service({ listTables: () => Promise.reject(new Error("the database is starting")) }),
      "events",
      Promise.resolve(fixed),
      String,
    );
    assert.equal(failed, undefined);
    assert.equal(said.length, 3, said.join("\n"));
    assert.match(
      said[0],
      /were not read within 0\.05 s of startup; the infino_sql description lists no other table\./,
    );
    assert.match(said[1], /were not read within 0\.05 s of startup; none of them is known to have pages/);
    assert.match(
      said[2],
      /could not be read \(Error: the database is starting\); none of them is known to have pages/,
    );
  } finally {
    console.error = error;
  }
});

// --- a question asked across the database --------------------------------------------

test("with a fixed table, describe_columns with a question and no table asks across the database", async () => {
  const { call, tools } = await serve(FIXED);
  assert.match(
    tools.get("infino_describe_columns").inputSchema.properties.table.description,
    /With a `question` and no table, the question is asked across the database instead/,
  );
  const question = "which tickets were refunded?";
  const across = await call("infino_describe_columns", { question });
  assert.ok(across.ok, across.text);
  // The database's tables are listed, then their cards asked for in one call.
  assert.deepEqual(
    across.asked.map((r) => [r.route, r.query]),
    [
      ["list_tables", {}],
      ["table_card", { tables: "conversations,tickets,accounts,scans", question }],
    ],
  );
  assert.deepEqual(JSON.parse(across.text), {
    question,
    cards: [{ table: "tickets" }],
    note: `ranked for the question: ${question}`,
  });

  // A pattern with no table and no question reads the fixed table; a
  // question beside it still goes across the database.
  const own = await call("infino_describe_columns", { pattern: "*" });
  assert.equal(JSON.parse(own.text).table, "conversations");
  assert.equal(own.asked.at(-1).query.table, "conversations");
  const both = await call("infino_describe_columns", { pattern: "b*", question });
  assert.ok("cards" in JSON.parse(both.text));
  // A table named beside the question is that table's columns.
  const one = await call("infino_describe_columns", { table: "scans", question });
  assert.equal(JSON.parse(one.text).table, "scans");
  assert.deepEqual(one.asked.at(-1).query, { table: "scans", pattern: "*", question });

  // In the table scope the question is about the one table.
  const held = await serve(HELD);
  const alone = await held.call("infino_describe_columns", { question });
  assert.equal(JSON.parse(alone.text).table, "conversations");
  assert.deepEqual(
    alone.asked.map((r) => r.route),
    ["table_card"],
  );
  assert.equal(alone.asked[0].query.tables, undefined);
});

// --- the instructions, by what is offered --------------------------------------------

test("the instructions name the fixed table's own tools, and only tools the client is offered", async () => {
  const named = (served) => [...served.instructions.matchAll(/\binfino_[a-z_]+\b/g)].map(([name]) => name);
  const every = async (env) => {
    const served = await serve(env);
    for (const name of named(served)) assert.ok(served.tools.has(name), `${name} named and not offered`);
    // The guide is plain prose: no long dash (U+2014) in it.
    assert.ok(!served.instructions.split("\n\n")[0].includes(String.fromCharCode(0x2014)));
    return served.instructions;
  };

  const held = await every(HELD);
  assert.match(held, /^Infino is serving the conversations table, one row per record\. Which tool/);
  assert.match(
    held,
    / This server is held to the conversations table: every tool reads it alone, and a call or statement that names another table is refused\.\n\n/,
  );
  assert.doesNotMatch(held, /infino_join_keys|infino_list_databases|other tables|the cards of the tables/);

  const readOnly = await every({ ...FIXED, INFINO_MCP_READ_ONLY: "1" });
  assert.doesNotMatch(readOnly, /infino_hydrate\b|infino_hydrate_cancel|Writing data/);
  assert.match(readOnly, /\n- infino_hydrate_status - where a load of a table stands: /);
  assert.match(readOnly, /\n\nThis server is read-only: /);

  const database = await every({ ...FIXED, INFINO_MCP_SCOPE: "database" });
  assert.doesNotMatch(database, /infino_list_databases|`database`/);
  assert.match(database, /\n- infino_join_keys - /);

  // No vector column: the ranked search is the keyword one. No full text: neither find nor a search.
  const tickets = await every({ INFINO_MCP_TABLE: "tickets" });
  assert.match(tickets, /\n- infino_keyword_search - .*over body \(pass table "tickets"\)/);
  assert.doesNotMatch(tickets, /infino_hybrid_search/);
  assert.match(tickets, /Cite no row by an id: its ticket_id or _id looks a row up/);
  const accounts = await every({ INFINO_MCP_TABLE: "accounts" });
  assert.match(
    accounts,
    /No column of accounts is full-text indexed, so there is no find or search over it and no search function/,
  );
  assert.doesNotMatch(accounts, /infino_find|infino_keyword_search|infino_hybrid_search/);
  assert.match(accounts, /Rows come back with the columns their statement selected\./);

  // A table of documents is told where a whole one is read; a table of passages what a row is.
  const documents = tableShapeFrom(
    "docs",
    [
      { name: "path", type: "utf8" },
      { name: "chunk", type: "i32" },
      { name: "content", type: "large_utf8" },
    ],
    null,
    { state: "succeeded", request: { table: "docs", chunk: { column: "content" } } },
  );
  const guide = fixedTableInstructions(
    { shape: documents, serviceEmbeds: false },
    {
      held: false,
      otherTables: 0,
      describeColumns: false,
      joinKeys: true,
      apiTools: false,
      account: false,
      hydrate: false,
    },
  );
  assert.match(guide, /^Infino is serving the docs table, one row per passage of a record's content\. /);
  assert.match(guide, /\n- infino_read - A whole document - every row sharing a path/);
  // With no other table there is nothing to join, whatever is offered.
  assert.doesNotMatch(guide, /infino_join_keys|infino_describe_columns|infino_hydrate|infino_list_databases/);
});
