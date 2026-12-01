// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The fixed table (INFINO_MCP_TABLE): the one table a host points the server
// at for its user. Its shape and card are read once at startup, within a
// budget, and the descriptions of the tools that query it are written from
// them, so a model knows the table's columns and what they hold before its
// first call. A table that could not be described in time leaves every
// description as it is without the setting.

import type { RowRecord } from "../platform/client.js";
import type { DataPlane } from "../platform/data.js";
import { jsonify } from "../platform/json.js";
import {
  ENGINE_ID_COLUMN,
  MAP_FAMILIES,
  SNIPPET_CHARS,
  WHOLE_COLUMNS,
  chunkingNote,
  fetchCard,
  isMapEntry,
  type TableShape,
} from "../platform/table-shape.js";
import type { FixedTable } from "./context.js";

/** How long startup waits for the fixed table's shape and card. An MCP
 * client waits for `initialize` and commonly gives a server 30 s to start
 * before it runs the session without its tools; the process's own start, the
 * connect and the question about the account's features come out of the
 * same window. A database that is up answers the reads here in well under a
 * second, so five leave room for a slow link; one that is still starting
 * takes longer than a handshake should wait, and the read is then left to
 * finish on its own, kept for the tools, while the server starts with the
 * general descriptions. */
export const TABLE_STARTUP_BUDGET_MS = 5_000;

/** The card tier folded into the infino_sql description: the one with
 * column descriptions where the table has it, else the measured one
 * (`fetchCard` falls back). */
export const FOLDED_CARD_TIER = "enriched";

/** Columns the infino_sql description names before counting the rest: a
 * table of thousands of columns, each named, is a description no client
 * takes. */
export const COLUMNS_LISTED = 100;

/** Text or scalar columns a description names before counting the rest. */
export const NAMES_LISTED = 24;

/** The fixed table as read at startup, or undefined, with one line on
 * stderr saying why, when the read failed or ran past `budgetMs`. The shape
 * is read through `data`, so the tools find it there; so is the answer on
 * who embeds a query for the vector column. `why` puts a failure in words. */
export async function describeFixedTable(
  data: DataPlane,
  table: string,
  why: (err: unknown) => string,
  budgetMs: number = TABLE_STARTUP_BUDGET_MS,
): Promise<FixedTable | undefined> {
  const general = `the tool descriptions stay the general ones, and the tools still read ${table} by default`;
  let late = false;
  const reading = (async (): Promise<FixedTable> => {
    let noCard = "";
    const [shape, card] = await Promise.all([
      data.shape(undefined, table),
      fetchCard(data.quick(), table, FOLDED_CARD_TIER, undefined, {
        whole: WHOLE_COLUMNS,
        families: MAP_FAMILIES,
      }).then(
        (record) => (record.card ?? record) as RowRecord,
        (err) => {
          noCard = why(err);
          return undefined;
        },
      ),
    ]);
    const serviceEmbeds =
      shape.vectorColumn !== null && (await data.serviceEmbeds(undefined, table, shape.vectorColumn));
    if (noCard && !late) {
      console.error(`INFINO_MCP_TABLE: no card of ${table} in the infino_sql description: ${noCard}`);
    }
    return { shape, ...(card ? { card } : {}), serviceEmbeds };
  })();
  let timer: NodeJS.Timeout | undefined;
  const cut = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, budgetMs, null);
  });
  try {
    const read = await Promise.race([reading, cut]);
    if (read) return read;
    late = true;
    reading.catch(() => {});
    console.error(
      `INFINO_MCP_TABLE: ${table} was not described within ${budgetMs / 1000} s of startup; ${general}.`,
    );
  } catch (err) {
    console.error(`INFINO_MCP_TABLE: ${table} could not be described (${why(err)}); ${general}.`);
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}

// --- the sentences ---------------------------------------------------------------
//
// What a model writing statements over a table of rows is told, whatever the
// table: each sentence answers a mistake models make without it.

const KEEP_CONDITIONS_SENTENCE =
  "Keep every condition the question names in the statement: a question about some of the rows is answered " +
  "over those rows alone, never over the whole table. ";

const ONE_STATEMENT_SENTENCE =
  "Put as much of the question as you can into one statement: WITH, UNION ALL, joins, CASE, GROUP BY and window " +
  "functions such as ROW_NUMBER() OVER (PARTITION BY ...) compose in one, so a question in several parts - several " +
  "things each counted, the top rows of each group, a count beside the rows it counts - is one statement, never a " +
  "query per part. ";

