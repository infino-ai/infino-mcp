// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The hydrate (bulk load) tools on Infino Cloud (hydrate, hydrate_status,
// hydrate_cancel), end to end: the built server spawned over stdio against a
// local stand-in for the service, so the tool list and each call are checked
// as a client sees them and as the service receives them. Requires
// `npm run build` first (the pretest script handles that).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const HYDRATE_TOOLS = ["infino_hydrate", "infino_hydrate_status", "infino_hydrate_cancel"];

const TICKETS_SCHEMA = [
  { name: "ticket_id", type: "utf8" },
  { name: "body", type: "large_utf8" },
];

/** A stand-in for the service: answers the features route with `features`
 * (an object, or a status number for a bare failure), the hydrate route by
 * method, and the routes a find reads a table through, and records what it
 * was asked. `state.job` is the state a status read reports. */
async function standIn(features) {
  const seen = [];
  const state = { job: "running" };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://stand-in");
      const route = url.pathname.replace(/^\/v1\//, "").replace(/\/catalog$/, "");
      const sent = body ? JSON.parse(body) : null;
      seen.push({ method: req.method, route, query: Object.fromEntries(url.searchParams), body: sent });
      const send = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(value === undefined ? "" : JSON.stringify(value));
      };
      if (route === "account/features") {
        return typeof features === "number" ? send(features, { error: "no" }) : send(200, features);
      }
      if (route === "hydrate") {
        const table = url.searchParams.get("table");
        if (req.method === "GET") {
          return table === "nowhere"
            ? send(404, { error: "no hydrate job for the table" })
            : send(200, { job: `${table}-1`, state: state.job, progress: { rows: 10 } });
        }
        if (req.method === "DELETE") {
          // An ended job is cleared with no body; a live one comes back cancelling.
          return table === "ended" ? send(200) : send(202, { job: `${table}-1`, state: "cancelling" });
        }
        if (sent.table === "refused") {
          return send(403, { error: "hydrate is not available to this account: it has no hydrate hosts" });
        }
        if (sent.dry_run) return send(200, { job: `${sent.table}-1`, admissible: true });
        return send(202, { job: `${sent.table}-1`, state: "pending" });
      }
      if (route === "schema") {
        return sent.table_name === "tickets"
          ? send(200, TICKETS_SCHEMA)
          : send(404, { error: `table ${sent.table_name} not found` });
      }
      if (route === "table_card") {
        return send(404, { error: "no lean card for the table: it has not been optimized yet" });
      }
      if (route === "query_sql") return send(200, [{ __infino_total: 1, ticket_id: "T-1", body: "x" }]);
      send(404, { error: `no route ${req.url}` });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, state, server, uri: `http://127.0.0.1:${server.address().port}/catalog` };
}

async function serve(features) {
  const svc = await standIn(features);
  const client = new Client({ name: "hydrate-tools", version: "0.0.0" });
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
  /** One tool call: whether it succeeded, its text, and the service requests it made. */
  const call = async (name, args) => {
    const before = svc.seen.length;
    const result = await client.callTool({ name, arguments: args });
    const sent = svc.seen.slice(before);
    return { ok: !result.isError, text: result.content[0].text, sent, routes: sent.map((r) => r.route) };
  };
  return { client, svc, call };
}

// --- when the tools are offered ---------------------------------------------------------

test("an account with the features on is offered the three tools, each annotated for what it does", async () => {
  const { client } = await serve({ agent_apis: true });
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  for (const name of HYDRATE_TOOLS) assert.ok(byName[name], `missing ${name}`);
  assert.ok(byName.infino_sql, "the binding's tools are still there");

  // A load adds data; a status read changes nothing; a cancel may drop the table.
  assert.deepEqual(byName.infino_hydrate.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.equal(byName.infino_hydrate_status.annotations.readOnlyHint, true);
  assert.equal(byName.infino_hydrate_cancel.annotations.readOnlyHint, false);
  assert.equal(byName.infino_hydrate_cancel.annotations.destructiveHint, true);

  // A source is a bucket or a prefix; `database` is optional, for a load into another database.
  const hydrate = byName.infino_hydrate.inputSchema;
  assert.deepEqual(hydrate.required, ["kind"]);
  assert.deepEqual(hydrate.properties.kind.enum, ["bucket", "prefix"]);
  for (const absent of ["path", "host"]) {
    assert.ok(!(absent in hydrate.properties), `infino_hydrate takes no ${absent}`);
  }
  assert.deepEqual(byName.infino_hydrate_status.inputSchema.required, ["table"]);
  assert.deepEqual(byName.infino_hydrate_cancel.inputSchema.required, ["table"]);
});

for (const [why, features] of [
  ["the account has the features switched off", { agent_apis: false }],
  ["the service has no features route (404)", 404],
  ["the features check is refused (403)", 403],
]) {
  test(`none of the three tools is offered when ${why}`, async () => {
    const { client } = await serve(features);
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const tool of HYDRATE_TOOLS) assert.ok(!names.includes(tool), `${tool} offered when ${why}`);
    assert.ok(names.includes("infino_sql"), "the server still serves the binding's tools");
  });
}

