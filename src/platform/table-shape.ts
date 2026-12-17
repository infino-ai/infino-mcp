// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The shape of a table on Infino Cloud, as a tool that reads its rows needs
// it: which columns it has, which of them carry a full-text index, which one
// the service embeds, which one names a row, and how a whole document is read
// back from it.
//
// Nothing about a table is assumed. A search asking for a vector column the
// table does not have is a 400, and a match over a column with no full-text
// index is refused, so the shape comes from the table itself: its schema
// (`POST /v1/schema`, the service's JSON column descriptors) and, once the
// optimizer has written one, its card, whose per-column index role says which
// columns are searchable rather than leaving that to be inferred from the
// types.

import { PlatformError, type PlatformDb, type RowRecord, type TableCardOptions } from "./client.js";

/** The text column of a table of code chunks. */
const CONTENT_COLUMN = "content";

/** The card tier every optimized table has: the measured shape. */
const LEAN_CARD_TIER = "lean";

/** The status the card route answers when no card is stored for the table
 * at the tier asked for: the one failure `fetchCard` reads as "try the lean
 * card". */
const HTTP_NOT_FOUND = 404;

/** One column as `POST /v1/schema` describes it: a scalar type spelling
 * (`utf8`, `large_utf8`, `f64`, ...) or `vector` / `list` / `embedding` with
 * the field that qualifies it. The service reports every float vector column
 * as `vector` with its width, the one it embeds itself included; an older
 * deployment reported that one as `embedding` with its source. */
export interface SchemaField {
  name: string;
  type: string;
  nullable?: boolean;
  /** `type: "list"`: the element type. */
  item?: string;
  /** `type: "vector"`: the width. */
  dim?: number;
  /** `type: "embedding"`: the text columns the service embeds, in order. */
  source?: string[];
}

/** One column of a table card's `schema`, the part the shape reads: the
 * index role the optimizer assigned it; and, for a caller that shows it, its
 * type as the card spells it, how many rows hold a value, and what an entry
 * says. A card laid out within a budget carries entries that stand for many
 * columns (`<head>_*`, `(other columns)`, `(empty columns)`), whose
 * description is all there is of them. */
export interface CardColumn {
  name: string;
  index?: string;
  type?: string;
  count?: number;
  description?: string;
}

/** Whether a card entry stands for a set of columns rather than naming one:
 * a name family's entry (`property_*`) or one of the two catch-all entries
 * a laid-out card ends with. Such an entry is never a column a statement
 * names. */
export function isMapEntry(column: Pick<CardColumn, "name">): boolean {
  return column.name.endsWith("_*") || column.name.startsWith("(");
}

/** How the load cut a table's rows, when the hydrate job that loaded it cut
 * one long text column into passages: every source record became one row
 * per passage, the other columns copied onto each, the record's long
 * per-document columns kept on its first passage alone. A caller that reads
 * such a table as one row per record measures a first passage and calls it
 * the record. */
export interface TableChunking {
  /** The text column cut into passages; on a row it holds that passage. */
  column: string;
  /** The column numbering a record's passages from 0. */
  indexColumn: string;
  /** The most tokens a passage holds, when the load said; null otherwise. */
  maxTokens: number | null;
}

/** The column a hydrate load numbers a record's passages with when its
 * request names none. */
const DEFAULT_CHUNK_INDEX_COLUMN = "chunk";

/** How a whole document is read back from a table of rows: the column
 * naming the document each row belongs to, the text column holding the
 * document's text, and the column ordering its rows when the load cut it
 * into several. A table of files loaded as passages (one row per passage of
 * a file, every passage carrying the file's `path`) holds each file as the
 * rows sharing that path, and a caller with no way to read one whole pages
 * it through SQL a few passages a statement, many calls a document. */
export interface TableDocument {
  /** The text column naming a row's document: the table's own `path`, or a
   * name ending in `_path`. */
  pathColumn: string;
  /** The text column holding the document: the one the load cut into
   * passages (`TableChunking.column`), else the table's primary text. */
  textColumn: string;
  /** The column numbering a document's passages in order: the load's own
   * numbering column (`TableChunking.indexColumn`), else, for a table whose
   * load left no record, the column a hydrate load numbers passages with by
   * default, when the table has it; null for a table with neither, whose rows
   * are read in the order of their ids. */
  orderColumn: string | null;
  /** For a document of records only (no `orderColumn`): the columns a row's
   * line is read from, each that holds text joined in this order, where a
   * row's text can sit in more than one (a conversation's message or a
   * tool's result). Absent, the line is `textColumn`'s. */
  textColumns?: readonly string[];
}

/** The chunking a hydrate job's record says it loaded `fields` with, or null
 * when it cut nothing, or when the table lacks the chunked or the numbering
 * column: that is a record of some other load under the name, or a
 * numbering column the load had to rename, and says nothing sure about this
 * table. */
export function chunkingFrom(
  record: RowRecord | null | undefined,
  fields: SchemaField[],
): TableChunking | null {
  const request = record?.request as RowRecord | undefined;
  const chunk = request?.chunk as RowRecord | undefined;
  if (!chunk || typeof chunk.column !== "string" || !chunk.column) return null;
  const indexColumn =
    typeof chunk.index_column === "string" && chunk.index_column
      ? chunk.index_column
      : DEFAULT_CHUNK_INDEX_COLUMN;
  const names = new Set(fields.map((f) => f.name));
  if (!names.has(chunk.column) || !names.has(indexColumn)) return null;
  const maxTokens =
    typeof chunk.max_tokens === "number" && Number.isFinite(chunk.max_tokens) ? chunk.max_tokens : null;
  return { column: chunk.column, indexColumn, maxTokens };
}

/** The one sentence a table cut into passages carries: what a row is, and
 * how a whole record is read from its rows. Told nothing, a caller takes a
 * first passage for the whole record, and spends calls sampling columns to
 * learn what a row is. Empty for a table loaded one row per record. */
