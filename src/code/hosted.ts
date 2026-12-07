// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The platform client, under the names the code index's modules use. The
// client itself is this server's own (platform/client.ts); the indexer and
// its neighbours import it from here so they read the same as their source.
// The one thing added is `rowsToIpc`, which builds the Arrow IPC stream a
// locally embedded batch is appended as.

import * as arrow from "apache-arrow";
import type { JsonColumn, RowRecord } from "../platform/client.js";

export {
  PlatformDb as HostedDb,
  PlatformError as HostedError,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_COLD_START_SECS,
  type PlatformTarget as HostedTarget,
  type PlatformOptions as HostedOptions,
  type PlatformIndexes as HostedIndexes,
  type PlatformCallInfo as HostedCallInfo,
  type JsonColumn,
  type RowRecord,
  type CheckedRows,
  type ReadChecks,
} from "../platform/client.js";

/** Every column type spelling the platform's `create_table` accepts, mapped to
 * the Arrow type an appended batch must carry for it, so an IPC append matches
 * the table the same descriptors created. Text defaults to `large_utf8` on the
 * platform side, so that is what a text column declares. */
const SCALAR_TYPES: Record<string, () => arrow.DataType> = {
  utf8: () => new arrow.Utf8(),
  string: () => new arrow.Utf8(),
  large_utf8: () => new arrow.LargeUtf8(),
  large_string: () => new arrow.LargeUtf8(),
  bool: () => new arrow.Bool(),
  boolean: () => new arrow.Bool(),
  i32: () => new arrow.Int32(),
  int32: () => new arrow.Int32(),
  i64: () => new arrow.Int64(),
  int64: () => new arrow.Int64(),
  u32: () => new arrow.Uint32(),
  uint32: () => new arrow.Uint32(),
  u64: () => new arrow.Uint64(),
  uint64: () => new arrow.Uint64(),
  f32: () => new arrow.Float32(),
  float32: () => new arrow.Float32(),
  f64: () => new arrow.Float64(),
  float64: () => new arrow.Float64(),
  double: () => new arrow.Float64(),
};

/** The 64-bit integer spellings, whose values are handed to Arrow as bigint. */
const INT64_TYPES = new Set(["i64", "int64", "u64", "uint64"]);

/** Arrow's IPC streaming format, as `tableToIPC` names it. */
const IPC_STREAM = "stream";

/** The Arrow field an appended batch must carry for `column`. Nullability
 * defaults to true exactly as the platform's `create_table` defaults it: the
 * engine compares an appended batch's fields to the table's by type AND
 * nullability, so the two defaults have to agree. */
function toArrowField(column: JsonColumn): arrow.Field {
  const nullable = column.nullable ?? true;
  if (typeof column.type === "string") {
    const make = SCALAR_TYPES[column.type];
    if (!make)
      throw new Error(
        `rowsToIpc: unsupported column type ${JSON.stringify(column.type)} for "${column.name}"`,
      );
    return new arrow.Field(column.name, make(), nullable);
  }
  if (column.type.type === "vector") {
    const item = new arrow.Field("item", new arrow.Float32(), true);
    return new arrow.Field(column.name, new arrow.FixedSizeList(column.type.dim, item), nullable);
  }
  throw new Error(`rowsToIpc: embedding column "${column.name}" is filled by the platform and is never sent`);
}

/** Build one typed column. Scalars go through Arrow's builder from the row
 * values (an omitted key is a null, not the type's zero); a vector column is a
 * FixedSizeList over one flat Float32 buffer, built by hand because the builder
 * path does not take nested data. Every row must carry a full-width vector - a
 * short one would make a silently wrong index, the one unrecoverable outcome. */
function buildColumn(field: arrow.Field, column: JsonColumn, rows: RowRecord[]): arrow.Vector {
  const values = rows.map((r) => r[column.name] ?? null);
  if (typeof column.type !== "string") {
    const dim = (column.type as { dim: number }).dim;
    const flat = new Float32Array(rows.length * dim);
    values.forEach((v, i) => {
      if (!Array.isArray(v) && !(v instanceof Float32Array)) {
        throw new Error(`rowsToIpc: row ${i} has no vector for "${column.name}"`);
      }
      if (v.length !== dim) {
        throw new Error(
          `rowsToIpc: row ${i} vector for "${column.name}" has ${v.length} values, expected ${dim}`,
        );
      }
      flat.set(v as ArrayLike<number>, i * dim);
    });
    const listType = field.type as arrow.FixedSizeList;
    const child = arrow.makeData({
      type: listType.children[0].type as arrow.Float32,
      length: flat.length,
      data: flat,
    });
    const data = arrow.makeData({ type: listType, length: rows.length, nullCount: 0, child });
    return arrow.makeVector(data);
  }
  const typed = INT64_TYPES.has(column.type)
    ? values.map((v) => (v == null ? null : BigInt(v as number | bigint)))
    : values;
  return arrow.vectorFromArray(typed, field.type);
}

/** Rows as an Arrow IPC stream carrying one record batch whose schema is the
 * table's: text as `large_utf8`, line numbers as `int32`, a vector column as
 * `FixedSizeList<Float32, dim>`. Embedding columns are left out - the platform
 * fills them and rejects a batch that sends them. */
export function rowsToIpc(columns: JsonColumn[], rows: RowRecord[]): Uint8Array {
  const sent = columns.filter((c) => typeof c.type === "string" || c.type.type !== "embedding");
  const fields = sent.map(toArrowField);
  const schema = new arrow.Schema(fields);
  // The batch is assembled by hand around the declared schema. Handing the
  // columns to `new Table(schema, columns)` would let Arrow re-derive the
  // schema from the vectors when a batch is empty (every field nullable), and
  // the declared nullability is exactly what the engine checks on append.
  const children = sent.map((c, i) => {
    const vector = buildColumn(fields[i], c, rows);
    if (vector.data.length !== 1) {
      throw new Error(`rowsToIpc: column "${c.name}" built as ${vector.data.length} chunks, expected one`);
    }
    return vector.data[0];
  });
  const structData = arrow.makeData({
    type: new arrow.Struct(fields),
    length: rows.length,
    nullCount: 0,
    children,
  });
  const table = new arrow.Table(schema, new arrow.RecordBatch(schema, structData));
  return arrow.tableToIPC(table, IPC_STREAM);
}
