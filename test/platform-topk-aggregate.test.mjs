// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The ranked-aggregate check: which search calls a statement makes and with
// what k, which statements are refused (a GROUP BY over a ranked search's
// small top k) and which run.
// Requires `npm run build` first (the pretest script handles that).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RANKED_AGGREGATE_MIN_K,
  rankedSearchCalls,
  topKAggregateRefusal,
} from "../dist/platform/topk-aggregate.js";

const HYBRID_50 =
  "SELECT path, COUNT(*) AS chunks FROM hybrid_search('chunks', 'content', 'fts index', 'embedding', {{q}}, 50) " +
  "GROUP BY path ORDER BY chunks DESC";

test("each ranked search's k is read from its last argument, through quotes, nesting and placeholders", () => {
  assert.deepEqual(rankedSearchCalls(HYBRID_50), [{ fn: "hybrid_search", k: 50 }]);
  assert.deepEqual(rankedSearchCalls("SELECT * FROM bm25_search('t', 'c', 'a, b) (c', 300)"), [
    { fn: "bm25_search", k: 300 },
  ]);
  assert.deepEqual(
    rankedSearchCalls(
      "SELECT * FROM vector_search('t', 'embedding', {{q}}, 20) v " +
        "JOIN bm25_search('t','c','x', 40) b ON v._id = b._id",
    ),
    [
      { fn: "vector_search", k: 20 },
      { fn: "bm25_search", k: 40 },
    ],
  );
  // A query vector written inline, as the server substitutes it, is one argument.
  assert.deepEqual(rankedSearchCalls("SELECT * FROM vector_search('t', 'embedding', '0.1,0.2,0.3', 20)"), [
    { fn: "vector_search", k: 20 },
  ]);
  // A k that is not a literal is unknown, and token_match has no k.
  assert.deepEqual(rankedSearchCalls("SELECT * FROM bm25_search('t', 'c', 'x', :k)"), [
    { fn: "bm25_search", k: null },
  ]);
  assert.deepEqual(rankedSearchCalls("SELECT count(*) FROM token_match('t', 'c', 'x', 'and')"), []);
});

test("a GROUP BY over a ranked search with k under the floor is refused, with the two shapes that rank the table", () => {
  const text = topKAggregateRefusal("sql", HYBRID_50);
  assert.match(text, /^sql refused: a GROUP BY over hybrid_search\(\.\.\., 50\)/);
  assert.match(text, /token_match\(/);
  assert.ok(text.includes(`k of at least ${RANKED_AGGREGATE_MIN_K}`));
});

test("a GROUP BY at the floor, one with an unknown k, a search without GROUP BY, and a scan all run", () => {
  for (const sql of [
    HYBRID_50.replace(", 50)", `, ${RANKED_AGGREGATE_MIN_K})`),
    "SELECT path, count(*) FROM bm25_search('t','c','x', :k) GROUP BY path",
    "SELECT path, content FROM hybrid_search('chunks','content','x','embedding', {{q}}, 20)",
    "SELECT path, count(*) FROM token_match('chunks','content','fts','and') GROUP BY path ORDER BY 2 DESC",
    "SELECT lang, count(*) FROM chunks GROUP BY lang",
  ]) {
    assert.equal(topKAggregateRefusal("sql", sql), null, sql);
  }
});
