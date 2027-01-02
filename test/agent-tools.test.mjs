// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The agent tools offered on an Infino Cloud connection whose account has the
// agent routes on. Unit-level over the HTTPS client with a stand-in fetch, and
// end to end: the built server spawned over stdio against a local stand-in for
// the service, so the tool list is checked as a client sees it. The binding's
// own hosted transport is never reached here (nothing calls a binding tool).
// Requires `npm run build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  AgentApi,
  AgentApiError,
  FEATURES_ATTEMPTS,
  columnMatcher,
  hostedEndpoint,
  noCard,
} from "../dist/agent-api.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const AGENT_TOOLS = ["infino_describe_columns", "infino_join_keys", "infino_ask"];

// --- the client, unit-level -------------------------------------------------

test("a hosted URI splits into the service base and the database", () => {
  assert.deepEqual(hostedEndpoint("https://api.example.com/logs"), {
    base: "https://api.example.com",
    database: "logs",
  });
  assert.deepEqual(hostedEndpoint("https://api.example.com/tenant-a/logs/"), {
    base: "https://api.example.com/tenant-a",
    database: "logs",
  });
  assert.equal(hostedEndpoint("https://api.example.com/"), null);
  assert.equal(hostedEndpoint("not a url"), null);
});

/** A fetch that records each call and answers with `status` and `body`. */
function recordingFetch(status, body) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  return { calls, fetchImpl };
}

const ENDPOINT = { base: "https://svc", database: "logs" };

test("the features check reads agent_apis, and a 404 reads as off", async () => {
  for (const [status, body, expected] of [
    [200, { agent_apis: true }, true],
    [200, { agent_apis: false }, false],
    [200, {}, false],
    [404, "not found", false],
  ]) {
    const { calls, fetchImpl } = recordingFetch(status, body);
    const api = new AgentApi(ENDPOINT, "inf_key", fetchImpl);
    assert.equal(await api.agentApisEnabled(), expected, `${status} ${JSON.stringify(body)}`);
    assert.equal(calls[0].url, "https://svc/v1/account/features");
    assert.equal(calls[0].init.headers.authorization, "Bearer inf_key");
  }
});

test("a failing features check is an error the caller decides on, not a silent off", async () => {
  const { fetchImpl } = recordingFetch(500, { error: "store unavailable" });
  const api = new AgentApi(ENDPOINT, "inf_key", fetchImpl);
  await assert.rejects(api.agentApisEnabled(), (err) => {
    assert.ok(err instanceof AgentApiError);
    assert.equal(err.status, 500);
    assert.match(err.message, /store unavailable/);
    return true;
  });
});

test("describe_columns reads the card with the pattern and limit", async () => {
  const { calls, fetchImpl } = recordingFetch(200, { matched: 2, card: { schema: [] } });
  const api = new AgentApi(ENDPOINT, "inf_key", fetchImpl);
  await api.describeColumns("events", { pattern: "property_*", limit: 5 });
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/v1/table_card/logs");
  assert.equal(url.searchParams.get("table"), "events");
  assert.equal(url.searchParams.get("pattern"), "property_*");
  assert.equal(url.searchParams.get("limit"), "5");
  assert.equal(calls[0].init.method, "GET");
});

test("a column pattern matches whole names, * for any run, case ignored", () => {
  const names = ["property_a", "Property_B", "monthly_total", "id", "a.b"];
  const pick = (pattern) => names.filter(columnMatcher(pattern));
  assert.deepEqual(pick("property_*"), ["property_a", "Property_B"]);
  assert.deepEqual(pick("*monthly*"), ["monthly_total"]);
  assert.deepEqual(pick("ID"), ["id"]);
  assert.deepEqual(pick("*"), names);
  assert.deepEqual(pick("a.b"), ["a.b"], "a dot is a dot, not any character");
  assert.deepEqual(pick("prop"), [], "a name is matched whole");
  // A table scope reads the same way: a bare name reaches that table alone.
  const tables = ["events", "events_archive", "old_events"];
  assert.deepEqual(tables.filter(columnMatcher("events")), ["events"]);
  assert.equal(columnMatcher("events")("events_archive"), false);
});

