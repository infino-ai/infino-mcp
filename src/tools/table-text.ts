// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The fixed table (INFINO_MCP_TABLE): the one table a host points the server
// at for its user. Its shape and card are read once at startup, within a
// budget, and the descriptions of the tools that query it are written from
// them, so a model knows the table's columns and what they hold before its
// first call. A table that could not be described in time leaves every
// description as it is without the setting.

import type { LocalTables } from "../local.js";
import type { RowRecord } from "../platform/client.js";
import { SHAPE_CARD_TIER, type DataPlane } from "../platform/data.js";
import { jsonify } from "../platform/json.js";
import { findColumns } from "../platform/rows.js";
import {
  ENGINE_ID_COLUMN,
  EmbeddingUnavailableError,
  MAP_FAMILIES,
  SNIPPET_CHARS,
  TextColumnError,
  WHOLE_COLUMNS,
  chunkingNote,
  fetchCard,
  isMapEntry,
  tableShapeFrom,
  type SchemaField,
  type TableShape,
} from "../platform/table-shape.js";
import type { DatabaseTables, FixedTable } from "./context.js";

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
 * who embeds a query for the vector column. `why` puts a failure in words.
 * One failure is thrown instead: a `TextColumnError`, the host's text column
 * (INFINO_MCP_TEXT_COLUMN) not fitting the table as read. */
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
    // Who embeds a query for the vector column. A service that cannot say
    // just now leaves it unsaid: the descriptions then name no embedder,
    // and each search asks again.
    const serviceEmbeds =
      shape.vectorColumn !== null &&
      (await data.serviceEmbeds(undefined, table, shape.vectorColumn).catch((err: unknown) => {
        if (!(err instanceof EmbeddingUnavailableError)) throw err;
        if (!late) {
          console.error(
            `INFINO_MCP_TABLE: who embeds a query for ${table}.${shape.vectorColumn} is not known yet, so ` +
              `the descriptions do not say: ${err.message}`,
          );
        }
        return undefined;
      }));
    if (noCard && !late) {
      console.error(`INFINO_MCP_TABLE: no card of ${table} in the infino_sql description: ${noCard}`);
    }
    return { shape, ...(card ? { card } : {}), ...(serviceEmbeds === undefined ? {} : { serviceEmbeds }) };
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
    // The host's text column does not fit the table: the caller's to refuse.
    if (err instanceof TextColumnError) throw err;
    console.error(`INFINO_MCP_TABLE: ${table} could not be described (${why(err)}); ${general}.`);
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}

/** Tables of the connected database startup asks about at most, a request
 * or two each, all made at once.
 * ponytail: a table past this is not asked whether it has pages, so a
 * database whose only paged table is listed after it gets no infino_page;
 * ask in batches within the budget if such a database turns up. */
export const TABLES_READ_MAX = 50;

/** Tables beside the fixed one whose columns the infino_sql description
 * lists; the rest are counted. */
export const OTHER_TABLES_LISTED = 20;

/** Columns listed of each table beside the fixed one. */
export const OTHER_COLUMNS_LISTED = 40;

/** A table's columns as a description lists them, `name type`, the first
 * `limit` and how many more. */
function columnPairs(shape: TableShape, limit: number, more: string): string {
  const shown = shape.columns
    .slice(0, limit)
    .map((c) => `${c.name} ${c.type}`)
    .join(", ");
  const left = shape.columns.length - limit;
  return left > 0 ? `${shown}, and ${left} more ${more}` : shown;
}

/** Whether any of the tables `read` holds documents, of the `all` tables
 * there are: true when one does, false when every table was read and none
 * does, undefined when none read does and one was not read. */
function anyDocuments(read: DatabaseTables["others"], all: number): boolean | undefined {
  if (read.some((table) => table.documents === true)) return true;
  return read.length === all && read.every((table) => table.documents === false) ? false : undefined;
}

/** The connected database's tables as read at startup, within `budgetMs`:
 * whether the service says any has pages (the `pages` beside a table's
 * card), which decides whether infino_page is offered, and, once the fixed
 * table has been described (`fixedDescribed`; resolve it false for none, or
 * where the tables beside it are not to be listed), the columns of the
 * tables beside it for the infino_sql description, without their cards.
 * The fixed table itself is not asked about here: its own read says whether
 * it has pages. Read through the client that waits no cold start out and
 * kept nowhere else, so the tools read each table themselves as ever. A
 * read that failed or ran past the budget is undefined, with one line on
 * stderr: no other table is then listed, and none is known to have pages. */
