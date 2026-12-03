// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// A local catalog (a path or a bucket) read the way the Infino Cloud tools
// read a hosted table: each table's shape from the engine's own schema
// document, and a statement's rows from the binding. It is what lets
// infino_find and infino_read, and a fixed table (INFINO_MCP_TABLE), work with
// no service behind them. Nothing here writes, and there is no card, no
// grader and no check of a result: those are the service's.
//
// Two things a local table can be that a hosted one is not. Its text can sit
// in several full-text columns, so a find matches in each of them. And its
// vectors can sit in a table of their own beside it, `<table>_vectors`,
// paired with it by the table's key: a search by meaning then ranks that
// table's vectors and returns the text table's rows (`vectors`,
// `searchBeside`).
//
// The same reading serves a fixed table on Infino Cloud for an account
// without the agent tools, where the binding is all there is to read a
// table with (`LocalTables`, `remote`).

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { connect, SchemaField as EngineField } from "@infino-ai/infino";
import type { CheckedRows, RowRecord } from "./platform/client.js";
import type { FixedTextColumn } from "./platform/data.js";
import { checkFindQuery, findRows, plainTerms, type RowFindResult, type RowHit } from "./platform/rows.js";
import {
  ENGINE_ID_COLUMN,
  SCORE_COLUMN,
  rowHit,
  sqlIdentifier,
  sqlLiteral,
  tableShapeFrom,
  type SchemaField,
  type TableShape,
} from "./platform/table-shape.js";

type Db = ReturnType<typeof connect>;

// --- one connection, reopened when the catalog changed ---------------------------
//
// An open connection keeps each table as it first read it and never sees a
// later commit of another connection's, and the binding has no way to
// refresh one. A catalog another process writes is therefore read through a
// connection that is replaced when the catalog changed, and held otherwise.

/** The most directories of a catalog folder the signature below looks into.
 * A catalog with more tables is not walked before every call: it is reread
 * on the clock instead (`RECHECK_WINDOW_MS`). */
export const CATALOG_DIRS_MAX = 1024;

/** How long a held connection serves a catalog whose changes cannot be seen
 * cheaply (a bucket, or a folder past `CATALOG_DIRS_MAX`) before the next
 * call opens a new one. A commit by another process there can take this
 * long to be read. */
export const RECHECK_WINDOW_MS = 2_000;

/** Where the engine keeps its commit pointers under a catalog folder: one
 * for the catalog (the tables it holds) and one in each table's folder (the
 * table's current manifest). Each is a small file a commit replaces. */
const CATALOG_POINTER = join("_catalog", "current");
const TABLE_POINTER = join("_supertable", "current");

/** What says whether the catalog in the folder `root` changed: the identity
 * of the catalog's pointer (its inode, modification time and size: creating
 * or dropping a table replaces it) and the text of each table's pointer
 * (which names the table's manifest and its hash: an append, a delete, an
 * update and an optimize each replace it). Two readings are equal exactly
 * when no commit landed between them. It costs one directory listing and
 * one small read per table, and reads no data.
 *
 * null when the catalog cannot be read this way: `root` is not a folder (a
 * bucket), holds no catalog pointer, or holds more than `CATALOG_DIRS_MAX`
 * directories. */
export function catalogSignature(root: string): string | null {
  try {
    const dirs = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    if (dirs.length > CATALOG_DIRS_MAX) return null;
    const catalog = statSync(join(root, CATALOG_POINTER), { bigint: true });
    const parts = [`${catalog.ino}:${catalog.mtimeNs}:${catalog.size}`];
    for (const name of dirs.map((entry) => entry.name).sort()) {
      try {
        parts.push(`${name}=${readFileSync(join(root, name, TABLE_POINTER), "utf8")}`);
      } catch {
        // not a table's folder, or a dropped table's
      }
    }
    return parts.join("\n");
  } catch {
    return null;
  }
}

/** A catalog's connection, held and reused: each call returns the held one
 * unless the catalog may have changed since it was opened, and then opens
 * another. `signature` says whether it changed (`catalogSignature`), read
 * before a connection is opened, so a connection is never older than the
 * signature kept beside it; where it answers null, the held connection
 * serves for `windowMs` and the call after that opens a new one. */