export function chunkingNote(chunking: TableChunking | undefined): string {
  if (!chunking) return "";
  const { column, indexColumn, maxTokens } = chunking;
  const size = maxTokens === null ? "" : ` of up to ${maxTokens} tokens`;
  return (
    `Each row is one passage of a record, not the record: the load cut every record's ${column} into passages${size}, ` +
    `one row each, numbered by ${indexColumn} from 0, so ${column} on a row is that passage alone - a record's whole ` +
    `${column} is all of its rows (SUM(LENGTH(${column})) grouped by a column every passage of the record shares, ` +
    `such as its name or id), a record is counted once with ${indexColumn} = 0, and the record's other long text and ` +
    `nested columns are filled on its ${indexColumn} = 0 row alone. `
  );
}

/** What the record of the hydrate job that loaded a table says the job
 * embedded: the vector column, and the text columns it embeds, in order. */
export interface LoadEmbedding {
  column: string;
  source: string[];
}

/** The embedding a hydrate job's record says it filled `fields` with, from
 * the names and roles the job settled on (`schema.embed`), or null when it
 * embedded nothing, or when the table lacks the column or a source the
 * record names: that is a record of some other load under the name and says
 * nothing sure about this table. */
export function loadEmbeddingFrom(
  record: RowRecord | null | undefined,
  fields: SchemaField[],
): LoadEmbedding | null {
  const settled = record?.schema as RowRecord | undefined;
  const embed = settled?.embed as RowRecord | undefined;
  if (!embed || typeof embed.column !== "string" || !embed.column) return null;
  const source = Array.isArray(embed.source)
    ? embed.source.filter((name): name is string => typeof name === "string")
    : [];
  const names = new Set(fields.map((f) => f.name));
  if (!names.has(embed.column) || !source.every((name) => names.has(name))) return null;
  return { column: embed.column, source };
}

/** One column of the table as a caller is shown it. */
export interface TableColumn {
  name: string;
  /** The type as shown: the service's spelling for a scalar, `list<item>`
   * for a list, `vector<dim>` for a vector column, whoever fills it, and
   * `embedding` for the column an older deployment reported the service
   * fills. */
  type: string;
}

export interface TableShape {
  table: string;
  /** Every column in schema order, the embedding column included. */
  columns: TableColumn[];
  /** The column the service embeds and can embed a query for, or null when
   * the table has none: the candidate `vectorCandidate` reads off the
   * descriptors (a column the schema types `embedding`, or a `vector`
   * column the record of the hydrate job that loaded the table says the job
   * embedded) and, in a shape `resolveTableShape` built with the check on,
   * one the service then embedded a query for (`serviceEmbedsQueriesFor`).
   * Never the card's role alone or the `vector` type alone: both mark a
   * caller-filled vector column too, and a query can only be sent as text
   * against a column the service embeds itself, with the model that filled
   * it. */
  vectorColumn: string | null;
  /** What the embedding column embeds (the schema's `source`, or the load
   * record's); empty without one. */
  vectorSource: string[];
  /** The columns carrying a full-text index: the card's `fts` roles when a
   * card names any column, else the LargeUtf8 columns. A hydrate load casts
   * exactly the indexed and embedded text columns to LargeUtf8 and leaves
   * the rest Utf8, so for a table with no card yet the type is the role. */
  textColumns: string[];
  /** True when no card named a full-text role and the LargeUtf8 types stood
   * in for one. An inferred list can name a column the service embeds but
   * does not index, so a caller says the list is inferred rather than
   * stating it as the table's. */
  textColumnsInferred: boolean;
  /** The text column searched by default, one of `textColumns` whenever
   * there is one, since a search or token match over a column with no
   * full-text index is refused: the one the card names as the table's prose
   * (`text_column`) when it is among them, else one picked by its name, and
   * ahead of both the one the host named (INFINO_MCP_TEXT_COLUMN); ""
   * when the table has no full-text column, and then no search or find runs
   * over it. */
  primaryText: string;
  /** The columns a filter or GROUP BY reads as on any table: neither text,
   * nor list, nor vector. */
  scalarColumns: string[];
  /** The list columns: several values per row, filtered with array
   * functions rather than equality. */
  listColumns: string[];
  /** The column that names a row: the card's `key` role, else the first
   * `id` / `*_id` column, else the engine's own `_id`. A lookup's key (the
   * whole of a row is one statement away by it) and never what an answer
   * cites: see `linkColumn`. */
  keyColumn: string;
  /** The text column holding each row's link, or null when the table has
   * none: the one the table's card names (`link_column`, found by the
   * service on the values), else one named `url`, `link`, `href` or `uri`,
   * one ending in one after an underscore (`apply_url`), or one ending in
   * `link` or `url` (`permalink`). What a row is cited by, as a link: a row
   * keyed by the engine's `_id` would otherwise be cited by a 32-digit id
   * that means nothing to a reader. Every search, find and read returns it. */
  linkColumn: string | null;
  /** The text column naming what a row is (`name`, `title`, or a name ending
   * in one after an underscore), the text of a row's link; null when no
   * column is named so. */
  titleColumn: string | null;
  /** Whether the table has the columns of a table of code chunks: path,
   * start_line, end_line and content. */
  isChunks: boolean;
  /** The row as a hit carries it: every column but the vector ones, with
   * `_id` first when nothing in the table keys a row. What a find selects:
   * a token match has no rank, so no `score` is asked for beyond a column
   * of the table's own that happens to bear the name. */
  rowColumns: string[];
  /** What a search asks the service for: `rowColumns` and `score`, which
   * the service returns only when it is named, once, whether or not the
   * table has a column called that. */
  projection: string[];
  /** The card as the service served it, when the table has one: read here
   * for its roles and kept so a caller can use it without a second fetch.
   * Absent for a table the optimizer has not swept yet. */
  card?: RowRecord;
  /** Whether the deployment knows where the documents the table's rows were
   * made from lie, so the service answers a row's page (`pages` beside the
   * card on the table_card route). Absent for a table with no pages or no
   * card. */
  pages?: boolean;
  /** How the load cut the table's rows into passages, from the hydrate job
   * that loaded it (`chunkingFrom`). Absent for a table loaded one row per
   * record, or whose load left no record. */
  chunking?: TableChunking;
  /** How a whole document is read back from the table (`TableDocument`).
   * Absent for a table with no path column or no text column: its rows are
   * records, read by their key with SQL. */
  document?: TableDocument;
}

