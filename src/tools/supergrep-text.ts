// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The model-facing text of SuperGrep's MCP server over tables of rows, word
// for word. SuperGrep writes the same sentences with one table's names
// filled in; here no table is fixed, so where it fills in a table, a column
// or a key, the text names the part (`<table>`, `<text column>`, ...) for the
// model to fill from the table it described. The only other changes are the
// tools' names: SuperGrep's find, search, sql, read and join_keys are
// infino_find, infino_hybrid_search, infino_sql, infino_read and
// infino_join_keys here (find is infino_token_match where infino_find is
// not offered).

import type { TableCards } from "../platform/client.js";
import { SNIPPET_CHARS } from "../platform/table-shape.js";

/** SuperGrep's CARD_TIER default (config.ts DEFAULT_CARD_TIER): the enriched
 * card, or the lean one where a table has no enriched card yet (fetchCard).
 * The owner, 2026-10-01: "lean card for inner loop and enriched card for
 * outer loop". */
export const AGENT_CARD_TIER = "enriched";

/** SuperGrep's DESCRIBE_COLUMNS_QUESTION_RULE. */
export const DESCRIBE_COLUMNS_QUESTION_RULE =
  " Pass the question you are answering as `question`: without `table` it returns the cards of the " +
  "tables that question needs, best first, with the columns it needs listed whole; with `table`, that " +
  "table's columns the question needs first. A `pattern` narrows the columns to names you already know.";

/** SuperGrep's DESCRIBE_COLUMNS_DESCRIPTION. */
export const DESCRIBE_COLUMNS_DESCRIPTION =
  "List a table's column entries from its card, whole: type, index role, rows with a value, distinct " +
  "count, range, most frequent values, and, where the card names a `kind_column`, `kinds`: which kinds " +
  "of record hold a value in the column and how many of each. The infino_sql tool's text lists a wide table's " +
  "columns only as far as its budget reaches and stands in for the rest with one `<head>_*` entry per " +
  "name family, and lists no column's kinds; call this with the family's prefix (`property_*`) or a " +
  "column's name before a statement names one of them, and before counting a column of a table with a " +
  "`kind_column`. Returns how many columns matched and the first 40 by rows with a value, or `limit` " +
  "of them." +
  DESCRIBE_COLUMNS_QUESTION_RULE;

/** SuperGrep's DESCRIBE_COLUMNS_QUESTION_PARAM. */
export const DESCRIBE_COLUMNS_QUESTION_PARAM =
  "What you need the columns for, in a sentence: the matching columns that question needs come first, " +
  "best first, the rest after by rows with a value.";

/** SuperGrep's describe_columns `pattern` parameter. */
export const DESCRIBE_COLUMNS_PATTERN_PARAM =
  "A column name, matched whole; `*` matches any run of characters, for a prefix (`property_report*`) or a word " +
  "anywhere in the name (`*monthly*`); or `*` for every column. Case does not matter. Every column when a question " +
  "is given and this is absent.";

export const KEEP_CONDITIONS_SENTENCE =
  "Keep every condition the question names in the statement: a question about some of the rows (the village " +
  "articles, one project's files) is answered over those rows alone, never over the whole table. ";

export const RELATED_TO_SENTENCE =
  "A question asking what is related to something is a join or a question of meaning: include hybrid_search or " +
  "vector_search in the statement or the search. ";

export const LANGUAGE_KIND_SENTENCE =
  "A question about a kind of language - angry, frustrated, praising, confused - is a question of meaning however " +
  "many example words it names: rank with hybrid_search or vector_search, the examples as its terms, never a keyword " +
  "match alone. ";

export const COUNTS_IN_THE_ANSWER =
  "A question that asks how many (a count, a total, which have the most) is answered with the aggregated values " +
  "themselves: a statement that returns each count beside the column naming its group, and an answer that states them.";

