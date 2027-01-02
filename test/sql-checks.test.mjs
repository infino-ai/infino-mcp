// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The checks infino_sql runs on an Infino Cloud connection: every read over a
// table has its rows checked against its question (against the column its text
// search names, else its table's main text column), and on an
// account with the agent tools on, a statement that joins tables without a key
// the service found runs, and its result names the keys. Unit-level over the join gate
// and the HTTPS client, and end to end: the built server spawned over stdio
// against a local stand-in for the service.
// Requires `npm run build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AgentApi, AgentApiError, searchedTextColumn, validationUnavailable } from "../dist/agent-api.js";
import { joinGate, joinsTables, withoutComments } from "../dist/join-gate.js";
import { LINK_KEY_ALIAS, catalogRead, linkLookupSql } from "../dist/tools/sql.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

// --- the join gate, unit-level ----------------------------------------------

const KNOWN = ["visitors", "events", "accounts"];
const KEYS = [{ from_table: "events", to_table: "visitors", predicate: "events.visitor_id = visitors.id" }];
const keys = async () => KEYS;

test("a join on the key the service found runs, aliases and either order included", async () => {
  for (const sql of [
    "SELECT * FROM events JOIN visitors ON events.visitor_id = visitors.id",
    "SELECT * FROM events e JOIN visitors AS v ON v.id = e.visitor_id",
    "SELECT * FROM events e, visitors v WHERE e.visitor_id = v.id",
  ]) {
    assert.equal((await joinGate(sql, KNOWN, keys)).kind, "run", sql);
  }
});

test("a join on another pair of columns is found off the keys, with the keys", async () => {
  const verdict = await joinGate(
    "SELECT * FROM events e JOIN visitors v ON e.account = v.account",
    KNOWN,
    keys,
  );
  assert.equal(verdict.kind, "offKey");
  assert.deepEqual(verdict.tables, ["visitors", "events"]);
  assert.equal(verdict.keys[0].predicate, "events.visitor_id = visitors.id");
});

test("an IN subquery's column is the table its qualifier names, not the first after FROM", async () => {
  const known = [...KNOWN, "orgs"];
  for (const sql of [
    "SELECT * FROM events e WHERE e.visitor_id IN (SELECT o.id FROM visitors v JOIN orgs o ON v.name = o.name)",
    "DELETE FROM events WHERE events.visitor_id IN (SELECT o.id FROM visitors v JOIN orgs o ON v.name = o.name)",
  ]) {
    assert.equal((await joinGate(sql, known, keys)).kind, "offKey", sql);
  }
  const onKey =
    "SELECT * FROM events e WHERE e.visitor_id IN (SELECT v.id FROM visitors v JOIN orgs o ON v.name = o.name)";
  assert.equal((await joinGate(onKey, known, keys)).kind, "run");
});

test("a NOT IN subquery on the key is on the key", async () => {
  for (const sql of [
    "SELECT * FROM events WHERE visitor_id NOT IN (SELECT id FROM visitors)",
    "DELETE FROM events WHERE visitor_id NOT IN (SELECT id FROM visitors)",
  ]) {
    assert.equal((await joinGate(sql, KNOWN, keys)).kind, "run", sql);
  }
});

test("statements that join nothing run without asking for keys", async () => {
  let asked = 0;
  const counting = async () => (asked++, KEYS);
  for (const sql of [
    "SELECT count(*) FROM events",
    "SELECT count(*) FROM events UNION ALL SELECT count(*) FROM visitors",
    "SELECT (SELECT count(*) FROM events), (SELECT count(*) FROM visitors)",
    "SELECT * FROM events WHERE note = 'visitors joined'",
  ]) {
    assert.equal((await joinGate(sql, KNOWN, counting)).kind, "run", sql);
  }
  assert.equal(asked, 0);
});

