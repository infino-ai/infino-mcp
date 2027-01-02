// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The Infino Cloud REST client against a scripted stand-in fetch: request
// shapes as the service spells them, auth and content negotiation headers,
// the retry loop for a database that is not ready, a client's deadline, error
// decoding, telemetry, and integers kept exact in both directions. No network
// is ever touched. Requires `npm run build` first (the pretest script handles
// that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { PlatformDb, PlatformError, callLine, retryAfterMs, serverMessage } from "../dist/platform/client.js";
import { jsonify } from "../dist/platform/json.js";

// --- the stand-in fetch -------------------------------------------------------

/** A fetch that records every request and answers from a script, in order. */
function fakeFetch(script) {
  const calls = [];
  const impl = async (input, init) => {
    const headers = {};
    for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = v;
    calls.push({ url: String(input), method: init?.method ?? "GET", headers, body: init?.body });
    const next = script.shift();
    if (!next) throw new Error(`fake fetch: no scripted response for call ${calls.length}`);
    return new Response(next.body ?? "", { status: next.status, headers: next.headers ?? {} });
  };
  return { fetch: impl, calls };
}

/** A fetch that never answers until its signal aborts it, as the real one
 * does. The interval stands in for the open socket: a timeout signal's own
 * timer does not keep the process alive, and nothing else here would. */
const hanging = (_input, init) =>
  new Promise((_resolve, reject) => {
    const socket = setInterval(() => {}, 1000);
    init.signal.addEventListener("abort", () => {
      clearInterval(socket);
      reject(init.signal.reason);
    });
  });

const KEY = "inf_test_key_do_not_log";
const TARGET = { baseUrl: "https://api.example.test", database: "logs", apiKey: KEY };

function client(script, extra = {}) {
  const fake = fakeFetch(script);
  return { db: new PlatformDb(TARGET, { fetch: fake.fetch, ...extra }), calls: fake.calls };
}

const json = (body, headers = {}) => ({
  status: 200,
  body: JSON.stringify(body),
  headers: { "content-type": "application/json", ...headers },
});

const error = (status, message) => ({
  status,
  body: JSON.stringify({ message }),
  headers: { "content-type": "application/json" },
});

const bodyJson = (call) => JSON.parse(call.body);

/** The value a promise rejects with; fails when it resolves. */
async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail("expected a rejection");
}

/** Asserts `actual` carries every property of `expected`. */
function has(actual, expected) {
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, key);
}

/** `count` answers saying the database is still coming up, retry at once. */
const stillStarting = (count) =>
  Array.from({ length: count }, () => ({
    status: 503,
    body: "still starting",
    headers: { "retry-after": "0" },
  }));

// --- request shapes -----------------------------------------------------------

test("joinKeys posts the tables and returns the service's keys", async () => {
  const answer = {
    joins: [
      {
        from_table: "logs",
        from_column: "instance_id",
        to_table: "issues",
        to_column: "instance_id",
        predicate: "logs.instance_id = issues.instance_id",
        inclusion: 1,
        coverage: 0.6,
        verified: true,
      },
    ],
    pairs: 1,
    counted: 1,
  };
  const { db, calls } = client([json(answer)]);
  assert.deepEqual(await db.joinKeys(["logs", "issues"]), answer);
  assert.equal(calls[0].method, "POST");
  assert.equal(new URL(calls[0].url).pathname, "/v1/join_keys/logs");
  assert.deepEqual(bodyJson(calls[0]), { tables: ["logs", "issues"] });
});

test("querySql keeps an engine id exact: a 128-bit integer written in full comes back as a bigint", async () => {
  // Written by hand, not through JSON.stringify: the point is the digits
  // the service sends, which no JS number holds.
  const body =
    '[{"_id":33023604937666786634178324594870,"n":12,"start_line":7,"score":0.5,"big_float":3.3e31}]';
  const { db } = client([{ status: 200, body, headers: { "content-type": "application/json" } }]);
  const [row] = await db.querySql("SELECT _id, n FROM t");
  assert.equal(row._id, 33023604937666786634178324594870n);
  assert.equal(row.n, 12);
  assert.equal(row.start_line, 7);
  assert.equal(row.score, 0.5);
  assert.equal(row.big_float, 3.3e31);
});