export function catalogConnection<T>(
  open: () => T,
  signature: () => string | null,
  windowMs: number = RECHECK_WINDOW_MS,
  now: () => number = () => performance.now(),
): () => T {
  let held: { db: T; signature: string | null; at: number } | undefined;
  return () => {
    const seen = signature();
    if (!held || (seen === null ? now() - held.at >= windowMs : seen !== held.signature)) {
      held = { db: open(), signature: seen, at: now() };
    }
    return held.db;
  };
}

/** What the name of a table of another table's vectors ends in: the vectors
 * of `notes` are looked for in `notes_vectors`. */
export const VECTORS_SUFFIX = "_vectors";

/** A table's vectors, kept in a table of their own beside it: that table,
 * its one vector column, and the key column both tables carry, which pairs a
 * vector with its row. */
export interface CompanionVectors {
  table: string;
  column: string;
  key: string;
}

/** Reciprocal-rank fusion's damping constant, the usual 60: a row's fused
 * score is the sum of 1 / (RRF_K + rank) over the rankings that found it,
 * its rank counted from 1. */
export const RRF_K = 60;

/** How many times deeper than `k` each ranking of a fused search is read: a
 * row placed low in two rankings can still fuse above one placed high in
 * one. */
export const FUSION_DEPTH = 3;

/** The rankings of one search fused by reciprocal rank on each row's `key`:
 * the `k` best, best first, each with its fused score. Rows that tie keep
 * the order they were first met in, the rankings in the order given. */
export function fuseByRank(
  rankings: ReadonlyArray<readonly RowRecord[]>,
  key: string,
  k: number,
): Array<{ id: string; score: number }> {
  const fused = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((row, rank) => {
      const id = String(row[key]);
      fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + rank + 1));
    });
  }
  return [...fused.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, k)
    .map(([id, score]) => ({ id, score }));
}

/** The engine's numeric column types, as its schema document spells them,
 * and a number as a key's text holds it. */
const NUMERIC_TYPE = /^(?:[iu](?:8|16|32|64)|f(?:16|32|64))$/;
const NUMBER_TEXT = /^-?\d+(?:\.\d+)?(?:e[-+]?\d+)?$/i;

/** A row's key as a literal of the statement that reads the row back: bare
 * when its column is a number, a quoted string otherwise. */
const keyLiteral = (id: string, type: string | undefined): string =>
  type !== undefined && NUMERIC_TYPE.test(type) && NUMBER_TEXT.test(id) ? id : sqlLiteral(id);

/** The engine id as a find selects it: as text, since it is 32 digits and a
 * number would round it. */
const FIND_ID_ALIAS = "__infino_id";

/** The column a row names its session by, in a table of conversations or
 * traces: a table holding it and a text column reads a whole session back
 * as a document (infino_read), every row sharing the id in the order the
 * rows were written. */
export const SESSION_COLUMN = "session_id";

/** The index kinds of the engine's schema document, and the role a card
 * gives a column with neither. */
const FTS_KIND = "fts";
const VECTOR_KIND = "vector";
const SCALAR_ROLE = "scalar";

/** The roles of a table's columns as a card would give them, made from the
 * schema document: each column's role is the index it declares. Without it
 * the shape would take every long-text column for an indexed one, and a
 * table can hold long text no index covers. */
function rolesFrom(table: string, fields: EngineField[]): RowRecord {
  return {
    table,
    schema: fields.map((f) => ({
      name: f.name,
      type: f.type,
      index:
        f.index?.kind === FTS_KIND ? FTS_KIND : f.index?.kind === VECTOR_KIND ? VECTOR_KIND : SCALAR_ROLE,
    })),
  };
}

/** `shape` with its sessions as its documents, when it has no document of
 * its own and holds a session column and a text column. Every full-text
 * column makes a row's line: a row's text can sit in more than one. */
function withSessions(shape: TableShape): TableShape {
  if (shape.document || shape.primaryText === "" || !shape.columns.some((c) => c.name === SESSION_COLUMN)) {
    return shape;
  }
  return {
    ...shape,
    document: {
      pathColumn: SESSION_COLUMN,
      textColumn: shape.primaryText,
      orderColumn: null,
      textColumns: shape.textColumns,
    },
  };
}

/** The tables of a local catalog, for the tools that read rows by a table's
 * shape. Each read asks `open` for its connection: the one the server opened
 * unless the caller gives another way (index.ts gives `catalogConnection`,
 * since an open one does not see what another process wrote after it). */
export class LocalTables {
  /** No grader runs here: a find fetches only its limit. */
  readonly reranksOnRead = false;

