// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The owner of an account's clients, table shapes and table names
// (DataPlane) against a stand-in fetch: one client per database, the
// connected one the default, and everything remembered kept by database. No
// network is touched. Requires `npm run build` first (the pretest script
// handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { PlatformError } from "../dist/platform/client.js";
import { DataPlane } from "../dist/platform/data.js";

const ACCOUNT = { baseUrl: "https://api.example.test", apiKey: "inf_test_key_do_not_log" };

/** What each database holds: its tables' schemas. `sales.docs` and
 * `support.docs` share a name and nothing else. */
const DATABASES = {
  sales: { docs: [{ name: "body", type: "large_utf8" }] },
  support: {
    docs: [
      { name: "ticket", type: "utf8" },
      { name: "summary", type: "large_utf8" },
    ],
  },
};

/** A fetch that answers the account and database routes from DATABASES and
 * records `<route>/<database>` for each call. `failing` names the calls
 * answered 503 instead. */
function service() {
  const calls = [];
  const failing = new Set();
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    const [route, database] = pathname.replace(/^\/v1\//, "").split("/");
    const call = database ? `${route}/${decodeURIComponent(database)}` : route;
    calls.push(call);
    const send = (status, value) => new Response(JSON.stringify(value), { status });
    if (failing.has(call)) return send(503, { error: "starting" });
    if (route === "databases") {
      return send(200, { databases: Object.keys(DATABASES).map((name) => ({ name, state: "registered" })) });
    }
    const tables = DATABASES[decodeURIComponent(database)];
    if (!tables) return send(404, { error: `database ${database} not found` });
    if (route === "list_tables") return send(200, Object.keys(tables));
    if (route === "schema") {
      const fields = tables[JSON.parse(init.body).table_name];
      return fields ? send(200, fields) : send(404, { error: "table not found" });
    }
    if (route === "table_card") return send(404, { error: `no card for ${searchParams.get("table")}` });
    if (route === "hydrate") return send(404, { error: "no hydrate job for the table" });
    return send(404, { error: `no route ${pathname}` });
  };
  return { calls, failing, fetch };
}

function plane(svc, extra = {}) {
  return new DataPlane({
    account: ACCOUNT,
    database: "sales",
    clientOptions: { fetch: svc.fetch, coldStartSecs: 0 },
    ...extra,
  });
}

test("a client is made once per database, and the connected database is the default", () => {
  const data = plane(service());
  assert.equal(data.database, "sales");
  assert.equal(data.client(), data.client("sales"));
  assert.equal(data.client().target.database, "sales");
  assert.equal(data.client("support"), data.client("support"));
  assert.equal(data.client("support").target.database, "support");
  assert.notEqual(data.client("support"), data.client());
  assert.equal(data.quick("support"), data.quick("support"));
  assert.notEqual(data.quick("support"), data.client("support"));
});

test("nothing is asked of the service until a call needs it", () => {
  const svc = service();
  const data = plane(svc);
  data.client("support");
  data.quick();
  assert.deepEqual(svc.calls, []);
});

test("databases lists the account's databases, asked every time", async () => {
  const svc = service();
  const data = plane(svc);
  assert.deepEqual(await data.databases(), [
    { name: "sales", state: "registered" },
    { name: "support", state: "registered" },
  ]);
  await data.databases();
  assert.deepEqual(svc.calls, ["databases", "databases"]);
});

test("a table of the same name in two databases keeps two shapes, each read once", async () => {
  const svc = service();
  const data = plane(svc);
  const sales = await data.shape(undefined, "docs");
  const support = await data.shape("support", "docs");
  assert.equal(sales.primaryText, "body");
  assert.equal(support.primaryText, "summary");
  assert.deepEqual(svc.calls, [
    "schema/sales",
    "table_card/sales",
    "hydrate/sales",
    "schema/support",
    "table_card/support",
    "hydrate/support",
  ]);
  // Kept: the same promise, and no further request.
  assert.equal(data.shape("sales", "docs"), data.shape(undefined, "docs"));
  assert.equal(await data.shape("support", "docs"), support);
  assert.equal(svc.calls.length, 6);
});

test("a shape read for a search by meaning is kept apart from one read for text", async () => {
  const svc = service();
  const data = plane(svc);
  await data.shape("sales", "docs");
  await data.shape("sales", "docs", { checkVector: true });
  assert.equal(svc.calls.filter((c) => c === "schema/sales").length, 2);
  await data.shape("sales", "docs", { checkVector: true });
  assert.equal(svc.calls.filter((c) => c === "schema/sales").length, 2);
});

test("a shape that could not be read is not kept, and an unknown database fails in the service's words", async () => {
  const svc = service();
  const data = plane(svc);
  await assert.rejects(data.shape("nowhere", "docs"), (err) => {
    assert.ok(err instanceof PlatformError);
    assert.equal(err.status, 404);
    assert.match(err.message, /database nowhere not found/);
    return true;
  });
  await assert.rejects(data.shape("nowhere", "docs"));
  assert.equal(svc.calls.filter((c) => c === "schema/nowhere").length, 2);
});

test("table names are kept by database, read again when asked fresh, and a failed read is not kept", async () => {
  const svc = service();
  const data = plane(svc);
  assert.deepEqual(await data.tableNames(), ["docs"]);
  assert.deepEqual(await data.tableNames("support"), ["docs"]);
  await data.tableNames("sales");
  assert.deepEqual(svc.calls, ["list_tables/sales", "list_tables/support"]);
  await data.tableNames("sales", true);
  assert.equal(svc.calls.filter((c) => c === "list_tables/sales").length, 2);

  svc.failing.add("list_tables/support");
  await assert.rejects(data.tableNames("support", true), /starting/);
  svc.failing.clear();
  assert.deepEqual(await data.tableNames("support"), ["docs"]);
});

test("table names older than their time to live are listed again", async () => {
  const svc = service();
  const data = plane(svc, { tableNamesTtlMs: 0 });
  await data.tableNames();
  await data.tableNames();
  assert.deepEqual(svc.calls, ["list_tables/sales", "list_tables/sales"]);
});

test("forget drops one table's shape or a whole database's, and that database's names, and no other's", async () => {
  const svc = service();
  const data = plane(svc);
  const reads = (database) => svc.calls.filter((c) => c === `schema/${database}`).length;
  await data.shape("sales", "docs");
  await data.shape("support", "docs");
  await data.tableNames("sales");
  await data.tableNames("support");

  data.forget("sales", "docs");
  await data.shape("sales", "docs");
  await data.shape("support", "docs");
  await data.tableNames("support");
  assert.equal(reads("sales"), 2);
  assert.equal(reads("support"), 1);
  assert.equal(svc.calls.filter((c) => c === "list_tables/support").length, 1);
  await data.tableNames("sales");
  assert.equal(svc.calls.filter((c) => c === "list_tables/sales").length, 2);

  // With no table named, every shape of the database; with no database, the connected one.
  data.forget();
  await data.shape("sales", "docs");
  await data.shape("support", "docs");
  assert.equal(reads("sales"), 3);
  assert.equal(reads("support"), 1);
});

test("a quick client waits out no cold start, and takes the budget given for it", async () => {
  const svc = service();
  svc.failing.add("list_tables/sales");
  const data = plane(svc, { clientOptions: { fetch: svc.fetch, coldStartSecs: 30 }, quickTimeoutMs: 5_000 });
  const t0 = performance.now();
  await assert.rejects(data.tableNames(), (err) => err instanceof PlatformError && err.status === 503);
  assert.ok(performance.now() - t0 < 2_000, "a database coming up is reported at once");
  assert.equal(svc.calls.length, 1);
});
