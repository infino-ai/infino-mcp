// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// infino_list_databases, for Infino Cloud accounts with the features on: what
// the account holds beyond the connected database. Its databases with their
// tables, one database's tables, or one table's shape, read over the
// service's REST routes with the connection's own API key, which bounds what
// is listed.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { findColumns } from "../platform/rows.js";
import { agentErrFor, annotations, fail, ok, type ToolContext } from "./context.js";
import { rowCitation } from "./row-citation.js";

/** Databases whose tables one listing of the account reads: each is one
 * request to the service, all made at once. The databases past it are still
 * named, and a call naming one lists its tables. */
export const LISTED_DATABASES_MAX = 50;

export function registerDatabaseTools(server: McpServer, { hosted, data }: ToolContext): void {
  if (!data) return;
  const { READ_ONLY } = annotations(hosted);
  const agentErr = agentErrFor(hosted);

  server.registerTool(
    "infino_list_databases",
    {
      title: "The account's databases and tables, and a table's shape",
      annotations: READ_ONLY,
      description:
        "What the Infino Cloud account holds, beyond the database this server is connected to: with no " +
        "argument, every database the API key may see, with its state and its tables, and `connected` naming " +
        "the one the other tools act on; with database, that database's tables; with database and table, the " +
        "table's columns with their types, which columns are full-text indexed, the vector column and what it " +
        "embeds, and the column that names a row. Call it before the first query over another database; the " +
        "tools that take `database` then read it. For the tables a question needs in the connected database, " +
        "call infino_describe_columns with the question: it returns their cards.",
      inputSchema: {
        database: z
          .string()
          .min(1)
          .optional()
          .describe("A database of the account: its tables. With table, that table's shape."),
        table: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The table whose columns, indexes and key to return, in `database` (the connected database when absent).",
          ),
      },
    },
    async ({ database, table }) => {
      try {
        if (database === undefined && table === undefined) {
          const databases = await data.databases();
          // The tables of each, at once, through the clients that never wait
          // a cold start out: a database that is starting is said to be.
          const listed = await Promise.all(
            databases.map(async (d, i) => {
              if (i >= LISTED_DATABASES_MAX) {
                return { name: d.name, state: d.state, tables: "not listed: name it in `database`" };
              }
              try {
                return { name: d.name, state: d.state, tables: await data.tableNames(d.name) };
              } catch (err) {
                return { name: d.name, state: d.state, tables: `not listed: ${agentErr(err)}` };
              }
            }),
          );
          return ok({
            service: data.baseUrl,
            connected: data.database,
            databases: listed,
            next: "infino_list_databases with database and table gives a table's columns, text and vector columns and key",
          });
        }
        const name = data.resolve(database);
        if (table === undefined) return ok({ database: name, tables: await data.tableNames(name, true) });
        const shape = await data.shape(name, table);
        return ok({
          database: name,
          table,
          columns: shape.columns,
          text_columns: shape.textColumns,
          ...(shape.textColumnsInferred && shape.textColumns.length > 0
            ? { text_columns_inferred: true }
            : {}),
          primary_text: shape.primaryText === "" ? null : shape.primaryText,
          vector_column: shape.vectorColumn,
          ...(shape.vectorColumn ? { vector_source: shape.vectorSource } : {}),
          key_column: shape.keyColumn,
          link_column: shape.linkColumn,
          title_column: shape.titleColumn,
          list_columns: shape.listColumns,
          ...(shape.chunking ? { chunking: shape.chunking } : {}),
          how:
            `infino_sql with database "${name}" reads ${table}` +
            (shape.primaryText !== ""
              ? `; infino_find with database "${name}" and table "${table}" matches its ${findColumns(shape).join(", ")}`
              : "; no column is full-text indexed, so there is no find over it") +
            "; infino_table_card with the same database gives its statistics and sample rows.",
          cite: rowCitation(shape),
        });
      } catch (err) {
        return fail(`list_databases failed: ${agentErr(err)}`);
      }
    },
  );
}