const RELATED_TO_SENTENCE =
  "A question asking what is related to something is a join or a question of meaning: include hybrid_search or " +
  "vector_search in the statement or the search. ";

const LANGUAGE_KIND_SENTENCE =
  "A question about a kind of language - angry, frustrated, praising, confused - is a question of meaning however " +
  "many example words it names: rank with hybrid_search or vector_search, the examples as its terms, never a keyword " +
  "match alone. ";

const SEARCH_RULE_SENTENCE =
  "Finding rows is a hybrid_search, whatever the question names - a figure, a topic, a kind of thing, a word it " +
  "says the rows mention: the rows rarely use the question's words, scanned and typed text misspells them, and the " +
  "keyword half of the search still ranks an exact hit first. The keyword functions - token_match, bm25_search, LIKE " +
  "on an indexed column - are for one thing only, counting or listing every exact occurrence of a literal, where a " +
  "ranked top k would be incomplete. A question with no text in it - how many rows, the largest values, a total - is " +
  "plain SQL with no search function. ";

const REGEX_SENTENCE =
  "The dialect is Apache DataFusion, which has no regexp_extract: regexp_match(text, 'pattern')[1] is the first " +
  "capture group of the first match alone (NULL where nothing matches), so a pattern of alternatives yields one of " +
  "them per row and never counts several, regexp_like(text, 'pattern') tests and regexp_replace rewrites. ";

const ROW_ID_SENTENCE =
  "A row id is too wide for a number: compare it as a string, _id = '32995980872922260363525666898294', or the " +
  "query fails on overflow. ";

const ARITHMETIC_SENTENCE =
  "Compute every figure your answer reports with a statement, never by hand: sums and differences are exact over " +
  "CAST(x AS DECIMAL(38,6)) values (a bare literal with a fraction is read as a float), and ratios, products and " +
  "powers go through CAST(x AS DOUBLE), where a DECIMAL division can overflow; a series - a running total, a moving " +
  "average - is one statement with a window or WITH RECURSIVE (name its columns in the first SELECT). ";

/** What introduces the card in the infino_sql description: of a wide table,
 * laid out within a budget, with what its map entries stand for; of any
 * other, the short form, since the sentences about a map describe nothing
 * such a card shows. */
const CARD_PREAMBLE =
  " The table's own measured shape, computed from it - use it to choose columns and write the statement " +
  "without discovering the shape first. The card lists the table's columns whole only as far as its budget " +
  "reaches: a `<head>_*` entry stands for a family of columns named by that prefix, `(other columns)` for the " +
  "rest, and `(empty columns)` for the columns with no value in any row; infino_describe_columns lists what an " +
  "entry stands for, whole:\n";
const NARROW_CARD_PREAMBLE =
  " The table's own measured shape, computed from it - use it to choose columns and write the statement " +
  "without discovering the shape first:\n";

// --- the table in words ----------------------------------------------------------

/** `names`, the first `NAMES_LISTED` of them and how many more. */
function listed(names: readonly string[]): string {
  if (names.length === 0) return "none";
  const more = names.length - NAMES_LISTED;
  const shown = names.slice(0, NAMES_LISTED).join(", ");
  return more > 0 ? `${shown} and ${more} more (infino_describe_columns with pattern "*" lists them)` : shown;
}

/** The table's columns as `name type` pairs, the first `COLUMNS_LISTED`. */
function columnList(shape: TableShape): string {
  const shown = shape.columns
    .slice(0, COLUMNS_LISTED)
    .map((c) => `${c.name} ${c.type}`)
    .join(", ");
  const more = shape.columns.length - COLUMNS_LISTED;
  return more > 0 ? `${shown}, and ${more} more columns infino_describe_columns lists` : shown;
}

/** A scalar column to write the examples with: not the key, unless the
 * table has nothing else. */
const exampleScalar = (shape: TableShape): string =>
  shape.scalarColumns.find((name) => name !== shape.keyColumn) ?? shape.keyColumn;

/** Where a whole document is read, for a table that holds documents; empty
 * for a table of records. */
function readDocumentsSentence(shape: TableShape): string {
  if (!shape.document) return "";
  const { pathColumn: path, orderColumn: order } = shape.document;
  return (
    `A whole document - every row sharing a ${path}${order ? `, in ${order} order` : ""} - is one read away, ` +
    "several documents in one call: once a search, a find or a statement has named the documents, read them with " +
    `infino_read, never page one through infino_sql${order ? ` by ${order}` : ""}. `
  );
}

