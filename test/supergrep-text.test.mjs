// The instructions and the sql and hybrid search text carry SuperGrep's MCP
// text over tables of rows, word for word, on a connection with no table
// fixed. End to end on the built server.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as sg from "../dist/tools/supergrep-text.js";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

async function serve() {
  const client = new Client({ name: "supergrep-text", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: { ...process.env, INFINO_MCP_URI: "memory://", INFINO_API_KEY: "" },
      stderr: "pipe",
    }),
  );
  after(() => client.close());
  const { tools } = await client.listTools();
  return { instructions: client.getInstructions(), tools: new Map(tools.map((t) => [t.name, t])) };
}

// SuperGrep's sentences, typed out here from its source, so a change to the
// ported text is caught even when the module changes with it.
const SUPERGREP = {
  SEARCH_RULE_SENTENCE:
    "Finding rows is a hybrid_search, whatever the question names - a figure, a topic, a kind of thing, a word it " +
    "says the rows mention: the rows rarely use the question's words, scanned and typed text misspells them, and the " +
    "keyword half of the search still ranks an exact hit first. The keyword functions - token_match, bm25_search, LIKE " +
    "on an indexed column - are for one thing only, counting or listing every exact occurrence of a literal, where a " +
    "ranked top k would be incomplete. A question with no text in it - how many rows, the largest values, a total - is " +
    "plain SQL with no search function. ",
  KEEP_CONDITIONS_SENTENCE:
    "Keep every condition the question names in the statement: a question about some of the rows (the village " +
    "articles, one project's files) is answered over those rows alone, never over the whole table. ",
  ONE_STATEMENT_SENTENCE:
    "Put as much of the question as you can into one statement: WITH, UNION ALL, joins, CASE, GROUP BY and window " +
    "functions such as ROW_NUMBER() OVER (PARTITION BY ...) compose in one, so a question in several parts - several " +
    "things each counted, the top rows of each group, a count beside the rows it counts - is one statement, never a " +
    "query per part. ",
  RELATED_TO_SENTENCE:
    "A question asking what is related to something is a join or a question of meaning: include hybrid_search or " +
    "vector_search in the statement or the search. ",
  LANGUAGE_KIND_SENTENCE:
    "A question about a kind of language - angry, frustrated, praising, confused - is a question of meaning however " +
    "many example words it names: rank with hybrid_search or vector_search, the examples as its terms, never a keyword " +
    "match alone. ",
  COUNTS_IN_THE_ANSWER:
    "A question that asks how many (a count, a total, which have the most) is answered with the aggregated values " +
    "themselves: a statement that returns each count beside the column naming its group, and an answer that states them.",
  TASK_CHECKLIST_SENTENCE:
    "Before you write the final answer to a task, list every explicit ask in it - each deliverable and its file name, " +
    "who it is addressed to, every section, table, rating or count it names, every question it poses - and check your " +
    "draft against that list; an ask the draft does not meet is fixed before you answer, never left out.",
  SEVERAL_TABLES_SENTENCE:
    " The question may be about any of the tables described: read every table's description before " +
    "choosing, and take the table whose columns hold what the question asks about by what their " +
    "descriptions and values say, never by a column named like the question's words; the notes under " +
    "the question say which table holds what. A column described as holding no value, or whose rows " +
    "come back empty, is not the one: go to the other table.",
  SWEEP_TO_A_TOOL:
    "Be efficient: prefer few, well-chosen tool calls, and hand a sweep across many files to a tool " +
    "built for it rather than searching by hand.",
  ROWS_REGEX_SENTENCE:
    "The dialect is Apache DataFusion, which has no regexp_extract: regexp_match(text, 'pattern')[1] is the first " +
    "capture group of the first match alone (NULL where nothing matches), so a pattern of alternatives yields one of " +
    "them per row and never counts several, regexp_like(text, 'pattern') tests and regexp_replace rewrites. ",
  ROWS_ID_SENTENCE:
    "A row id is too wide for a number: compare it as a string, _id = '32995980872922260363525666898294', or the " +
    "query fails on overflow. ",
  LIST_COLUMN_SENTENCE:
    " A column whose type is a list - list<...> in a column list, List(...) on a card - holds several " +
    "values in each row: test it with array_has(column, 'value') or unnest it, never compare it with = " +
    "or LIKE as if it were text.",
  // SuperGrep's `rowCitation`, for a table with a link column and for one
  // without.
  LINKED_ROW_CITATION:
    "Cite a row as a markdown link to its <link column>, with words naming the row as the text - " +
    "[<the row>](<link column>) - never by an id such as its <key column> or _id. A row that came without its " +
    "<link column> is named by its own values, never given a link it did not carry.",
  UNLINKED_ROW_CITATION:
    "Cite no row by an id: its <key column> or _id looks a row up and never goes in the answer as a reference - " +
    "answer with the rows' own values.",
  // SuperGrep's sql is infino_sql here.
  ARITHMETIC_SENTENCE:
    "Compute every figure your answer reports with a statement, never by hand: infino_sql sums and differences are " +
    "exact over CAST(x AS DECIMAL(38,6)) values (a bare literal with a fraction is read as a float), and ratios, " +
    "products and powers go through CAST(x AS DOUBLE), where a DECIMAL division can overflow; so growth rates, " +
    "averages and every other figure over the values you read are one SELECT over them, and a series - a running " +
    "total, a moving or exponential average - is one statement with a window or WITH RECURSIVE (name its columns in " +
    "the first SELECT).",
  // The hybrid lead on a local catalog (no infino_find), composed from
  // SuperGrep's sentences with this server's names. Not a module export.
  SEARCH_LEAD_TEXT:
    "Ranked search over the rows of <table>, fusing exact keyword matching over <text column> with semantic " +
    "similarity over <vector column>, so it works whether or not you know the words. Use it for which rows are " +
    "about X, rows like this one, the best matches for a description. Answer from the hits. Cite a row as a " +
    "markdown link to its <link column>, with words naming the row as the text - [<the row>](<link column>) - " +
    "never by an id such as its <key column> or _id. A row that came without its <link column> is named by " +
    "its own values, never given a link it did not carry. On a table with no link column: Cite no row by an " +
    "id: its <key column> or _id looks a row up and never goes in the answer as a reference - answer with the " +
    "rows' own values. The whole of a row is one infino_sql away " +
    "(SELECT * FROM <table> WHERE <key column> = '...'). When one search is not enough, refine the query and " +
    "search again. For every row holding an exact phrase use infino_token_match; for counts, rankings and " +
    "filters use infino_sql.",
};

