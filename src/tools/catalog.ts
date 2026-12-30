// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Catalog discovery and management: list, describe, create and drop.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { IndexSpec } from "@infino-ai/infino";
import { embedderDim } from "../embedding.js";
import { agentErrFor, annotations, errTextFor, fail, ok, type ToolContext } from "./context.js";
import { rowCitation } from "./row-citation.js";

// The scalar column types the binding's schema descriptor accepts. Full-text
// indexes require large_utf8, which is why the descriptor spells both string
// widths out instead of offering a single "string".
const COLUMN_TYPES = ["utf8", "large_utf8", "bool", "int32", "int64", "float32", "float64"] as const;
// Name of the vector column `vector: true` adds. Fixed so the skill, the
// searches' column inference, and the tables the server creates all agree.
const VECTOR_COLUMN = "embedding";

/** `describeTable`: false on an Infino Cloud account with the agent tools,
 * where infino_describe_columns reads a table from its card and names its
 * link column, and a table's names and types alone say nothing more. True
 * beside them where the startup check got no answer, for an account that
 * turns out not to have them. */
export function registerCatalogTools(
  server: McpServer,
  ctx: ToolContext,
  opts: { describeTable: boolean } = { describeTable: true },
): void {
  const { db, hosted, readOnly, data } = ctx;
  const agentErr = agentErrFor(hosted);
  const { READ_ONLY, ADDITIVE, ADDITIVE_IDEMPOTENT, DESTRUCTIVE } = annotations(hosted);
  const errText = errTextFor(hosted);

  // Where infino_describe_columns is offered (opts.describeTable false), the
  // tables a question needs are its to return, with their cards: a listing
  // of every table is not offered beside it.
  if (opts.describeTable)
    server.registerTool(
      "infino_list_tables",
      {
        title: "List Infino tables",
        annotations: READ_ONLY,
        description:
          "List the tables in the connected catalog. Call this first to discover what is available to search or query.",
        inputSchema: {},
      },
      async () => {
        try {
          return ok({ tables: db.listTables() });
        } catch (err) {
          return fail(`list_tables failed: ${errText(err)}`);
        }
      },
    );

  if (opts.describeTable)
    server.registerTool(
      "infino_describe_table",
      {
        title: "Describe an Infino table",
        annotations: READ_ONLY,
        description:
          "Return a table's column names and types — call before searching so you know which column to target and what " +
          "fields each result row carries. On Infino Cloud it also names the column holding each row's own link " +
          "(`link_column`) and how an answer cites a row by it (`cite`).",
        inputSchema: {
          table: z.string().describe("Table name (from infino_list_tables)."),
        },
      },
      async ({ table }) => {
        try {
          const columns = db
            .openTable(table)
            .schema()
            .fields.map((f: { name: string; type: unknown }) => ({ name: f.name, type: String(f.type) }));
          if (!data) return ok({ table, columns });
          // On Infino Cloud, which column holds each row's own link and how an
          // answer cites a row by it: what a reader opens to check the answer.
          const cite = await data.shape(undefined, table).then(
            (shape) => ({
              key_column: shape.keyColumn,
              link_column: shape.linkColumn,
              cite: rowCitation(shape),
            }),
            (err: unknown) => ({ cite: `the table's link column could not be read: ${agentErr(err)}` }),
          );
          return ok({ table, columns, ...cite });
        } catch (err) {
          return fail(`describe_table failed: ${errText(err)}`);
        }
      },
    );

  // --- catalog management ------------------------------------------------------
  // Every tool from here on writes, so a read-only server offers none of them.
  if (readOnly) return;

  server.registerTool(
    "infino_create_database",
    {
      title: "Create the database this server is connected to",
      annotations: ADDITIVE_IDEMPOTENT,
      description:
        "Provision the database named in the connection. On Infino Cloud this registers the database; on a " +
        "local path or bucket the catalog root is the database, so this is a no-op success. Idempotent: an " +
        "existing database is reported as created: false. Call it when a hosted connection answers 404.",
      inputSchema: {},
    },
    async () => {
      try {
        db.createDatabase();
        return ok({ created: true });
      } catch (err) {
        const e = err as Error & { status?: number };
        if (e?.status === 409) return ok({ created: false, note: "database already exists" });
        return fail(`create_database failed: ${errText(err, "create")}`);
      }
    },
  );

  server.registerTool(
    "infino_create_table",
    {
      title: "Create an Infino table",
      annotations: ADDITIVE,
      description:
        "Create a table from a {column: type} descriptor. Full-text (BM25) indexes go on the columns named in " +
        "'fts' (default: every large_utf8 column; the index requires that type). With vector: true the server " +
        "adds an 'embedding' column sized to its embedder and a cosine vector index on it, so semantic and hybrid " +
        "search work and rows added without a vector are embedded from their text. Every column is required in " +
        "every row you add, so declare only columns you will always fill. Give every table a stable key " +
        "column of type utf8 so rows can be replaced or removed later by predicate (e.g. key = 'doc-1'); keep " +
        "utf8 for ids and short labels and large_utf8 for the text to search, so the searches infer the right column.",
      inputSchema: {
        table: z.string().describe("Table name."),
        columns: z
          .record(z.string(), z.enum(COLUMN_TYPES))
          .describe(
            "Columns as {name: type}. large_utf8 for text to search; utf8 for a key, ids, and short labels.",
          ),
        fts: z
          .array(z.string())
          .optional()
          .describe("Columns to full-text index. Default: every large_utf8 column. Must be large_utf8."),
        vector: z
          .boolean()
          .optional()
          .describe(
            "Add an 'embedding' vector column sized to the server's embedder, with a cosine index. Default false.",
          ),
      },
    },
    async ({ table, columns, fts, vector }) => {
      try {
        const descriptor = { ...columns } as Record<string, string | { vector: number }>;
        const vectorColumns: string[] = [];
        let spec = new IndexSpec();
        if (vector) {
          if (VECTOR_COLUMN in descriptor) {
            return fail(
              `create_table: '${VECTOR_COLUMN}' is reserved for the vector column that vector: true adds; rename it.`,
            );
          }
          const dim = await embedderDim();
          descriptor[VECTOR_COLUMN] = { vector: dim };
          spec = spec.vector(VECTOR_COLUMN, dim, "cosine");
          vectorColumns.push(VECTOR_COLUMN);
        }
        const ftsColumns =
          fts ??
          Object.entries(columns)
            .filter(([, t]) => t === "large_utf8")
            .map(([n]) => n);
        for (const col of ftsColumns) {
          if (!(col in descriptor)) return fail(`create_table: fts column '${col}' is not in 'columns'.`);
          if (descriptor[col] !== "large_utf8") {
            return fail(
              `create_table: fts column '${col}' is ${descriptor[col]}; a full-text index requires large_utf8.`,
            );
          }
        }
        for (const col of ftsColumns) spec = spec.fts(col);
        const handle = db.createTable(table, descriptor, spec);
        const schema = handle
          .schema()
          .fields.map((f: { name: string; type: unknown }) => ({ name: f.name, type: String(f.type) }));
        return ok({ table, columns: schema, indexes: { fts: ftsColumns, vector: vectorColumns } });
      } catch (err) {
        const e = err as Error & { status?: number };
        if (e?.status === 409 || /already ?exists/i.test(e?.message ?? "")) {
          return fail(
            `create_table: table '${table}' already exists; inspect it with infino_describe_table.`,
          );
        }
        return fail(`create_table failed: ${errText(err, "create")}`);
      }
    },
  );

  server.registerTool(
    "infino_drop_table",
    {
      title: "Drop an Infino table",
      annotations: DESTRUCTIVE,
      description:
        "Drop a table from the catalog and, by default, delete its storage objects too. Pass purge: false to only " +
        "unregister the table and leave the bytes in place. Irreversible.",
      inputSchema: {
        table: z.string().describe("Table to drop."),
        purge: z
          .boolean()
          .optional()
          .describe(
            "Also delete the table's storage objects. Default true; false only unregisters the name.",
          ),
      },
    },
    async ({ table, purge }) => {
      try {
        const reclaim = purge ?? true;
        db.dropTable(table, reclaim);
        return ok({ table, dropped: true, purged: reclaim });
      } catch (err) {
        return fail(`drop_table failed: ${errText(err, "write")}`);
      }
    },
  );
}