/** The service's type spellings for the three non-scalar column kinds. */
const EMBEDDING_TYPE = "embedding";
const VECTOR_TYPE = "vector";
const LIST_TYPE = "list";

/** The wire types of a vector column in the service's described schema:
 * `vector`, what the service reports for every float vector column, the one
 * it embeds itself included; `embedding`, what an older deployment reported
 * for that one. */
const VECTOR_TYPES = new Set([VECTOR_TYPE, EMBEDDING_TYPE]);

/** Whether a described field is a vector column. That alone does not make
 * it searchable by meaning: see `vectorCandidate` and
 * `serviceEmbedsQueriesFor`. */
export function isVectorField(field: SchemaField | null | undefined): field is SchemaField {
  return field != null && VECTOR_TYPES.has(field.type) && typeof field.name === "string";
}

/** The text spellings a hydrate load gives the columns it indexes and
 * embeds. */
const LARGE_TEXT_TYPES = new Set(["large_utf8", "large_string"]);

/** Every text spelling: the types a link or a title can be held in. */
const TEXT_TYPES = new Set(["utf8", "string", ...LARGE_TEXT_TYPES]);

/** The card's index roles this shape reads (the service's vocabulary). */
const ROLE_FTS = "fts";
const ROLE_KEY = "key";
const ROLE_VECTOR = "vector";

/** The engine's own row id, present on every table and returned by every
 * search function; the key of last resort. */
export const ENGINE_ID_COLUMN = "_id";

/** The column a search hit's rank travels in; returned only when asked for. */
export const SCORE_COLUMN = "score";

/** The columns that make a table a table of code chunks. */
const CHUNK_COLUMNS = ["path", "start_line", "end_line", CONTENT_COLUMN];

/** A text column whose name says it holds the text: preferred as the
 * primary text when a table has several. */
const TEXT_NAME_HINT = /content|body|description|text|abstract|summary/i;

/** A column whose name says it identifies the row. */
const KEY_NAME = /^(id|_id|.+_id)$/i;

/** The words a column holding a row's link is named by, alone or after an
 * underscore (`url`, `apply_url`). */
const LINK_WORDS = ["url", "link", "href", "uri"];
/** The words a column naming what a row is goes by, alone or after an
 * underscore (`title`, `display_name`). */
const TITLE_WORDS = ["name", "title"];
/** The word a column naming the document a row belongs to goes by, alone or
 * after an underscore (`path`, `file_path`). */
const PATH_WORDS = ["path"];

/** The words a link column's name may end in with nothing before them but
 * letters (`permalink`, `weburl`), read after the names that are a word or
 * end in `_word`. */
const LINK_ENDINGS = ["link", "url"];

/** The first text column named by one of `words`: a name that is the word
 * itself before one that ends in `_word`, and that before one that ends in
 * one of `endings` (`permalink`), so a table with `url` and `image_url` links
 * a row by its `url`. Null when no text column is. */
function textColumnNamed(fields: SchemaField[], words: string[], endings: string[] = []): string | null {
  const text = fields.filter((f) => TEXT_TYPES.has(f.type));
  const bare = text.find((f) => words.includes(f.name.toLowerCase()));
  const suffixed = text.find((f) => words.some((word) => f.name.toLowerCase().endsWith(`_${word}`)));
  const ended = text.find((f) => endings.some((ending) => f.name.toLowerCase().endsWith(ending)));
  return (bare ?? suffixed ?? ended)?.name ?? null;
}

/** The link column the table's card names (`link_column`), found by the
 * service on the values - every row's own http(s) address - where the name
 * rule reads names alone; null when the card names none, or names a column
 * the table no longer has as text. */
function cardLink(card: RowRecord | null | undefined, fields: SchemaField[]): string | null {
  const named = card?.link_column;
  if (typeof named !== "string") return null;
  return fields.some((f) => f.name === named && TEXT_TYPES.has(f.type)) ? named : null;
}

/** One column's type as a caller is shown it. */
function renderType(field: SchemaField): string {
  if (field.type === LIST_TYPE) return `list<${field.item ?? "?"}>`;
  if (field.type === VECTOR_TYPE) return `vector<${field.dim ?? "?"}>`;
  return field.type;
}

/** The column a query can be sent against as text, and what it embeds. */
export interface QueryableVector {
  name: string;
  source: string[];
}

/** The card's columns that carry a name, the index role it gives each, and
 * whether it names any column at all: a card that does is the truth about
 * the table's roles. */
function cardRoles(card: RowRecord | null | undefined): {
  cardColumns: CardColumn[];
  roles: Map<string, string | undefined>;
  hasCard: boolean;
} {
  const cardColumns = Array.isArray(card?.schema)
    ? (card.schema as CardColumn[]).filter((c) => typeof c?.name === "string")
    : [];
  return {
    cardColumns,
    roles: new Map(cardColumns.map((c) => [c.name, c.index])),
    hasCard: cardColumns.length > 0,
  };
}

/** The vector column a search by meaning could run over, before the service
 * is asked whether it embeds a query for it (`serviceEmbedsQueriesFor`), or
 * null. A vector column is worth offering only where the model that filled
 * it is the one the service embeds queries with; any other vector column,
 * filled by a caller or under another model, is not, since a query embedded
 * by this deployment would rank against it meaninglessly.
 *
 * Nothing a client reads names the model. The schema route gives a vector
 * column its width alone, the card its role, and the load's record its
 * column and source. So the candidate is a column on the service's own word
 * that it filled it (the schema's `embedding` type, or a `vector` column the
 * record of the hydrate job that loaded the table says the job embedded,
 * with a width, and with the card's `vector` role where there is a card),
 * and whether the model that filled it is the one the service embeds
 * queries with is the service's to say. With no such record, the table's
 * one vector column, or the one its card names, is the candidate and that
 * same check decides (a table copied from a hydrated one carries its
 * vectors and no record). Any other vector column is no candidate, and
 * `onNote` hears why. */
