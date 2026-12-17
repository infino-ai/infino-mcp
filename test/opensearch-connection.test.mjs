// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The OpenSearch catalog the tools read through in place of the binding's:
// each call it serves mapped to the REST client's, a table's columns typed
// as the binding types them, a refusal by OpenSearch security said as one,
// the full-text field told from a keyword one by the plugin's description
// (or no field searched by default when it tells none), and every call it
// does not serve refused with the reason. The client is a
// scripted stand-in here; opensearch-client.test.mjs covers the wire.
// Requires `npm run build` first (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenSearchError, openSearchCatalog } from "../dist/opensearch/connection.js";
import { PlatformError } from "../dist/platform/client.js";
import { declaredTextColumn, inferTextColumn, vectorColumns } from "../dist/tools/columns.js";
import { errText } from "../dist/guards.js";

/** A stand-in for the blocking client: records each call, answers from `answers` by method. */
function stub(answers = {}) {
  const calls = [];
  const invoke = (method, args) => {
    calls.push({ method, args });
    const answer = answers[method];
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer(...args) : answer;
  };
  return { invoke, calls };
}

// As the plugin describes an index: keyword fields are `utf8`, and a text
// field is told from them by its type (`large_utf8`) or by `full_text`.
const COLUMNS = [
  { name: "id", type: "utf8", nullable: false },
  { name: "message", type: "large_utf8", nullable: true },
  { name: "embedding", type: "vector", dim: 384, nullable: true },
  { name: "at", type: "timestamp_ms", nullable: true },
];

test("a table's columns are typed as the binding types them", () => {
  const { invoke, calls } = stub({ schema: COLUMNS });
  const table = openSearchCatalog(invoke, "alice").openTable("logs");
  const { fields } = table.schema();
  assert.deepEqual(
    fields.map((f) => [f.name, String(f.type), f.nullable]),
    [
      ["id", "Utf8", false],
      ["message", "LargeUtf8", true],
      ["embedding", "FixedSizeList[384]<Float32>", true],
      ["at", "Timestamp<MILLISECOND>", true],
    ],
  );
  assert.equal(fields[2].type.listSize, 384);
  // The tools' own column picks read them as they read the binding's.
  assert.equal(inferTextColumn(table), "message");
  assert.deepEqual(vectorColumns(table), ["embedding"]);
  // Read once per handle.
  assert.equal(calls.filter((c) => c.method === "schema").length, 1);
  assert.deepEqual(calls[0].args, ["logs"]);
});

/** The table `columns` describe, as the tools open it. */
const described = (columns) => openSearchCatalog(stub({ schema: columns }).invoke, "alice").openTable("logs");

test("a text field marked by its type is searched by default, not a keyword field before it", () => {
  const table = described([
    { name: "host", type: "utf8", nullable: true },
    { name: "level", type: "utf8", nullable: true },
    { name: "message", type: "large_utf8", nullable: true },
  ]);
  assert.equal(table.fullTextColumn(), "message");
  assert.equal(declaredTextColumn(table), "message");
  assert.equal(inferTextColumn(table), "message");
});

test("a text field marked full_text is searched by default, and typed as the binding's text", () => {
  const table = described([
    { name: "host", type: "utf8", nullable: true },
    { name: "message", type: "utf8", nullable: true, full_text: true },
  ]);
  assert.deepEqual(
    table.schema().fields.map((f) => [f.name, String(f.type)]),
    [
      ["host", "Utf8"],
      ["message", "LargeUtf8"],
    ],
  );
  assert.equal(declaredTextColumn(table), "message");
  assert.equal(inferTextColumn(table), "message");
});

test("a field marked full_text comes before one only typed large_utf8", () => {
  const table = described([
    { name: "raw", type: "large_utf8", nullable: true },
    { name: "body", type: "utf8", nullable: true, full_text: true },
  ]);
  assert.equal(declaredTextColumn(table), "body");
});