test("a key written between subqueries and CTEs, each over one table, is the tables' key", async () => {
  // Each table grouped by its key in a subquery, then the two joined on it.
  const grouped =
    "SELECT v.id, v.n, e.events FROM (SELECT id, count(*) AS n FROM visitors GROUP BY id) v " +
    "LEFT JOIN (SELECT visitor_id, count(*) AS events FROM events GROUP BY visitor_id) e " +
    "ON e.visitor_id = v.id ORDER BY v.n DESC LIMIT 40";
  assert.equal((await joinGate(grouped, KNOWN, keys)).kind, "run");
  for (const sql of [
    "WITH v AS (SELECT id FROM visitors), e AS (SELECT visitor_id FROM events) SELECT count(*) FROM v JOIN e ON e.visitor_id = v.id",
    "WITH recent AS (SELECT * FROM events WHERE ts > 0) SELECT r.visitor_id FROM visitors s JOIN recent r ON r.visitor_id = s.id",
  ]) {
    assert.equal((await joinGate(sql, KNOWN, keys)).kind, "run", sql);
  }
  // On another pair of columns, the subqueries are off the keys as the tables are.
  const off = grouped.replace("ON e.visitor_id = v.id", "ON e.events = v.n");
  assert.equal((await joinGate(off, KNOWN, keys)).kind, "offKey");
});

test("a column renamed inside a subquery or CTE is not read as the table's key", async () => {
  // Wrapping an off-key join in a subquery that renames a column does not
  // pass for the key: the plain form is off the keys, and so is this.
  for (const sql of [
    "SELECT v.n FROM (SELECT account AS id, count(*) AS n FROM visitors GROUP BY account) v " +
      "JOIN (SELECT visitor_id FROM events) e ON e.visitor_id = v.id",
    "WITH e AS (SELECT account AS visitor_id FROM events) SELECT count(*) FROM e JOIN visitors v ON e.visitor_id = v.id",
    "WITH e AS (SELECT account AS visitor_id FROM events) SELECT count(*) FROM e x JOIN visitors v ON x.visitor_id = v.id",
  ]) {
    assert.equal((await joinGate(sql, KNOWN, keys)).kind, "offKey", sql);
  }
  // The column carried as itself, as `*`, or as `x AS x` still reads as the table's.
  for (const sql of [
    "SELECT x.id FROM (SELECT v.id FROM visitors v) x JOIN events e ON e.visitor_id = x.id",
    "SELECT x.id FROM (SELECT * FROM visitors) x JOIN events e ON e.visitor_id = x.id",
    "WITH e AS (SELECT visitor_id AS visitor_id FROM events) SELECT count(*) FROM e JOIN visitors v ON e.visitor_id = v.id",
  ]) {
    assert.equal((await joinGate(sql, KNOWN, keys)).kind, "run", sql);
  }
});

test("a renamed column inside a key written as an expression is not read as the table's key", async () => {
  // The service may return a key whose side is an expression. A derived
  // name that renames the column inside that expression is held to the key
  // like any other: the column need not sit next to the `=`.
  const expressionKeys = async () => [
    { from_table: "events", to_table: "visitors", predicate: "lower(events.visitor_id) = visitors.id" },
  ];
  const renamed =
    "SELECT count(*) FROM (SELECT account AS visitor_id FROM events) e JOIN visitors v ON lower(e.visitor_id) = v.id";
  assert.equal((await joinGate(renamed, KNOWN, expressionKeys)).kind, "offKey");
  // In a WHERE, and through a CTE, the same.
  for (const sql of [
    "SELECT count(*) FROM (SELECT account AS visitor_id FROM events) e, visitors v WHERE lower(e.visitor_id) = v.id",
    "WITH e AS (SELECT account AS visitor_id FROM events) SELECT count(*) FROM e JOIN visitors v ON lower(e.visitor_id) = v.id",
  ]) {
    assert.equal((await joinGate(sql, KNOWN, expressionKeys)).kind, "offKey", sql);
  }
  // The column carried as itself still reads as the table's, and a renamed
  // column only selected or sorted on changes nothing.
  for (const sql of [
    "SELECT count(*) FROM (SELECT visitor_id FROM events) e JOIN visitors v ON lower(e.visitor_id) = v.id",
    "SELECT e.n FROM (SELECT visitor_id, count(*) AS n FROM events GROUP BY visitor_id) e JOIN visitors v ON lower(e.visitor_id) = v.id ORDER BY e.n",
  ]) {
    assert.equal((await joinGate(sql, KNOWN, expressionKeys)).kind, "run", sql);
  }
});