// --- the calls ----------------------------------------------------------------------------

test("hydrate from a bucket posts the service's own request and returns the job", async () => {
  const { call } = await serve({ agent_apis: true });
  const loaded = await call("infino_hydrate", {
    table: "events",
    kind: "bucket",
    bucket: "acme-exports",
    prefix: "events/",
    fts: ["message"],
    embed: { column: "emb", source: ["message"] },
    if_exists: "append",
    json_mode: "paths",
    notify_email: "ops@example.com",
    options: { csv: { delimiter: ";" } },
  });
  assert.ok(loaded.ok, loaded.text);
  assert.deepEqual(loaded.routes, ["hydrate"]);
  const request = {
    csv: { delimiter: ";" },
    table: "events",
    source: { kind: "bucket", bucket: "acme-exports", prefix: "events/" },
    format: "auto",
    fts: [{ column: "message" }],
    embed: { column: "emb", source: ["message"] },
    if_exists: "append",
    json_mode: "paths",
    notify: { email: "ops@example.com" },
  };
  assert.equal(loaded.sent[0].method, "POST");
  assert.deepEqual(loaded.sent[0].query, {});
  assert.deepEqual(loaded.sent[0].body, request);
  const { took_ms, follow, ...answer } = JSON.parse(loaded.text);
  assert.deepEqual(answer, { request, job: "events-1", state: "pending" });
  assert.equal(typeof took_ms, "number");
  assert.match(follow, /infino_hydrate_status/);

  // A bucket named with no prefix is the whole bucket.
  const whole = await call("infino_hydrate", { table: "events", kind: "bucket", bucket: "acme-exports" });
  assert.ok(whole.ok, whole.text);
  assert.deepEqual(whole.sent[0].body, {
    table: "events",
    source: { kind: "bucket", bucket: "acme-exports", prefix: "" },
    format: "auto",
  });
});

test("hydrate from a prefix in the database's storage posts it as given; a dry run says so", async () => {
  const { call } = await serve({ agent_apis: true });
  const dry = await call("infino_hydrate", {
    table: "notes",
    kind: "prefix",
    prefix: "_source/up1/",
    format: "documents",
    no_embed: true,
    chunk: { column: "content", max_tokens: 400 },
    dry_run: true,
  });
  assert.ok(dry.ok, dry.text);
  assert.deepEqual(dry.routes, ["hydrate"]);
  const request = {
    table: "notes",
    source: { kind: "prefix", prefix: "_source/up1/" },
    format: "documents",
    no_embed: true,
    chunk: { column: "content", max_tokens: 400 },
    dry_run: true,
  };
  assert.equal(dry.sent[0].method, "POST");
  assert.deepEqual(dry.sent[0].body, request);
  const { took_ms, ...answer } = JSON.parse(dry.text);
  assert.deepEqual(answer, { dry_run: true, request, job: "notes-1", admissible: true });
  assert.equal(typeof took_ms, "number");

  // Naming no table loads one table per folder of the source.
  const folders = await call("infino_hydrate", { kind: "prefix", prefix: "exports/" });
  assert.ok(folders.ok, folders.text);
  assert.deepEqual(folders.sent[0].body, { source: { kind: "prefix", prefix: "exports/" }, format: "auto" });
});

test("a source that is not a bucket or a prefix is refused before anything is sent", async () => {
  const { call } = await serve({ agent_apis: true });
  for (const source of [
    { kind: "path", path: "/data/exports" },
    { kind: "ssh", host: "box", path: "/data/exports" },
    { path: "/data/exports" },
  ]) {
    const refused = await call("infino_hydrate", { table: "events", ...source });
    assert.ok(!refused.ok, `${JSON.stringify(source)} was taken`);
    assert.match(refused.text, /kind/);
    assert.deepEqual(refused.routes, [], "nothing reached the service");
  }
  // A kind without the field it reads is refused here too, in the tool's words.
  const noBucket = await call("infino_hydrate", { table: "events", kind: "bucket", prefix: "events/" });
  assert.equal(noBucket.text, "hydrate failed: a bucket source names the bucket");
  const noPrefix = await call("infino_hydrate", { table: "events", kind: "prefix", bucket: "acme-exports" });
  assert.equal(noPrefix.text, "hydrate failed: a prefix source names the prefix under the database's root");
  assert.deepEqual([...noBucket.routes, ...noPrefix.routes], []);
});