export async function readDatabaseTables(
  data: DataPlane,
  fixed: string | undefined,
  fixedDescribed: Promise<unknown>,
  why: (err: unknown) => string,
  budgetMs: number = TABLE_STARTUP_BUDGET_MS,
): Promise<DatabaseTables | undefined> {
  const without =
    "none of them is known to have pages, so infino_page is offered only for a fixed table that has them";
  const quick = data.quick();
  // The tables beside the fixed one, and whether any says it has pages.
  const probing = (async () => {
    const names = (await quick.listTables()).filter((name) => name !== fixed);
    const paged = await Promise.all(
      names.slice(0, TABLES_READ_MAX).map((table) =>
        quick.tableCard(table, SHAPE_CARD_TIER).then(
          (record) => record?.pages === true,
          () => false,
        ),
      ),
    );
    return { names, pages: paged.includes(true) };
  })();
  // Their columns, once the fixed table is known to have been described:
  // without its description there is no text to list them in.
  const listing = (async () => {
    const [{ names }, described] = await Promise.all([probing, fixedDescribed]);
    if (!described) return null;
    return Promise.all<DatabaseTables["others"][number]>(
      names.slice(0, OTHER_TABLES_LISTED).map((table) =>
        quick.schema(table).then(
          (fields) => {
            // Read from the schema alone: no card says which text columns
            // are indexed, so the long-text ones stand in, and a table with
            // a path column and one of those is taken to hold documents.
            const shape = tableShapeFrom(table, fields as unknown as SchemaField[]);
            return {
              table,
              columns: columnPairs(shape, OTHER_COLUMNS_LISTED, "columns"),
              documents: shape.document !== undefined,
            };
          },
          // Named without its columns, and not known to hold documents or not.
          () => ({ table, columns: "" }),
        ),
      ),
    );
  })();
  listing.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const cut = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, budgetMs, null);
  });
  try {
    const read = await Promise.race([Promise.all([probing, listing]), cut]);
    if (read) {
      const [{ names, pages }, others] = read;
      const documents = others ? anyDocuments(others, names.length) : undefined;
      return {
        pages,
        others: others ?? [],
        otherCount: others ? names.length : 0,
        ...(documents === undefined ? {} : { documents }),
      };
    }
    // Past the budget: what was heard of pages stands when it was heard in
    // time, and no other table is listed.
    const probed = await Promise.race([probing, null]);
    console.error(
      `The tables of ${data.database} were not read within ${budgetMs / 1000} s of startup; ` +
        (probed ? "the infino_sql description lists no other table." : `${without}.`),
    );
    if (probed) return { pages: probed.pages, others: [], otherCount: 0 };
  } catch (err) {
    console.error(`The tables of ${data.database} could not be read (${why(err)}); ${without}.`);
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}

/** A local catalog's tables beside the fixed one, read from their schemas:
 * no service says anything of pages there. A table whose schema cannot be
 * read is named without its columns. The table holding the fixed table's
 * vectors (`vectors`) is not one of them: it is the fixed table's own, and
 * the fixed table's text describes it. */
