// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// A local catalog (a path or a bucket) read the way the Infino Cloud tools
// read a hosted table: each table's shape from the engine's own schema
// document, and a statement's rows from the binding. It is what lets
// infino_find and infino_read, and a fixed table (INFINO_MCP_TABLE), work with
// no service behind them. Nothing here writes, and there is no card, no
// grader and no check of a result: those are the service's.

import type { connect, SchemaField as EngineField } from "@infino-ai/infino";
import type { CheckedRows, RowRecord } from "./platform/client.js";
import { tableShapeFrom, type SchemaField, type TableShape } from "./platform/table-shape.js";

type Db = ReturnType<typeof connect>;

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
 * shape. Every read goes through the one connection the server opened. */
export class LocalTables {
  /** No grader runs here: a find fetches only its limit. */
  readonly reranksOnRead = false;

  constructor(private readonly db: Db) {}

  /** The catalog's tables, as it lists them now. */
  names(): string[] {
    return this.db.listTables();
  }

  /** The shape of `table`, read from its schema document on every call: a
   * local read costs nothing worth keeping, and a table changed since is
   * read as it is. Its vector column is the one the schema indexes, which
   * this server's embedder embeds a query for. */
  shape(table: string): TableShape {
    const fields = this.db.schema(table).fields;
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
      ),
    );
  }

  /** A statement's rows. */
  async querySql(sql: string): Promise<RowRecord[]> {
    return this.db.querySql(sql) as RowRecord[];
  }

  /** A statement's rows, as a read with checks answers them: the checks are
   * the service's, and none runs here. */
  async querySqlChecked(sql: string): Promise<CheckedRows> {
    return { rows: await this.querySql(sql) };
  }
}