test("querySql posts {query} with auth and JSON accept, and decodes the row array", async () => {
  const { db, calls } = client([json([{ _id: 7, n: 3 }], { "x-infino-read-tokens": "0.050" })]);
  const rows = await db.querySql("SELECT COUNT(*) AS n FROM events");
  assert.deepEqual(rows, [{ _id: 7, n: 3 }]);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.url, "https://api.example.test/v1/query_sql/logs");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.authorization, `Bearer ${KEY}`);
  assert.equal(call.headers.accept, "application/json");
  assert.equal(call.headers["content-type"], "application/json");
  assert.deepEqual(bodyJson(call), { query: "SELECT COUNT(*) AS n FROM events" });
  // A small _id arrives as a JSON integer and stays a number.
  assert.equal(typeof rows[0]._id, "number");
});

test("a read with an empty body is an empty result", async () => {
  const { db } = client([{ status: 200, body: "", headers: { "content-type": "application/json" } }]);
  assert.deepEqual(await db.querySql("SELECT 1"), []);
});

test("an empty body is no rows from a checked read too, and no names from a listing", async () => {
  const empty = () => client([{ status: 200, body: "", headers: { "content-type": "application/json" } }]).db;
  const validate = { table_name: "docs", field_name: "body" };
  assert.deepEqual(await empty().querySqlValidated("SELECT 1", validate), { rows: [] });
  assert.deepEqual(await empty().querySqlChecked("SELECT 1", {}), { rows: [] });
  assert.deepEqual(await empty().listTables(), []);
});

test("an empty body from a route that returns a record is an error, never a null", async () => {
  for (const [op, call] of [
    ["schema", (db) => db.schema("docs")],
    ["table_card", (db) => db.tableCard("docs")],
    ["join_keys", (db) => db.joinKeys(["a", "b"])],
    ["ask", (db) => db.ask({ question: "q" })],
  ]) {
    const { db } = client([{ status: 200, body: " \n", headers: { "content-type": "application/json" } }]);
    await assert.rejects(call(db), (err) => {
      assert.ok(err instanceof PlatformError);
      assert.equal(err.status, 200);
      assert.equal(err.message, `${op}: the service answered 200: the service sent an empty response`);
      return true;
    });
  }
});

test("a read that came back as an Arrow stream is refused with a clear error", async () => {
  const { db } = client([
    { status: 200, body: "ARROW1", headers: { "content-type": "application/vnd.apache.arrow.stream" } },
  ]);
  await assert.rejects(db.querySql("SELECT 1"), /expected JSON rows/);
});

test("listTables posts with no body and returns the name array", async () => {
  const { db, calls } = client([json(["events", "other"])]);
  assert.deepEqual(await db.listTables(), ["events", "other"]);
  assert.equal(calls[0].url, "https://api.example.test/v1/list_tables/logs");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].body, undefined);
  assert.ok(!("content-type" in calls[0].headers));
});

test("schema posts {table_name} and returns the descriptors as they came", async () => {
  const descriptors = [{ name: "path", type: "large_utf8", nullable: false }];
  const { db, calls } = client([json(descriptors)]);
  assert.deepEqual(await db.schema("events"), descriptors);
  assert.equal(calls[0].url, "https://api.example.test/v1/schema/logs");
  assert.deepEqual(bodyJson(calls[0]), { table_name: "events" });
});

test("a trailing slash on the base URL is stripped", async () => {
  const fake = fakeFetch([json([])]);
  const db = new PlatformDb({ baseUrl: "https://h/", database: "d", apiKey: KEY }, { fetch: fake.fetch });
  await db.listTables();
  assert.equal(fake.calls[0].url, "https://h/v1/list_tables/d");
});