test("only the service's 404 reads as no card; other failures stay failures", () => {
  assert.equal(noCard(new AgentApiError("table_card", 404, "no lean card for table t")), true);
  assert.equal(noCard(new AgentApiError("table_card", 500, "store unavailable")), false);
  assert.equal(noCard(new AgentApiError("join_keys", 400, "fewer than two tables")), false);
  assert.equal(noCard(new Error("network")), false);
});

test("join_keys posts the tables, and a refusal keeps the service's words", async () => {
  const ok = recordingFetch(200, { joins: [] });
  await new AgentApi(ENDPOINT, "inf_key", ok.fetchImpl).joinKeys(["a", "b"]);
  assert.equal(ok.calls[0].url, "https://svc/v1/join_keys/logs");
  assert.equal(ok.calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(ok.calls[0].init.body), { tables: ["a", "b"] });

  const refused = recordingFetch(403, { error: "the agent APIs are not enabled for this account" });
  await assert.rejects(new AgentApi(ENDPOINT, "inf_key", refused.fetchImpl).joinKeys(["a", "b"]), (err) => {
    assert.match(err.message, /join_keys: the service answered 403: the agent APIs are not enabled/);
    return true;
  });
});

test("an ask sends only the fields given, with the budget under the service's name", async () => {
  const { calls, fetchImpl } = recordingFetch(200, { facts: [], statement: "SELECT 1" });
  const api = new AgentApi(ENDPOINT, "inf_key", fetchImpl);
  await api.ask({
    question: "how many accounts are paying?",
    tables: ["accounts", "plans"],
    maxWallSecs: 60,
  });
  assert.equal(calls[0].url, "https://svc/v1/sub_agent/logs");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    question: "how many accounts are paying?",
    tables: ["accounts", "plans"],
    max_wall_secs: 60,
  });

  const bare = recordingFetch(200, {});
  await new AgentApi(ENDPOINT, "inf_key", bare.fetchImpl).ask({ question: "q", tables: [] });
  assert.deepEqual(JSON.parse(bare.calls[0].init.body), { question: "q" }, "an empty scope is not sent");
});

test("a busy answer says when to try again", async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ error: "the model pool is full" }), {
      status: 529,
      headers: { "retry-after": "12" },
    });
  await assert.rejects(new AgentApi(ENDPOINT, "inf_key", fetchImpl).ask({ question: "q" }), (err) => {
    assert.equal(err.retryAfterSecs, 12);
    assert.match(err.message, /the model pool is full; it is busy, so try again in 12 s/);
    return true;
  });
});

// --- the server, end to end -------------------------------------------------

/** A stand-in for the service: answers the features route with `features`
 * (an object, or a status number for a bare failure), the card and join
 * routes with fixed bodies, and records what it was asked. */