export const ONE_STATEMENT_SENTENCE =
  "Put as much of the question as you can into one statement: WITH, UNION ALL, joins, CASE, GROUP BY and window " +
  "functions such as ROW_NUMBER() OVER (PARTITION BY ...) compose in one, so a question in several parts - several " +
  "things each counted, the top rows of each group, a count beside the rows it counts - is one statement, never a " +
  "query per part. ";

export const SEARCH_RULE_SENTENCE =
  "Finding rows is a hybrid_search, whatever the question names - a figure, a topic, a kind of thing, a word it " +
  "says the rows mention: the rows rarely use the question's words, scanned and typed text misspells them, and the " +
  "keyword half of the search still ranks an exact hit first. The keyword functions - token_match, bm25_search, LIKE " +
  "on an indexed column - are for one thing only, counting or listing every exact occurrence of a literal, where a " +
  "ranked top k would be incomplete. A question with no text in it - how many rows, the largest values, a total - is " +
  "plain SQL with no search function. ";

export const TASK_CHECKLIST_SENTENCE =
  "Before you write the final answer to a task, list every explicit ask in it - each deliverable and its file name, " +
  "who it is addressed to, every section, table, rating or count it names, every question it poses - and check your " +
  "draft against that list; an ask the draft does not meet is fixed before you answer, never left out.";

export const READING_HABITS =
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

export const ARITHMETIC_SENTENCE =
  "Compute every figure your answer reports with a statement, never by hand: infino_sql sums and differences are exact over " +
  "CAST(x AS DECIMAL(38,6)) values (a bare literal with a fraction is read as a float), and ratios, products and " +
  "powers go through CAST(x AS DOUBLE), where a DECIMAL division can overflow; so growth rates, averages and every " +
  "other figure over the values you read are one SELECT over them, and a series - a running total, a moving or " +
  "exponential average - is one statement with a window or WITH RECURSIVE (name its columns in the first SELECT).";

export const ROWS_REGEX_SENTENCE =
  "The dialect is Apache DataFusion, which has no regexp_extract: regexp_match(text, 'pattern')[1] is the first " +
  "capture group of the first match alone (NULL where nothing matches), so a pattern of alternatives yields one of " +
  "them per row and never counts several, regexp_like(text, 'pattern') tests and regexp_replace rewrites. ";

export const ROWS_ID_SENTENCE =
  "A row id is too wide for a number: compare it as a string, _id = '32995980872922260363525666898294', or the " +
  "query fails on overflow. ";

export const SEVERAL_TABLES_SENTENCE =
  " The question may be about any of the tables described: read every table's description before " +
  "choosing, and take the table whose columns hold what the question asks about by what their " +
  "descriptions and values say, never by a column named like the question's words; the notes under " +
  "the question say which table holds what. A column described as holding no value, or whose rows " +
  "come back empty, is not the one: go to the other table.";

export const LIST_COLUMN_SENTENCE =
  " A column whose type is a list - list<...> in a column list, List(...) on a card - holds several " +
  "values in each row: test it with array_has(column, 'value') or unnest it, never compare it with = " +
  "or LIKE as if it were text.";

export const SWEEP_TO_A_TOOL =
  "Be efficient: prefer few, well-chosen tool calls, and hand a sweep across many files to a tool " +
  "built for it rather than searching by hand.";

export const CALL_BY_LISTED_NAME =
  "Call each tool by the name your client lists for it - in Claude Code that is mcp__infino__infino_hybrid_search, " +
  "mcp__infino__infino_sql, mcp__infino__infino_find and so on - never by the bare name written here, which " +
  "the client refuses as no such tool.";

/** SuperGrep's JOIN_KEYS_RULE, its tools' names mapped. */
export const JOIN_KEYS_RULE =
  "YOU MUST CALL infino_join_keys BEFORE ANY infino_sql CALL IF THE QUERY INVOLVES MORE THAN ONE TABLE.";