test("hydrate_status reads the table's job record", async () => {
  const { call } = await serve({ agent_apis: true });
  const status = await call("infino_hydrate_status", { table: "events" });
  assert.ok(status.ok, status.text);
  assert.deepEqual(status.routes, ["hydrate"]);
  assert.equal(status.sent[0].method, "GET");
  assert.deepEqual(status.sent[0].query, { table: "events" });
  assert.deepEqual(JSON.parse(status.text), { job: "events-1", state: "running", progress: { rows: 10 } });

  const none = await call("infino_hydrate_status", { table: "nowhere" });
  assert.ok(!none.ok);
  assert.equal(
    none.text,
    "hydrate_status failed: hydrate: the service answered 404: no hydrate job for the table",
  );
});

test("hydrate_cancel cancels a running load, and clears an ended one that answers with no body", async () => {
  const { call } = await serve({ agent_apis: true });
  const cancelled = await call("infino_hydrate_cancel", { table: "events" });
  assert.ok(cancelled.ok, cancelled.text);
  assert.deepEqual(cancelled.routes, ["hydrate"]);
  assert.equal(cancelled.sent[0].method, "DELETE");
  assert.deepEqual(cancelled.sent[0].query, { table: "events" });
  assert.deepEqual(JSON.parse(cancelled.text), {
    table: "events",
    cancelling: { job: "events-1", state: "cancelling" },
  });

  const cleared = await call("infino_hydrate_cancel", { table: "ended" });
  assert.ok(cleared.ok, cleared.text);
  assert.equal(cleared.sent[0].method, "DELETE");
  assert.deepEqual(cleared.sent[0].query, { table: "ended" });
  assert.deepEqual(JSON.parse(cleared.text), { table: "ended", cleared: true });
});

test("a refusal keeps the service's words", async () => {
  const { call } = await serve({ agent_apis: true });
  const refused = await call("infino_hydrate", { table: "refused", kind: "bucket", bucket: "acme-exports" });
  assert.ok(!refused.ok);
  assert.equal(
    refused.text,
    "hydrate failed: hydrate: the service answered 403: hydrate is not available to this account: it has no hydrate hosts",
  );
});

// --- the table shapes the read tools keep --------------------------------------------------

test("a load, an ended load's status and a cancel each drop what is remembered of the table's shape", async () => {
  const { svc, call } = await serve({ agent_apis: true });
  const SHAPE_READ = ["schema", "table_card", "hydrate", "query_sql"];
  const find = async () => (await call("infino_find", { table: "tickets", query: "refund" })).routes;
  assert.deepEqual(await find(), SHAPE_READ);
  assert.deepEqual(await find(), ["query_sql"], "the shape is kept");

  // A dry run writes nothing, so the shape stays; a load drops it.
  const source = { table: "tickets", kind: "bucket", bucket: "acme-exports", if_exists: "append" };
  assert.ok((await call("infino_hydrate", { ...source, dry_run: true })).ok);
  assert.deepEqual(await find(), ["query_sql"]);
  assert.ok((await call("infino_hydrate", source)).ok);
  assert.deepEqual(await find(), SHAPE_READ, "the shape was read again after the load was submitted");

  // While the load runs a status read leaves the shape; once it has ended, the shape is dropped.
  assert.ok((await call("infino_hydrate_status", { table: "tickets" })).ok);
  assert.deepEqual(await find(), ["query_sql"]);
  svc.state.job = "succeeded";
  assert.ok((await call("infino_hydrate_status", { table: "tickets" })).ok);
  assert.deepEqual(await find(), SHAPE_READ, "the shape was read again after the load ended");

  assert.ok((await call("infino_hydrate_cancel", { table: "tickets" })).ok);
  assert.deepEqual(await find(), SHAPE_READ, "the shape was read again after the cancel");

  // A load naming no table makes one per folder, so every shape is dropped.
  assert.deepEqual(await find(), ["query_sql"]);
  assert.ok((await call("infino_hydrate", { kind: "bucket", bucket: "acme-exports" })).ok);
  assert.deepEqual(await find(), SHAPE_READ);
});