export function vectorCandidate(
  fields: SchemaField[],
  card: RowRecord | null | undefined,
  load: RowRecord | null | undefined,
  onNote: (line: string) => void = () => {},
): QueryableVector | null {
  const { roles, hasCard } = cardRoles(card);
  const embedding = fields.find((f) => f.type === EMBEDDING_TYPE);
  if (embedding) return { name: embedding.name, source: embedding.source ?? [] };
  const vectors = fields.filter(isVectorField);
  if (vectors.length === 0) return null;
  const embedded = loadEmbeddingFrom(load, fields);
  let field = embedded ? vectors.find((f) => f.name === embedded.column) : undefined;
  const refuse = (name: string, why: string): null => {
    onNote(`vector column ${name} is not searched by meaning: ${why}`);
    return null;
  };
  if (!embedded || !field) {
    // No record of a load that embedded a column: a table made by a copy or
    // a statement rather than a hydrate job. The service's check of the
    // column is what says whether it embeds queries for it, so the column is
    // a candidate all the same when the table has one vector column, or its
    // card names one; of several that nothing names, none is guessed at.
    const named = hasCard ? vectors.find((f) => roles.get(f.name) === ROLE_VECTOR) : undefined;
    field = named ?? (vectors.length === 1 ? vectors[0] : undefined);
    if (!field) {
      return refuse(
        vectors.map((f) => f.name).join(", "),
        "no record of the load that made the table says the service embedded it, and nothing names one of them",
      );
    }
  }
  if (!(typeof field.dim === "number" && field.dim > 0)) {
    return refuse(field.name, "the schema gives it no width");
  }
  if (hasCard && roles.get(field.name) !== ROLE_VECTOR) {
    return refuse(
      field.name,
      `the table's card gives it the role ${roles.get(field.name) ?? "none"}, not ${ROLE_VECTOR}`,
    );
  }
  return { name: field.name, source: embedded?.column === field.name ? embedded.source : [] };
}

/** The text the vector check embeds. Any text serves: the service checks
 * the column's model before it embeds anything, and one word is the least
 * there is to embed. */
const VECTOR_CHECK_TEXT = "check";
/** The rows the vector check asks for: the fewest a search returns. */
const VECTOR_CHECK_K = 1;

/** Whether the service embeds a query for `vector` with the model that
 * filled it, asked of the service itself: one search by meaning for one row
 * (`vector_search` with `query_text`). The service runs it only for an
 * embedding column of the model it embeds queries with, and refuses any
 * other, naming both models when they differ. It is the one place the
 * column's model can be read: a `vector` column the load's record names was
 * filled with the model the service embedded with then, which need not be
 * the one it embeds with now, and a table can be loaded under a model of
 * its own.
 *
 * A refusal leaves the column unoffered, said to `onNote` in the service's
 * words: it is the service's no. A failure that may pass (an embedding
 * server that is down or starting, a service that cannot be reached) is no
 * answer at all and is thrown as an `EmbeddingUnavailableError`, so a
 * column the service embeds for is never taken for one it does not.
 * `check` should not wait out a starting server. */
export async function serviceEmbedsQueriesFor(
  check: Pick<PlatformDb, "vectorSearchText">,
  table: string,
  vector: QueryableVector,
  onNote: (line: string) => void = () => {},
): Promise<boolean> {
  try {
    await check.vectorSearchText(table, vector.name, VECTOR_CHECK_TEXT, VECTOR_CHECK_K);
    return true;
  } catch (err) {
    if (mayPass(err)) throw new EmbeddingUnavailableError(table, vector.name, err);
    onNote(
      `vector column ${vector.name} is not searched by meaning: the service did not embed a query for it ` +
        `(${(err as Error).message})`,
    );
    return false;
  }
}

/** The status of the service's refusal of a request as written: its no to
 * embedding a query for a column. */
const HTTP_BAD_REQUEST = 400;

/** The statuses of a failure that may pass: too many requests, and any
 * failure of the service's own. A call that got no answer has status 0. */
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;

/** Whether `err` is a failure of the vector check that may pass: no answer
 * (a timeout, a service that cannot be reached), a 429 or a 5xx. */
const mayPass = (err: unknown): err is PlatformError =>
  err instanceof PlatformError &&
  (err.status <= 0 || err.status === HTTP_TOO_MANY_REQUESTS || err.status >= HTTP_SERVER_ERROR);

/** The service could not say, for now, whether it embeds a query for a
 * column: its embedding server is down or starting, or it did not answer.
 * Not a no, so nothing is decided from it and nothing is kept: the call
 * that asked fails with the service's words and is worth making again. */
export class EmbeddingUnavailableError extends Error {
  constructor(table: string, column: string, cause: PlatformError) {
    const wait = cause.retryAfterSecs;
    super(
      `the service cannot embed a query for ${table}.${column} right now (${cause.message}). This is ` +
        "temporary. Nothing was searched, and this server's own embedder was not used in its place, since " +
        `its vectors need not match the column. Retry ${wait ? `in ${wait} s` : "in a few seconds"}.`,
      { cause },
    );
    this.name = "EmbeddingUnavailableError";
  }
}

/** The same check for a caller that must tell the service's no from no
 * answer: true when the service embedded a query for `column`, false when it
 * refused the request as written (a 400: not a column it embeds, one filled
 * under another model, or a deployment that embeds nothing), and undefined
 * when nothing was established by an answer that will not change on its
 * own (a table it does not find, a key it refuses). An answer can be kept;
 * undefined is asked again. A failure that may pass is thrown as an
 * `EmbeddingUnavailableError`. */
export async function serviceEmbedsQueries(
  check: Pick<PlatformDb, "vectorSearchText">,
  table: string,
  column: string,
): Promise<boolean | undefined> {
  try {
    await check.vectorSearchText(table, column, VECTOR_CHECK_TEXT, VECTOR_CHECK_K);
    return true;
  } catch (err) {
    if (mayPass(err)) throw new EmbeddingUnavailableError(table, column, err);
    return err instanceof PlatformError && err.status === HTTP_BAD_REQUEST ? false : undefined;
  }
}