/** SuperGrep's GRAPH_WALK_SENTENCE, its tools' names mapped. */
export const GRAPH_WALK_SENTENCE =
  " The platform also keeps a graph over these tables: each row is linked to the rows it shares a " +
  "key value with and, where a text column was read, to the names its text mentions (a test, a " +
  "module, an error type), so rows that mention the same thing are linked through it. USE " +
  "graph_walk, NOT A JOIN, WHEN THE QUESTION STARTS FROM PARTICULAR ROWS AND ASKS WHAT IS " +
  "CONNECTED TO THEM across more than one table or more than one link: the log of an issue and " +
  "the code that log names, the issues that mention the same failing test or module as these, " +
  "the code behind these failures. First get the seeds - SELECT _id, ... FROM <table> WHERE ... - " +
  "then SELECT * FROM graph_walk('<table to return>', '<table of the seeds>', [<_id>, ...], hops, " +
  "k): the rows of that table within `hops` links of the seeds, with their columns and a score, " +
  "the hop count; two hops is one shared key or one shared mention, four is two. USE graph_rank " +
  "WITH THE SAME ARGUMENTS WHEN THE QUESTION ASKS WHICH ROWS MATTER MOST FOR THOSE SEEDS - the " +
  "files or tests behind the most of these issues: the same rows ordered by how strongly the " +
  "seeds point at them. Neither needs a infino_join_keys call, and WHERE, GROUP BY and a JOIN compose " +
  "with both like with a search.";

// What SuperGrep fills in from one table's shape, named instead. In a SQL
// argument the name stands where the table's own would, quoted as it would be.
const table = "<table>";
const text = "<text column>";
const vectorColumn = "<vector column>";
const key = "<key column>";
const scalar = "<scalar column>";
const link = "<link column>";
const pathColumn = "<path column>";
const order = "<order column>";

/** SuperGrep's `severalTermsSentence`, over the named parts. */
export const SEVERAL_TERMS_SENTENCE =
  `Several terms counted at once are one token_match per term, side by side in a UNION ALL - SELECT 'a' AS term, ` +
  `COUNT(*) AS n FROM token_match('${table}','${text}','a','and') UNION ALL SELECT 'b', COUNT(*) FROM ` +
  `token_match('${table}','${text}','b','and') - so a row holding two of them counts for both. `;

/** SuperGrep's `rowCitation` for a table with a link column and no title
 * column, over the named parts. */
export const LINKED_ROW_CITATION =
  `Cite a row as a markdown link to its ${link}, with words naming the row as the text - [<the row>](${link}) - ` +
  `never by an id such as its ${key} or _id. ` +
  `A row that came without its ${link} is named by its own values, never given a link it did not carry.`;

/** SuperGrep's `rowCitation` for a table with no link column, over the named parts. */
export const UNLINKED_ROW_CITATION =
  `Cite no row by an id: its ${key} or _id looks a row up and never goes in the answer as a reference - answer ` +
  `with the rows' own values.`;

/** How a row is cited: SuperGrep says one of the two for its one table; here
 * no table is fixed, so both, each for the tables it is SuperGrep's for. */
export const ROW_CITATION = `${LINKED_ROW_CITATION} On a table with no link column: ${UNLINKED_ROW_CITATION}`;

/** SuperGrep's `citeRows`, over the named parts. */
export function citeRows(from = "hits"): string {
  return (
    `Answer from the ${from}. ${ROW_CITATION} The whole of a row is one infino_sql away ` +
    `(SELECT * FROM ${table} WHERE ${key} = '...').`
  );
}

/** SuperGrep's `readDocumentsSentence` for a table of documents, over the
 * named parts. */
export const READ_DOCUMENTS_SENTENCE =
  `A whole document - every row sharing a ${pathColumn}, in ${order} order - is one infino_read away, several ` +
  `documents in one call: once a search, find or sql has named the documents, read them with infino_read, never page ` +
  `one through infino_sql by ${order}. `;