/** How an answer names a row. A row is cited by its link where the table
 * has one; an id looks a row up and names nothing a reader can open. */
function rowCitation(shape: TableShape): string {
  const { keyColumn: key, linkColumn: link, titleColumn: title } = shape;
  const ids = key === ENGINE_ID_COLUMN ? `its ${ENGINE_ID_COLUMN}` : `its ${key} or ${ENGINE_ID_COLUMN}`;
  if (!link) {
    return `Cite no row by an id: ${ids} looks a row up and never goes in the answer as a reference - answer with the rows' own values.`;
  }
  const text = title
    ? `its ${title} as the text - [<${title}>](<${link}>) -`
    : `words naming the row as the text - [<the row>](<${link}>) -`;
  return (
    `Cite a row as a markdown link to its ${link}, with ${text} never by an id such as ${ids}. A row that came ` +
    `without its ${link} is named by ${title ? `its ${title}` : "its own values"}, never given a link it did not carry.`
  );
}

/** Who embeds a query for the table's vector column, in a clause. */
const embedder = (fixed: FixedTable): string =>
  fixed.serviceEmbeds
    ? "Infino Cloud embeds a query for it, with the model that filled it"
    : "this server's embedder embeds a query for it";

// --- the descriptions ------------------------------------------------------------

/** What opens the infino_sql description for the fixed table, in place of
 * the general opening: the table's columns with their types, which are
 * full-text indexed (said to be inferred where no card named them), the
 * vector column and who embeds it, and the search functions written with
 * the table's own names. What the tool says about its arguments follows it.
 * `held` is the `table` scope, where no other table is named. */