/** What a caller of `tableShapeFrom` can ask of the choices it makes, and
 * hear about them. */
export interface ShapeOptions {
  /** Hears each column the shape could have used and did not, and why: a
   * vector column it does not search by meaning. For a log line. */
  onNote?: (line: string) => void;
  /** The vector column the shape takes, when the caller has settled it:
   * `resolveTableShape` passes the candidate the service embedded a query
   * for, or null. Absent, the shape takes the candidate unchecked, a read
   * of the descriptors alone. */
  vector?: QueryableVector | null;
  /** The table's main text column, when the host named it
   * (INFINO_MCP_TEXT_COLUMN): it is the shape's `primaryText`, ahead of the
   * card's. One that is not a full-text column of the table throws a
   * `TextColumnError`. */
  textColumn?: string;
}

/** A main text column the host named (INFINO_MCP_TEXT_COLUMN) that the
 * table cannot search by: no such column, or one with no full-text index.
 * The message is the reason in full, for stderr at startup or a call's
 * failure after it. */
export class TextColumnError extends Error {
  constructor(table: string, column: string, exists: boolean, indexed: readonly string[]) {
    super(
      `INFINO_MCP_TEXT_COLUMN=${column} ` +
        (exists
          ? `names a column of ${table} that is not full-text indexed`
          : `names no column of ${table}`) +
        `: its full-text indexed columns are ${indexed.join(", ") || "none"}.`,
    );
    this.name = "TextColumnError";
  }
}

/** The shape of `table` from its schema descriptors and, when it has one,
 * its card, and the record of the hydrate job that loaded it. Pure, so a
 * test can hand it any table. Its vector column is `options.vector` when
 * given, else the unchecked candidate (`vectorCandidate`). */
export function tableShapeFrom(
  table: string,
  fields: SchemaField[],
  card?: RowRecord | null,
  load?: RowRecord | null,
  options: ShapeOptions = {},
): TableShape {
  const { cardColumns, roles, hasCard } = cardRoles(card);
  const names = new Set(fields.map((f) => f.name));
  const onNote = options.onNote ?? (() => {});

  // The card's roles are the truth when there is a card: the optimizer probed
  // every text column for an index, so a card that names no fts column
  // describes a table with none, and a caller must say so rather than search
  // a column the engine will refuse. Only with NO card are the types read: a
  // hydrate load casts exactly the columns it indexes or embeds to LargeUtf8.
  //
  // A plain Utf8 column never stands in when nothing is LargeUtf8: the
  // optimizer probes LargeUtf8 columns alone for an index, so a card never
  // calls a Utf8 column full-text, and standing one in would send a search
  // the engine refuses. Such a table has no text column.
  const cardText = fields.filter((f) => roles.get(f.name) === ROLE_FTS).map((f) => f.name);
  const typedText = fields.filter((f) => LARGE_TEXT_TYPES.has(f.type)).map((f) => f.name);
  const textColumnsInferred = !hasCard;
  const textColumns = hasCard ? cardText : typedText;

  const vector = options.vector !== undefined ? options.vector : vectorCandidate(fields, card, load, onNote);
  const vectorColumn = vector?.name ?? null;
  const vectorSource = vector?.source ?? [];
  // The column the card names as the table's prose (`text_column`: what the
  // service embeds and its own retrieval searches) comes first, when the
  // engine can search it; a pick by name alone, on a table of thousands of
  // columns, can land on one named like the text that holds none. Then the
  // embedding's source, preferred only when it is itself indexed: a table
  // can embed a column it does not index, and a search sent against the
  // unindexed one is refused by the engine.
  const prose = card?.text_column;
  const cardProse = typeof prose === "string" && textColumns.includes(prose) ? prose : undefined;
  // A column the host named comes before all of them, and is refused rather
  // than passed over when the engine could not search it.
  const settled = options.textColumn;
  if (settled !== undefined && !textColumns.includes(settled)) {
    throw new TextColumnError(table, settled, names.has(settled), textColumns);
  }
  const primaryText =
    settled ??
    cardProse ??
    textColumns.find((name) => TEXT_NAME_HINT.test(name)) ??
    vectorSource.find((name) => textColumns.includes(name)) ??
    textColumns[0] ??
    "";

  const cardKey = cardColumns.find((c) => c.index === ROLE_KEY && names.has(c.name))?.name;
  const keyColumn = cardKey ?? fields.find((f) => KEY_NAME.test(f.name))?.name ?? ENGINE_ID_COLUMN;

  const rowColumns = fields
    .filter((f) => f.type !== EMBEDDING_TYPE && f.type !== VECTOR_TYPE)
    .map((f) => f.name);
  if (keyColumn === ENGINE_ID_COLUMN) rowColumns.unshift(ENGINE_ID_COLUMN);
  // A table with its own `score` column names it once: the service reads a
  // repeated name as one projection either way, and a hit has one cell.
  const projection = rowColumns.includes(SCORE_COLUMN) ? [...rowColumns] : [...rowColumns, SCORE_COLUMN];

  const chunking = chunkingFrom(load, fields);
  const pathColumn = textColumnNamed(fields, PATH_WORDS);
  const documentText = chunking?.column ?? primaryText;
  const document: TableDocument | null =
    pathColumn && documentText
      ? {
          pathColumn,
          textColumn: documentText,
          orderColumn:
            chunking?.indexColumn ??
            (names.has(DEFAULT_CHUNK_INDEX_COLUMN) ? DEFAULT_CHUNK_INDEX_COLUMN : null),
        }
      : null;
  const text = new Set(textColumns);
  const listColumns = fields.filter((f) => f.type === LIST_TYPE).map((f) => f.name);
  const scalarColumns = fields
    .filter(
      (f) => !text.has(f.name) && f.type !== LIST_TYPE && f.type !== EMBEDDING_TYPE && f.type !== VECTOR_TYPE,
    )
    .map((f) => f.name);

  return {
    table,
    columns: fields.map((f) => ({ name: f.name, type: renderType(f) })),
    vectorColumn,
    vectorSource,
    textColumns,
    textColumnsInferred,
    primaryText,
    scalarColumns,
    listColumns,
    keyColumn,
    linkColumn: cardLink(card, fields) ?? textColumnNamed(fields, LINK_WORDS, LINK_ENDINGS),
    titleColumn: textColumnNamed(fields, TITLE_WORDS),
    isChunks: CHUNK_COLUMNS.every((name) => names.has(name)),
    rowColumns,
    projection,
    ...(card ? { card } : {}),
    ...(chunking ? { chunking } : {}),
    ...(document ? { document } : {}),
  };
}