test("a derived name is judged column by column: a join on a carried key runs", async () => {
  // The key's column is carried as itself; the other column the statement
  // filters or joins on is computed or renamed inside, which says nothing
  // about the key.
  const expressionKeys = async () => [
    { from_table: "events", to_table: "visitors", predicate: "lower(events.visitor_id) = visitors.id" },
  ];
  for (const sql of [
    "SELECT count(*) FROM (SELECT visitor_id, lower(url) AS page FROM events) e JOIN visitors v ON lower(e.visitor_id) = v.id WHERE e.page LIKE '%pricing%'",
    "SELECT count(*) FROM (SELECT visitor_id, length(url) AS size FROM events) e JOIN visitors v ON lower(e.visitor_id) = v.id WHERE e.size = 0",
    "WITH e AS (SELECT visitor_id, count(*) AS n FROM events GROUP BY visitor_id) SELECT count(*) FROM e JOIN visitors v ON lower(e.visitor_id) = v.id WHERE e.n > 1",
    "SELECT count(*) FROM (SELECT visitor_id, account AS name FROM events) e JOIN visitors v ON lower(e.visitor_id) = v.id AND e.name = v.name",
  ]) {
    assert.equal((await joinGate(sql, KNOWN, expressionKeys)).kind, "run", sql);
  }
  // A renamed column stays off the key when the derived name is the
  // table's own name, where it would otherwise read as the table's column.
  const shadowed =
    "SELECT count(*) FROM (SELECT account AS visitor_id FROM events) events JOIN visitors v ON lower(events.visitor_id) = v.id";
  assert.equal((await joinGate(shadowed, KNOWN, expressionKeys)).kind, "offKey");
});

test("a subquery over two tables stands for neither", async () => {
  // The join inside is held to the key on its own; an outer join on the
  // subquery's columns names no table the check can hold it to.
  const inner = "SELECT x.id FROM (SELECT v.id FROM visitors v JOIN events e ON e.visitor_id = v.id) x";
  assert.equal((await joinGate(inner, KNOWN, keys)).kind, "run");
  const innerOff = inner.replace("ON e.visitor_id = v.id", "ON e.account = v.account");
  assert.equal((await joinGate(innerOff, KNOWN, keys)).kind, "offKey");
});

test("a subquery over another table is a join", () => {
  assert.ok(joinsTables("SELECT * FROM events WHERE visitor_id IN (SELECT id FROM visitors)", KNOWN));
});

test("two tables with no key between them run as written", async () => {
  const verdict = await joinGate(
    "SELECT * FROM events JOIN accounts ON events.a = accounts.b",
    KNOWN,
    async () => [],
  );
  assert.equal(verdict.kind, "run");
});

test("a table named only in a comment is not in the statement", () => {
  assert.equal(
    withoutComments("SELECT 1 -- FROM visitors\nFROM events /* JOIN visitors */"),
    "SELECT 1 \nFROM events  ",
  );
  assert.equal(
    withoutComments("SELECT '--not a comment' FROM events"),
    "SELECT '--not a comment' FROM events",
  );
});

// --- the checked query, unit-level ------------------------------------------

test("the searched column is read off the first text search of a read", () => {
  assert.deepEqual(searchedTextColumn("SELECT * FROM bm25_search('docs', 'body', 'timeout', 10)"), {
    table: "docs",
    column: "body",
  });
  assert.deepEqual(
    searchedTextColumn(
      "WITH h AS (SELECT * FROM hybrid_search('docs','title','x','vec','0.1,0.2',5)) SELECT * FROM h",
    ),
    { table: "docs", column: "title" },
  );
  assert.equal(searchedTextColumn("SELECT * FROM vector_search('docs','vec','0.1,0.2',5)"), null);
  assert.equal(searchedTextColumn("SELECT count(*) FROM docs"), null);
  assert.equal(
    searchedTextColumn("DELETE FROM docs WHERE id IN (SELECT id FROM bm25_search('docs','body','x',5))"),
    null,
  );
});

