// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Document writes: add, update and delete rows.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { prepareRows } from "./columns.js";
import { annotations, errTextFor, fail, ok, timed, type ToolContext } from "./context.js";

export function registerDocumentTools(server: McpServer, { db, hosted }: ToolContext): void {
  const { ADDITIVE, DESTRUCTIVE } = annotations(hosted);
  const errText = errTextFor(hosted);

  server.registerTool(
    "infino_add_documents",
    {
      title: "Add documents to an Infino table",
      annotations: ADDITIVE,
      description:
        "Append documents (rows, as JSON objects keyed by column name) to a table; one call is one commit. " +
        "If the table has a vector index and a document omits the vector, the server embeds its text column " +
        "(a local model, no API key). Send tens of rows per call; for a whole corpus use the infino CLI or an SDK.",
      inputSchema: {
        table: z.string().describe("Table to append to."),
        documents: z
          .array(z.record(z.string(), z.any()))
          .min(1)
          .describe("Rows to append, as JSON objects keyed by column name."),
      },
    },
    async ({ table, documents }) => {
      try {
        const handle = db.openTable(table);
        const { rows, embedded } = await prepareRows(
          handle,
          table,
          documents as Array<Record<string, unknown>>,
        );
        const { tookMs } = timed(() => handle.append(rows));
        return ok({
          table,
          appended: rows.length,
          embedded,
          took_ms: tookMs,
          verify: `infino_count or a search on '${table}' shows the new rows`,
        });
      } catch (err) {
        return fail(`add_documents failed: ${errText(err, "write")}`);
      }
    },
  );

  server.registerTool(
    "infino_update_documents",
    {
      title: "Update documents in an Infino table",
      annotations: DESTRUCTIVE,
      description:
        "Replace the rows matching a SQL predicate with new documents, 1:1; the number of matched rows must equal " +
        "the number of replacement documents. As with add, a row that omits its vector has it embedded from the text " +
        "column (local model, no API key). Requires durable storage (not memory://).",
      inputSchema: {
        table: z.string().describe("Table to update."),
        predicate: z
          .string()
          .describe("SQL predicate selecting the rows to replace, e.g. \"status = 'draft'\"."),
        documents: z
          .array(z.record(z.string(), z.any()))
          .min(1)
          .describe("Replacement rows, as JSON objects keyed by column name (one per matched row)."),
      },
    },
    async ({ table, predicate, documents }) => {
      try {
        const handle = db.openTable(table);
        const { rows, embedded } = await prepareRows(
          handle,
          table,
          documents as Array<Record<string, unknown>>,
        );
        const stats = handle.update(predicate, rows);
        return ok({ table, predicate, ...stats, embedded });
      } catch (err) {
        return fail(`update_documents failed: ${errText(err, "write")}`);
      }
    },
  );

  server.registerTool(
    "infino_delete_documents",
    {
      title: "Delete documents from an Infino table",
      annotations: DESTRUCTIVE,
      description:
        "Delete the rows matching a SQL predicate, e.g. \"status = 'spam'\". Returns how many rows matched and were " +
        "removed. Check the predicate first with infino_count or infino_sql. Requires durable storage (not memory://).",
      inputSchema: {
        table: z.string().describe("Table to delete from."),
        predicate: z
          .string()
          .describe("SQL predicate selecting the rows to delete, e.g. \"status = 'spam'\"."),
      },
    },
    async ({ table, predicate }) => {
      try {
        const stats = db.openTable(table).delete(predicate);
        return ok({ table, predicate, ...stats });
      } catch (err) {
        return fail(`delete_documents failed: ${errText(err, "write")}`);
      }
    },
  );
}
