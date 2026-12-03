// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// How a tool's result writes the integers the engine's binding and the
// service's client hand back as bigints. Requires `npm run build` first
// (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { ok, toText } from "../dist/tools/context.js";

test("a bigint a double holds exactly is written as a number, a larger one as its digits", () => {
  const id = 33023604937666786634178324594870n;
  const row = {
    n: 98n,
    stored_ms: 1796280227691n,
    negative: -5n,
    edge: BigInt(Number.MAX_SAFE_INTEGER),
    past: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
    _id: id,
    f: 1.5,
    s: "12",
  };
  const parsed = JSON.parse(toText({ rows: [row] }));
  assert.deepEqual(parsed.rows[0], {
    n: 98,
    stored_ms: 1796280227691,
    negative: -5,
    edge: Number.MAX_SAFE_INTEGER,
    past: "9007199254740992",
    _id: "33023604937666786634178324594870",
    f: 1.5,
    s: "12",
  });
  assert.equal(ok(row).content[0].text, toText(row));
});