export function localDatabaseTables(local: LocalTables, fixed: string, vectors?: string): DatabaseTables {
  const names = local.names().filter((name) => name !== fixed && name !== vectors);
  const others = names.slice(0, OTHER_TABLES_LISTED).map((table): DatabaseTables["others"][number] => {
    try {
      const shape = local.shape(table);
      return {
        table,
        columns: columnPairs(shape, OTHER_COLUMNS_LISTED, "columns"),
        documents: shape.document !== undefined,
      };
    } catch {
      // named without its columns, and not known to hold documents or not
      return { table, columns: "" };
    }
  });
  const documents = anyDocuments(others, names.length);
  return {
    pages: false,
    others,
    otherCount: names.length,
    ...(documents === undefined ? {} : { documents }),
  };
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

/** `names`, the first `NAMES_LISTED` of them and how many more. `local` is
 * a local catalog's table, whose columns infino_describe_table lists. */
function listed(names: readonly string[], local = false): string {
  if (names.length === 0) return "none";
  const more = names.length - NAMES_LISTED;
  const shown = names.slice(0, NAMES_LISTED).join(", ");
  if (more <= 0) return shown;
  return local
    ? `${shown} and ${more} more (infino_describe_table lists them)`
    : `${shown} and ${more} more (infino_describe_columns with pattern "*" lists them)`;
}

/** The table's columns as `name type` pairs, the first `COLUMNS_LISTED`. */
const columnList = ({ shape, local }: FixedTable): string =>
  columnPairs(
    shape,
    COLUMNS_LISTED,
    local ? "columns infino_describe_table lists" : "columns infino_describe_columns lists",
  );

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
export function rowCitation(shape: TableShape): string {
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

/** Who embeds a query for the table's vector column, in a clause. Where
 * startup could not learn who, no embedder is named. */
const embedder = (fixed: FixedTable): string =>
  fixed.serviceEmbeds === undefined
    ? "a query for it is embedded for you"
    : fixed.serviceEmbeds
      ? "Infino Cloud embeds a query for it, with the model that filled it"
      : "this server's embedder embeds a query for it";

/** How a statement ranks by meaning a local table whose vectors sit in a
 * table beside it: a vector_search over that table joined back by the key
 * the two share, written with the tables' own names. The SQL hybrid_search
 * runs within one table, so the fused ranking is the search tool's. */
function vectorsBesideSentence({ shape, vectors }: FixedTable): string {
  if (!vectors) return "";
  const { table, primaryText: text } = shape;
  const { table: beside, column, key } = vectors;
  return (
    `Its vectors are kept in a table beside it, ${beside}(${key}, ${column}), paired with it by ${key}. A search ` +
    `by meaning in a statement is a vector_search over that table joined back to ${table}: SELECT t.${key}, ` +
    `${text ? `t.${text}, ` : ""}v.score FROM vector_search('${beside}','${column}', {{q}}, 20) v JOIN ${table} t ` +
    `ON t.${key} = v.${key} ORDER BY v.score, with embed:{"q":"what you are looking for"} - score is a distance, ` +
    "lower is closer, and this server's embedder embeds the text. hybrid_search runs within one table, so it " +
    `cannot fuse ${table}'s words with these vectors: for words and meaning in one ranking use ` +
    "infino_hybrid_search. "
  );
}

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
  const texts = listed(shape.textColumns, fixed.local);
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
          (fixed.serviceEmbeds === undefined
            ? "for you"
            : fixed.serviceEmbeds
              ? "by Infino Cloud with the table's own model"
              : "by this server's embedder") +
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
          // A local catalog has no keys found for it: the join is written from the columns.
          `${fixed.local ? "over the columns the two share" : "infino_join_keys returned"}>) - one call, not a ` +
          "search, then a filter, then a count. ") +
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
    `SQL over ${table}(${columnList(fixed)}), the table this server is set to - for counts, rankings, filters ` +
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
      : fixed.vectors
        ? vectorsBesideSentence(fixed)
        : text
          ? "No vector column: rank by terms alone. "
          : "No vector column. ") +
    searchGuide +
    REGEX_SENTENCE +
    ROW_ID_SENTENCE +
    ARITHMETIC_SENTENCE +
    (lists.length > 0
      ? `A list column (${listed(lists, fixed.local)}) holds several values per row: filter it with ` +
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
export function fixedFindDescription({ shape, local }: FixedTable): string | null {
  const { table, keyColumn: key, primaryText: text } = shape;
  if (text === "") return null;
  // A table is matched in every full-text column it has.
  const searched = findColumns(shape);
  const where =
    searched.length > 1
      ? `that holds every word of an exact string in one of its full-text columns (${listed(searched, local)})`
      : `whose ${text} holds every word of an exact string`;
  return (
    `Every row of ${table} ${where}, like grep over a table: complete ` +
    "and unranked, with the table-wide total. Matching is by the index's words - case-insensitive, whole words, " +
    "punctuation ignored - so a match holds the words, not necessarily the phrase in that order; the literal is " +
    "not checked character by character. Use it where you would grep: a name, a product, an error code, a " +
    `phrase that must appear. Each match is a row: its ${key}, the scalar columns (${listed(
      shape.scalarColumns.filter((name) => name !== key),
      local,
    )}), ` +
    `and the text columns (${listed(shape.textColumns, local)}) as snippets of at most ${SNIPPET_CHARS} characters; the ` +
    `whole row is one infino_sql statement away (SELECT * FROM ${table} WHERE ${key} = '...'). \`total\` counts ` +
    "every matching row; a result cut at `limit` says `truncated` and gives `next_skip`, the `skip` that returns the next rows. For meaning or 'which rows are about X' use " +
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
  const texts = listed(shape.textColumns, fixed.local);
  const ranking =
    text === ""
      ? `no column of ${table} is full-text indexed, so there is no keyword half to rank by: use infino_sql`
      : vec
        ? `fusing exact keyword matching over ${text} with semantic similarity over ${vec}` +
          (fixed.serviceEmbeds ? ` (Infino Cloud's embedding of ${vectorSource.join(", ") || text})` : "") +
          `, so it works whether or not you know the words; ${embedder(fixed)}`
        : fixed.vectors
          ? `fusing exact keyword matching over ${texts} with semantic similarity over its vectors, kept ` +
            `beside it in ${fixed.vectors.table} and paired with it by ${fixed.vectors.key}, so it works whether ` +
            "or not you know the words, and a row with no vector yet is still found by its words; this " +
            "server's embedder embeds a query for them"
          : `${table} has no vector column, so there is no semantic half: it is ranked by exact keyword ` +
            `matching (BM25) over ${text} alone, which the result says (\`ranking\`, \`note\`), so use the ` +
            "words the rows use";
  return (
    `Ranked search over the rows of ${table}, the table this server is set to: ${ranking}. Use it for which ` +
    "rows are about X, rows like this one, the best matches for a description. Each hit carries the columns you " +
    `project ('columns'; ${(fixed.vectors && text ? texts : text) || "the text column"} by default), _id and a score (higher is better). ` +
    `${rowCitation(shape)} The whole of a row is one infino_sql statement away (SELECT * FROM ${table} WHERE ` +
    `${shape.keyColumn} = '...'). When one search is not enough, refine the query and search again. For every ` +
    "row holding an exact phrase use infino_find; for counts, rankings and filters use infino_sql. " +
    readDocumentsSentence(shape)
  ).trimEnd();
}

/** What a tool the fixed table cannot serve says after its description:
 * infino_read of a table with no documents, infino_page of one with no
 * pages, infino_find of one with no full-text column. It is said where the
 * tool is offered all the same, because another table of the database may
 * serve it. */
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

/** "1 other table", "3 other tables". */
const otherTables = (count: number): string => `${count} other ${count === 1 ? "table" : "tables"}`;

/** What the infino_sql description says, after the fixed table's own text,
 * of the tables beside it in the database: each one's columns, without its
 * card, the tables past `OTHER_TABLES_LISTED` counted. Nothing where startup
 * read no other table. */
export function otherTablesNote(fixed: FixedTable, tables: DatabaseTables | undefined): string {
  if (!tables || tables.otherCount === 0) return "";
  const { table } = fixed.shape;
  const shown = tables.others
    .map((other) => (other.columns ? `${other.table}(${other.columns})` : other.table))
    .join("; ");
  const more = tables.otherCount - tables.others.length;
  return (
    `Also in this database, and joinable with ${table} in one statement: ${shown}` +
    (more > 0 ? `; and ${otherTables(more)} infino_list_tables names` : "") +
    ". Their columns are listed without statistics" +
    (fixed.local
      ? ". "
      : ": infino_describe_columns with your question and no table returns the cards of the tables the " +
        "question needs, and with a table, that table's columns. ") +
    "A column whose type is a list holds several values in each row: test it with array_has(column, 'value') " +
    "or unnest it, never compare it with = or LIKE. A question about one of these tables alone is answered " +
    "over that table alone; one that touches two is one JOIN" +
    (fixed.local ? "" : " on the predicate infino_join_keys returns") +
    ", never one query per table. "
  );
}

/** What the routing guide below is told beyond the table: which of the
 * tools it may name are registered, so it names no tool a client cannot call. */
export interface FixedTableSurface {
  /** The `table` scope: the session is held to the fixed table. */
  held: boolean;
  /** How many tables the database holds beside the fixed one, as startup read them. */
  otherTables: number;
  /** infino_describe_columns (an Infino Cloud account with the agent tools on). */
  describeColumns: boolean;
  /** infino_join_keys. */
  joinKeys: boolean;
  /** infino_table_card, infino_validate and infino_cite: an Infino Cloud
   * account with the features on. */
  apiTools: boolean;
  /** infino_list_databases, and `database` on the read tools. */
  account: boolean;
  /** infino_hydrate and the tools beside it. */
  hydrate: boolean;
  /** infino_hydrate_status without the other two (read-only mode). */
  hydrateStatus?: boolean;
}

const COUNTS_IN_THE_ANSWER =
  "A question that asks how many (a count, a total, which have the most) is answered with the aggregated values " +
  "themselves: a statement that returns each count beside the column naming its group, and an answer that states them.";

const READING_HABITS =
  "Reading figures from documents: build one series first, each period's value from the latest document that " +
  "revises it - a later printing of the same measure, for the same period and coverage, that the documents present " +
  "as a correction or whose own totals support it; a later figure its own totals contradict, or one reflecting a " +
  "reclassification or a different period, is not a revision, and the earlier printing stands - then compute over " +
  "that series - never two editions' values for one period; use exactly the period the " +
  "question states, every observation dated inside it through its last and none outside, so n periods give n-1 " +
  "changes; the question's exclusions are complete, so keep every row and component it does not exclude, add back " +
  "any a later report splits out, and when a table splits the named entity into parts - sub-lines, or sub-columns " +
  "printed under its heading - use their sum, but lines that split it by period, one per appropriation or fiscal " +
  "year, are periods, and the period the question names picks one; a source, series or table the question names by " +
  "its title is the one used, never another standing in for it, and figures are taken at the grain the question " +
  "names - its locations, payees or accounts as printed - never merged into a coarser group; a value keeps the sign " +
  "it is printed with, never one inferred from balances or totals; a figure " +
  "asked for as printed is taken as printed, but a statistic over records is built from the rows with one rule and " +
  "printed subtotals only check it; a printed nil marker (-, ----) is zero, and a statistic uses every observation, " +
  "ties kept; and never answer with a reading you name but did not compute - compute each reading you name, then " +
  "choose.";

/** The server's instructions for a fixed table that was described, in place
 * of the general opening and routing: what the server serves, which tool
 * answers which kind of question with the table's own column names, how a
 * row is cited, and the habits of counting and reading figures. Each line
 * is for a tool that is registered (`surface`). The paragraph on writing,
 * or on read-only mode, follows it as it follows the general text. */
export function fixedTableInstructions(fixed: FixedTable, surface: FixedTableSurface): string {
  const { shape } = fixed;
  const { table, keyColumn: key, primaryText: text, vectorColumn: vec } = shape;
  const texts = listed(shape.textColumns, fixed.local);
  // A local table's vectors, when a table beside it holds them.
  const beside = fixed.vectors;
  const rowIs = shape.chunking
    ? `one row per passage of a record's ${shape.chunking.column}`
    : "one row per record";
  const others = surface.held ? 0 : surface.otherTables;
  const frame =
    `Infino is serving the ${table} table, ${rowIs}` +
    (others > 0
      ? `, and the ${otherTables(others)} of its database, named in the infino_sql description. The question ` +
        "may be about any of them: take the table whose columns hold what the question asks about by what " +
        "their names, types and values say, never by a column named like the question's words; a column " +
        "whose rows come back empty is not the one, so go to the other table."
      : ".");
  const lines = [
    ...(text
      ? [
          // A table is matched in every full-text column it has.
          `- infino_find - every row ${
            findColumns(shape).length > 1
              ? `holding every word of an exact phrase in one of ${listed(findColumns(shape), fixed.local)}`
              : `whose ${text} holds every word of an exact phrase`
          }, where you would grep: ` + "complete and unranked, with the table-wide count.",
          vec
            ? `- infino_hybrid_search - which rows are about X: exact terms and meaning in one ranked pass over ${text}.`
            : beside
              ? `- infino_hybrid_search - which rows are about X: exact terms over ${texts} and meaning over ` +
                `its vectors (${beside.table}) in one ranked pass.`
              : `- infino_keyword_search - which rows are about X, ranked by exact keyword matching over ${text} ` +
                `(pass table "${table}"): use the words the rows use.`,
        ]
      : []),
    `- infino_sql - one statement you already know: a count, a filter, a lookup by ${key}, a ranking in one SELECT. ` +
      (text && vec
        ? SEARCH_RULE_SENTENCE.trimEnd()
        : text
          ? "Ranking rows by how much they are about a topic goes through bm25_search in the statement; a total " +
            "over a search relation counts the top k, never the table - a complete count comes from token_match, " +
            `a WHERE, or the ${table} table with no search function.` +
            (beside
              ? ` A ranking by meaning in a statement is a vector_search over ${beside.table} joined to ${table}, ` +
                "as the infino_sql description spells it."
              : "")
          : `No column of ${table} is full-text indexed, so there is no find or search over it` +
            (vec
              ? `; vector_search('${table}','${vec}', {{q}}, k) in a statement ranks its rows by meaning alone, ` +
                "and the rest is filtering, grouping and joining its columns."
              : " and no search function in a statement: filter, group and join its columns.")),
    ...(shape.document ? [`- infino_read - ${readDocumentsSentence(shape).trimEnd()}`] : []),
    ...(surface.describeColumns
      ? [
          "- infino_describe_columns - the entries of a table's columns, whole: by a family's prefix " +
            "(`property_*`), a column's name, or `*`; call it before a statement names a column the infino_sql " +
            "description counts or maps rather than lists" +
            (others > 0
              ? ", and with your question and no table for the cards of the tables the question needs."
              : "."),
        ]
      : []),
    ...(surface.apiTools
      ? [
          "- infino_table_card - what to know about a table before its first query: its columns with their " +
            "index roles, per-column statistics and sample rows, as the service measured them. Call it once, first.",
          "- infino_validate - did this result answer this question? Pass the question, the statement that ran " +
            "and the rows it returned; a refusal names the question's terms the table does not hold (do not " +
            "search for those again) and a statement to run instead.",
          "- infino_cite - check a drafted answer's citations before giving it: every link no row has, and every " +
            "sentence its linked row does not bear out, named.",
        ]
      : []),
    ...(surface.joinKeys && others > 0
      ? [
          "- infino_join_keys - the keys two or more tables join on, found on their values: name the tables, " +
            "get each join's ON clause ready to paste. Call it before any infino_sql statement that involves " +
            "more than one table, and never guess a key from a column name; a question that touches two tables " +
            "is one JOIN, not one query per table.",
        ]
      : []),
    ...(surface.account
      ? [
          "- infino_list_databases - the databases of this Infino Cloud account and their tables; with database " +
            "and table, a table's columns, indexes and key. Call it before the first query over another " +
            "database: the read tools take `database` to run over one.",
        ]
      : []),
    ...(surface.hydrate
      ? [
          "- infino_hydrate - load a dataset into a table from a bucket; infino_hydrate_status follows the " +
            "load, infino_hydrate_cancel stops it. Only when asked.",
        ]
      : surface.hydrateStatus
        ? [
            "- infino_hydrate_status - where a load of a table stands: its state, its progress and, when it " +
              "failed, the error.",
          ]
        : []),
  ];
  const ids = `(SELECT * FROM ${table} WHERE ${key} = '...')`;
  const hits = text
    ? `A find's matches are rows: the row's ${key}, its scalar columns, and its text columns cut to a snippet ` +
      `of ${SNIPPET_CHARS} characters; a search's hits carry the columns you project, _id and a score. Answer ` +
      `from them. ${rowCitation(shape)} The whole of a row is one infino_sql statement away ${ids}.`
    : `Rows come back with the columns their statement selected. Answer from the rows. ${rowCitation(shape)} ` +
      `The whole of a row is one infino_sql statement away ${ids}.`;
  return (
    `${frame} Which tool for which question:\n` +
    lines.join("\n") +
    "\nBe efficient: prefer few, well-chosen tool calls, and send several finds, searches or statements as " +
    "one call with `queries` rather than one call each.\n" +
    [hits, COUNTS_IN_THE_ANSWER, READING_HABITS, ARITHMETIC_SENTENCE.trimEnd()].join(" ") +
    (surface.held
      ? ` This server is held to the ${table} table: every tool reads it alone, and a call or statement ` +
        "that names another table is refused."
      : "")
  );
}