/** How `resolveTableShape` reads a table: `tableShapeFrom`'s options but the
 * vector, which it settles itself, and the client it asks the service
 * through whether it embeds a query for the table's vector column. */
export interface ResolveOptions extends Omit<ShapeOptions, "vector"> {
  /** The client the vector check goes through (`serviceEmbedsQueriesFor`);
   * the client the shape is read through when absent. A caller whose client
   * waits out a cold start passes one that does not: an embedding server
   * that is starting takes longer than a check should wait. */
  checkWith?: Pick<PlatformDb, "vectorSearchText">;
  /** Whether the service is asked, here, to embed a query for the table's
   * vector column. True when absent. False where the check costs more than
   * it tells: each one is a search by meaning, which loads that table's
   * vector index, and run for every table of a database of dozens they can
   * fill the service's memory and stall it. Unchecked, the column is
   * offered as the card and the load describe it, and the service embeds
   * the query when a statement first searches it, answering with its own
   * words if it cannot. */
  checkVector?: boolean;
  /** The table's schema, when the caller read it already (`cardLayouts`
   * reads every table's for the shares); absent, it is read here. */
  fields?: SchemaField[];
  /** The budget the card is asked for within (`TableCardOptions`): the
   * table's share of the whole columns and map families several tables'
   * cards are laid out within. Absent, the card comes as stored. */
  card?: CardBudget;
}

/** A table's share of the card budget: how many columns its card lists
 * whole and how many name families its map holds. */
export interface CardBudget {
  whole: number;
  families: number;
}

/** The whole columns the cards shown together share, and the least a table
 * keeps when several share them; the map families likewise. The service's
 * own retrieval lays the cards of one prompt out within the same four
 * figures, so a model outside it reads a wide table the same way. A table
 * of thousands of columns, listed whole, runs to millions of characters. */
export const WHOLE_COLUMNS = 200;
export const WHOLE_COLUMNS_FLOOR = 20;
export const MAP_FAMILIES = 20;
export const MAP_FAMILIES_FLOOR = 4;

/** Each table's share of `budget` whole columns when the tables of `sizes`
 * (their column counts) share one text: an even share each, a table with
 * fewer columns than its share taking only what it has and leaving the rest
 * to the others, and none below `floor`. */
export function wholeAllowances(sizes: readonly number[], budget: number, floor: number): number[] {
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
  const allowances = sizes.map(() => 0);
  let remaining = budget;
  order.forEach((i, served) => {
    const share = Math.floor(remaining / (sizes.length - served));
    const take = Math.min(sizes[i], Math.max(share, floor));
    allowances[i] = take;
    remaining = Math.max(0, remaining - take);
  });
  return allowances;
}

/** Each table's share of `budget` map families when `tables` share one
 * text, never below `floor`. */
export function familiesAllowance(tables: number, budget: number, floor: number): number {
  return Math.max(Math.floor(budget / Math.max(tables, 1)), floor);
}

/** The tables of the database other than `table`, as the service lists
 * them: what a statement over `table` may join. A service that cannot list
 * them leaves `table` alone, said on `onNote`. */
export async function databaseTables(
  db: Pick<PlatformDb, "listTables">,
  table: string,
  onNote: (line: string) => void = (line) => console.error(line),
): Promise<string[]> {
  try {
    return (await db.listTables()).filter((name) => name !== table);
  } catch (err) {
    onNote(
      `the database's tables could not be listed, so ${table} is described alone: ${(err as Error).message}`,
    );
    return [];
  }
}

/** A table's schema and its share of the card budget. */
export interface CardLayout extends CardBudget {
  fields: SchemaField[];
}

/** The schemas of `tables` and each one's share of the card budget
 * (`layouts`), read before any card is asked for: the shares follow the
 * tables' widths. A table whose schema could not be read is in `failures`
 * with the error, for the caller to describe the table as it does any it
 * cannot read: one read, not a second attempt. The schemas are read at
 * once, each answer kept in the order the tables were given. */
export async function cardLayouts(
  db: Pick<PlatformDb, "schema">,
  tables: readonly string[],
): Promise<{ layouts: Map<string, CardLayout>; failures: Map<string, Error> }> {
  const answers = await Promise.all(
    tables.map(async (table) => {
      try {
        const fields = (await db.schema(table)) as unknown;
        if (!Array.isArray(fields)) {
          throw new Error(
            `schema of ${table}: expected the service's column descriptors, got ${typeof fields}`,
          );
        }
        return { table, fields: fields as SchemaField[] };
      } catch (err) {
        return { table, error: err as Error };
      }
    }),
  );
  const read: { table: string; fields: SchemaField[] }[] = [];
  const failures = new Map<string, Error>();
  for (const answer of answers) {
    if (answer.fields) read.push({ table: answer.table, fields: answer.fields });
    else if (answer.error) failures.set(answer.table, answer.error);
  }
  const allowances = wholeAllowances(
    read.map((r) => r.fields.length),
    WHOLE_COLUMNS,
    WHOLE_COLUMNS_FLOOR,
  );
  const families = familiesAllowance(read.length, MAP_FAMILIES, MAP_FAMILIES_FLOOR);
  const layouts = new Map(
    read.map((r, i) => [r.table, { fields: r.fields, whole: allowances[i], families }]),
  );
  return { layouts, failures };
}