async function standIn(features) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, body, auth: req.headers.authorization });
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.url === "/v1/account/features") {
        return typeof features === "number" ? send(features, { error: "no" }) : send(200, features);
      }
      if (req.url.startsWith("/v1/table_card/catalog?") && req.url.includes("question=")) {
        return send(200, {
          matched: 2,
          note: "ranked for the question: property_b, property_a",
          card: { schema: [{ name: "property_b" }, { name: "property_a" }] },
        });
      }
      if (req.url.startsWith("/v1/table_card/catalog?table=ruled")) {
        return send(200, {
          matched: 1,
          card: {
            schema: [{ name: "total" }],
            data_source: { category: "export", rules: ["Use total, not the per-entry list.", 7] },
          },
        });
      }
      if (req.url.startsWith("/v1/table_card/catalog?table=noted")) {
        return send(200, { matched: 1, note: "not asked for", card: { schema: [{ name: "a" }] } });
      }
      if (req.url.startsWith("/v1/table_card/catalog?")) {
        return send(200, { matched: 3, card: { schema: [{ name: "property_a" }, { name: "property_b" }] } });
      }
      if (req.url === "/v1/schema/catalog") {
        const name = body ? JSON.parse(body).table_name : undefined;
        const fields = {
          events: [
            { name: "visitor_id", type: "utf8" },
            { name: "property_a", type: "large_utf8" },
            { name: "property_b", type: "large_utf8" },
          ],
          noted: [
            { name: "id", type: "utf8" },
            { name: "a", type: "large_utf8" },
          ],
        }[name];
        return fields ? send(200, fields) : send(404, { error: `table ${name} not found` });
      }
      if (req.url.startsWith("/v1/hydrate/catalog?")) {
        const table = new URL(req.url, "http://stand-in").searchParams.get("table");
        return send(404, { error: `no hydrate job for ${table}` });
      }
      if (req.url === "/v1/join_keys/catalog") {
        if (body.includes("uncarded")) {
          return send(404, {
            error:
              "no card for table uncarded in database catalog: the table has not been optimized " +
              "since it was created, or does not exist",
          });
        }
        return send(200, { joins: [{ predicate: "a.id = b.a_id" }] });
      }
      if (req.url === "/v1/sub_agent/catalog") {
        return send(200, {
          facts: [{ table: "a", row: { id: 1 } }],
          statement: "SELECT id FROM a",
          coverage: { rows_total: 1 },
        });
      }
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, server, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

async function serve(features, env = {}) {
  const svc = await standIn(features);
  const client = new Client({ name: "agent-tools", version: "0.0.0" });
  // The test decides the opt-in, never the shell it runs in.
  const parent = { ...process.env };
  delete parent.INFINO_MCP_ASK;
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...parent, INFINO_MCP_URI: svc.uri, INFINO_API_KEY: "inf_test", ...env },
      stderr: "ignore",
    }),
  );
  after(async () => {
    await client.close();
    svc.server.close();
  });
  return { client, svc };
}

const names = async (client) => (await client.listTools()).tools.map((t) => t.name);

test("an account with the agent routes on gets the agent tools, and they reach the service", async () => {
  const { client, svc } = await serve({ agent_apis: true }, { INFINO_MCP_ASK: "1" });
  const listed = await names(client);
  for (const tool of AGENT_TOOLS) assert.ok(listed.includes(tool), `missing ${tool}`);
  assert.ok(listed.includes("infino_sql"), "the binding's tools are still there");

  const described = await client.callTool({
    name: "infino_describe_columns",
    arguments: { table: "events", pattern: "property_*" },
  });
  assert.ok(!described.isError, described.content[0].text);
  const body = JSON.parse(described.content[0].text);
  assert.equal(body.matched, 3);
  assert.equal(body.listed, 2);

  const joined = await client.callTool({ name: "infino_join_keys", arguments: { tables: ["a", "b"] } });
  assert.ok(!joined.isError, joined.content[0].text);
  assert.equal(JSON.parse(joined.content[0].text).joins[0].predicate, "a.id = b.a_id");

  const answered = await client.callTool({
    name: "infino_ask",
    arguments: { question: "which ids?", table: "a" },
  });
  assert.ok(!answered.isError, answered.content[0].text);
  assert.equal(JSON.parse(answered.content[0].text).statement, "SELECT id FROM a");
  const askCall = svc.seen.find((r) => r.url === "/v1/sub_agent/catalog");
  assert.deepEqual(JSON.parse(askCall.body), { question: "which ids?", table: "a" });

  const asked = svc.seen.filter((r) => r.url !== "/v1/account/features");
  assert.ok(
    asked.every((r) => r.auth === "Bearer inf_test"),
    "every call carries the key",
  );
});