test("tableCard asks for the card by table and tier, and nothing else", async () => {
  const { db, calls } = client([json({ card: { table: "logs" } }), json({ card: { table: "logs" } })]);
  await db.tableCard("logs", "lean");
  await db.tableCard("logs");
  const [tiered, plain] = calls.map((c) => new URL(c.url));
  assert.equal(tiered.pathname, "/v1/table_card/logs");
  assert.equal(tiered.searchParams.get("table"), "logs");
  assert.equal(tiered.searchParams.get("tier"), "lean");
  assert.deepEqual([...tiered.searchParams.keys()].sort(), ["table", "tier"]);
  assert.deepEqual([...plain.searchParams.keys()], ["table"]);
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("tableCard sends a column lookup's pattern and limit on the query string", async () => {
  const { db, calls } = client([json({ matched: 2 })]);
  await db.tableCard("logs", undefined, { pattern: "property_*", limit: 5 });
  const url = new URL(calls[0].url);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    table: "logs",
    pattern: "property_*",
    limit: "5",
  });
});

// --- ask ----------------------------------------------------------------------

test("an ask posts only the fields given to the service's loop, with a budget to match its own", async (t) => {
  const timeout = t.mock.method(AbortSignal, "timeout");
  const { db, calls } = client([json({ facts: [], statement: "SELECT 1" }), json({})]);
  assert.deepEqual(
    await db.ask({
      question: "how many accounts are paying?",
      tables: ["accounts", "plans"],
      maxWallSecs: 60,
    }),
    { facts: [], statement: "SELECT 1" },
  );
  assert.equal(calls[0].url, "https://api.example.test/v1/sub_agent/logs");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(bodyJson(calls[0]), {
    question: "how many accounts are paying?",
    tables: ["accounts", "plans"],
    max_wall_secs: 60,
  });
  // The ask's own budget and a minute for the answer to travel back.
  assert.equal(timeout.mock.calls[0].arguments[0], 120_000);
  has(db.lastCall(), { op: "ask", status: 200 });

  await db.ask({ question: "q", tables: [] });
  assert.deepEqual(bodyJson(calls[1]), { question: "q" }, "an empty scope is not sent");
  // No budget named: ten minutes, not the client's per-call minute.
  assert.equal(timeout.mock.calls[1].arguments[0], 600_000);
});

test("a busy answer to a client that retries nothing says when to try again", async () => {
  const { db, calls } = client(
    [
      {
        status: 529,
        body: JSON.stringify({ error: "the model pool is full" }),
        headers: { "retry-after": "12" },
      },
    ],
    { coldStartSecs: 0 },
  );
  const err = await rejection(db.ask({ question: "q" }));
  assert.ok(err instanceof PlatformError);
  has(err, { op: "ask", status: 529, retryAfterSecs: 12 });
  assert.equal(
    err.message,
    "ask: the service answered 529: the model pool is full; it is busy, so try again in 12 s",
  );
  assert.equal(calls.length, 1);
});

// --- cold-start retries -------------------------------------------------------

test("a 503 is retried after its Retry-After and answered from the 200", async () => {
  const seen = [];
  const { db, calls } = client(
    [
      { status: 503, body: "not ready to serve this request yet", headers: { "retry-after": "0" } },
      json([{ n: 1 }]),
    ],
    { onCall: (i) => seen.push(i) },
  );
  assert.deepEqual(await db.querySql("SELECT 1"), [{ n: 1 }]);
  assert.equal(calls.length, 2);
  // One logical call, one telemetry record, counting the retry it took.
  assert.equal(seen.length, 1);
  has(seen[0], { op: "query_sql", status: 200, retries: 1 });
  assert.ok(seen[0].rttMs >= 0);
  assert.equal(db.lastCall(), seen[0]);
});

test("a 529 is retried like a 503", async () => {
  const { db, calls } = client([
    { status: 529, body: "no capacity to start this database yet", headers: { "retry-after": "0" } },
    json(["t"]),
  ]);
  assert.deepEqual(await db.listTables(), ["t"]);
  assert.equal(calls.length, 2);
});

test("a Retry-After that outlives the cold-start budget is not waited for", async () => {
  const t0 = Date.now();
  const { db, calls } = client(
    [{ status: 529, body: "no capacity to start this database yet", headers: { "retry-after": "600" } }],
    { coldStartSecs: 1 },
  );
  const err = await rejection(db.listTables());
  assert.ok(err instanceof PlatformError);
  has(err, { status: 529, retryAfterSecs: 600, op: "list_tables" });
  assert.match(err.message, /no capacity to start/);
  assert.equal(calls.length, 1);
  assert.ok(Date.now() - t0 < 1000);
});