test("with no field marked full-text, no keyword field is searched by default", () => {
  const table = described([
    { name: "host", type: "utf8", nullable: true },
    { name: "message", type: "utf8", nullable: true },
    { name: "at", type: "timestamp_ms", nullable: true },
  ]);
  for (const pick of [() => table.fullTextColumn(), () => declaredTextColumn(table)]) {
    assert.throws(pick, (err) => {
      assert.ok(err instanceof OpenSearchError);
      assert.match(err.message, /does not say which field of 'logs' is full-text/);
      assert.match(err.message, /pass 'column'/);
      assert.match(err.message, /its string fields: host, message\)/);
      assert.equal(errText(err), err.message);
      return true;
    });
  }
  assert.throws(() => described([{ name: "n", type: "i64" }]).fullTextColumn(), {
    message: /'logs' has no text field to search/,
  });
});

test("a table of another catalog leaves the default column to its types", () => {
  const table = { schema: () => ({ fields: [{ name: "body", type: "LargeUtf8" }] }) };
  assert.equal(declaredTextColumn(table), undefined);
});

test("the searches and count call the client's routes with the binding's arguments", () => {
  const { invoke, calls } = stub({
    bm25Search: [{ message: "a" }],
    vectorSearch: [{ message: "b" }],
    hybridSearchVector: [{ message: "c" }],
    tokenMatch: [{ message: "d" }],
    exactMatch: [{ id: "e" }],
    count: 4,
  });
  const table = openSearchCatalog(invoke, "alice").openTable("logs");
  assert.deepEqual(table.bm25Search("message", "disk full", 5, { mode: "and", projection: ["message"] }), [
    { message: "a" },
  ]);
  table.vectorSearch("embedding", new Float32Array([0.5, 0.25]), 3, {
    projection: ["message"],
    filter: { column: "message", query: "disk" },
  });
  table.hybridSearch("message", "disk", "embedding", [0.5], 2, { projection: ["message"] });
  table.tokenMatch("message", "disk", { mode: "or", projection: ["message", "_id"] });
  table.exactMatch("id", "e", { projection: ["id", "_id"] });
  assert.equal(table.count("message", "disk", { mode: "and" }), 4);
  assert.deepEqual(calls, [
    { method: "bm25Search", args: ["logs", "message", "disk full", 5, ["message"], undefined, "And"] },
    {
      method: "vectorSearch",
      args: [
        "logs",
        "embedding",
        [0.5, 0.25],
        3,
        { projection: ["message"], filter: { column: "message", query: "disk", mode: "Or" } },
      ],
    },
    {
      method: "hybridSearchVector",
      args: ["logs", "message", "disk", "embedding", [0.5], 2, ["message"], "Or"],
    },
    {
      method: "tokenMatch",
      args: ["logs", "message", "disk", { mode: "Or", projection: ["message", "_id"] }],
    },
    { method: "exactMatch", args: ["logs", "id", "e", { projection: ["id", "_id"] }] },
    { method: "count", args: ["logs", "message", "disk", "And"] },
  ]);
});

test("the catalog lists the person's tables and runs SQL", () => {
  const { invoke, calls } = stub({ listTables: ["logs", "orders"], querySql: [{ n: 1 }] });
  const db = openSearchCatalog(invoke, "alice");
  assert.deepEqual(db.listTables(), ["logs", "orders"]);
  assert.deepEqual(db.querySql("SELECT 1 AS n"), [{ n: 1 }]);
  assert.deepEqual(calls[1], { method: "querySql", args: ["SELECT 1 AS n"] });
});

test("a 403 names what the person's role does not allow, on what, and that nothing was read", () => {
  const reason = "no permissions for [indices:data/read/infino/api] and User [name=bob, backend_roles=[]]";
  const { invoke } = stub({ bm25Search: new PlatformError("bm25_search", 403, reason) });
  const table = openSearchCatalog(invoke, "bob").openTable("payroll");
  assert.throws(
    () => table.bm25Search("message", "salary", 5),
    (err) => {
      assert.ok(err instanceof OpenSearchError);
      assert.equal(err.httpStatus, 403);
      assert.match(err.message, /^bm25_search refused: OpenSearch security does not allow bob/);
      assert.match(err.message, /indices:data\/read\/infino\/api on payroll/);
      assert.match(err.message, /Nothing was read/);
      // No `status` for the binding's readings to take for an API key's.
      assert.equal(err.status, undefined);
      assert.equal(errText(err), err.message);
      return true;
    },
  );
});