  /** `textColumn` is the main text column the host named for one table
   * (INFINO_MCP_TEXT_COLUMN, of the fixed table): that table's shape is
   * read with it.
   *
   * `remote` says the catalog is an Infino Cloud database, read through the
   * binding's hosted transport for an account without the agent tools. The
   * shapes and the statements are the same, since the binding answers
   * `schema`, `listTables` and `querySql` there too, each call a request of
   * its own. Two things a local catalog has do not carry over, and are off:
   * no table of vectors is looked for beside a table (`vectors`), and a find
   * matches in the table's main full-text column with one statement, as the
   * service's own find does, rather than in each (`find`). Such a catalog
   * needs no reopening either: no call reads a table as an earlier one left
   * it, so the caller passes no `open`. */
  constructor(
    db: Db,
    private readonly open: () => Db = () => db,
    private readonly textColumn?: FixedTextColumn,
    private readonly remote = false,
  ) {}

  /** The catalog's tables, as it lists them now. */
  names(): string[] {
    return this.open().listTables();
  }

  /** The vectors of `table` when a table beside it holds them, else null:
   * `table` has no vector column of its own, the catalog holds
   * `<table>_vectors`, and that table carries `table`'s key column and
   * exactly one column with a vector index. Read on every call, so vectors
   * added or dropped while the server runs are seen. A table that cannot be
   * read has none. */
  vectors(table: string): CompanionVectors | null {
    if (this.remote) return null;
    try {
      const db = this.open();
      const name = `${table}${VECTORS_SUFFIX}`;
      if (!db.listTables().includes(name)) return null;
      const own = db.schema(table).fields;
      if (own.some((f) => f.type === VECTOR_KIND || f.index?.kind === VECTOR_KIND)) return null;
      const key = shapeFrom(table, own).keyColumn;
      const fields = db.schema(name).fields;
      const vector = fields.filter((f) => f.index?.kind === VECTOR_KIND && typeof f.dim === "number");
      if (vector.length !== 1 || !fields.some((f) => f.name === key)) return null;
      return { table: name, column: vector[0].name, key };
    } catch {
      return null;
    }
  }

  /** The `k` rows of `table` nearest `vector` among the vectors `beside`
   * holds for it, as the cells `projection` names, nearest first, each with
   * its distance as `score`. With `keyword`, the search is fused instead: a
   * BM25 ranking of `table` over each column `keyword` names and the ranking
   * by distance, each `k` * FUSION_DEPTH deep, fused by reciprocal rank on
   * the key the two tables share (`fuseByRank`), each row with its fused
   * score. So a row with no vector yet is still found by its words, and one
   * found by its vector alone is read from `table` by its key. A vector
   * whose row is no longer in `table` returns nothing. */
  searchBeside(
    table: string,
    beside: CompanionVectors,
    vector: number[],
    k: number,
    opts: { projection: string[]; keyword?: { columns: string[]; query: string; mode?: "or" | "and" } },
  ): RowRecord[] {
    const db = this.open();
    const { key } = beside;
    const { keyword } = opts;
    const cells = opts.projection.filter((name) => name !== SCORE_COLUMN);
    const read = [...new Set([...cells, key])];
    const depth = keyword ? k * FUSION_DEPTH : k;
    const base = db.openTable(table);
    const byWords = (keyword?.columns ?? []).map(
      (column) =>
        base.bm25Search(column, keyword!.query, depth, {
          mode: keyword!.mode,
          projection: read,
        }) as RowRecord[],
    );
    const nearest = db
      .openTable(beside.table)
      .vectorSearch(beside.column, vector, depth, { projection: [key, SCORE_COLUMN] }) as RowRecord[];
    const best = keyword
      ? fuseByRank([...byWords, nearest], key, k)
      : nearest.map((row) => ({ id: String(row[key]), score: row[SCORE_COLUMN] }));
    const rows = new Map<string, RowRecord>();
    for (const row of byWords.flat()) if (!rows.has(String(row[key]))) rows.set(String(row[key]), row);
    const missing = best.filter(({ id }) => !rows.has(id)).map(({ id }) => id);
    if (missing.length > 0) {
      const type = db.schema(table).fields.find((f) => f.name === key)?.type;
      const found = db.querySql(
        `SELECT ${read.map(sqlIdentifier).join(", ")} FROM ${sqlIdentifier(table)} ` +
          `WHERE ${sqlIdentifier(key)} IN (${missing.map((id) => keyLiteral(id, type)).join(", ")})`,
      ) as RowRecord[];
      for (const row of found) rows.set(String(row[key]), row);
    }
    return best
      .filter(({ id }) => rows.has(id))
      .map(({ id, score }) => {
        const row = rows.get(id)!;
        const out: RowRecord = {};
        for (const name of cells) if (row[name] !== undefined) out[name] = row[name];
        out[SCORE_COLUMN] = score;
        return out;
      });
  }