test("a checked query posts the statement with its validation under the service's names", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ rows: [{ id: 1 }], validation: { valid: true, check: "anchors" } }));
  };
  const api = new AgentApi({ base: "https://svc", database: "logs" }, "inf_key", fetchImpl);
  const result = await api.querySqlValidated("SELECT 1", { table: "docs", column: "body", question: "q?" });
  assert.equal(calls[0].url, "https://svc/v1/query_sql/logs");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    query: "SELECT 1",
    validate: { table_name: "docs", field_name: "body", question: "q?" },
  });
  assert.deepEqual(result, { rows: [{ id: 1 }], validation: { valid: true, check: "anchors" } });
});

test("only the deployment's own 'not available' reads as no check", () => {
  const unavailable = new AgentApiError(
    "query_sql",
    400,
    "query_sql validation is not available on this deployment; send the query without `validate`",
  );
  assert.ok(validationUnavailable(unavailable));
  assert.ok(
    !validationUnavailable(new AgentApiError("query_sql", 400, "GROUP BY over bm25_search with k 10")),
  );
  assert.ok(!validationUnavailable(new Error("validation is not available on this deployment")));
});

// --- the link lookup, unit-level --------------------------------------------

test("the link lookup compares an _id as a string and reads it back as one", () => {
  const id = "32995980872922260363525666898294";
  assert.equal(
    linkLookupSql("mail", "_id", "permalink", [id, "7"]),
    `SELECT CAST(_id AS VARCHAR) AS "${LINK_KEY_ALIAS}", "permalink" FROM "mail" ` +
      `WHERE "_id" IN ('${id}', '7')`,
  );
});

test("the link lookup quotes a table's own key the same way, quotes doubled", () => {
  assert.equal(
    linkLookupSql("mail", "message_id", "permalink", ["a'b"]),
    `SELECT "message_id" AS "${LINK_KEY_ALIAS}", "permalink" FROM "mail" WHERE "message_id" IN ('a''b')`,
  );
});

// --- the catalog views, unit-level ------------------------------------------

test("a statement reading information_schema, or a SHOW statement, reads the catalog's views", () => {
  for (const sql of [
    "SELECT table_name, column_name FROM information_schema.columns WHERE column_name ILIKE '%app%' LIMIT 50",
    'SELECT * FROM "information_schema"."tables"',
    "select * from INFORMATION_SCHEMA.TABLES",
    "WITH c AS (SELECT * FROM information_schema.columns) SELECT count(*) FROM c",
    // An apostrophe in a double-quoted name must not pair with a later quote.
    `SELECT "don't" FROM information_schema.columns WHERE x = 'a'`,
  ]) {
    assert.equal(catalogRead(withoutComments(sql)), "information_schema", sql);
  }
  for (const sql of ["SHOW TABLES", "  show columns from events", "SHOW CREATE TABLE events"]) {
    assert.equal(catalogRead(withoutComments(sql)), "a SHOW statement", sql);
  }
});

test("a value or a comment naming information_schema is not a read of it", () => {
  for (const sql of [
    "SELECT * FROM events WHERE note = 'see information_schema.columns'",
    `SELECT "it's" FROM events WHERE note = 'information_schema'`,
    "SELECT * FROM events -- not information_schema",
    "SELECT show_count FROM events",
    "DESCRIBE events",
  ]) {
    assert.equal(catalogRead(withoutComments(sql)), null, sql);
  }
});

// --- the server, end to end -------------------------------------------------

/** A stand-in for the service: the features route answers `features`, the
 * binding's table listing two tables, join_keys one key, and query_sql the
 * checked envelope, or `sqlRefusal` as a 400 when given. */
