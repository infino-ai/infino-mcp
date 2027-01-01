// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The page image and web fetch tools on Infino Cloud (page, web_fetch), end
// to end: the built server spawned over stdio against a local stand-in for
// the service, so the tool list and each call are checked as a client sees
// them and as the service receives them. Requires `npm run build` first (the
// pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FEATURES_ATTEMPTS } from "../dist/agent-api.js";
import { PAGES_READ_CONCURRENCY, anyTablePaged } from "../dist/tools/pages.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

/** A table of rows parsed from scanned documents (its card says `pages`),
 * and one of plain records. */
const SCHEMAS = {
  filings: [
    { name: "document", type: "utf8" },
    { name: "page", type: "i32" },
    { name: "text", type: "large_utf8" },
  ],
  tickets: [
    { name: "ticket_id", type: "utf8" },
    { name: "body", type: "large_utf8" },
  ],
};
const FILINGS_CARD = {
  table: "filings",
  rows: 2,
  text_column: "text",
  schema: [
    { name: "document", index: "scalar", count: 2 },
    { name: "page", index: "scalar", count: 2 },
    { name: "text", index: "fts", count: 2 },
  ],
};
const PNG = Buffer.from("not really a png").toString("base64");

/** A stand-in for the service: answers the features route with `features`
 * (or fails it with that status, when a number),
 * the routes a table's shape is read through, and the page and fetch
 * routes, and records what it was asked. */
async function standIn(features, tables = Object.keys(SCHEMAS)) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://stand-in");
      const route = url.pathname.replace(/^\/v1\//, "").replace(/\/catalog$/, "");
      const sent = body ? JSON.parse(body) : null;
      seen.push({ method: req.method, route, body: sent });
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      // A number for `features` is the status the features route fails with.
      if (route === "account/features") {
        return typeof features === "number" ? send(features, { error: "unavailable" }) : send(200, features);
      }
      if (route === "list_tables") {
        return tables ? send(200, tables) : send(500, { error: "the tables cannot be listed" });
      }
      if (route === "schema") {
        const schema = SCHEMAS[sent.table_name];
        return schema ? send(200, schema) : send(404, { error: `table ${sent.table_name} not found` });
      }
      if (route === "table_card") {
        return url.searchParams.get("table") === "filings" || sent?.table === "filings"
          ? send(200, { card: FILINGS_CARD, pages: true })
          : send(404, { error: "no lean card for the table: it has not been optimized yet" });
      }
      if (route === "hydrate") return send(404, { error: "no hydrate job for the table" });
      if (route === "page") {
        return sent.page > 3
          ? send(404, { error: `${sent.document} has 3 pages, and page ${sent.page} was asked for` })
          : send(200, { media_type: "image/png", data: PNG, width: 1700, height: 2200 });
      }
      if (route === "fetch") {
        if (sent.url.includes("10.0.0.1")) {
          return send(400, { error: "the address is not on the public internet" });
        }
        return send(200, {
          url: sent.url,
          content_type: "text/html",
          text: "a stretch of the page",
          offset: sent.offset,
          total_chars: 5000,
          next_offset: sent.offset + 21,
        });
      }
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, server, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

/** `tables` is what the service lists (every table of `SCHEMAS` when
 * undefined); null fails the listing. */
async function serve(features, env = {}, tables = undefined) {
  const svc = await standIn(features, tables);
  const client = new Client({ name: "page-tools", version: "0.0.0" });
  // The web fetch variable is the test's to set, whatever the shell has:
  // blank reads as unset.
  const inherited = { ...process.env, INFINO_MCP_WEB_FETCH: "" };
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...inherited, INFINO_MCP_URI: svc.uri, INFINO_API_KEY: "inf_test", ...env },
      stderr: "ignore",
    }),
  );
  after(async () => {
    await client.close();
    svc.server.close();
  });
  /** One tool call: the result, and the service requests it made. */
  const call = async (name, args) => {
    const before = svc.seen.length;
    const result = await client.callTool({ name, arguments: args });
    return { result, ok: !result.isError, text: result.content.at(-1).text, sent: svc.seen.slice(before) };
  };
  const names = async () => (await client.listTools()).tools.map((t) => t.name);
  return { client, svc, call, names };
}

// --- when the tools are offered ---------------------------------------------------------

test("page is offered with the features on, and web_fetch only with its variable as well", async () => {
  const off = await serve({ agent_apis: false }, { INFINO_MCP_WEB_FETCH: "true" });
  const offered = await off.names();
  assert.ok(!offered.includes("infino_page"), "page offered with the features off");
  assert.ok(!offered.includes("infino_web_fetch"), "web_fetch offered with the features off");

  const on = await serve({ agent_apis: true });
  const plain = await on.names();
  assert.ok(plain.includes("infino_page"));
  assert.ok(!plain.includes("infino_web_fetch"), "web_fetch offered without INFINO_MCP_WEB_FETCH");

  const asked = await serve({ agent_apis: true }, { INFINO_MCP_WEB_FETCH: "true" });
  const { tools } = await asked.client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.ok(byName.infino_page && byName.infino_web_fetch);
  assert.equal(byName.infino_page.annotations.readOnlyHint, true);
  assert.equal(byName.infino_web_fetch.annotations.readOnlyHint, true);
  assert.equal(byName.infino_web_fetch.annotations.openWorldHint, true);
  assert.deepEqual(byName.infino_page.inputSchema.required, ["table", "document", "page"]);
  assert.deepEqual(byName.infino_web_fetch.inputSchema.required, ["url"]);
});

