// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The Infino Cloud account routes against a stand-in fetch: the URLs carry no
// database, the key travels as a bearer token, and a failure keeps its status.
// No network is touched. Requires `npm run build` first (the pretest script
// handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { accountFeatures, createDatabase, listDatabases } from "../dist/platform/account.js";
import { PlatformError } from "../dist/platform/client.js";

const TARGET = { baseUrl: "https://api.example.test/", apiKey: "inf_test_key_do_not_log" };

/** A fetch that records each call and answers with `status` and `body`. */
function recordingFetch(status, body) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  return { calls, fetch };
}

test("listDatabases reads the account's databases with the key as a bearer token", async () => {
  const { calls, fetch } = recordingFetch(200, {
    databases: [{ name: "logs", state: "registered" }, { name: "old" }],
  });
  assert.deepEqual(await listDatabases(TARGET, { fetch }), [
    { name: "logs", state: "registered" },
    { name: "old", state: "" },
  ]);
  assert.equal(calls[0].url, "https://api.example.test/v1/databases");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TARGET.apiKey}`);
});

test("listDatabases keeps a refusal's status, and refuses an answer with no list", async () => {
  for (const [status, getter] of [
    [401, "unauthenticated"],
    [402, "paymentRequired"],
  ]) {
    const { fetch } = recordingFetch(status, { error: "refused" });
    await assert.rejects(listDatabases(TARGET, { fetch }), (err) => {
      assert.ok(err instanceof PlatformError);
      assert.equal(err.status, status);
      assert.equal(err[getter], true);
      assert.equal(err.message, `list_databases: the service answered ${status}: refused`);
      assert.ok(!err.message.includes(TARGET.apiKey));
      return true;
    });
  }
  const { fetch } = recordingFetch(200, { rows: [] });
  await assert.rejects(listDatabases(TARGET, { fetch }), /expected a "databases" array/);
});

test("createDatabase posts the name, and a name already held is an outcome, not an error", async () => {
  const made = recordingFetch(201, {});
  assert.equal(await createDatabase(TARGET, "logs", { fetch: made.fetch }), "created");
  assert.equal(made.calls[0].url, "https://api.example.test/v1/databases");
  assert.equal(made.calls[0].init.method, "POST");
  assert.equal(made.calls[0].init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(made.calls[0].init.body), { name: "logs" });

  const held = recordingFetch(409, { error: "database logs already exists" });
  assert.equal(await createDatabase(TARGET, "logs", { fetch: held.fetch }), "exists");

  const refused = recordingFetch(400, { error: "invalid name" });
  await assert.rejects(createDatabase(TARGET, "_x", { fetch: refused.fetch }), /400: invalid name/);
});

test("an empty success is an error where an answer was due, and fine where none is read", async () => {
  for (const call of [listDatabases, accountFeatures]) {
    const { fetch } = recordingFetch(200, "");
    await assert.rejects(call(TARGET, { fetch }), (err) => {
      assert.ok(err instanceof PlatformError);
      assert.equal(err.status, 200);
      assert.match(err.message, /the service sent an empty response/);
      return true;
    });
  }
  const made = recordingFetch(201, "");
  assert.equal(await createDatabase(TARGET, "logs", { fetch: made.fetch }), "created");
});

test("accountFeatures turns the agent routes on only for an answer that says so", async () => {
  for (const [body, expected] of [
    [{ agent_apis: true }, true],
    [{ agent_apis: false }, false],
    [{ agent_apis: "true" }, false],
    [{}, false],
    ["null", false],
  ]) {
    const { calls, fetch } = recordingFetch(200, body);
    assert.deepEqual(await accountFeatures(TARGET, { fetch }), { agentApis: expected }, JSON.stringify(body));
    assert.equal(calls[0].url, "https://api.example.test/v1/account/features");
  }
  const { fetch } = recordingFetch(404, "not found");
  await assert.rejects(accountFeatures(TARGET, { fetch }), (err) => err.status === 404);
});

test("an account call that never answers is given up on at its timeout", async () => {
  // The interval stands in for the open socket: a timeout signal's own timer
  // does not keep the process alive, and nothing else here would.
  const hanging = (_url, init) =>
    new Promise((_resolve, reject) => {
      const socket = setInterval(() => {}, 1000);
      init.signal.addEventListener("abort", () => {
        clearInterval(socket);
        reject(init.signal.reason);
      });
    });
  await assert.rejects(listDatabases(TARGET, { fetch: hanging, timeoutMs: 20 }), (err) => {
    assert.equal(err.status, 0);
    assert.match(err.message, /list_databases: no response within 20 ms/);
    return true;
  });
});