/** What the routing is built with: which of SuperGrep's tools are offered. */
export interface RoutingOptions {
  /** infino_find and infino_read (an Infino Cloud account with the agent tools). */
  rows: boolean;
  /** infino_ask is offered (the agent tools and INFINO_MCP_ASK). */
  ask?: boolean;
}

/** SuperGrep's TARGETED_ASKS, word for word: each ask is a targeted
 * question, never the caller's own passed on. */
export const TARGETED_ASKS =
  "Each ask is a targeted question, never your own question passed on: decide first what you need back to answer - " +
  "which rows, which counts, which columns, over which part of the data - and ask for exactly that.";

/** SuperGrep's PREFER_SEVERAL_ASKS, word for word: several narrow asks in one
 * reply in place of one broad question or a chain of the caller's own searches. */
export const PREFER_SEVERAL_ASKS =
  "Prefer several asks in one reply, one per part of the question, over one broad ask or a chain of " +
  "your own searches. Ask narrow: one named thing, one mechanism, one file's role per ask - a narrow " +
  "ask comes back in seconds with the lines, a broad one comes back thin and sends you looking yourself.";

/** SuperGrep's ASK_LINE, first among the tool lines, with the tool's name
 * mapped. SuperGrep's "(path:line and the code)" after "the rows it
 * retrieved" is left out: it describes a code index's rows, and an ask over
 * a database returns the table's own rows. */
export const ASK_LINE =
  "- infino_ask - a question or task in plain language, first for most questions; returns the rows it retrieved, " +
  "not an answer: compose from them. It runs the searches and the statements " +
  `itself. ${PREFER_SEVERAL_ASKS} ${TARGETED_ASKS}\n`;

/** SuperGrep's `instructionsFor` over its rows surface (`rowsSurface`), for
 * a database of several tables: the choosing sentence, the tool lines, the
 * sweep, what a hit is and how it is cited, and the closing clauses, then
 * the task checklist and the listed-names line. The frame before it, and
 * the lines for tools SuperGrep does not have, are the caller's. */
export function routingText(o: RoutingOptions, others: string[]): string {
  const doors = [
    ...(o.ask ? [ASK_LINE] : []),
    ...(o.rows
      ? [
          `- infino_find - every row whose ${text} holds every word of an exact phrase, where you would grep: complete ` +
            "and unranked, with the table-wide count.\n",
        ]
      : []),
    `- infino_hybrid_search - which rows are about X: exact terms and meaning in one ranked pass over ${text}.\n`,
    "- infino_sql - one statement you already know: a count, a filter, a lookup by " +
      `${key}, a ranking in one SELECT. ` +
      `${SEARCH_RULE_SENTENCE.trimEnd()}\n`,
    ...(o.rows ? [`- infino_read - ${READ_DOCUMENTS_SENTENCE.trimEnd()}\n`] : []),
    ...others,
  ];
  const hits =
    `Hits are rows: a score, the row's ${key}, its scalar columns, and its text columns cut to a snippet of ` +
    `${SNIPPET_CHARS} characters. ${citeRows()}`;
  const closing = [hits, COUNTS_IN_THE_ANSWER, READING_HABITS, ARITHMETIC_SENTENCE].join(" ");
  return (
    `${SEVERAL_TABLES_SENTENCE} Which tool for which question:\n` +
    doors.join("") +
    `${SWEEP_TO_A_TOOL}\n` +
    closing +
    `\n${TASK_CHECKLIST_SENTENCE}` +
    `\n${CALL_BY_LISTED_NAME}`
  );
}

/** SuperGrep's routing lines for the platform's routes offered as tools
 * (`apiToolsInstruction` over rows). */
export const TABLE_CARD_LINE =
  "- infino_table_card - what a model needs to know about the table before its first query: its columns with " +
  "their index roles, per-column statistics and sample rows, as the platform measured them. Call it once, first.\n";
