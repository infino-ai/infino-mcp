// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// How an opensearch+https:// INFINO_MCP_URI and the person's credentials
// become the cluster target: basic auth or a bearer token, exactly one, never
// an Infino key, and plain HTTP only where nothing crosses a network; an
// address shown in a message without its credentials; and OpenSearch
// credentials beside any other address refused rather than ignored.
// Requires `npm run build` first (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isOpenSearchUri,
  openSearchTarget,
  shownUri,
  strayOpenSearchSettings,
} from "../dist/opensearch/config.js";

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

test("an address that does not parse is shown without the credentials in it", () => {
  assert.throws(
    () =>
      openSearchTarget("opensearch+https://alice:hunter2@exa mple.com:9200", {
        INFINO_OPENSEARCH_TOKEN: "t",
      }),
    (err) => {
      assert.match(err.message, /is not a valid address/);
      assert.match(err.message, /opensearch\+https:\/\/<credentials>@exa mple\.com:9200/);
      assert.doesNotMatch(err.message, /hunter2|alice/);
      return true;
    },
  );
  assert.throws(
    () =>
      openSearchTarget("opensearch+https://search.example.test/?token=hunter2", {
        INFINO_OPENSEARCH_TOKEN: "t",
      }),
    (err) => {
      assert.match(err.message, /has a query or fragment/);
      assert.doesNotMatch(err.message, /hunter2/);
      return true;
    },
  );
});

test("a shown address keeps everything but the credentials, query and fragment", () => {
  assert.equal(
    shownUri("opensearch+https://search.example.test:9200/p"),
    "opensearch+https://search.example.test:9200/p",
  );
  assert.equal(shownUri("opensearch+https://a:b@c@host:9200"), "opensearch+https://<credentials>@host:9200");
  assert.equal(shownUri("opensearch+https://a:p/w@host"), "opensearch+https://<credentials>@host");
  assert.equal(shownUri("https://host/db?key=x#frag"), "https://host/db");
});

test("OpenSearch credentials beside an address that is not an OpenSearch one stop the server", () => {
  for (const uri of ["https://api.example.test/logs", "s3://bucket/catalog", "/home/me/.infino/mcp"]) {
    const said = strayOpenSearchSettings(uri, {
      INFINO_OPENSEARCH_USER: "alice",
      INFINO_OPENSEARCH_PASSWORD: "pw",
    });
    assert.match(said, /^INFINO_OPENSEARCH_USER and INFINO_OPENSEARCH_PASSWORD are set, but INFINO_MCP_URI/);
    assert.match(said, /write it as opensearch\+https:\/\/<host>:<port>/);
    assert.doesNotMatch(said, /pw/);
  }
  assert.match(
    strayOpenSearchSettings("https://alice:pw@api.example.test/logs", { INFINO_OPENSEARCH_TOKEN: "t" }),
    /^INFINO_OPENSEARCH_TOKEN is set, but INFINO_MCP_URI \(https:\/\/<credentials>@api\.example\.test\/logs\)/,
  );
  // Blank settings are unset; an OpenSearch address reads them.
  assert.equal(strayOpenSearchSettings("s3://bucket", { INFINO_OPENSEARCH_TOKEN: " " }), undefined);
  assert.equal(strayOpenSearchSettings("s3://bucket", {}), undefined);
  assert.equal(
    strayOpenSearchSettings("opensearch+https://search.example.test", { INFINO_OPENSEARCH_TOKEN: "t" }),
    undefined,
  );
});