async function standIn(features, sqlRefusal) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, body });
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.url === "/v1/account/features") return send(200, features);
      if (req.url === "/v1/list_tables/catalog") return send(200, ["events", "visitors"]);
      // The tables' schemas, with no card: events' text column is read off its type.
      if (req.url === "/v1/schema/catalog") {
        const table = JSON.parse(body).table_name;
        return send(200, [
          { name: "id", type: "int64" },
          ...(table === "events" ? [{ name: "body", type: "large_utf8" }] : []),
        ]);
      }
      if (req.url === "/v1/join_keys/catalog") {
        return send(200, {
          joins: [
            { from_table: "events", to_table: "visitors", predicate: "events.visitor_id = visitors.id" },
          ],
        });
      }
      if (req.url === "/v1/query_sql/catalog") {
        if (sqlRefusal) return send(400, { error: sqlRefusal });
        return send(200, { rows: [{ path: "a.rs" }], validation: { valid: false, absent: ["frobnicate"] } });
      }
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, server, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

async function serve(features, sqlRefusal) {
  const svc = await standIn(features, sqlRefusal);
  const client = new Client({ name: "sql-checks", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...process.env, INFINO_MCP_URI: svc.uri, INFINO_API_KEY: "inf_test" },
      stderr: "ignore",
    }),
  );
  after(async () => {
    await client.close();
    svc.server.close();
  });
  return { client, svc };
}

const SEARCH = "SELECT path FROM bm25_search('events', 'body', 'frobnicate', 10)";

test("a text search on Cloud comes back with its verdict, whatever the account's agent switch", async () => {
  for (const features of [{ agent_apis: false }, { agent_apis: true }]) {
    const { client, svc } = await serve(features);
    const result = await client.callTool({
      name: "infino_sql",
      arguments: { query: SEARCH, question: "who frobnicates?" },
    });
    assert.ok(!result.isError, result.content[0].text);
    const body = JSON.parse(result.content[0].text);
    assert.deepEqual(body.rows, [{ path: "a.rs" }]);
    assert.deepEqual(body.validation.absent, ["frobnicate"]);
    const sent = JSON.parse(svc.seen.find((r) => r.url === "/v1/query_sql/catalog").body);
    assert.deepEqual(sent.validate, {
      table_name: "events",
      field_name: "body",
      question: "who frobnicates?",
    });
  }
});

test("without the agent tools, a read with no text search of its own runs unchecked", async () => {
  const { client, svc } = await serve({ agent_apis: false });
  // The stand-in answers no binding read, so only what was asked is checked.
  await client.callTool({
    name: "infino_sql",
    arguments: { query: "SELECT id FROM events WHERE id > 1", question: "who frobnicates?" },
  });
  const checked = svc.seen.filter((r) => r.url === "/v1/query_sql/catalog").map((r) => JSON.parse(r.body));
  assert.ok(
    checked.every((b) => b.validate === undefined),
    JSON.stringify(checked),
  );
});

test("with the agent tools, a read with no text search is checked too, against its table's main text column", async () => {
  const { client, svc } = await serve({ agent_apis: true });
  const result = await client.callTool({
    name: "infino_sql",
    arguments: { query: "SELECT id FROM events WHERE id > 1", question: "who frobnicates?" },
  });
  assert.ok(!result.isError, result.content[0].text);
  assert.deepEqual(JSON.parse(result.content[0].text).validation.absent, ["frobnicate"]);
  const sent = JSON.parse(svc.seen.find((r) => r.url === "/v1/query_sql/catalog").body);
  assert.deepEqual(sent.validate, { table_name: "events", field_name: "body", question: "who frobnicates?" });
});

test("a read over a table with no text column runs without a check", async () => {
  const { client, svc } = await serve({ agent_apis: false });
  await client.callTool({
    name: "infino_sql",
    arguments: { query: "SELECT id FROM visitors", question: "q?" },
  });
  const checked = svc.seen.filter((r) => r.url === "/v1/query_sql/catalog").map((r) => JSON.parse(r.body));
  assert.ok(
    checked.every((b) => b.validate === undefined),
    JSON.stringify(checked),
  );
});

test("the tool text tells the agent to pass its question, in SuperGrep's words", async () => {
  const { client } = await serve({ agent_apis: false });
  const sql = (await client.listTools()).tools.find((t) => t.name === "infino_sql");
  assert.match(sql.description, /Pass the question you are answering as 'question'/);
  assert.match(sql.description, /Query again on a refusal rather than answering from it/);
});