test("a 401 says the credentials were not accepted", () => {
  const { invoke } = stub({ listTables: new PlatformError("list_tables", 401, "Unauthorized") });
  assert.throws(() => openSearchCatalog(invoke, "alice").listTables(), {
    message:
      /^list_tables refused: OpenSearch did not accept the credentials of alice \(401: Unauthorized\)\. Nothing was read\. Check INFINO_OPENSEARCH_USER/,
  });
});

test("any other failure is the cluster's own words", () => {
  const { invoke } = stub({
    querySql: new PlatformError("query_sql", 400, "[infino] [table_card] is answered with the service"),
  });
  assert.throws(() => openSearchCatalog(invoke, "alice").querySql("SELECT 1"), {
    message: "query_sql: OpenSearch answered 400: [infino] [table_card] is answered with the service",
  });
});

test("a field with no full-text index is said in OpenSearch's terms, not the engine's", () => {
  const detail = 'Arrow error: KV metadata key "inf.fts.host" not found';
  const { invoke } = stub({ bm25Search: new PlatformError("bm25_search", 400, detail) });
  assert.throws(
    () => openSearchCatalog(invoke, "alice").openTable("logs").bm25Search("host", "web-1", 5),
    (err) => {
      assert.ok(err instanceof OpenSearchError);
      assert.match(
        err.message,
        /not full-text indexed in this OpenSearch index \(a keyword field is matched whole\)/,
      );
      assert.match(err.message, /pass 'column' naming a text field/);
      // The engine's advice to recreate the table does not reach the agent.
      assert.equal(errText(err), err.message);
      assert.doesNotMatch(errText(err), /recreate the table/);
      return true;
    },
  );
});

test("a certificate the server does not trust names its cause and how to trust it", () => {
  const detail = "request failed: fetch failed: self-signed certificate (DEPTH_ZERO_SELF_SIGNED_CERT)";
  const { invoke } = stub({ listTables: new PlatformError("list_tables", 0, detail) });
  assert.throws(
    () => openSearchCatalog(invoke, "alice").listTables(),
    (err) => {
      assert.match(err.message, /DEPTH_ZERO_SELF_SIGNED_CERT/);
      assert.match(err.message, /NODE_EXTRA_CA_CERTS/);
      return true;
    },
  );
});

test("a redirect the connection refused says to name the address that answers", () => {
  const detail = "request failed: fetch failed: unexpected redirect";
  const { invoke } = stub({ listTables: new PlatformError("list_tables", 0, detail) });
  assert.throws(() => openSearchCatalog(invoke, "alice").listTables(), {
    message: /does not follow: set INFINO_MCP_URI to the address that answers/,
  });
});

test("calls the plugin does not serve are refused with the reason", () => {
  const { invoke, calls } = stub();
  const db = openSearchCatalog(invoke, "alice");
  assert.throws(() => db.createTable("t", {}, {}), { message: /^createTable is not served over OpenSearch/ });
  assert.throws(() => db.openTable("logs").append([]), { message: /^append is not served over OpenSearch/ });
  assert.throws(() => db.schema("logs"), { message: /schema document of logs is not served/ });
  assert.throws(() => db.querySql("SELECT 1", { arrow: true }), { message: /'arrow' option is not served/ });
  assert.throws(() => db.openTable("logs").bm25Search("m", "q", 1, { k1: 1.2 }), {
    message: /'k1' option is not served/,
  });
  assert.equal(calls.length, 0);
  // Not a thenable: awaiting the catalog does not call it.
  assert.equal(db.then, undefined);
});