// The lead is a composed text, not an export; the rest are checked against
// the module's exports.
const { SEARCH_LEAD_TEXT, ...PORTED } = SUPERGREP;

test("the ported sentences are SuperGrep's, word for word", () => {
  for (const [name, sentence] of Object.entries(PORTED)) assert.equal(sg[name], sentence, name);
  assert.match(sg.READING_HABITS, /^Reading figures from documents: build one series first/);
  assert.match(
    sg.CALL_BY_LISTED_NAME,
    /mcp__infino__infino_hybrid_search, mcp__infino__infino_sql, mcp__infino__infino_find/,
  );
});

test("the instructions route by SuperGrep's text, with no table fixed", async () => {
  const { instructions } = await serve();
  for (const sentence of [
    sg.SEARCH_RULE_SENTENCE.trimEnd(),
    sg.SEVERAL_TABLES_SENTENCE.trimStart(),
    sg.SWEEP_TO_A_TOOL,
    sg.ROW_CITATION,
    sg.COUNTS_IN_THE_ANSWER,
    sg.READING_HABITS,
    sg.ARITHMETIC_SENTENCE,
    sg.TASK_CHECKLIST_SENTENCE,
    sg.CALL_BY_LISTED_NAME,
  ]) {
    assert.ok(instructions.includes(sentence), sentence.slice(0, 60));
  }
  assert.ok(instructions.includes("Which tool for which question:\n"));
  assert.ok(
    instructions.includes(
      "- infino_hybrid_search - which rows are about X: exact terms and meaning in one ranked pass over <text column>.\n",
    ),
  );
  assert.doesNotMatch(instructions, /structural, not relevance/);
  // infino_find and infino_read are a Cloud account's; a local catalog is not told of them.
  assert.doesNotMatch(instructions, /- infino_find -|- infino_read -/);
});

test("the sql text carries SuperGrep's rules for ranking through a search relation", async () => {
  const { tools } = await serve();
  const sql = tools.get("infino_sql").description;
  for (const sentence of [
    sg.KEEP_CONDITIONS_SENTENCE,
    sg.ONE_STATEMENT_SENTENCE,
    sg.RELATED_TO_SENTENCE,
    sg.LANGUAGE_KIND_SENTENCE,
    sg.SEARCH_RULE_SENTENCE,
    sg.ROWS_REGEX_SENTENCE,
    sg.ROWS_ID_SENTENCE,
    sg.ARITHMETIC_SENTENCE,
    sg.LIST_COLUMN_SENTENCE.trimStart(),
  ]) {
    assert.ok(sql.includes(sentence), sentence.slice(0, 60));
  }
  assert.ok(sql.includes("Rank through a search relation rather than scanning the whole table"));
  assert.ok(
    sql.includes("Rank with hybrid_search('<table>','<text column>','terms','<vector column>', {{q}}, k)"),
  );
  // A local catalog has no infino_join_keys, no infino_read and no service embedding.
  assert.doesNotMatch(sql, /infino_join_keys|infino_read|graph_walk|embedded on the platform/);
  assert.doesNotMatch(sql, /Use for structural or analytical questions/);
});

test("the hybrid search text is SuperGrep's search text", async () => {
  const { tools } = await serve();
  const hybrid = tools.get("infino_hybrid_search").description;
  assert.ok(hybrid.startsWith(SEARCH_LEAD_TEXT));
  assert.ok(
    hybrid.includes(
      "Use it for which rows are about X, rows like this one, the best matches for a description.",
    ),
  );
});