/** The stored card of `table` at `tier`, or the lean one where the
 * optimizer has written no card at that tier yet: the lean card is the one
 * every swept table has. `onNote` hears the fallback. Only "no card at that
 * tier" falls back: any other failure (a database still starting, a refused
 * key) would fail the lean read the same way, so it rejects at once rather
 * than ask twice. Rejects as the lean read does when there is no card at
 * all. */
export async function fetchCard(
  db: Pick<PlatformDb, "tableCard">,
  table: string,
  tier: string | undefined,
  onNote?: (line: string) => void,
  options: TableCardOptions = {},
): Promise<RowRecord> {
  if (tier === undefined || tier === LEAN_CARD_TIER) return db.tableCard(table, tier, options);
  try {
    return await db.tableCard(table, tier, options);
  } catch (err) {
    if (!(err instanceof PlatformError && err.status === HTTP_NOT_FOUND)) throw err;
    onNote?.(`no ${tier} card for ${table} (${err.message}); using the ${LEAN_CARD_TIER} card`);
    return db.tableCard(table, LEAN_CARD_TIER, options);
  }
}

/** The shape of `table` on the database: its schema, and its card at
 * `cardTier` when the service has one (`fetchCard`). The card is
 * best-effort (a table the optimizer has not swept yet has none, and the
 * schema alone describes such a table well enough to search it) but the
 * schema is not: without it nothing here knows what to ask for. `onNoCard`
 * hears why the card was not served, for a caller that wants to log the
 * service's words; the shape itself just goes without one. Two reads, and a
 * third with `readLoad`: the record of the hydrate job that loaded the
 * table, for how it cut the rows (`chunking`) and whether the service
 * embedded its vector column (`vectorCandidate`), best-effort like the
 * card, since a table loaded another way has no such record. And one more
 * where the table has a candidate vector column and the check is on: the
 * service asked to embed a query for it (`serviceEmbedsQueriesFor`),
 * through `options.checkWith` when given, else `db`; a column it does not
 * embed one for is not searched by meaning. The rest of `options` go to
 * `tableShapeFrom`. */
export async function resolveTableShape(
  db: Pick<PlatformDb, "schema" | "tableCard" | "vectorSearchText"> & Partial<Pick<PlatformDb, "hydrateJob">>,
  table: string,
  cardTier?: string,
  onNoCard?: (err: unknown) => void,
  readLoad = false,
  options: ResolveOptions = {},
): Promise<TableShape> {
  const fields = options.fields ?? ((await db.schema(table)) as unknown);
  if (!Array.isArray(fields)) {
    throw new Error(`schema of ${table}: expected the service's column descriptors, got ${typeof fields}`);
  }
  let card: RowRecord | null = null;
  let pages = false;
  try {
    // The route answers the card bare or wrapped in a record. Whether the
    // table has pages rides beside the card, on the record.
    const record = await fetchCard(db, table, cardTier, options.onNote, options.card ?? {});
    const inner = record?.card ?? record;
    if (inner && typeof inner === "object") card = inner as RowRecord;
    pages = record?.pages === true;
  } catch (err) {
    // no card yet: the schema alone stands
    onNoCard?.(err);
  }
  let load: RowRecord | null = null;
  if (readLoad && db.hydrateJob) {
    try {
      load = await db.hydrateJob(table);
    } catch {
      // not loaded by a hydrate job, or its record is gone: nothing is said
      // about passages
    }
  }
  const { onNote } = options;
  const candidate = vectorCandidate(fields as SchemaField[], card, load, onNote);
  const checked =
    options.checkVector === false ||
    !candidate ||
    (await serviceEmbedsQueriesFor(options.checkWith ?? db, table, candidate, onNote));
  const vector = candidate && checked ? candidate : null;
  const shape = tableShapeFrom(table, fields as SchemaField[], card, load, {
    onNote,
    vector,
    textColumn: options.textColumn,
  });
  return pages ? { ...shape, pages } : shape;
}

// --- rows as hits -----------------------------------------------------------------

/** Characters kept of a text column in a search or find hit. The text is a
 * snippet, enough to tell what the row is and whether it is the one, and
 * the whole value is one statement away by the row's key. A description can
 * run to several thousand characters of HTML, and ten of those per result
 * would cost more than the answer.
 *
 * Long enough to hold a passage whole: document passages typically run from
 * about one to under three thousand characters, and a snippet that shows a
 * fifth of one can cut out the figure a question turns on. */
export const SNIPPET_CHARS = 3_000;
/** How much of the text after a find's first matched word a head snippet
 * must still show for the head to stand: otherwise the snippet is the
 * window around the word. */
const SNIPPET_AROUND_TAIL = 200;

/** The named entities HTML text carries most (the five the escaping itself
 * produces, and the typographic ones an editor writes), decoded so a
 * snippet reads as prose; numeric references are decoded by rule, and any
 * other name is left as it came. */
const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "\u{2014}",
  ndash: "\u{2013}",
  hellip: "\u{2026}",
  lsquo: "\u{2018}",
  rsquo: "\u{2019}",
  ldquo: "\u{201C}",
  rdquo: "\u{201D}",
  bull: "\u{2022}",
};
const ENTITY = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi;
const TAG = /<[^>]*>/g;
const WHITESPACE = /\s+/g;

/** What marks a value as HTML rather than prose that happens to hold a `<`:
 * a tag (`<` and a letter, an optional closing slash before it) found at
 * least HTML_TAGS_MIN times, or a column whose name says so. One tag is not
 * enough: `Vec<T>` is one, and so is a bare `<br>` in a sentence that is
 * otherwise plain. Below the bar the text is kept as it came: a description
 * saying `retry while attempts < max and backoff > 0` loses its middle to a
 * tag stripper that does not ask first. */
const HTML_TAG = /<\/?[a-zA-Z][^>]*>/g;
const HTML_TAGS_MIN = 2;
const HTML_COLUMN = /html/i;

/** The largest Unicode scalar value; a numeric reference past it is left as
 * it came rather than thrown on. */
const MAX_CODE_POINT = 0x10ffff;

