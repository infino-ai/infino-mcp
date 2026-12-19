// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Reading a table's schema for the tools: which column is the text, which is
// the vector, and turning JSON rows into rows the binding accepts.

import { embedderDim, embedMany } from "../embedding.js";

export type SchemaHandle = { schema(): { fields: Array<{ name: string; type: unknown }> } };

// When the caller doesn't name a column, infer the searchable text column.
// FTS indexes require LargeUtf8, so a LargeUtf8 column is almost certainly
// the indexed one; plain Utf8 columns are typically ids and short labels.
// Prefer LargeUtf8, fall back to the first Utf8. (An explicit `column`
// always overrides.)
export function inferTextColumn(table: SchemaHandle): string | undefined {
  const fields = table.schema().fields;
  const large = fields.find((f) => String(f.type).toLowerCase().includes("largeutf8"));
  if (large) return large.name;
  const any = fields.find((f) => String(f.type).toLowerCase().includes("utf8"));
  return any?.name;
}

/** A table whose catalog says itself which column a full-text search reads
 * by default: an index of an OpenSearch cluster (opensearch/connection.ts),
 * where a keyword and a text field are both strings and only the cluster's
 * description tells them apart. `fullTextColumn` names the column, or throws
 * with the reason when the description marks none. */
export interface FullTextHandle extends SchemaHandle {
  fullTextColumn(): string;
}

/** The full-text column `table` names itself (`FullTextHandle`), or
 * undefined for a table that leaves the pick to its types. */
export function declaredTextColumn(table: SchemaHandle): string | undefined {
  const own = (table as Partial<FullTextHandle>).fullTextColumn;
  return typeof own === "function" ? own.call(table) : undefined;
}

// A vector column as the binding's schema prints its type: a fixed-size list
// of floats, `FixedSizeList[384]<Float32>`. A `List<Utf8>` of tags or a
// fixed-size list of integers is a list and not a vector.
const VECTOR_TYPE = /^fixedsizelist\[\d+\]<float\d*>$/i;

/** Every vector column of the table, in schema order. */
export function vectorColumns(table: SchemaHandle): string[] {
  return table
    .schema()
    .fields.filter((f) => VECTOR_TYPE.test(String(f.type)))
    .map((f) => f.name);
}

// The first vector column (the vector index lives on a FixedSizeList<float32>),
// or none: a list of anything else is never taken for one.
export function inferVectorColumn(table: SchemaHandle): string | undefined {
  return vectorColumns(table)[0];
}

// Rows arrive as JSON objects keyed by column name. Before they reach the
// binding: (1) a key that is not a column is an error naming it, because the
// binding builds columns from the schema and would otherwise drop the key
// silently; (2) int64 columns need BigInt, which JSON cannot carry, so numbers
// are widened here; (3) a row with no vector gets one from its text column.
// Shared by the add and update tools.
export async function prepareRows(
  handle: SchemaHandle,
  table: string,
  rows: Array<Record<string, unknown>>,
): Promise<{ rows: Array<Record<string, unknown>>; embedded: number }> {
  const fields = handle.schema().fields as Array<{ name: string; type: unknown; nullable?: boolean }>;
  const columns = fields.map((f) => f.name);
  // A table created from a descriptor has no nullable columns, so a row that
  // omits one fails inside Arrow with a message about nullability. Name the
  // column instead. The vector column is exempt: embedRows fills it in.
  const vecCol = inferVectorColumn(handle);
  const required = fields.filter((f) => f.nullable === false && f.name !== vecCol).map((f) => f.name);
  rows.forEach((doc, i) => {
    for (const key of Object.keys(doc)) {
      if (!columns.includes(key)) {
        throw new Error(
          `document ${i}: '${key}' is not a column of this table (columns: ${columns.join(", ")})`,
        );
      }
    }
    const missing = required.filter((c) => doc[c] == null);
    if (missing.length > 0) {
      throw new Error(
        `document ${i}: missing ${missing.map((c) => `'${c}'`).join(", ")}; every column of this table is required in each row (columns: ${columns.join(", ")})`,
      );
    }
  });
  const int64 = fields.filter((f) => /int64/i.test(String(f.type))).map((f) => f.name);
  const widened =
    int64.length === 0
      ? rows
      : rows.map((doc) => {
          const out = { ...doc };
          for (const col of int64) {
            if (typeof out[col] === "number") out[col] = BigInt(Math.trunc(out[col] as number));
          }
          return out;
        });
  return embedRows(handle, widened, table);
}

// The configured embedder must produce vectors as wide as the table's vector
// column, or every vector written or searched is meaningless (and the engine
// rejects the width). Checked once per table and column, before the first
// embedding into or against it, so a mismatch names both numbers up front
// instead of surfacing as an Arrow length error.
const widthChecked = new Set<string>();
export async function assertVectorWidth(handle: SchemaHandle, table: string, vecCol: string): Promise<void> {
  const key = `${table} ${vecCol}`;
  if (widthChecked.has(key)) return;
  const field = handle.schema().fields.find((f) => f.name === vecCol);
  const width = (field?.type as { listSize?: number } | undefined)?.listSize;
  const dim = await embedderDim();
  if (typeof width === "number" && width !== dim) {
    throw new Error(
      `the embedder produces ${dim}-dimensional vectors but '${vecCol}' in '${table}' is ${width}-dimensional; ` +
        "set INFINO_MCP_EMBED_MODEL (and provider) to the model that built this table, or recreate the table",
    );
  }
  widthChecked.add(key);
}

// When a table has a vector index, fill in a missing vector for each row by
// embedding its text column, every missing vector in one batched call.
// Returns the rows and how many were embedded.
async function embedRows(
  handle: SchemaHandle,
  rows: Array<Record<string, unknown>>,
  table: string,
): Promise<{ rows: Array<Record<string, unknown>>; embedded: number }> {
  const vecCol = inferVectorColumn(handle);
  if (!vecCol) return { rows, embedded: 0 };
  const textCol = inferTextColumn(handle);
  const pending: number[] = [];
  rows.forEach((doc, i) => {
    if (doc[vecCol] == null && textCol && typeof doc[textCol] === "string") pending.push(i);
  });
  if (pending.length === 0) return { rows, embedded: 0 };
  await assertVectorWidth(handle, table, vecCol);
  const vectors = await embedMany(pending.map((i) => rows[i][textCol as string] as string));
  const out = rows.slice();
  pending.forEach((i, n) => (out[i] = { ...out[i], [vecCol]: vectors[n] }));
  return { rows: out, embedded: pending.length };
}