export function fixedSqlLead(fixed: FixedTable, held = false): string {
  const { shape } = fixed;
  const { table, keyColumn: key, primaryText: text, vectorColumn: vec, vectorSource } = shape;
  const scalar = exampleScalar(shape);
  const texts = listed(shape.textColumns);
  const ranked = vec
    ? `hybrid_search('${table}','${text}','terms','${vec}', {{q}}, 300)`
    : `bm25_search('${table}','${text}','terms', 300)`;
  const searchGuide = text
    ? "The search functions are table-valued: a ranked search is a relation, so WHERE, GROUP BY, ORDER BY and " +
      "joins compose with it in one pass, and one query replaces the several round trips of searching, then " +
      "filtering, then counting. Rank through a search relation rather than scanning the whole table - with " +
      `ILIKE, LIKE, regexp_like, or a bare filter on ${scalar}: a scan has no relevance ranking, reads every ` +
      "row, and answers 'contains this substring' when the question asked which rows are about something. " +
      (vec
        ? `Rank with hybrid_search('${table}','${text}','terms','${vec}', {{q}}, k) and embed:{"q":"what you ` +
          "are looking for\"} - 'terms' and the embed text are yours to fill in, not literals to copy - unless " +
          "you have a reason not to: it fuses exact terms with meaning, so it reaches the rows whether or not " +
          "the question's words are the rows' words, and they rarely are. That covers a concept, a subject, " +
          "'rows about X' - the shape of almost every ranking question. " +
          RELATED_TO_SENTENCE +
          LANGUAGE_KIND_SENTENCE +
          SEARCH_RULE_SENTENCE
        : "") +
      `bm25_search('${table}','${text}','terms', k) is keyword only: use it only when the user gives an exact ` +
      `phrase and asks how often it occurs in ${text}. ` +
      (vec ? `vector_search('${table}','${vec}', {{q}}, k) is meaning alone. ` : "") +
      `token_match('${table}','${text}','terms','and') is for counting exact words, never for finding rows: ` +
      "every row holding every term, unranked, with no k, so a COUNT over it is the table's count. Several " +
      "terms counted at once are one token_match per term, side by side in a UNION ALL - SELECT 'a' AS term, " +
      `COUNT(*) AS n FROM token_match('${table}','${text}','a','and') UNION ALL SELECT 'b', COUNT(*) FROM ` +
      `token_match('${table}','${text}','b','and') - so a row holding two of them counts for both. ` +
      `Never find rows by filtering ${texts} with LIKE '%word%' or regexp_like: it matches letters, not ` +
      "meaning, and ranks nothing. " +
      (vec
        ? "Each {{name}} placeholder is filled from the embed map, its text embedded " +
          (fixed.serviceEmbeds ? "by Infino Cloud with the table's own model" : "by this server's embedder") +
          ", so it costs you nothing but the text. "
        : "") +
      "Every search function returns _id, the table's scalar columns and score, so select and filter them " +
      `directly: SELECT ${key}, ${scalar}, score FROM ${ranked} WHERE ${scalar} = '...' ORDER BY score DESC ` +
      "LIMIT 20. The whole question as one statement, each clause one job - filter, " +
      `${vec ? "keyword and meaning search (the terms, then the embed text)" : "keyword search"}, group, count - ` +
      `with your own words in place of the example's: SELECT ${scalar}, COUNT(*) AS ranked_rows FROM ${ranked} ` +
      `AS ${table} WHERE ${table}.<another scalar column> = '...' GROUP BY ${scalar} ORDER BY ranked_rows DESC ` +
      "LIMIT 15" +
      // In the `table` scope there is no other table to join.
      (held
        ? ". "
        : "; another table of the database joins into the same statement (JOIN <other> ON <the predicate " +
          "infino_join_keys returned>) - one call, not a search, then a filter, then a count. ") +
      "When you COUNT over a search: the relation holds the top k rows, so the count is the rows that " +
      "ranked within the top k - report it as 'rows ranked in the top 300 for <topic>', never the table's " +
      "count. That limits counting only; finding the rows that hold a figure or are about a topic is still the " +
      "ranked search. A question with no topic in it - how many rows, the largest values, a count over the " +
      `whole table - comes from ${table} with no search function: SELECT ${scalar}, COUNT(*) AS rows FROM ` +
      `${table} GROUP BY ${scalar} ORDER BY rows DESC LIMIT 15. `
    : (vec
        ? `No column here is full-text indexed, so of the search functions only vector_search('${table}',` +
          `'${vec}', {{q}}, k) applies, ranking rows by meaning alone (${embedder(fixed)}); the rest is plain ` +
          "SQL over the columns above - "
        : "No column here is full-text indexed, so the search functions do not apply to this table: answer " +
          "from plain SQL over the columns above - ") +
      `SELECT ${scalar}, COUNT(*) AS rows FROM ${table} GROUP BY ${scalar} ORDER BY rows DESC LIMIT 15. `;
  const lists = shape.listColumns;
  const { linkColumn: link, titleColumn: title } = shape;
  const textGuide = text
    ? `${texts} ${shape.textColumns.length > 1 ? "hold" : "holds"} long text: select substr(${text}, 1, 300) rather than the column unless you mean to quote ` +
      "it, and select " +
      (link
        ? `${link}${title ? ` and ${title}` : ""} beside it so a row can be cited as its link. `
        : `${key} beside it so the row can be looked up. `)
    : "";
  return (
    `SQL over ${table}(${columnList(shape)}), the table this server is set to - for counts, rankings, filters ` +
    `and GROUP BY across the whole table. Full-text indexed: ${texts}` +
    (shape.textColumnsInferred && shape.textColumns.length > 0
      ? " (inferred from the schema - the table has no card naming its indexes yet, so its long-text columns " +
        "are taken as the indexed ones)"
      : "") +
    ". " +
    chunkingNote(shape.chunking) +
    KEEP_CONDITIONS_SENTENCE +
    ONE_STATEMENT_SENTENCE +
    (vec
      ? `Vector column: ${vec}${fixed.serviceEmbeds ? `, Infino Cloud's embedding of ${vectorSource.join(", ") || text}` : ""}; ${embedder(fixed)}. `
      : text
        ? "No vector column: rank by terms alone. "
        : "No vector column. ") +
    searchGuide +
    REGEX_SENTENCE +
    ROW_ID_SENTENCE +
    ARITHMETIC_SENTENCE +
    (lists.length > 0
      ? `A list column (${listed(lists)}) holds several values per row: filter it with ` +
        `array_has(${lists[0]}, '...') or unnest it, not with equality. `
      : "") +
    readDocumentsSentence(shape) +
    textGuide
  );
}

/** The card as it closes the infino_sql description, or nothing without one. */
export function foldedCard({ card }: FixedTable): string {
  if (!card) return "";
  const schema = card.schema;
  const maps =
    Array.isArray(schema) &&
    schema.some((c) => typeof (c as RowRecord)?.name === "string" && isMapEntry(c as { name: string }));
  return (maps ? CARD_PREAMBLE : NARROW_CARD_PREAMBLE) + jsonify(card);
}