test("the retries stop once the cold-start budget is spent, and the error counts them", async () => {
  const seen = [];
  const { db } = client(stillStarting(1000), { coldStartSecs: 0.05, onCall: (i) => seen.push(i) });
  const err = await rejection(db.querySql("SELECT 1"));
  has(err, { status: 503 });
  assert.match(err.message, /still starting/);
  assert.match(err.message, /gave up after \d+ retr/);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].retries > 0);
});

test("a 429 is retried within the call's own budget, not the cold-start one", async () => {
  // A tiny cold-start budget and the call's own timeout: the capacity
  // retries ride the latter.
  const rows = [{ n: 1 }];
  const seen = [];
  const { db, calls } = client(
    [
      {
        status: 429,
        body: JSON.stringify({ code: "pool_saturated", message: "no room" }),
        headers: { "retry-after": "0", "content-type": "application/json" },
      },
      { status: 429, body: "no room", headers: { "retry-after": "0" } },
      json(rows),
    ],
    { coldStartSecs: 0.001, onCall: (i) => seen.push(i) },
  );
  assert.deepEqual(await db.querySql("SELECT 1 AS n"), rows);
  assert.equal(calls.length, 3);
  assert.equal(seen.length, 1);
  has(seen[0], { op: "query_sql", status: 200, retries: 2 });
});