  /** Every row of `shape`'s table holding every token of `query` in any one
   * of its full-text columns. A table with one such column is `findRows` as
   * a hosted table has it. With several, each column is matched on its own
   * and the rows are merged by their engine id, the columns in the table's
   * order: `total` counts each row once, `column` stays the main full-text
   * column, `columns` names every column matched in, and each match says
   * which of them held the words (`matched_in`). */
  async find(shape: TableShape, query: string, limit?: number): Promise<RowFindResult> {
    const db = this.open();
    if (shape.textColumns.length <= 1 || this.remote) {
      const on = {
        reranksOnRead: false,
        querySqlChecked: async (sql: string) => ({ rows: db.querySql(sql) as RowRecord[] }),
      };
      return findRows(on, shape, query, { limit });
    }
    const kept = checkFindQuery(query, shape.primaryText, limit);
    const terms = sqlLiteral(plainTerms(query));
    const id = `CAST(${ENGINE_ID_COLUMN} AS VARCHAR) AS ${FIND_ID_ALIAS}`;
    // Each matching row's id, with the columns that held the words.
    const held = new Map<string, string[]>();
    for (const column of shape.textColumns) {
      const matched = db.querySql(
        `SELECT ${id} FROM token_match(${sqlLiteral(shape.table)}, ${sqlLiteral(column)}, ${terms}, 'and')`,
      ) as RowRecord[];
      for (const row of matched) {
        const at = String(row[FIND_ID_ALIAS]);
        held.set(at, [...(held.get(at) ?? []), column]);
      }
    }
    const first = [...held.keys()].slice(0, kept);
    const rows = new Map<string, RowRecord>();
    if (first.length > 0) {
      const found = db.querySql(
        `SELECT ${id}, ${shape.rowColumns.map(sqlIdentifier).join(", ")} FROM ${sqlIdentifier(shape.table)} ` +
          `WHERE ${ENGINE_ID_COLUMN} IN (${first.map(sqlLiteral).join(", ")})`,
      ) as RowRecord[];
      for (const row of found) rows.set(String(row[FIND_ID_ALIAS]), row);
    }
    const matches: RowHit[] = first
      .filter((at) => rows.has(at))
      .map((at) => ({ ...rowHit(rows.get(at)!, shape), matched_in: held.get(at)! }));
    return {
      query,
      table: shape.table,
      column: shape.primaryText,
      columns: shape.textColumns,
      key: shape.keyColumn,
      matches,
      total: held.size,
      ...(held.size > matches.length ? { truncated: true } : {}),
    };
  }

  /** The shape of `table`, read from its schema document on every call: a
   * local read costs nothing worth keeping, and a table changed since is
   * read as it is. Its vector column is the one the schema indexes, which
   * this server's embedder embeds a query for. */
  shape(table: string): TableShape {
    return shapeFrom(
      table,
      this.open().schema(table).fields,
      table === this.textColumn?.table ? this.textColumn.column : undefined,
    );
  }

  /** A statement's rows. */
  async querySql(sql: string): Promise<RowRecord[]> {
    return this.open().querySql(sql) as RowRecord[];
  }

  /** A statement's rows, as a read with checks answers them: the checks are
   * the service's, and none runs here. */
  async querySqlChecked(sql: string): Promise<CheckedRows> {
    return { rows: await this.querySql(sql) };
  }
}

/** The shape a table's schema document gives it, its main text column
 * `textColumn` when the host named one. */
function shapeFrom(table: string, fields: EngineField[], textColumn?: string): TableShape {
  return withSessions(
    tableShapeFrom(
      table,
      fields.map((f): SchemaField => ({
        name: f.name,
        type: f.type,
        nullable: f.nullable,
        ...(f.dim !== undefined ? { dim: f.dim } : {}),
      })),
      rolesFrom(table, fields),
      undefined,
      { textColumn },
    ),
  );
}
