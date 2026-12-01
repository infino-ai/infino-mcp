// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Which column of a table is its vector column, read off the schema the
// binding hands back: a fixed-size list of floats. A table can carry other
// lists (tags, a shape, a ragged list of weights), and none of them is one.
// Requires `npm run build` first (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { inferVectorColumn, vectorColumns } from "../dist/tools/columns.js";

// The Arrow the binding itself builds schemas with, so the types print here
// as they do on a table it opened.
const require = createRequire(import.meta.url);
const arrow = createRequire(require.resolve("@infino-ai/infino"))("apache-arrow");

const field = (name, type) => new arrow.Field(name, type, false);
const list = (item) => new arrow.List(new arrow.Field("item", item, true));
const fixed = (size, item) => new arrow.FixedSizeList(size, new arrow.Field("item", item, true));
const handle = (...fields) => ({ schema: () => new arrow.Schema(fields) });

test("the vector column is a fixed-size list of floats, never another list", () => {
  const table = handle(
    field("id", new arrow.Utf8()),
    // A list of strings ahead of the vector column.
    field("tags", list(new arrow.Utf8())),
    field("shape", fixed(4, new arrow.Int32())),
    field("weights", list(new arrow.Float32())),
    field("embedding", fixed(384, new arrow.Float32())),
    field("title_embedding", fixed(16, new arrow.Float32())),
  );
  assert.equal(inferVectorColumn(table), "embedding");
  assert.deepEqual(vectorColumns(table), ["embedding", "title_embedding"]);
});

test("a table with lists and no vector has no vector column", () => {
  const lists = handle(field("tags", list(new arrow.Utf8())), field("shape", fixed(4, new arrow.Int32())));
  assert.equal(inferVectorColumn(lists), undefined);
  assert.deepEqual(vectorColumns(lists), []);
  assert.equal(inferVectorColumn(handle(field("id", new arrow.Utf8()))), undefined);
});