test("the service's refusal of a statement reaches the caller in its words", async () => {
  const { client } = await serve(
    { agent_apis: false },
    "GROUP BY over bm25_search with a k under 300 ranks a share",
  );
  const result = await client.callTool({ name: "infino_sql", arguments: { query: SEARCH } });
  assert.ok(result.isError);
  assert.match(result.content[0].text, /ranks a share/);
});

test("on an account with the agent tools, a read joined off the key runs, and names the key", async () => {
  const { client, svc } = await serve({ agent_apis: true });
  const result = await client.callTool({
    name: "infino_sql",
    arguments: { query: "SELECT * FROM events e JOIN visitors v ON e.account = v.account" },
  });
  assert.ok(!result.isError, result.content[0].text);
  assert.match(result.content[0].text, /on columns infino_join_keys did not find/);
  assert.match(result.content[0].text, /events\.visitor_id = visitors\.id/);
  assert.ok(
    svc.seen.some((r) => r.url.startsWith("/v1/query_sql/")),
    "the statement ran",
  );
});

test("on an account with the agent tools, an IN subquery on the key runs with no note", async () => {
  const { client } = await serve({ agent_apis: true });
  const result = await client.callTool({
    name: "infino_sql",
    arguments: { query: "SELECT * FROM events WHERE visitor_id IN (SELECT id FROM visitors)" },
  });
  assert.ok(!result.isError, result.content[0].text);
  assert.doesNotMatch(result.content[0].text, /infino_join_keys did not find/);
});

test("on an account with the agent tools, a write joined off the key is sent, not refused for its join", async () => {
  // The stand-in answers reads only, so a write's reply does not come back
  // here; what shows is that the statement was sent and nothing refused it.
  const { client, svc } = await serve({ agent_apis: true });
  for (const query of [
    "DELETE FROM events WHERE account IN (SELECT account FROM visitors)",
    "WITH s AS (SELECT e.id FROM events e JOIN visitors v ON e.account = v.account) INSERT INTO accounts SELECT id FROM s",
  ]) {
    const before = svc.seen.length;
    const result = await client.callTool({ name: "infino_sql", arguments: { query } });
    assert.doesNotMatch(result.content[0].text, /refused/, result.content[0].text);
    assert.ok(
      svc.seen.slice(before).some((r) => r.body.includes(query.split(" ")[0])),
      `the statement was sent: ${query}`,
    );
  }
});

test("without the agent tools, a join is not checked and the tool text does not mention it", async () => {
  const { client, svc } = await serve({ agent_apis: false });
  const sql = (await client.listTools()).tools.find((t) => t.name === "infino_sql");
  assert.doesNotMatch(sql.description, /infino_join_keys/);
  assert.match(sql.description, /validation/);
  await client.callTool({
    name: "infino_sql",
    arguments: { query: "SELECT * FROM events e JOIN visitors v ON e.account = v.account" },
  });
  assert.ok(!svc.seen.some((r) => r.url === "/v1/join_keys/catalog"));
});

test("a statement reading information_schema is refused before it is sent, naming the tools to use", async () => {
  for (const [features, columnsTool] of [
    [{ agent_apis: true }, true],
    [{ agent_apis: false }, false],
  ]) {
    const { client, svc } = await serve(features);
    for (const query of ["SELECT table_name FROM information_schema.columns", "SHOW TABLES"]) {
      const result = await client.callTool({ name: "infino_sql", arguments: { query } });
      assert.ok(result.isError, query);
      // With the agent tools there is no infino_list_tables or infino_describe_table to send it to.
      if (columnsTool) {
        assert.match(result.content[0].text, /infino_describe_columns/);
        assert.doesNotMatch(result.content[0].text, /infino_list_tables/);
        assert.doesNotMatch(result.content[0].text, /infino_describe_table\b/);
      } else {
        assert.match(result.content[0].text, /infino_list_tables/);
        assert.match(result.content[0].text, /infino_describe_table/);
        assert.doesNotMatch(result.content[0].text, /infino_describe_columns/);
      }
    }
    assert.ok(!svc.seen.some((r) => r.url === "/v1/query_sql/catalog"), "the refused statements never ran");
  }
});
