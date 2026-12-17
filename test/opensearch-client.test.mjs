// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The REST client pointed at an OpenSearch cluster that runs the Infino
// plugin, against a scripted stand-in fetch: every route the OpenSearch
// backend calls, under the plugin's prefix, signed in with basic auth and
// with a bearer token; the account routes on the same target; and Infino
// Cloud's own target sending what it always has; a redirect refused for the
// cluster, and the reason beneath a failed request kept. Only the redirect
// test touches the network, on loopback.
// Requires `npm run build` first (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import {
  API_PREFIX,
  OPENSEARCH_PREFIX,
  PlatformDb,
  PlatformError,
  authorizationOf,
  fetchFailure,
  serverMessage,
} from "../dist/platform/client.js";
import { accountFeatures, listDatabases } from "../dist/platform/account.js";

function fakeFetch(script) {
  const calls = [];
  const impl = async (input, init) => {
    const headers = {};
    for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = v;
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      redirect: init?.redirect,
      headers,
      body: init?.body === undefined ? undefined : JSON.parse(init.body),
    });
    const next = script.shift();
    if (!next) throw new Error(`fake fetch: no scripted response for call ${calls.length}`);
    return new Response(next.body ?? "", { status: next.status, headers: next.headers ?? {} });
  };
  return { fetch: impl, calls };
}

