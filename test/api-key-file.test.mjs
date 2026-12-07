// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// INFINO_API_KEY_FILE: the key read from a file, and read again when a call
// is refused as unauthenticated, so a host that rotates the key and writes
// the new one there keeps the server working with no restart. Against
// stand-in fetches and connections; no network is touched. Requires
// `npm run build` first (the pretest script handles that).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Table } from "@infino-ai/infino";
import { ApiKey, followingKey, readKeyFile } from "../dist/api-key.js";
import { listDatabases } from "../dist/platform/account.js";
import { PlatformDb, PlatformError } from "../dist/platform/client.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const OLD_KEY = "inf_0000000000000001_old";
const NEW_KEY = "inf_0000000000000002_new";
const UNAUTHORIZED = 401;

/** A key file holding `text`, in a directory of its own. */
function keyFile(text) {
  const path = join(mkdtempSync(join(tmpdir(), "infino-key-")), "key");
  writeFileSync(path, text);
  return path;
}

/** A fetch that takes only `valid()` as the key, answering `body` to it and
 * 401 to any other; it records the bearer of each request. */
function keyCheckingFetch(valid, body) {
  const bearers = [];
  const fetch = async (_url, init) => {
    const bearer = init.headers.authorization.replace(/^Bearer /, "");
    bearers.push(bearer);
    return bearer === valid()
      ? new Response(JSON.stringify(body), { status: 200 })
      : new Response(JSON.stringify({ error: "invalid api key" }), { status: UNAUTHORIZED });
  };
  return { bearers, fetch };
}

// --- the file ------------------------------------------------------------------

test("a key file holds the key alone, or a JSON object's api_key", () => {
  assert.equal(readKeyFile(keyFile(`${OLD_KEY}\n`)), OLD_KEY);
  assert.equal(readKeyFile(keyFile(JSON.stringify({ url: "https://x", api_key: OLD_KEY }))), OLD_KEY);
});

test("a key file with no key, or more than a key, is refused", () => {
  assert.throws(() => readKeyFile(keyFile("\n")), /is empty/);
  assert.throws(() => readKeyFile(keyFile(JSON.stringify({ url: "https://x" }))), /no "api_key"/);
  assert.throws(() => readKeyFile(keyFile("{not json")), /starts like JSON but is not/);
  assert.throws(() => readKeyFile(keyFile(`INFINO_API_KEY ${OLD_KEY}`)), /more than a key/);
});

test("reload takes a new key from the file, and keeps the key when the file has none", () => {
  const path = keyFile(OLD_KEY);
  const key = ApiKey.fromFile(path);
  assert.equal(key.reload(), false);
  writeFileSync(path, NEW_KEY);
  assert.equal(key.reload(), true);
  assert.equal(key.value, NEW_KEY);
  assert.equal(key.generation, 1);
  // A host part way through rewriting it: the key in hand stays.
  writeFileSync(path, "");
  assert.equal(key.reload(), false);
  assert.equal(key.value, NEW_KEY);
});

test("a key from the environment never changes", () => {
  const key = new ApiKey(OLD_KEY);
  assert.equal(key.reload(), false);
  assert.equal(key.file, undefined);
});

// --- the REST clients ------------------------------------------------------------

test("a database call refused after a rotation is made again with the key now in the file", async () => {
  const path = keyFile(OLD_KEY);
  const key = ApiKey.fromFile(path);
  const { bearers, fetch } = keyCheckingFetch(() => NEW_KEY, ["docs"]);
  const db = new PlatformDb({ baseUrl: "https://api.example.test", database: "d", apiKey: key }, { fetch });
  writeFileSync(path, NEW_KEY); // the host rotated the key and wrote the new one
  assert.deepEqual(await db.listTables(), ["docs"]);
  assert.deepEqual(bearers, [OLD_KEY, NEW_KEY]);
  // The next call sends the new key first.
  await db.listTables();
  assert.equal(bearers.at(-1), NEW_KEY);
});

test("a database call refused with the key file unchanged is refused once, not retried", async () => {
  const key = ApiKey.fromFile(keyFile(OLD_KEY));
  const { bearers, fetch } = keyCheckingFetch(() => NEW_KEY, []);
  const db = new PlatformDb({ baseUrl: "https://api.example.test", database: "d", apiKey: key }, { fetch });
  await assert.rejects(db.listTables(), (err) => err instanceof PlatformError && err.status === UNAUTHORIZED);
  assert.deepEqual(bearers, [OLD_KEY]);
});

test("a copy of a target follows a key another client read meanwhile", async () => {
  // DataPlane and AgentApi copy their targets ({ ...target, database }): the
  // key object is shared, so a re-read by one is seen by every copy.
  const path = keyFile(OLD_KEY);
  const key = ApiKey.fromFile(path);
  const { bearers, fetch } = keyCheckingFetch(() => NEW_KEY, []);
  const target = { baseUrl: "https://api.example.test", apiKey: key };
  const first = new PlatformDb({ ...target, database: "a" }, { fetch });
  const second = new PlatformDb({ ...target, database: "b" }, { fetch });
  writeFileSync(path, NEW_KEY);
  await first.listTables(); // refused, re-read, made again
  await second.listTables(); // sends the new key at once
  assert.deepEqual(bearers, [OLD_KEY, NEW_KEY, NEW_KEY]);
});

test("an account call refused after a rotation is made again with the new key", async () => {
  const path = keyFile(OLD_KEY);
  const key = ApiKey.fromFile(path);
  const { bearers, fetch } = keyCheckingFetch(() => NEW_KEY, { databases: [{ name: "logs" }] });
  writeFileSync(path, NEW_KEY);
  assert.deepEqual(await listDatabases({ baseUrl: "https://api.example.test", apiKey: key }, { fetch }), [
    { name: "logs", state: "" },
  ]);
  assert.deepEqual(bearers, [OLD_KEY, NEW_KEY]);
});

