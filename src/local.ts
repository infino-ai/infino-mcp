// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// A catalog's tables read by their shape, the way the Infino Cloud tools
// read a hosted table: each table's shape from the engine's own schema
// document, which says which text columns are full-text indexed (the column
// a search reads when a call names none). Nothing here writes, and there is
// no card, no grader and no check of a result: those are the service's.
//
// One thing a local table can be that a hosted one is not: its vectors can
// sit in a table of their own beside it, `<table>_vectors`, paired with it
// by the table's key. A search by meaning then ranks that table's vectors
// and returns the text table's rows (`vectors`, `searchBeside`).

import type { connect, SchemaField as EngineField } from "@infino-ai/infino";
import type { RowRecord } from "./platform/client.js";
import {
  SCORE_COLUMN,
  sqlIdentifier,
  sqlLiteral,
  tableShapeFrom,
  type SchemaField,
  type TableShape,
} from "./platform/table-shape.js";

type Db = ReturnType<typeof connect>;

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

/** The tables of a catalog, as the binding's schema documents describe
 * them, for the searches (tools/search.ts). */
export class LocalTables {
  constructor(private readonly db: Db) {}

  /** The vectors of `table` when a table beside it holds them, else null:
   * `table` has no vector column of its own, the catalog holds
   * `<table>_vectors`, and that table carries `table`'s key column and
   * exactly one column with a vector index. Read on every call, so vectors
   * added or dropped while the server runs are seen. A table that cannot be
   * read has none. */
  vectors(table: string): CompanionVectors | null {
    try {
      const { db } = this;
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
    const { db } = this;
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

  /** The shape of `table`, read from its schema document on every call: a
   * local read costs nothing worth keeping, and a table changed since is
   * read as it is. Its vector column is the one the schema indexes, which
   * this server's embedder embeds a query for. */
  shape(table: string): TableShape {
    return shapeFrom(table, this.db.schema(table).fields);
  }
}

/** The shape a table's schema document gives it. */
function shapeFrom(table: string, fields: EngineField[]): TableShape {
  return tableShapeFrom(
    table,
    fields.map((f): SchemaField => ({
      name: f.name,
      type: f.type,
      nullable: f.nullable,
      ...(f.dim !== undefined ? { dim: f.dim } : {}),
    })),
    rolesFrom(table, fields),
  );
}