/** The infino_find description for the fixed table, or null where the table
 * has no full-text column and the general description stands, with
 * `fixedTableLacks` after it. */
export function fixedFindDescription({ shape }: FixedTable): string | null {
  const { table, keyColumn: key, primaryText: text } = shape;
  if (text === "") return null;
  return (
    `Every row of ${table} whose ${text} holds every word of an exact string, like grep over a table: complete ` +
    "and unranked, with the table-wide total. Matching is by the index's words - case-insensitive, whole words, " +
    "punctuation ignored - so a match holds the words, not necessarily the phrase in that order; the literal is " +
    "not checked character by character. Use it where you would grep: a name, a product, an error code, a " +
    `phrase that must appear. Each match is a row: its ${key}, the scalar columns (${listed(shape.scalarColumns.filter((name) => name !== key))}), ` +
    `and the text columns (${listed(shape.textColumns)}) as snippets of at most ${SNIPPET_CHARS} characters; the ` +
    `whole row is one infino_sql statement away (SELECT * FROM ${table} WHERE ${key} = '...'). \`total\` counts ` +
    "every matching row; a result cut at `limit` says `truncated`. For meaning or 'which rows are about X' use " +
    "infino_hybrid_search; for counts and rankings use infino_sql. " +
    readDocumentsSentence(shape)
  ).trimEnd();
}

/** What opens the infino_hybrid_search description for the fixed table, in
 * place of the general opening; what the tool says about its arguments
 * follows it unchanged. */
export function fixedSearchLead(fixed: FixedTable): string {
  const { shape } = fixed;
  const { table, primaryText: text, vectorColumn: vec, vectorSource } = shape;
  const ranking =
    text === ""
      ? `no column of ${table} is full-text indexed, so there is no keyword half to rank by: use infino_sql`
      : vec
        ? `fusing exact keyword matching over ${text} with semantic similarity over ${vec}` +
          (fixed.serviceEmbeds ? ` (Infino Cloud's embedding of ${vectorSource.join(", ") || text})` : "") +
          `, so it works whether or not you know the words; ${embedder(fixed)}`
        : `${table} has no vector column, so it is ranked by exact keyword matching (BM25) over ${text} when ` +
          "the call carries `question`, and refused without one: use the words the rows use";
  return (
    `Ranked search over the rows of ${table}, the table this server is set to: ${ranking}. Use it for which ` +
    "rows are about X, rows like this one, the best matches for a description. Each hit carries the columns you " +
    `project ('columns'; ${text || "the text column"} by default), _id and a score (higher is better). ` +
    `${rowCitation(shape)} The whole of a row is one infino_sql statement away (SELECT * FROM ${table} WHERE ` +
    `${shape.keyColumn} = '...'). When one search is not enough, refine the query and search again. For every ` +
    "row holding an exact phrase use infino_find; for counts, rankings and filters use infino_sql. " +
    readDocumentsSentence(shape)
  ).trimEnd();
}

/** What a tool the fixed table cannot serve says after its description:
 * infino_read of a table with no documents, infino_page of one with no
 * pages, infino_find of one with no full-text column. Another table of the
 * database may still serve it, so the tool stays. */
export function fixedTableLacks({ shape }: FixedTable, what: "documents" | "pages" | "full text"): string {
  const has =
    what === "documents"
      ? shape.document !== undefined
      : what === "pages"
        ? shape.pages === true
        : shape.primaryText !== "";
  if (has) return "";
  const lacks =
    what === "documents"
      ? "holds no documents (it has no path column), so there is nothing of it to read here: read its rows with infino_sql"
      : what === "pages"
        ? "has no pages, so no row of it has a page image"
        : "has no full-text column, so there is no find over it: filter its columns with infino_sql";
  return ` ${shape.table}, the table this server is set to, ${lacks}.`;
}

/** The sentence the server's instructions gain for a fixed table that was
 * described; `held` is the `table` scope. */
export const fixedTableInstruction = ({ shape }: FixedTable, held = false): string =>
  held
    ? ` This server is held to the ${shape.table} table: every tool reads it alone, a call or statement that ` +
      "names another table is refused, and the infino_sql description gives its columns."
    : ` This server is set to the ${shape.table} table: the Infino Cloud tools read it when a call names no ` +
      "table, and the infino_sql description gives its columns.";