test("join_keys over a table with no card yet answers no keys, not an error", async () => {
  const { client } = await serve({ agent_apis: true });
  const joined = await client.callTool({
    name: "infino_join_keys",
    arguments: { tables: ["a", "uncarded"] },
  });
  assert.ok(!joined.isError, joined.content[0].text);
  const body = JSON.parse(joined.content[0].text);
  assert.deepEqual(body.joins, []);
  assert.equal(body.card, false);
  assert.match(body.note, /no card for table uncarded/);
  assert.match(body.note, /infino_describe_columns/);
});

for (const value of [undefined, "0", "no"]) {
  test(`ask is not offered without INFINO_MCP_ASK (${value ?? "unset"}), the other agent tools are`, async () => {
    const { client } = await serve(
      { agent_apis: true },
      value === undefined ? {} : { INFINO_MCP_ASK: value },
    );
    const listed = await names(client);
    assert.ok(listed.includes("infino_describe_columns"));
    assert.ok(listed.includes("infino_join_keys"));
    assert.ok(!listed.includes("infino_ask"), "infino_ask offered without the opt-in");
  });
}

// The instructions name infino_ask only when the tool is offered: the
// tool list alone does not pin it (#196 review).
const ASK_LINE_START = /^- infino_ask - a question or task in plain language, first for most questions;/m;

test("the instructions carry the infino_ask line when ask is offered", async () => {
  const { client } = await serve({ agent_apis: true }, { INFINO_MCP_ASK: "1" });
  assert.match(client.getInstructions(), ASK_LINE_START);
});

for (const [why, features, env] of [
  ["INFINO_MCP_ASK is unset", { agent_apis: true }, {}],
  ["INFINO_MCP_ASK is 0", { agent_apis: true }, { INFINO_MCP_ASK: "0" }],
  ["the account has the agent routes off", { agent_apis: false }, { INFINO_MCP_ASK: "1" }],
]) {
  test(`the instructions leave the infino_ask line out when ${why}`, async () => {
    const { client } = await serve(features, env);
    assert.doesNotMatch(client.getInstructions(), ASK_LINE_START);
  });
}

for (const [why, features] of [
  ["the account has them switched off", { agent_apis: false }],
  ["the service has no features route (404)", 404],
  ["the features check is refused (403)", 403],
]) {
  test(`no agent tools when ${why}, even with ask asked for`, async () => {
    const { client } = await serve(features, { INFINO_MCP_ASK: "1" });
    const listed = await names(client);
    for (const tool of AGENT_TOOLS) assert.ok(!listed.includes(tool), `${tool} offered when ${why}`);
    assert.ok(listed.includes("infino_sql"), "the server still serves the binding's tools");
  });
}

test("the agent tools are served when the features check gets no answer (500), after every try", async () => {
  const { client, svc } = await serve(500, { INFINO_MCP_ASK: "1" });
  const listed = await names(client);
  for (const tool of AGENT_TOOLS) assert.ok(listed.includes(tool), `${tool} left out after a failing check`);
  assert.equal(svc.seen.filter((r) => r.url.endsWith("/account/features")).length, FEATURES_ATTEMPTS);
});

test("describe_columns sends a question with the lookup, and only when one is given", async () => {
  const { calls, fetchImpl } = recordingFetch(200, { matched: 0, card: { schema: [] } });
  const api = new AgentApi(ENDPOINT, "inf_key", fetchImpl);
  await api.describeColumns("events", { pattern: "*", question: "which column holds the tier?" });
  await api.describeColumns("events", { pattern: "*" });
  const [asked, plain] = calls.map((c) => new URL(c.url).searchParams);
  assert.equal(asked.get("question"), "which column holds the tier?");
  assert.equal(asked.get("pattern"), "*");
  assert.equal(plain.has("question"), false);
});