test("a 429 whose Retry-After outlives the call's budget is given up on, naming that budget", async () => {
  const { db, calls } = client([{ status: 429, body: "no room", headers: { "retry-after": "600" } }], {
    timeoutMs: 1000,
  });
  const err = await rejection(db.querySql("SELECT 1"));
  assert.ok(err instanceof PlatformError);
  has(err, { status: 429, op: "query_sql", retryAfterSecs: 600, atCapacity: true });
  assert.match(err.message, /gave up after 0 retries within the call's 1 s budget/);
  assert.equal(calls.length, 1);
});

test("a 503 rides the cold-start budget, and is not 'at capacity'", async () => {
  const { db } = client([{ status: 503, body: "starting", headers: { "retry-after": "600" } }], {
    coldStartSecs: 1,
    timeoutMs: 900_000,
  });
  const err = await rejection(db.querySql("SELECT 1"));
  has(err, { status: 503, atCapacity: false });
  assert.match(err.message, /within the 1 s cold-start budget/);
});

test("a 409 that carries Retry-After (a lost write race) is retried", async () => {
  const { db, calls } = client([
    { status: 409, body: "another write to the same table was in flight", headers: { "retry-after": "0" } },
    json([]),
  ]);
  await db.querySql("SELECT 1");
  assert.equal(calls.length, 2);
  has(db.lastCall(), { op: "query_sql", status: 200, retries: 1 });
});

test("a 409 without Retry-After (a name collision) is terminal", async () => {
  const { db, calls } = client([{ status: 409, body: "table events already exists" }]);
  has(await rejection(db.querySql("SELECT 1")), { status: 409 });
  assert.equal(calls.length, 1);
});

test("Retry-After is read as seconds or a date, with 5 s when missing or unreadable", () => {
  assert.equal(retryAfterMs(null), 5000);
  assert.equal(retryAfterMs("garbage"), 5000);
  assert.equal(retryAfterMs("7"), 7000);
  assert.equal(retryAfterMs(" 0 "), 0);
  const ms = retryAfterMs(new Date(Date.now() + 30_000).toUTCString());
  assert.ok(ms > 20_000 && ms <= 30_000);
  assert.equal(retryAfterMs(new Date(Date.now() - 60_000).toUTCString()), 0);
});

// --- a client's deadline ------------------------------------------------------

test("no request is made once the deadline has passed, and no call is recorded", async () => {
  const seen = [];
  const { db, calls } = client([json(["t"])], { deadlineMs: Date.now() - 1, onCall: (i) => seen.push(i) });
  const err = await rejection(db.listTables());
  assert.ok(err instanceof PlatformError);
  has(err, { status: 0, op: "list_tables", pastDeadline: true });
  assert.equal(err.message, "list_tables: no answer before this client's deadline");
  assert.equal(calls.length, 0);
  assert.equal(seen.length, 0);
  assert.equal(db.lastCall(), null);
});

test("a call in flight is abandoned at the deadline, long before its own timeout", async () => {
  const t0 = Date.now();
  const db = new PlatformDb(TARGET, { fetch: hanging, timeoutMs: 60_000, deadlineMs: t0 + 30 });
  const err = await rejection(db.schema("t"));
  has(err, { status: 0, op: "schema", pastDeadline: true });
  assert.match(err.message, /no answer before this client's deadline/);
  assert.ok(Date.now() - t0 < 1000);
  has(db.lastCall(), { op: "schema", status: 0 });
  // The same hang on a client with no deadline is the call's own timeout,
  // and says so.
  const plain = new PlatformDb(TARGET, { fetch: hanging, timeoutMs: 20 });
  const own = await rejection(plain.schema("t"));
  has(own, { status: 0, pastDeadline: false });
  assert.match(own.message, /no response within 20 ms/);
});

test("a 429's Retry-After is not waited out past the deadline, which is named as the budget", async () => {
  const t0 = Date.now();
  const { db, calls } = client(
    [{ status: 429, body: "rate limited", headers: { "retry-after": "1" } }, json(["t"])],
    { timeoutMs: 60_000, deadlineMs: t0 + 200 },
  );
  const err = await rejection(db.listTables());
  has(err, { status: 429, pastDeadline: true, retryAfterSecs: 1, atCapacity: true });
  assert.match(err.message, /gave up after 0 retries within this client's deadline/);
  assert.equal(calls.length, 1);
  assert.ok(Date.now() - t0 < 1000);
});

test("the cold-start retries end at the deadline", async () => {
  const t0 = Date.now();
  // 300 ms, not less: on a slow runner the first attempt alone has taken more
  // than 50 ms, which left no room for the retry this test counts.
  const { db, calls } = client(stillStarting(10_000), { coldStartSecs: 120, deadlineMs: t0 + 300 });
  const err = await rejection(db.querySql("SELECT 1"));
  has(err, { pastDeadline: true });
  assert.ok(calls.length > 1);
  assert.ok(Date.now() - t0 < 1000);
});

test("a call that fails on its own is not past the deadline", async () => {
  const { db } = client([{ status: 404, body: "no such table" }], { deadlineMs: Date.now() + 60_000 });
  const err = await rejection(db.schema("gone"));
  has(err, { status: 404, pastDeadline: false });
  assert.equal(err.message, "schema: the service answered 404: no such table");
});

// --- errors -------------------------------------------------------------------

test("an error body is read as plain text or as JSON", () => {
  assert.equal(serverMessage(400, "unknown field `bogus`"), "unknown field `bogus`");
  assert.equal(serverMessage(401, JSON.stringify({ error: "unauthenticated" })), "unauthenticated");
  assert.equal(serverMessage(400, JSON.stringify({ message: "bad" })), "bad");
  assert.equal(serverMessage(500, JSON.stringify({ other: 1 })), '{"other":1}');
  assert.equal(serverMessage(502, ""), "HTTP 502");
});

test("an error body that is not the service's JSON is cut to 500 characters", () => {
  const page = `<html>${"x".repeat(5000)}</html>`;
  assert.equal(serverMessage(502, page), page.slice(0, 500));
  assert.equal(serverMessage(502, "y".repeat(500)), "y".repeat(500), "a body at the limit is whole");
  const long = "z".repeat(2000);
  assert.equal(
    serverMessage(400, JSON.stringify({ error: long })),
    long,
    "the service's own words are not cut",
  );
});

test("a refusal is a PlatformError carrying the status and the service's message", async () => {
  const { db } = client([{ status: 400, body: "query_sql is read-only" }]);
  const err = await rejection(db.querySql("INSERT INTO t VALUES (1)"));
  assert.ok(err instanceof PlatformError);
  has(err, { status: 400, op: "query_sql", name: "PlatformError" });
  assert.equal(err.message, "query_sql: the service answered 400: query_sql is read-only");
  has(db.lastCall(), { op: "query_sql", status: 400, retries: 0 });
});

test("a 401 surfaces as status 401 and never echoes the key", async () => {
  const { db } = client([
    {
      status: 401,
      body: JSON.stringify({ error: "unauthenticated" }),
      headers: { "content-type": "application/json" },
    },
  ]);
  const err = await rejection(db.listTables());
  has(err, { status: 401, unauthenticated: true, paymentRequired: false });
  assert.equal(err.message, "list_tables: the service answered 401: unauthenticated");
  assert.ok(!err.message.includes(KEY));
  assert.ok(!JSON.stringify(err).includes(KEY));
});

test("a client is not built without an API key", () => {
  assert.throws(() => new PlatformDb({ ...TARGET, apiKey: "" }), /API key/);
});

test("a call that never answers times out and records status 0", async () => {
  const seen = [];
  const db = new PlatformDb(TARGET, { fetch: hanging, timeoutMs: 20, onCall: (i) => seen.push(i) });
  const err = await rejection(db.listTables());
  assert.ok(err instanceof PlatformError);
  has(err, { status: 0 });
  assert.match(err.message, /no response within 20 ms/);
  assert.equal(seen.length, 1);
  has(seen[0], { op: "list_tables", status: 0, retries: 0 });
});

test("a transport failure is wrapped with status 0 and the cause", async () => {
  const failing = async () => {
    throw new TypeError("fetch failed");
  };
  const db = new PlatformDb(TARGET, { fetch: failing });
  const err = await rejection(db.listTables());
  has(err, { status: 0 });
  assert.match(err.message, /request failed: fetch failed/);
  assert.ok(err.cause instanceof TypeError);
});

test("a non-JSON success body is an error naming the op", async () => {
  const { db } = client([{ status: 200, body: "<html>", headers: { "content-type": "text/html" } }]);
  await assert.rejects(db.listTables(), /list_tables.*not JSON/);
});

// --- telemetry ----------------------------------------------------------------

test("each call's billed tokens and returned bytes go to the log, one line a call", async () => {
  const lines = [];
  const original = console.error;
  console.error = (line) => lines.push(String(line));
  try {
    const { db } = client([
      json([], { "x-infino-read-tokens": "0.050", "x-infino-result-bytes": "2" }),
      json([]),
    ]);
    await db.querySql("SELECT 1");
    await db.querySql("SELECT 1");
  } finally {
    console.error = original;
  }
  const calls = lines.filter((line) => line.startsWith("platform call "));
  assert.equal(calls.length, 2);
  assert.match(calls[0], /^platform call query_sql: status 200, \d+ ms, read_tokens 0\.05, result_bytes 2$/);
  assert.match(calls[1], /^platform call query_sql: status 200, \d+ ms$/);
  assert.equal(
    callLine({ op: "ask", status: 200, rttMs: 12.4, retries: 1, readTokens: 3, writeTokens: 0 }),
    "platform call ask: status 200, 12 ms, 1 retries, read_tokens 3, write_tokens 0",
  );
});

test("the token and result-bytes headers are recorded when present and left off when absent", async () => {
  const { db } = client([
    json([], { "x-infino-read-tokens": "0.050", "x-infino-result-bytes": "2" }),
    json([], { "x-infino-write-tokens": "2.000" }),
    json([]),
  ]);
  await db.querySql("SELECT 1");
  has(db.lastCall(), { readTokens: 0.05, resultBytes: 2 });
  assert.ok(!("writeTokens" in db.lastCall()));
  await db.querySql("SELECT 1");
  has(db.lastCall(), { writeTokens: 2 });
  assert.ok(!("readTokens" in db.lastCall()));
  assert.ok(!("resultBytes" in db.lastCall()));
  await db.querySql("SELECT 1");
  assert.ok(!("readTokens" in db.lastCall()));
  assert.ok(!("writeTokens" in db.lastCall()));
  assert.ok(!("resultBytes" in db.lastCall()));
});

test("a new client has no last call", () => {
  assert.equal(client([]).db.lastCall(), null);
});

// --- reads that ask for a rerank ----------------------------------------------

/** The refusal of a service that does not know the `rerank` field. */
const UNKNOWN_RERANK = error(400, "unknown field `rerank`, expected one of `query`, `validate`");

test("a checked read sends validate and rerank on the statement and reads the envelope", async () => {
  const { db, calls } = client([
    json({ rows: [{ id: 2 }, { id: 1 }], validation: { valid: true }, rerank: { model: "grader" } }),
  ]);
  const checks = {
    validate: { table_name: "t", field_name: "body", question: "q" },
    rerank: { question: "q" },
  };
  assert.deepEqual(await db.querySqlChecked("SELECT id FROM t", checks), {
    rows: [{ id: 2 }, { id: 1 }],
    validation: { valid: true },
    rerank: { model: "grader" },
  });
  assert.deepEqual(bodyJson(calls[0]), { query: "SELECT id FROM t", ...checks });
});

test("a refused rerank is dropped (400 unknown field, or 501), and not asked for again", async () => {
  for (const refused of [UNKNOWN_RERANK, error(501, "rerank is not available on this deployment")]) {
    const { db, calls } = client([refused, json([{ id: 1 }]), json([{ id: 3 }])]);
    const first = await db.querySqlChecked("SELECT id FROM t", { rerank: { question: "q" } });
    assert.deepEqual(first.rows, [{ id: 1 }]);
    assert.deepEqual(bodyJson(calls[0]).rerank, { question: "q" });
    assert.equal(bodyJson(calls[1]).rerank, undefined);
    assert.equal(db.reranksOnRead, false);
    // Remembered: the next read does not ask again.
    await db.querySqlChecked("SELECT id FROM t", { rerank: { question: "q" } });
    assert.equal(calls.length, 3);
    assert.equal(bodyJson(calls[2]).rerank, undefined);
  }
});

test("a rerank whose k is over the pool is retried without k, and later reads keep reranking", async () => {
  const overPool = error(400, "rerank: 500 rows asked for, and this deployment grades at most 200");
  const { db, calls } = client([overPool, json([{ id: 2 }, { id: 1 }]), json([{ id: 3 }])]);
  const first = await db.querySqlChecked("SELECT id FROM t", { rerank: { question: "q", k: 500 } });
  assert.deepEqual(first.rows, [{ id: 2 }, { id: 1 }]);
  assert.equal(calls.length, 2);
  assert.deepEqual(bodyJson(calls[0]).rerank, { question: "q", k: 500 });
  assert.deepEqual(bodyJson(calls[1]).rerank, { question: "q" });
  // Not remembered as "no rerank": the next read still asks.
  assert.equal(db.reranksOnRead, true);
  await db.querySqlChecked("SELECT id FROM t", { rerank: { question: "q", k: 5 } });
  assert.deepEqual(bodyJson(calls[2]).rerank, { question: "q", k: 5 });
});

test("the rerank is turned off when the retry without k is refused as well", async () => {
  const { db, calls } = client([UNKNOWN_RERANK, { ...UNKNOWN_RERANK }, json([{ id: 1 }])]);
  const first = await db.querySqlChecked("SELECT id FROM t", { rerank: { question: "q", k: 5 } });
  assert.deepEqual(first.rows, [{ id: 1 }]);
  assert.deepEqual(
    calls.map((c) => bodyJson(c).rerank),
    [{ question: "q", k: 5 }, { question: "q" }, undefined],
  );
  assert.equal(db.reranksOnRead, false);
});

test("any other refusal of a reranked read stands", async () => {
  const { db } = client([error(400, "query_sql is read-only")]);
  await assert.rejects(db.querySqlChecked("DELETE FROM t", { rerank: { question: "q" } }), /read-only/);
});

// --- a checked read whose check cannot answer ---------------------------------

const VALIDATE = { validate: { table_name: "t", field_name: "body" } };
const ROWS = [{ id: 1 }, { id: 2 }];

test("where the deployment does not validate, the read is resent without the check and never asks again", async () => {
  const { db, calls } = client([
    error(400, "validate is not available on this deployment"),
    json(ROWS),
    json(ROWS),
  ]);
  assert.deepEqual(await db.querySqlChecked("SELECT id FROM t", VALIDATE), { rows: ROWS });
  assert.deepEqual(
    calls.map((c) => bodyJson(c).validate === undefined),
    [false, true],
  );
  assert.equal(db.validatesOnRead, false);
  // The next read goes out plain at once.
  assert.deepEqual(await db.querySqlChecked("SELECT id FROM t", VALIDATE), { rows: ROWS });
  assert.equal(calls.length, 3);
  assert.equal(bodyJson(calls[2]).validate, undefined);
});

test("a checked read that fails for any other reason returns the rows plain, and asks again next time", async () => {
  // A 503 on the checked attempt is not waited out: it has the plain read to fall back to.
  const { db, calls } = client([error(503, "restarting"), json(ROWS)], { coldStartSecs: 60 });
  assert.deepEqual(await db.querySqlChecked("SELECT id FROM t", VALIDATE), { rows: ROWS });
  assert.equal(calls.length, 2);
  assert.equal(bodyJson(calls[1]).validate, undefined);
  assert.equal(db.validatesOnRead, true);
});

test("a check whose own arguments are rejected returns the rows plain", async () => {
  const { db, calls } = client([error(400, "validate: no column named body in t"), json(ROWS)]);
  assert.deepEqual(await db.querySqlChecked("SELECT id FROM t", VALIDATE), { rows: ROWS });
  assert.equal(calls.length, 2);
  assert.equal(bodyJson(calls[1]).validate, undefined);
  // Not a deployment without validation: the next read still asks.
  assert.equal(db.validatesOnRead, true);
});

test("a statement the service refuses is refused in the plain read's words", async () => {
  const { db, calls } = client([error(400, "query_sql is read-only"), error(400, "query_sql is read-only")]);
  await assert.rejects(db.querySqlChecked("DELETE FROM t", VALIDATE), /read-only/);
  assert.equal(calls.length, 2);
});

test("a refusal of the key or the account stands, without a second read", async () => {
  for (const status of [401, 402, 403]) {
    const { db, calls } = client([error(status, "refused")]);
    has(await rejection(db.querySqlChecked("SELECT id FROM t", VALIDATE)), { status });
    assert.equal(calls.length, 1, String(status));
  }
});

test("the checked attempt has a budget of its own, and the rows come plain past it", async () => {
  // The checked read never answers; the plain one does at once.
  let call = 0;
  const fetchImpl = (input, init) => {
    call += 1;
    if (call === 1) return hanging(input, init);
    return Promise.resolve(
      new Response(JSON.stringify(ROWS), { status: 200, headers: { "content-type": "application/json" } }),
    );
  };
  const db = new PlatformDb(TARGET, { fetch: fetchImpl, timeoutMs: 60_000, checkedReadTimeoutMs: 50 });
  const t0 = performance.now();
  assert.deepEqual(await db.querySqlChecked("SELECT id FROM t", VALIDATE), { rows: ROWS });
  assert.equal(call, 2);
  // Bounded by the checked budget, not the client's minute.
  assert.ok(performance.now() - t0 < 5_000);
});

// --- jsonify ------------------------------------------------------------------

/** A nanosecond timestamp: past 2^53, so Number() would round it. */
const NANOS = 1759617853701123457n;

test("jsonify writes a bigint as its exact digits, nested or alone", () => {
  assert.equal(jsonify(NANOS), "1759617853701123457");
  assert.equal(
    jsonify({ timestamp: NANOS, rows: [{ n: -NANOS }] }),
    '{"timestamp":1759617853701123457,"rows":[{"n":-1759617853701123457}]}',
  );
  // Number() would have written the nearest double.
  assert.ok(!jsonify({ t: NANOS }).includes(String(Number(NANOS))));
});

test("jsonify writes everything else as JSON.stringify does, pretty or not", () => {
  const value = { a: 1, b: "x", c: [true, null], d: 1.5 };
  assert.equal(jsonify(value), JSON.stringify(value));
  assert.equal(jsonify(value, true), JSON.stringify(value, null, 2));
  assert.equal(jsonify({ big: 2n }, true), '{\n  "big": 2\n}');
});

test("an id read from the service goes back out with every digit", async () => {
  const { db, calls } = client([
    { status: 200, body: '[{"_id":33023604937666786634178324594870}]' },
    json({ joins: [] }),
  ]);
  const [row] = await db.querySql("SELECT _id FROM t");
  await db.joinKeys([row._id]);
  assert.equal(calls[1].body, '{"tables":[33023604937666786634178324594870]}');
});