export const JOIN_KEYS_LINE =
  "- infino_join_keys - the keys two or more tables join on, found on their values: name the tables, get each join's " +
  "ON clause ready to paste. Call it before writing a statement across tables; never guess a key from a column name.\n";
export const VALIDATE_LINE =
  "- infino_validate - did this result answer this question? The same check the platform's own retrieval loop " +
  "gates itself on: pass the question, the statement that ran and the rows it returned; a refusal names " +
  "the question's terms the index does not hold (do not search for those again) and a statement to run instead.\n";

/** The lines of those tools this connection offers, in SuperGrep's order:
 * infino_join_keys comes with the agent tools (tools/agent.ts), which
 * infino_sql's text also sends the model to; infino_table_card and
 * infino_validate on every Infino Cloud connection with the read tools
 * (tools/platform.ts). */
export function apiToolsLines(o: { joins: boolean; cardAndValidate: boolean }): string[] {
  return [
    ...(o.cardAndValidate ? [TABLE_CARD_LINE] : []),
    ...(o.joins ? [JOIN_KEYS_LINE] : []),
    ...(o.cardAndValidate ? [VALIDATE_LINE] : []),
  ];
}

/** What the SQL text is built with. */
export interface SqlRulesOptions {
  /** The service embeds a query (`{{q:"..."}}`); otherwise `{{q}}` with `embed`. */
  serviceEmbeds: boolean;
  /** infino_join_keys is offered. */
  joins: boolean;
  /** infino_read is offered. */
  read: boolean;
}

/** SuperGrep's `rowsSqlDescription` for a table with a full-text column and
 * a vector column, over the named parts, without the table's own columns,
 * which infino_describe_table gives; and the part of SuperGrep's
 * `siblingsNote` that is about every table of a database. */