test("page is not offered where no table has pages, or where the tables cannot be asked about", async () => {
  // One table, whose card says nothing of pages.
  const none = await serve({ agent_apis: true }, { INFINO_MCP_WEB_FETCH: "true" }, ["tickets"]);
  const offered = await none.names();
  assert.ok(!offered.includes("infino_page"), "page offered with no paged table");
  assert.ok(offered.includes("infino_web_fetch"), "web_fetch goes with its own variable alone");
  // Startup asked for each table's card once, through the route the shape is read by.
  assert.deepEqual(
    none.svc.seen.map((r) => r.route),
    ["account/features", "list_tables", "table_card"],
  );

  const unlisted = await serve({ agent_apis: true }, {}, null);
  assert.ok(!(await unlisted.names()).includes("infino_page"), "page offered with the tables unlisted");
  assert.ok((await unlisted.names()).includes("infino_find"), "the server still serves");
});

test("a features check that gets no answer is tried again, and the agent tools are served", async () => {
  const busy = await serve(503);
  const offered = await busy.names();
  assert.ok(offered.includes("infino_describe_columns"), "agent tools left out after a busy check");
  // The binding's table tools beside them, for an account that turns out not to have them.
  assert.ok(offered.includes("infino_describe_table") && offered.includes("infino_list_tables"));
  // Startup asked nothing more of the service that did not answer.
  assert.ok(!busy.svc.seen.some((r) => r.route === "list_tables"), "the tables were read at startup");
  assert.equal(busy.svc.seen.filter((r) => r.route === "account/features").length, FEATURES_ATTEMPTS);

  // A refusal is the service's answer: asked once, and served without them.
  const refused = await serve(403);
  const plain = await refused.names();
  assert.ok(!plain.includes("infino_describe_columns"), "agent tools served after a refusal");
  assert.ok(plain.includes("infino_describe_table"));
  assert.equal(refused.svc.seen.filter((r) => r.route === "account/features").length, 1);
});

test("startup asks about the tables' pages a few at a time and stops at the first with pages", async () => {
  const names = Array.from({ length: 40 }, (_, i) => `t${i}`);
  let inFlight = 0;
  let most = 0;
  const asked = [];
  const quick = {
    listTables: async () => names,
    tableCard: async (table) => {
      asked.push(table);
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return { pages: table === "t12" };
    },
  };
  const data = { database: "db", quick: () => quick };
  assert.equal(await anyTablePaged(data, String, 5_000), true);
  assert.equal(most, PAGES_READ_CONCURRENCY);
  assert.ok(asked.length < names.length, `asked about all ${names.length} tables`);
});

// --- page ---------------------------------------------------------------------------

test("page posts the table, document and page, and returns the image", async () => {
  const { call } = await serve({ agent_apis: true });
  const { result, ok, sent } = await call("infino_page", { table: "filings", document: "10-K.pdf", page: 2 });
  assert.ok(ok);
  const post = sent.find((r) => r.route === "page");
  assert.equal(post.method, "POST");
  assert.deepEqual(post.body, { table: "filings", document: "10-K.pdf", page: 2 });
  assert.deepEqual(result.content, [
    { type: "image", data: PNG, mimeType: "image/png" },
    { type: "text", text: "10-K.pdf, page 2 (1700 x 2200 px)" },
  ]);
});

test("page says so for a table without pages, and asks the service for no page", async () => {
  const { call } = await serve({ agent_apis: true });
  const { ok, text, sent } = await call("infino_page", { table: "tickets", document: "T-1", page: 1 });
  assert.ok(!ok);
  assert.match(text, /^page failed: tickets has no pages/);
  assert.ok(!sent.some((r) => r.route === "page"));
});

test("a page the service refuses keeps the service's words", async () => {
  const { call } = await serve({ agent_apis: true });
  const { ok, text } = await call("infino_page", { table: "filings", document: "10-K.pdf", page: 9 });
  assert.ok(!ok);
  assert.match(text, /^page failed: /);
  assert.match(text, /10-K\.pdf has 3 pages, and page 9 was asked for/);
});

// --- web_fetch ----------------------------------------------------------------------

test("web_fetch posts the url and offset, and returns the text under a header", async () => {
  const { call } = await serve({ agent_apis: true }, { INFINO_MCP_WEB_FETCH: "1" });
  const first = await call("infino_web_fetch", { url: "https://example.com/series" });
  assert.ok(first.ok);
  assert.deepEqual(first.sent, [
    { method: "POST", route: "fetch", body: { url: "https://example.com/series", offset: 0 } },
  ]);
  assert.equal(
    first.text,
    "https://example.com/series (text/html): characters 0-21 of 5000; read on with offset 21\n\n" +
      "a stretch of the page",
  );
  const next = await call("infino_web_fetch", { url: "https://example.com/series", offset: 21 });
  assert.deepEqual(next.sent[0].body, { url: "https://example.com/series", offset: 21 });
  assert.match(next.text, /characters 21-42 of 5000/);
});

test("a fetch the service refuses keeps the service's words", async () => {
  const { call } = await serve({ agent_apis: true }, { INFINO_MCP_WEB_FETCH: "1" });
  const { ok, text } = await call("infino_web_fetch", { url: "http://10.0.0.1/admin" });
  assert.ok(!ok);
  assert.match(text, /^web_fetch failed: /);
  assert.match(text, /the address is not on the public internet/);
});