function decodeEntities(text: string): string {
  return text.replace(ENTITY, (whole, body: string) => {
    if (body[0] !== "#") return HTML_ENTITIES[body.toLowerCase()] ?? whole;
    const hex = body[1] === "x" || body[1] === "X";
    const codePoint = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= MAX_CODE_POINT
      ? String.fromCodePoint(codePoint)
      : whole;
  });
}

/** Whether `text`, in a column named `column`, is HTML: the column says so,
 * or the text holds HTML_TAGS_MIN tags once its entities are decoded. A
 * stored description is often HTML that was itself entity-escaped, so
 * `&lt;p&gt;` is a tag only once decoded. */
export function looksLikeHtml(text: string, column = ""): boolean {
  if (HTML_COLUMN.test(column)) return true;
  const tags = decodeEntities(text).match(HTML_TAG);
  return tags !== null && tags.length >= HTML_TAGS_MIN;
}

/** `text` as a snippet: whitespace collapsed, cut to SNIPPET_CHARS with a
 * marker on the cut; and when the value is HTML (looksLikeHtml), its tags
 * stripped and its entities decoded first. Entities are decoded before the
 * tags go, since an escaped `&lt;p&gt;` is a tag only once decoded, and once
 * more after, for the `&amp;nbsp;` the first pass turns into an entity.
 * Plain text keeps every character it came with, `<` and `&` included.
 * With `around` (a find's query, then its words), a text whose match lies
 * past the cut is shown as the window around it instead (firstMention). */
export function snippet(text: string, column?: string, around: readonly string[] = []): string {
  const prose = looksLikeHtml(text, column) ? decodeEntities(decodeEntities(text).replace(TAG, " ")) : text;
  const plain = prose.replace(WHITESPACE, " ").trim();
  if (plain.length <= SNIPPET_CHARS) return plain;
  // A find's words past the cut: the snippet is the window around the first
  // of them, so the text a reader is shown holds what matched.
  const at = firstMention(plain, around, SNIPPET_CHARS);
  if (at === undefined) return `${plain.slice(0, SNIPPET_CHARS)}...`;
  const start = Math.max(0, Math.min(at - SNIPPET_CHARS / 2, plain.length - SNIPPET_CHARS));
  const end = start + SNIPPET_CHARS;
  return `${start > 0 ? "..." : ""}${plain.slice(start, end)}${end < plain.length ? "..." : ""}`;
}

/** Where `word` first appears in `text` as a whole word (no letter or
 * digit either side, as the index tokenizes), ignoring case; -1 when it does
 * not. Searched on `text` itself, so the position is one in `text`. */
function wordAt(text: string, word: string): number {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").exec(text);
  return match ? match.index : -1;
}

/** Where a find's words are, for its snippet: the query as written (the
 * first of `words`) where it appears whole; else the deepest of the other
 * words' first appearances, since a find needs every word and the head shows
 * the earlier ones. Undefined when every word that appears does so within
 * `limit` (the head already shows them), or when none appears. */
function firstMention(text: string, words: readonly string[], limit: number): number | undefined {
  const shown = (at: number, word: string) => at + word.length + SNIPPET_AROUND_TAIL <= limit;
  const whole = words[0] ? wordAt(text, words[0]) : -1;
  if (whole >= 0) return shown(whole, words[0]) ? undefined : whole;
  let deepest: number | undefined;
  for (const word of words.slice(1)) {
    if (!word) continue;
    const at = wordAt(text, word);
    if (at >= 0 && !shown(at, word) && (deepest === undefined || at > deepest)) deepest = at;
  }
  return deepest;
}

/** A row as a hit: `score` first, then the key, then the other columns in
 * schema order, then the text columns as snippets, so a reader sees what
 * the row is before what it says, and a long text never buries the columns
 * after it. Cells the service omitted (nulls) stay absent. */
export function rowHit(row: RowRecord, shape: TableShape, around: readonly string[] = []): RowRecord {
  const text = new Set(shape.textColumns);
  const out: RowRecord = {};
  if (row[SCORE_COLUMN] !== undefined) out[SCORE_COLUMN] = row[SCORE_COLUMN];
  if (row[shape.keyColumn] !== undefined) out[shape.keyColumn] = row[shape.keyColumn];
  for (const name of shape.rowColumns) {
    if (name === SCORE_COLUMN || name === shape.keyColumn || text.has(name) || row[name] === undefined) {
      continue;
    }
    out[name] = row[name];
  }
  for (const name of shape.textColumns) {
    const cell = row[name];
    // A link is cited as it is: a snippet of one opens nothing.
    if (typeof cell === "string") out[name] = name === shape.linkColumn ? cell : snippet(cell, name, around);
    else if (cell !== undefined) out[name] = cell;
  }
  return out;
}

/** A row a statement returned, as a hit: `rowHit`'s order and snippets for
 * the table's own columns, then every cell the statement made that is no
 * column of the table's (an aggregate's count, an expression's alias) as it
 * came. A statement is not a projection of the table: `SELECT department,
 * COUNT(*) AS n` is a row whose answer is the alias, and a hit that carried
 * the table's columns alone would drop it. A cell named for a column the
 * hit leaves out (the vector) stays out. */
export function rowFact(row: RowRecord, shape: TableShape): RowRecord {
  const columns = new Set(shape.columns.map((c) => c.name));
  const out = rowHit(row, shape);
  for (const [name, value] of Object.entries(row)) {
    if (!(name in out) && !columns.has(name) && value !== undefined) out[name] = value;
  }
  return out;
}

/** What identifies `row`: its key, or the engine id when the key was not
 * returned. */
export function rowKey(row: RowRecord, shape: TableShape): string {
  return String(row[shape.keyColumn] ?? row[ENGINE_ID_COLUMN] ?? "");
}

// --- SQL spelling -------------------------------------------------------------------

/** `text` as a SQL string literal: quotes doubled, the only escaping a
 * literal needs and the whole of the injection surface. */
export function sqlLiteral(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/** `name` as a quoted SQL identifier, so a column named with a capital or a
 * space reaches the engine as spelled. */
export function sqlIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