export function sqlRulesText(o: SqlRulesOptions): string {
  const q = o.serviceEmbeds ? '{{q:"..."}}' : "{{q}}";
  const ranked = `hybrid_search('${table}','${text}','terms','${vectorColumn}', ${q}, 300)`;
  const textColumns = text;
  const searchGuide =
    "The search functions are table-valued: a ranked search is a relation, so WHERE, GROUP BY, ORDER BY and " +
    "joins compose with it in one pass, and one query replaces the several round trips of searching, then " +
    "filtering, then counting. Rank through a search relation rather than scanning the whole table - with " +
    `ILIKE, LIKE, regexp_like, or a bare filter on ${scalar}: a scan has no relevance ranking, reads every ` +
    "row, and answers 'contains this substring' when the question asked which rows are about something. " +
    `Rank with hybrid_search('${table}','${text}','terms','${vectorColumn}', ${q}, k) - 'terms' and ` +
    `the text inside ${q} are yours to fill in, not literals to copy - unless you have a reason not ` +
    "to: it fuses exact terms with meaning, so it reaches the rows whether or not the question's words are " +
    "the rows' words, and they rarely are. That covers a concept, a subject, 'rows about X' - the shape of " +
    "almost every ranking question. " +
    RELATED_TO_SENTENCE +
    LANGUAGE_KIND_SENTENCE +
    SEARCH_RULE_SENTENCE +
    `bm25_search('${table}','${text}','terms', k) is keyword only: use it only when the user gives an exact ` +
    `phrase and asks how often it occurs in ${text}. ` +
    `vector_search('${table}','${vectorColumn}', ${q}, k) is meaning alone. ` +
    `token_match('${table}','${text}','terms','and') is for counting exact words, never for finding rows: ` +
    "every row holding every term, unranked, with no k, so a COUNT over it is the table's count. " +
    SEVERAL_TERMS_SENTENCE +
    `Never find rows by filtering ${textColumns} with LIKE '%word%' or regexp_like: it matches letters, not ` +
    "meaning, and ranks nothing. " +
    (o.serviceEmbeds
      ? 'The {{q:"..."}} placeholder is embedded on the platform with the table\'s own model, so it costs you ' +
        "nothing but the text (a bare {{q}} with the embed map is folded into it). "
      : "") +
    "Every search function returns _id, the table's scalar columns and score, so select and filter them " +
    `directly: SELECT ${key}, ${scalar}, score FROM ${ranked} WHERE ${scalar} = '...' ORDER BY score DESC ` +
    `LIMIT 20. The whole question as one statement, each clause one job - filter, keyword and meaning search (the terms, then the ${q} text), ` +
    `group, count - with your own words in place of the example's: SELECT ${scalar}, COUNT(*) AS ranked_rows FROM ` +
    `${ranked} AS ${table} WHERE ${table}.<another scalar column> = '...' GROUP BY ${scalar} ORDER BY ranked_rows DESC LIMIT 15; ` +
    `${o.joins ? "a second table joins into the same statement (JOIN <other> ON <the predicate infino_join_keys returned>) where the database has one - " : ""}` +
    "one call, not a search, then a filter, then a count. When you COUNT over a search: " +
    "the relation holds the top k rows, so the count is the rows that ranked within the top k - report it as " +
    "'rows ranked in the top 300 for <topic>', never the table's count. That limits counting only; finding the " +
    "rows that hold a figure or are about a topic is still the ranked search. A question with no topic in " +
    "it - how many rows, the largest values, a count over the whole " +
    `table - comes from ${table} with no search function: SELECT ${scalar}, COUNT(*) AS rows FROM ${table} ` +
    `GROUP BY ${scalar} ORDER BY rows DESC LIMIT 15. `;
  const textGuide =
    `${textColumns} hold long text: select ` +
    `substr(${text}, 1, 300) rather than the column unless you mean to quote it, and select ` +
    `${link} beside it so a row can be cited as its link. `;
  return (
    KEEP_CONDITIONS_SENTENCE +
    ONE_STATEMENT_SENTENCE +
    searchGuide +
    ROWS_REGEX_SENTENCE +
    ROWS_ID_SENTENCE +
    `${ARITHMETIC_SENTENCE} ` +
    LIST_COLUMN_SENTENCE.trimStart() +
    " " +
    (o.read ? READ_DOCUMENTS_SENTENCE : "") +
    textGuide +
    (o.joins
      ? `${JOIN_KEYS_RULE}` +
        " Every statement here runs on the platform, so a JOIN, a subquery or a UNION across these tables is one call, " +
        "and the search functions take any of them as their first argument and their rows join like a table's: " +
        `write the JOIN - FROM hybrid_search('<other table>', '<text column>', '<terms>', 'embedding', {{q}}, 50) AS other ` +
        `JOIN ${table} ON <the predicate infino_join_keys returned> WHERE ... - and not one query per table. ` +
        "The keys are not written here: call infino_join_keys with the tables first and paste its predicate into ON." +
        GRAPH_WALK_SENTENCE
      : "")
  );
}

/** SuperGrep's search text over rows (`rowsSearchDescription`): what the
 * search is for and how its hits are cited, over the named parts. */
export function searchUseText(find: string): string {
  return (
    "Use it for which rows are about X, rows like " +
    `this one, the best matches for a description. ${citeRows()} When one search is not enough, refine the query and ` +
    `search again. For every row holding an exact phrase use ${find}; for counts, rankings and filters use ` +
    "infino_sql."
  );
}

/** SuperGrep's search text over rows (`rowsSearchDescription`) for a table
 * with a vector column, over the named parts: what the search is, what it is
 * for and how its hits are cited. */
export function searchLeadText(find: string): string {
  return (
    `Ranked search over the rows of ${table}, fusing exact keyword matching over ${text} with semantic similarity ` +
    `over ${vectorColumn}, so it works whether or not you know the words. ${searchUseText(find)}`
  );
}

/** SuperGrep's DESCRIBE_COLUMNS_LINE, its tool names mapped: the
 * infino_describe_columns line, one wording over every shape whose
 * infino_sql text folds a laid-out card in. */