test("a fixed key is sent as before, and a refusal is not retried", async () => {
  const { bearers, fetch } = keyCheckingFetch(() => NEW_KEY, []);
  const db = new PlatformDb(
    { baseUrl: "https://api.example.test", database: "d", apiKey: OLD_KEY },
    { fetch },
  );
  await assert.rejects(db.listTables(), (err) => err.status === UNAUTHORIZED);
  assert.deepEqual(bearers, [OLD_KEY]);
});

// --- the binding's connection -------------------------------------------------------

/** The binding's 401, as its hosted transport reports it. */
function refused() {
  return Object.assign(new Error("unauthorized (check the API key)"), { status: UNAUTHORIZED });
}

/** A stand-in for connect(): a connection, and its tables, that work while
 * the key they were opened with is `valid()`. `opened` lists the keys. */
function fakeConnect(valid) {
  const opened = [];
  const connectWith = (apiKey) => {
    opened.push(apiKey);
    const check = () => {
      if (apiKey !== valid()) throw refused();
    };
    const table = (name) =>
      Object.assign(Object.create(Table.prototype), {
        count: () => (check(), 7),
        name,
        key: apiKey,
      });
    return {
      listTables: () => (check(), ["docs"]),
      openTable: (name) => (check(), table(name)),
      ask: async () => (check(), { answer: "yes" }),
    };
  };
  return { opened, connectWith };
}

test("a connection refused after a rotation is opened again with the new key, and the call made again", () => {
  const path = keyFile(OLD_KEY);
  const key = ApiKey.fromFile(path);
  let valid = OLD_KEY;
  const { opened, connectWith } = fakeConnect(() => valid);
  const db = followingKey(connectWith(key.value), () => connectWith(key.value), key);
  assert.deepEqual(db.listTables(), ["docs"]);
  writeFileSync(path, NEW_KEY);
  valid = NEW_KEY; // the old key is revoked
  assert.deepEqual(db.listTables(), ["docs"]);
  assert.deepEqual(opened, [OLD_KEY, NEW_KEY]);
});

test("a table opened before a rotation is opened again on the new connection", () => {
  const path = keyFile(OLD_KEY);
  const key = ApiKey.fromFile(path);
  let valid = OLD_KEY;
  const { opened, connectWith } = fakeConnect(() => valid);
  const db = followingKey(connectWith(key.value), () => connectWith(key.value), key);
  const docs = db.openTable("docs");
  assert.ok(docs instanceof Table);
  writeFileSync(path, NEW_KEY);
  valid = NEW_KEY;
  assert.equal(docs.count(), 7);
  assert.equal(docs.key, NEW_KEY);
  assert.deepEqual(opened, [OLD_KEY, NEW_KEY]);
});

test("a call that answers with a promise is followed through it", async () => {
  const path = keyFile(OLD_KEY);
  const key = ApiKey.fromFile(path);
  let valid = OLD_KEY;
  const { connectWith } = fakeConnect(() => valid);
  const db = followingKey(connectWith(key.value), () => connectWith(key.value), key);
  writeFileSync(path, NEW_KEY);
  valid = NEW_KEY;
  assert.deepEqual(await db.ask(), { answer: "yes" });
});

test("a connection refused with the key file unchanged keeps the refusal", () => {
  const key = ApiKey.fromFile(keyFile(OLD_KEY));
  const { opened, connectWith } = fakeConnect(() => NEW_KEY);
  const db = followingKey(connectWith(key.value), () => connectWith(key.value), key);
  assert.throws(() => db.listTables(), /unauthorized/);
  assert.deepEqual(opened, [OLD_KEY]);
});

test("after a REST client read a new key, the connection moves to it before its next call", () => {
  const path = keyFile(OLD_KEY);
  const key = ApiKey.fromFile(path);
  const { opened, connectWith } = fakeConnect(() => NEW_KEY);
  const db = followingKey(connectWith(key.value), () => connectWith(key.value), key);
  writeFileSync(path, NEW_KEY);
  key.reload(); // as a REST client does on its own 401
  assert.deepEqual(db.listTables(), ["docs"]);
  assert.deepEqual(opened, [OLD_KEY, NEW_KEY]);
});

// --- the server ---------------------------------------------------------------------

/** Start the server on a hosted address with `env`; resolve with its stderr
 * once it is ready or has exited. The connection is opened lazily, so it
 * starts without reaching the address. */
function start(env) {
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      INFINO_API_KEY: "",
      INFINO_API_KEY_FILE: "",
      INFINO_MCP_URI: "https://192.0.2.1/db",
      ...env,
    },
    stdio: ["pipe", "ignore", "pipe"],
  });
  let stderr = "";
  return new Promise((resolve) => {
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (/ready on stdio/.test(stderr)) child.kill();
    });
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

test("the server does not start on a key file it cannot read", async () => {
  const { code, stderr } = await start({ INFINO_API_KEY_FILE: join(tmpdir(), "no-such-infino-key") });
  assert.equal(code, 1);
  assert.match(stderr, /INFINO_API_KEY_FILE: .*The server did not start/);
});

test("the server starts on a key file, and says so when INFINO_API_KEY is set too", async () => {
  const { stderr } = await start({ INFINO_API_KEY_FILE: keyFile(OLD_KEY), INFINO_API_KEY: NEW_KEY });
  assert.match(stderr, /ready on stdio/);
  assert.match(stderr, /both set: the key file is used/);
  assert.doesNotMatch(stderr, /neither INFINO_API_KEY/);
  assert.doesNotMatch(stderr, new RegExp(OLD_KEY));
});
