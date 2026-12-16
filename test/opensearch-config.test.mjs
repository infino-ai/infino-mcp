// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// How an opensearch+https:// INFINO_MCP_URI and the person's credentials
// become the cluster target: basic auth or a bearer token, exactly one, never
// an Infino key, and plain HTTP only where nothing crosses a network.
// Requires `npm run build` first (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { isOpenSearchUri, openSearchTarget } from "../dist/opensearch/config.js";

const basic = (user, password) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

test("the opensearch+ scheme selects the backend, and nothing else does", () => {
  assert.equal(isOpenSearchUri("opensearch+https://search.example.test:9200"), true);
  assert.equal(isOpenSearchUri("OpenSearch+http://localhost:9200"), true);
  assert.equal(isOpenSearchUri("https://api.example.test/logs"), false);
  assert.equal(isOpenSearchUri("s3://bucket/catalog"), false);
});

test("a user and password sign in with basic auth", () => {
  const t = openSearchTarget("opensearch+https://search.example.test:9200", {
    INFINO_OPENSEARCH_USER: "alice",
    INFINO_OPENSEARCH_PASSWORD: "pa ss:word",
  });
  assert.deepEqual(t, {
    baseUrl: "https://search.example.test:9200",
    authorization: basic("alice", "pa ss:word"),
    caller: "alice",
  });
});

test("a token signs in as a bearer credential", () => {
  const t = openSearchTarget("opensearch+https://search.example.test", { INFINO_OPENSEARCH_TOKEN: " tok " });
  assert.equal(t.authorization, "Bearer tok");
  assert.equal(t.baseUrl, "https://search.example.test");
});

test("a path in front of the cluster is kept, for a proxy", () => {
  const t = openSearchTarget("opensearch+https://gw.example.test/search/", { INFINO_OPENSEARCH_TOKEN: "t" });
  assert.equal(t.baseUrl, "https://gw.example.test/search");
});

test("no way to sign in, half of one, or two of them stop the server", () => {
  const uri = "opensearch+https://search.example.test";
  assert.throws(() => openSearchTarget(uri, {}), /signs in as the person/);
  assert.throws(() => openSearchTarget(uri, { INFINO_OPENSEARCH_USER: "alice" }), /PASSWORD is not set/);
  assert.throws(() => openSearchTarget(uri, { INFINO_OPENSEARCH_PASSWORD: "p" }), /USER is not set/);
  assert.throws(
    () =>
      openSearchTarget(uri, {
        INFINO_OPENSEARCH_USER: "alice",
        INFINO_OPENSEARCH_PASSWORD: "p",
        INFINO_OPENSEARCH_TOKEN: "t",
      }),
    /both INFINO_OPENSEARCH_TOKEN/,
  );
});

test("an Infino key beside an OpenSearch address stops the server", () => {
  assert.throws(
    () =>
      openSearchTarget("opensearch+https://search.example.test", {
        INFINO_OPENSEARCH_TOKEN: "t",
        INFINO_API_KEY: "inf_key",
      }),
    /never uses an Infino key/,
  );
});

test("credentials in the address are refused", () => {
  assert.throws(
    () =>
      openSearchTarget("opensearch+https://alice:p@search.example.test", { INFINO_OPENSEARCH_TOKEN: "t" }),
    /carries credentials/,
  );
});

test("plain HTTP is for this machine, or a network the host allowed", () => {
  const env = { INFINO_OPENSEARCH_TOKEN: "t" };
  assert.equal(openSearchTarget("opensearch+http://localhost:9200", env).baseUrl, "http://localhost:9200");
  assert.equal(openSearchTarget("opensearch+http://127.0.0.1:9200", env).baseUrl, "http://127.0.0.1:9200");
  assert.throws(() => openSearchTarget("opensearch+http://search.internal:9200", env), /plain HTTP/);
  assert.equal(
    openSearchTarget("opensearch+http://search.internal:9200", { ...env, INFINO_MCP_ALLOW_HTTP: "1" })
      .baseUrl,
    "http://search.internal:9200",
  );
});