test("describe_columns with a question ranks the columns for it, and needs no pattern then", async () => {
  const { client, svc } = await serve({ agent_apis: true });
  const describe = async (args) => {
    const before = svc.seen.length;
    const result = await client.callTool({ name: "infino_describe_columns", arguments: args });
    const cards = svc.seen
      .slice(before)
      .filter(
        (r) =>
          r.url.startsWith("/v1/table_card/") &&
          new URL(r.url, "http://stand-in").searchParams.has("pattern"),
      );
    return {
      ok: !result.isError,
      text: result.content[0].text,
      asked: cards.map((r) => Object.fromEntries(new URL(r.url, "http://stand-in").searchParams)),
    };
  };

  // A question alone: every column, ranked for it, with the service's note.
  const ranked = await describe({ table: "events", question: "  which property is billed?  " });
  assert.ok(ranked.ok, ranked.text);
  assert.deepEqual(ranked.asked, [
    { table: "events", tier: "enriched", pattern: "*", question: "which property is billed?" },
  ]);
  assert.deepEqual(JSON.parse(ranked.text), {
    table: "events",
    pattern: "*",
    matched: 2,
    listed: 2,
    columns: [{ name: "property_b" }, { name: "property_a" }],
    note: "ranked for the question: property_b, property_a",
    key_column: "visitor_id",
    link_column: null,
    cite:
      "Cite no row by an id: its visitor_id or _id looks a row up and never goes in the answer as a reference - " +
      "answer with the rows' own values.",
  });

  // With a pattern and a limit too, all three go to the service.
  const narrowed = await describe({ table: "events", pattern: "property_*", limit: 5, question: "billing" });
  assert.ok(narrowed.ok, narrowed.text);
  assert.deepEqual(narrowed.asked, [
    { table: "events", tier: "enriched", pattern: "property_*", limit: "5", question: "billing" },
  ]);

  // Without a question the call and its result are as they were: no
  // question is sent, and a note the service adds is not passed on.
  for (const args of [
    { table: "noted", pattern: "*" },
    { table: "noted", pattern: "*", question: "   " },
  ]) {
    const plain = await describe(args);
    assert.ok(plain.ok, plain.text);
    assert.deepEqual(plain.asked, [{ table: "noted", tier: "enriched", pattern: "*" }]);
    assert.deepEqual(Object.keys(JSON.parse(plain.text)), [
      "table",
      "pattern",
      "matched",
      "listed",
      "columns",
      "key_column",
      "link_column",
      "cite",
    ]);
  }

  // A table alone (or with a blank question) lists every column, as `*`.
  for (const args of [{ table: "events" }, { table: "events", question: " " }]) {
    const alone = await describe(args);
    assert.ok(alone.ok, alone.text);
    assert.deepEqual(alone.asked, [{ table: "events", tier: "enriched", pattern: "*" }]);
  }

  const { tools } = await client.listTools();
  const schema = tools.find((t) => t.name === "infino_describe_columns").inputSchema;
  assert.ok(!(schema.required ?? []).includes("table"));
  assert.equal(schema.properties.question.type, "string");
});

test("join_keys' text tells the model to call it once a question needs two tables, and warns of no cost", async () => {
  const { client } = await serve({ agent_apis: true });
  const { tools } = await client.listTools();
  const text = tools.find((t) => t.name === "infino_join_keys").description;
  assert.match(text, /Call it as soon as a question needs more than one table, before querying the second/);
  assert.doesNotMatch(text, /model tokens/);
});

test("describe_columns passes on the dataset rules the card carries for the table, and only text", async () => {
  const { client } = await serve({ agent_apis: true });
  const result = await client.callTool({
    name: "infino_describe_columns",
    arguments: { table: "ruled", pattern: "*" },
  });
  assert.ok(!result.isError, result.content[0].text);
  const body = JSON.parse(result.content[0].text);
  assert.deepEqual(body.rules, ["Use total, not the per-entry list."]);
  assert.deepEqual(body.columns, [{ name: "total" }]);
});
