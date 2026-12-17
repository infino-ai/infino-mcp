// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The blocking client against a real HTTP server: the main thread waits on
// each call while the client's worker thread makes the request. The server
// runs on a thread of its own, since this one is held while it waits.
// Checks the request on the wire (route, credential, body), an answer with
// an integer past 2^53 kept exact, a refusal handed back as the client's
// error, a call on a closed port reported, not waited out forever, a call
// held to its deadline when the cluster is at capacity, only the read calls
// made, and a worker that cannot serve failing the first call at once.
// Requires `npm run build` first (the pretest script handles that).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { BlockingPlatform } from "../dist/opensearch/blocking.js";
import { OPENSEARCH_PREFIX, PlatformError } from "../dist/platform/client.js";

// The stand-in cluster: echoes each request back as rows, refuses
// `bm25_search` with OpenSearch security's envelope, and answers
// `exact_match` first with a 429 that asks for a retry in a second, then
// not for five seconds.
const SERVER = `
const { parentPort } = require("node:worker_threads");
const http = require("node:http");
let exactMatches = 0;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url.includes("/exact_match/")) {
      if (exactMatches++ % 2 === 0) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
        res.end(JSON.stringify({ error: { reason: "too many requests" }, status: 429 }));
      } else {
        setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end("[]"); }, 5000);
      }
      return;
    }
    if (req.url.includes("/bm25_search/")) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "security_exception", reason: "no permissions for [indices:data/read/infino/api] and User [name=bob]" }, status: 403 }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end('[{"_id":33023604937666786634178324594870,"url":' + JSON.stringify(req.url) +
      ',"authorization":' + JSON.stringify(req.headers.authorization) + ',"body":' + (body || "null") + '}]');
  });
});
server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
parentPort.on("message", () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
});
`;

let server;
let port;

before(async () => {
  server = new Worker(SERVER, { eval: true });
  [port] = await once(server, "message");
});

after(async () => {
  server.postMessage("stop");
  await once(server, "exit");
});

const AUTH = `Basic ${Buffer.from("alice:pw").toString("base64")}`;

function client(at = port, timeoutMs = 5_000) {
  return new BlockingPlatform(
    {
      baseUrl: `http://127.0.0.1:${at}`,
      database: "default",
      authorization: AUTH,
      prefix: OPENSEARCH_PREFIX,
      refuseRedirects: true,
    },
    { timeoutMs, coldStartSecs: 0 },
  );
}

test("a call returns its answer on the calling thread, sent as the person", () => {
  const rows = client().invoke("querySql", ["SELECT 1"]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].url, "/_plugins/_infino/v1/query_sql/default");
  assert.equal(rows[0].authorization, AUTH);
  assert.deepEqual(rows[0].body, { query: "SELECT 1" });
  // The client's exact-integer reading survives the trip between threads.
  assert.equal(rows[0]._id, 33023604937666786634178324594870n);
});

test("calls in a row each get their own answer", () => {
  const c = client();
  assert.equal(c.invoke("listTables", [])[0].url, "/_plugins/_infino/v1/list_tables/default");
  assert.deepEqual(c.invoke("schema", ["logs"])[0].body, { table_name: "logs" });
});

test("a refusal comes back as the client's error, with the cluster's words", () => {
  assert.throws(
    () => client().invoke("bm25Search", ["logs", "message", "x", 1, []]),
    (err) => {
      assert.ok(err instanceof PlatformError);
      assert.equal(err.op, "bm25_search");
      assert.equal(err.status, 403);
      assert.match(err.detail, /^no permissions for \[indices:data\/read\/infino\/api\]/);
      return true;
    },
  );
});

test("a cluster that is not there is reported", () => {
  // Port 9 (discard) on loopback: nothing listens there.
  assert.throws(
    () => client(9).invoke("listTables", []),
    (err) => {
      assert.ok(err instanceof PlatformError);
      assert.equal(err.status, 0);
      assert.match(err.message, /request failed/);
      return true;
    },
  );
});

test("a cluster at capacity is waited on only until the call's deadline", () => {
  // The 429 asks for a retry in a second; the retry would take five. The
  // client gives up at the call's two-second budget, not at the end of the
  // retry's own timeout, so its answer always arrives while the calling
  // thread still waits for it.
  const started = Date.now();
  assert.throws(
    () => client(port, 2_000).invoke("exactMatch", ["logs", "id", "e", {}]),
    (err) => {
      assert.ok(err instanceof PlatformError);
      assert.equal(err.op, "exact_match");
      assert.match(err.detail, /deadline/);
      assert.equal(err.pastDeadline, true);
      return true;
    },
  );
  assert.ok(Date.now() - started < 2_900, `gave up after ${Date.now() - started} ms`);
});

test("only the read calls are made", () => {
  const c = client();
  for (const method of ["dropTable", "appendRows", "deleteWhere", "createTable", "constructor"]) {
    assert.throws(() => c.invoke(method, ["logs"]), {
      message: `${method} is not a read this connection makes`,
    });
  }
  // The client still serves the reads after the refusals.
  assert.equal(c.invoke("listTables", [])[0].url, "/_plugins/_infino/v1/list_tables/default");
});

test("a worker that cannot serve fails the first call at once, and every call after", () => {
  // No credential: the worker's client refuses the target as it starts.
  const c = new BlockingPlatform(
    { baseUrl: `http://127.0.0.1:${port}`, database: "default", prefix: OPENSEARCH_PREFIX },
    { timeoutMs: 60_000, coldStartSecs: 120 },
  );
  for (let call = 0; call < 2; call++) {
    const started = Date.now();
    assert.throws(
      () => c.invoke("listTables", []),
      (err) => {
        assert.ok(err instanceof PlatformError);
        assert.match(err.detail, /^the request thread stopped \(an Infino Cloud database needs an API key\)/);
        return true;
      },
    );
    assert.ok(Date.now() - started < 5_000, `call ${call} failed after ${Date.now() - started} ms`);
  }
});