const json = (body) => ({
  status: 200,
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

const BASIC = `Basic ${Buffer.from("alice:s3cret").toString("base64")}`;
const BEARER = "Bearer eyJhbGciOi.payload.sig";
const CLUSTER = "https://search.example.test:9200";

const opensearch = (authorization) => ({
  baseUrl: CLUSTER,
  database: "default",
  authorization,
  prefix: OPENSEARCH_PREFIX,
});

/** Every route the OpenSearch backend calls: the method, its arguments,
 * the route, the body it must send, and an answer. */
const ROUTES = [
  { method: "listTables", args: [], route: "list_tables", answer: ["logs"] },
  {
    method: "schema",
    args: ["logs"],
    route: "schema",
    body: { table_name: "logs" },
    answer: [{ name: "message", type: "large_utf8", nullable: true }],
  },
  {
    method: "querySql",
    args: ["SELECT count(*) AS n FROM logs"],
    route: "query_sql",
    body: { query: "SELECT count(*) AS n FROM logs" },
    answer: [{ n: 3 }],
  },
  {
    method: "bm25Search",
    args: ["logs", "message", "disk full", 5, ["message"], undefined, "And"],
    route: "bm25_search",
    body: {
      table_name: "logs",
      field_name: "message",
      query: "disk full",
      k: 5,
      mode: "And",
      projection: ["message"],
    },
    answer: [{ message: "disk full", score: 1.5 }],
  },
  {
    method: "vectorSearch",
    args: ["logs", "embedding", [0.5, 0.25], 3, { projection: ["message"] }],
    route: "vector_search",
    body: { table_name: "logs", field_name: "embedding", query: [0.5, 0.25], k: 3, projection: ["message"] },
    answer: [{ message: "near", score: 0.1 }],
  },
  {
    method: "hybridSearchVector",
    args: ["logs", "message", "disk", "embedding", [0.5, 0.25], 4, ["message"], "Or"],
    route: "hybrid_search",
    body: {
      table_name: "logs",
      text_field: "message",
      text_query: "disk",
      mode: "Or",
      vector_field: "embedding",
      vector_query: [0.5, 0.25],
      k: 4,
      projection: ["message"],
    },
    answer: [{ message: "disk", score: 0.03 }],
  },
  {
    method: "tokenMatch",
    args: ["logs", "message", "disk", { mode: "Or", projection: ["message", "_id"] }],
    route: "token_match",
    body: {
      table_name: "logs",
      field_name: "message",
      query: "disk",
      mode: "Or",
      projection: ["message", "_id"],
    },
    answer: [{ message: "disk", _id: 1 }],
  },
  {
    method: "exactMatch",
    args: ["logs", "service", "api", { projection: ["service", "_id"] }],
    route: "exact_match",
    body: { table_name: "logs", field_name: "service", value: "api", projection: ["service", "_id"] },
    answer: [{ service: "api", _id: 2 }],
  },
  {
    method: "count",
    args: ["logs", "message", "disk", "Or"],
    route: "count",
    body: { table_name: "logs", field_name: "message", query: "disk", mode: "Or" },
    answer: { count: 7 },
    expect: 7,
  },
];

for (const [style, authorization] of [
  ["basic auth", BASIC],
  ["a bearer token", BEARER],
]) {
  for (const r of ROUTES) {
    test(`${r.method} goes to the plugin's ${r.route} route, signed in with ${style}`, async () => {
      const fake = fakeFetch([json(r.answer)]);
      const db = new PlatformDb(opensearch(authorization), { fetch: fake.fetch, coldStartSecs: 0 });
      const out = await db[r.method](...r.args);
      assert.deepEqual(out, r.expect ?? r.answer);
      assert.equal(fake.calls.length, 1);
      const [call] = fake.calls;
      assert.equal(call.url, `${CLUSTER}/_plugins/_infino/v1/${r.route}/default`);
      assert.equal(call.method, "POST");
      assert.equal(call.headers.authorization, authorization);
      if (r.body) assert.deepEqual(call.body, r.body);
    });
  }
}

test("the plugin prefix mirrors the hosted API's routes", () => {
  assert.equal(API_PREFIX, "/v1");
  assert.equal(OPENSEARCH_PREFIX, "/_plugins/_infino/v1");
});

test("Infino Cloud's target still sends its key as a bearer credential under /v1", async () => {
  const fake = fakeFetch([json(["t"])]);
  const db = new PlatformDb(
    { baseUrl: "https://api.example.test", database: "logs", apiKey: "inf_key" },
    { fetch: fake.fetch },
  );
  await db.listTables();
  assert.equal(fake.calls[0].url, "https://api.example.test/v1/list_tables/logs");
  assert.equal(fake.calls[0].headers.authorization, "Bearer inf_key");
});

test("an authorization the target names is sent in place of the key", () => {
  assert.equal(authorizationOf({ baseUrl: "x", apiKey: "k" }), "Bearer k");
  assert.equal(authorizationOf({ baseUrl: "x", apiKey: "k", authorization: BASIC }), BASIC);
  assert.equal(authorizationOf({ baseUrl: "x" }), undefined);
});

test("a target with no credential is refused before any call", () => {
  assert.throws(() => new PlatformDb({ baseUrl: CLUSTER, database: "default", prefix: OPENSEARCH_PREFIX }), {
    message: /needs an API key/,
  });
});

test("the account routes take the target's prefix and credential too", async () => {
  const fake = fakeFetch([
    json({ databases: [{ name: "a", state: "registered" }] }),
    json({ agent_apis: true }),
  ]);
  const target = { baseUrl: CLUSTER, authorization: BEARER, prefix: OPENSEARCH_PREFIX };
  await listDatabases(target, { fetch: fake.fetch });
  await accountFeatures(target, { fetch: fake.fetch });
  assert.equal(fake.calls[0].url, `${CLUSTER}/_plugins/_infino/v1/databases`);
  assert.equal(fake.calls[1].url, `${CLUSTER}/_plugins/_infino/v1/account/features`);
  for (const call of fake.calls) assert.equal(call.headers.authorization, BEARER);
});

test("the account routes of an Infino Cloud key are unchanged", async () => {
  const fake = fakeFetch([json({ agent_apis: false })]);
  await accountFeatures({ baseUrl: "https://api.example.test", apiKey: "inf_key" }, { fetch: fake.fetch });
  assert.equal(fake.calls[0].url, "https://api.example.test/v1/account/features");
  assert.equal(fake.calls[0].headers.authorization, "Bearer inf_key");
});

test("OpenSearch security's refusal is read out of its error envelope", async () => {
  const reason = "no permissions for [indices:data/read/infino/api] and User [name=alice, backend_roles=[]]";
  const body = JSON.stringify({
    error: { root_cause: [{ type: "security_exception", reason }], type: "security_exception", reason },
    status: 403,
  });
  assert.equal(serverMessage(403, body), reason);
  const fake = fakeFetch([{ status: 403, body, headers: { "content-type": "application/json" } }]);
  const db = new PlatformDb(opensearch(BASIC), { fetch: fake.fetch, coldStartSecs: 0 });
  await assert.rejects(db.bm25Search("logs", "message", "x", 1, []), (err) => {
    assert.ok(err instanceof PlatformError);
    assert.equal(err.status, 403);
    assert.equal(err.detail, reason);
    return true;
  });
});

test("a count the answer does not carry is an error, not zero", async () => {
  const fake = fakeFetch([json({ total: 3 })]);
  const db = new PlatformDb(opensearch(BASIC), { fetch: fake.fetch });
  await assert.rejects(db.count("logs", "message", "x"), /expected a numeric "count"/);
});

test("a cluster target refuses redirects; Infino Cloud's follows them as before", async () => {
  const fake = fakeFetch([json(["logs"]), json(["logs"]), json({ agent_apis: false })]);
  await new PlatformDb({ ...opensearch(BASIC), refuseRedirects: true }, { fetch: fake.fetch }).listTables();
  await new PlatformDb(
    { baseUrl: "https://api.example.test", database: "logs", apiKey: "inf_key" },
    { fetch: fake.fetch },
  ).listTables();
  await accountFeatures(
    { baseUrl: CLUSTER, authorization: BASIC, prefix: OPENSEARCH_PREFIX, refuseRedirects: true },
    { fetch: fake.fetch },
  );
  assert.deepEqual(
    fake.calls.map((c) => c.redirect),
    ["error", "follow", "error"],
  );
});

test("a redirect from the cluster fails the call, and nothing reaches where it points", async () => {
  // Another host's answer: a request that reached it would be taken as the cluster's.
  const elsewhere = [];
  const other = http.createServer((req, res) => {
    elsewhere.push(req.url);
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  const cluster = http.createServer((req, res) => {
    res.writeHead(307, { location: `http://localhost:${other.address().port}/elsewhere` });
    res.end();
  });
  other.listen(0, "127.0.0.1");
  cluster.listen(0, "127.0.0.1");
  await Promise.all([once(other, "listening"), once(cluster, "listening")]);
  try {
    const db = new PlatformDb(
      {
        baseUrl: `http://127.0.0.1:${cluster.address().port}`,
        database: "default",
        authorization: BASIC,
        prefix: OPENSEARCH_PREFIX,
        refuseRedirects: true,
      },
      { timeoutMs: 5_000, coldStartSecs: 0 },
    );
    await assert.rejects(db.querySql("SELECT secret FROM logs"), (err) => {
      assert.ok(err instanceof PlatformError);
      assert.equal(err.status, 0);
      assert.match(err.detail, /unexpected redirect/);
      return true;
    });
    assert.deepEqual(elsewhere, []);
  } finally {
    cluster.close();
    other.close();
  }
});

test("a request that fails says why, with the code beneath fetch's own words", async () => {
  // How fetch reports a certificate it does not trust: its reason two levels down.
  const refused = new TypeError("fetch failed", {
    cause: Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
  });
  assert.equal(fetchFailure(refused), "fetch failed: self-signed certificate (DEPTH_ZERO_SELF_SIGNED_CERT)");
  const failing = async () => {
    throw refused;
  };
  const db = new PlatformDb(opensearch(BASIC), { fetch: failing, coldStartSecs: 0 });
  await assert.rejects(db.listTables(), (err) => {
    assert.ok(err instanceof PlatformError);
    assert.equal(
      err.detail,
      "request failed: fetch failed: self-signed certificate (DEPTH_ZERO_SELF_SIGNED_CERT)",
    );
    return true;
  });
  // A code the message already carries is not said twice.
  const down = new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:9200"), { code: "ECONNREFUSED" }),
  });
  assert.equal(fetchFailure(down), "fetch failed: connect ECONNREFUSED 10.0.0.1:9200");
});