export const DESCRIBE_COLUMNS_LINE =
  "- infino_describe_columns - the entries of a wide table's columns the infino_sql text maps rather than lists, whole, " +
  "and on a table whose card names a `kind_column` which kinds of record hold a value in each column: by a " +
  "family's prefix (`property_*`), a column's name, or `*`; call it before a statement names a mapped " +
  "column, and before counting a column of a table with a `kind_column`.\n";

/** SuperGrep's CARD_PREAMBLE, its tool name mapped: what introduces the
 * cards the service rendered (`TableCards`), each table's own measured shape. */
export const CARD_PREAMBLE =
  ` Each table's own measured shape, computed from it - use it to choose columns and write the ` +
  `statement without discovering the shape first. A wide table's card lists its columns whole only as far ` +
  "as its budget reaches: a `<head>_*` entry stands for a family of columns named by that prefix, " +
  "`(other columns)` for the rest, and `(empty columns)` for the columns with no value in any row; " +
  "infino_describe_columns lists what an entry stands for, whole:\n";

/** SuperGrep's NARROW_CARD_PREAMBLE: what introduces the one card of a table
 * none of whose columns the card maps. */
export const NARROW_CARD_PREAMBLE =
  ` The table's own measured shape, computed from it - use it to choose columns and write the ` +
  `statement without discovering the shape first:\n`;

/** SuperGrep's OVERVIEW_PREAMBLE, its tool name mapped: what introduces the
 * overview, every table in a line and no card, when the cards do not fit
 * as they are. */
export const OVERVIEW_PREAMBLE =
  " The database's tables, one line each - no card is shown until a question needs one: call " +
  "infino_describe_columns with your question for the cards of the tables it needs, then with a table for its " +
  "columns:\n";

/** SuperGrep's promptCardsMap: whether the service's rendering leaves
 * anything to infino_describe_columns - a table it lists without its card,
 * or a map entry standing in for columns it does not list whole. */
export function promptCardsMap(rendered: TableCards): boolean {
  return (
    rendered.listed.length > 0 || /"name": "(?:[^"]*_\*|\((?:other|empty) columns\))"/.test(rendered.cards)
  );
}

/** SuperGrep's fold of the service's rendering into the sql text: the
 * overview with its preamble when no card is shown, otherwise the cards
 * with the narrow preamble for one card that maps nothing, or the card
 * preamble, and the vocabulary after them. */
export function foldCards(rendered: TableCards): string {
  if (rendered.shown.length === 0) return OVERVIEW_PREAMBLE + rendered.cards;
  const narrow = rendered.shown.length === 1 && !promptCardsMap(rendered);
  return (
    (narrow ? NARROW_CARD_PREAMBLE : CARD_PREAMBLE) +
    rendered.cards +
    (rendered.vocabulary ? `\n\n${rendered.vocabulary}` : "")
  );
}

/** What `sql` says about its verdict, word for word from SuperGrep
 * (src/mcp/server.ts, VALIDATION_NOTE): every read's rows come back checked,
 * and the question passed as 'question' is what they are checked against.
 * SuperGrep's last sentence, that every row of a ranking grouped by path
 * carries file_lines and term_lines, is left out: this server puts them on
 * the rows only with `budget: true`, which infino_sql's text says. */
export const VALIDATION_NOTE =
  " Pass the question you are answering as 'question' and the result carries 'validation': " +
  "whether these rows would be accepted as answering it - no rows, an aggregate of zeros, or rows " +
  "naming nothing the question named are refused, with the reason. A refusal names the question's " +
  "terms that occur nowhere in the index ('absent': no query will find them, so do not search for " +
  "them again) and the ones that do (query for those), and carries a 'suggestion' statement when " +
  "the one that ran should be rewritten. Query again on a refusal rather than answering from it. " +
  "Valid means the result answers the question's terms, not that it is correct.";
