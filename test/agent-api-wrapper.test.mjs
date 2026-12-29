// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// AgentApi over the Infino Cloud client: what the tools rely on that the
// client would do differently left to its defaults. A missing features route
// reads as off, a busy answer is reported at once, a checked query is sent
// once, an integer past 2^53 stays exact, and a 429 is tried again. Over a
// scripted stand-in fetch; no network is touched.
// Requires `npm run build` first (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AgentApi,
  AgentApiError,
  FEATURES_ATTEMPTS,
  transientFailure,
  validationUnavailable,
} from "../dist/agent-api.js";
import { PlatformError } from "../dist/platform/client.js";

const ENDPOINT = { base: "https://svc/tenant-a", database: "logs" };

/** No wait between the features check's tries. */
const noPause = async () => {};

/** A fetch that records each call and answers from a script, in order. */
function scripted(...script) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const next = script.shift();
    if (!next) throw new Error(`no scripted response for call ${calls.length}`);
    return new Response(next.body ?? "", { status: next.status ?? 200, headers: next.headers ?? {} });
  };
  return { calls, api: new AgentApi(ENDPOINT, "inf_key", fetchImpl) };
}

test("a service without the features route reads as off, after one call", async () => {
  const { calls, api } = scripted({ status: 404, body: "not found" });
  assert.equal(await api.agentApisEnabled(), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://svc/tenant-a/v1/account/features");
});

test("a features check the service refuses is thrown, not read as off, after one call", async () => {
  const { calls, api } = scripted({ status: 403, body: JSON.stringify({ error: "key lacks the scope" }) });
  await assert.rejects(api.agentApisEnabled(noPause), (err) => {
    assert.ok(err instanceof AgentApiError);
    assert.equal(err.status, 403);
    assert.equal(transientFailure(err), false);
    return true;
  });
  assert.equal(calls.length, 1);
});

test("a features check that fails for now is tried again and read from the answer", async () => {
  const { calls, api } = scripted(
    { status: 503, body: JSON.stringify({ error: "starting" }) },
    { status: 429, body: JSON.stringify({ error: "slow down" }) },
    { status: 200, body: JSON.stringify({ agent_apis: true }) },
  );
  assert.equal(await api.agentApisEnabled(noPause), true);
  assert.equal(calls.length, 3);
});

test("a features check that never gets an answer is thrown as transient after every try", async () => {
  const busy = Array.from({ length: FEATURES_ATTEMPTS }, () => ({ status: 502, body: "bad gateway" }));
  const { calls, api } = scripted(...busy);
  await assert.rejects(api.agentApisEnabled(noPause), (err) => {
    assert.equal(err.status, 502);
    assert.equal(transientFailure(err), true);
    return true;
  });
  assert.equal(calls.length, FEATURES_ATTEMPTS);
});

test("a features check with no response at all is transient", async () => {
  const fetchImpl = async () => {
    throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
  };
  const api = new AgentApi(ENDPOINT, "inf_key", fetchImpl);
  await assert.rejects(api.agentApisEnabled(noPause), (err) => {
    assert.equal(err.status, 0);
    assert.equal(transientFailure(err), true);
    return true;
  });
});

test("a connection dropped is transient; a name that does not resolve is asked once and is not", async () => {
  const failing = (code) => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
    };
    return { calls, api: new AgentApi(ENDPOINT, "inf_key", fetchImpl) };
  };
  const reset = failing("ECONNRESET");
  await assert.rejects(reset.api.agentApisEnabled(noPause), (err) => transientFailure(err));
  assert.equal(reset.calls.length, FEATURES_ATTEMPTS);
  const unknown = failing("ENOTFOUND");
  await assert.rejects(unknown.api.agentApisEnabled(noPause), (err) => !transientFailure(err));
  assert.equal(unknown.calls.length, 1);
});

test("a busy answer is reported at once, with the seconds the service named", async () => {
  for (const status of [503, 529]) {
    const { calls, api } = scripted({
      status,
      body: JSON.stringify({ error: "starting" }),
      headers: { "retry-after": "7" },
    });
    await assert.rejects(api.joinKeys(["a", "b"]), (err) => {
      assert.ok(err instanceof AgentApiError);
      assert.equal(err.status, status);
      assert.equal(err.retryAfterSecs, 7);
      assert.equal(
        err.message,
        `join_keys: the service answered ${status}: starting; it is busy, so try again in 7 s`,
      );
      return true;
    });
    assert.equal(calls.length, 1, "nothing was waited out");
  }
});

test("a checked query keeps an integer past 2^53 exact", async () => {
  const { calls, api } = scripted({
    body: '{"rows":[{"_id":33023604937666786634178324594870,"n":7}],"validation":{"valid":true}}',
  });
  const { rows, validation } = await api.querySqlValidated("SELECT 1", { table: "docs", column: "body" });
  assert.equal(calls[0].url, "https://svc/tenant-a/v1/query_sql/logs");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    query: "SELECT 1",
    validate: { table_name: "docs", field_name: "body" },
  });
  assert.equal(rows[0]._id, 33023604937666786634178324594870n);
  assert.equal(rows[0].n, 7);
  assert.deepEqual(validation, { valid: true });
});

test("a refused checked query is thrown as it came, never resent without the check", async () => {
  const { calls, api } = scripted({
    status: 400,
    body: JSON.stringify({
      error: "query_sql validation is not available on this deployment; send the query without `validate`",
    }),
  });
  await assert.rejects(api.querySqlValidated("SELECT 1", { table: "docs", column: "body" }), (err) => {
    assert.ok(validationUnavailable(err));
    return true;
  });
  assert.equal(calls.length, 1);
});

test("a 429 is tried again within the call's own time", async () => {
  const { calls, api } = scripted(
    { status: 429, body: JSON.stringify({ error: "at capacity" }), headers: { "retry-after": "0" } },
    { body: JSON.stringify({ joins: [] }) },
  );
  assert.deepEqual(await api.joinKeys(["a", "b"]), { joins: [] });
  assert.equal(calls.length, 2);
});

test("an empty answer is rejected, never handed to a tool as null", async () => {
  for (const [op, call] of [
    ["join_keys", (api) => api.joinKeys(["a", "b"])],
    ["table_card", (api) => api.describeColumns("events", { pattern: "*" })],
    ["ask", (api) => api.ask({ question: "q" })],
    ["account_features", (api) => api.agentApisEnabled()],
  ]) {
    const { api } = scripted({ status: 200, body: "" });
    await assert.rejects(call(api), (err) => {
      assert.ok(err instanceof AgentApiError);
      assert.equal(err.message, `${op}: the service answered 200: the service sent an empty response`);
      return true;
    });
  }
});

test("an empty answer to a checked query is no rows and an empty verdict", async () => {
  const { api } = scripted({ status: 200, body: "" });
  assert.deepEqual(await api.querySqlValidated("SELECT 1", { table: "docs", column: "body" }), {
    rows: [],
    validation: {},
  });
});

test("the client's error is the one the tools catch", () => {
  assert.equal(AgentApiError, PlatformError);
  const err = new AgentApiError("table_card", 404, "no card");
  assert.equal(err.message, "table_card: the service answered 404: no card");
});
