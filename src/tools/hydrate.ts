// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The hydrate (bulk load) tools, for Infino Cloud accounts with the features
// on: start a load of a dataset into a table of the connected database, read
// the load's record, and cancel it. The service does the loading; a call here
// returns at once with the job. Where the scope is the account, each takes
// `database`: another database of the account to load into, registered on
// the account first when it is new. A read-only server offers the load's
// record alone: reading it changes nothing, while a load and its cancel write.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  HYDRATE_FORMATS,
  HYDRATE_SOURCE_KINDS,
  hydrateBody,
  hydrateEnded,
  hydrateSource,
} from "../platform/hydrate.js";
import {
  agentErrFor,
  annotations,
  databaseArg,
  fail,
  ok,
  otherDatabase,
  reachesAccount,
  type ToolContext,
} from "./context.js";

export function registerHydrateTools(server: McpServer, ctx: ToolContext): void {
  const { hosted, data, readOnly } = ctx;
  if (!data) return;
  // The two tools that write are registered through this: not at all in
  // read-only mode, and as any tool otherwise.
  const registerWrite = (
    readOnly ? () => undefined : server.registerTool.bind(server)
  ) as McpServer["registerTool"];
  // A load goes into the connected database, or, where the scope is the
  // account, into the database the call names.
  const account = reachesAccount(ctx);
  const { READ_ONLY, ADDITIVE, DESTRUCTIVE } = annotations(hosted);
  const agentErr = agentErrFor(hosted);
  // The `database` of the two tools that follow a load.
  const jobDatabase: { database?: ReturnType<typeof databaseArg> } = account
    ? {
        database: databaseArg(
          "The database of the account the table is in, when the load named one. Absent, the connected database.",
        ),
      }
    : {};
  // Said beside a result about another database.
  const there = (other: string | undefined) => (other === undefined ? {} : { database: other });

  // A load may add, rewrite or drop its table, so what the process remembers
  // of the table's shape is dropped; a load naming no table makes one per
  // folder of its source, so every remembered shape of the database is.
  const forget = (table?: string, other?: string) => data.forget(other ?? data.database, table);

  registerWrite(
    "infino_hydrate",
    {
      title: "Load a dataset into a table of the database",
      annotations: ADDITIVE,
      description:
        "Load a dataset into a table of this database, from where it already is: a bucket prefix in object " +
        "storage that Infino Cloud reads itself (kind bucket, the service's identity granted read on it), or a " +
        "prefix already under the database's own storage (kind prefix). Those are the two sources: files on " +
        "this machine or on another host are not taken, so put them in a bucket first. Parquet, CSV, NDJSON " +
        "and Iceberg are read by their extension (format auto); documents (PDF, text) with format documents. " +
        "fts names the columns to index for the keyword searches and infino_find, embed the vector column to " +
        "add and the text columns it embeds; left out, the service picks from the data. The load runs on the " +
        "service and this returns at once with the job: infino_hydrate_status follows it. dry_run checks the " +
        "load and writes nothing. Never call it unasked: it spends the account's storage and credit." +
        (account
          ? " With `database`, the load goes into that database of the account instead of the connected " +
            "one; a database the account does not hold yet is registered first."
          : ""),
      inputSchema: {
        ...(account
          ? {
              database: databaseArg(
                "The database of the account to load into, by name. One the account does not hold yet is " +
                  "registered first (a dry run only says it would be). Absent, the connected database.",
              ),
            }
          : {}),
        table: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The table to load. Absent, one table per folder of the source, each named after its folder.",
          ),
        kind: z
          .enum(HYDRATE_SOURCE_KINDS)
          .describe("Where the data is: bucket, or prefix (under the database's storage)."),
        bucket: z.string().optional().describe("kind bucket: the bucket's name."),
        prefix: z
          .string()
          .optional()
          .describe(
            "kind bucket: the key prefix inside it (empty for the whole bucket); kind prefix: the prefix " +
              "under the database's root.",
          ),
        format: z
          .enum(HYDRATE_FORMATS)
          .optional()
          .describe("How the files are read; auto by their extension (the default here)."),
        fts: z
          .array(z.string().min(1))
          .optional()
          .describe("The text columns to index for the keyword searches and infino_find."),
        embed: z
          .object({ column: z.string().min(1), source: z.array(z.string().min(1)).min(1) })
          .optional()
          .describe("The vector column to add and the text columns it embeds."),
        no_embed: z.boolean().optional().describe("Load with no vector column."),
        chunk: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "How a long text column is cut into passages, in the service's own fields (column, max_tokens, " +
              "overlap_tokens, ...).",
          ),
        if_exists: z
          .enum(["refuse", "append"])
          .optional()
          .describe("When the table exists: refuse (the default) or append."),
        json_mode: z
          .enum(["promote", "paths"])
          .optional()
          .describe(
            "How a column of JSON documents is stored: promote (the default) gives every field a column of its " +
              "own; paths keeps the documents column alone, indexed by path with its common paths typed, read " +
              "with json_get_str, json_get_int, json_get_float, json_get_bool and json_contains. Pick paths for " +
              "documents with many or open-ended keys. A table loaded one way is appended to the same way.",
          ),
        dry_run: z.boolean().optional().describe("Check the load without writing anything."),
        notify_email: z.string().optional().describe("An address the service mails when the load ends."),
        options: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Any other field of the service's hydrate request, as the service spells it."),
      },
    },
    async ({ kind, bucket, prefix, database, ...rest }) => {
      try {
        const body = hydrateBody({ ...rest, source: hydrateSource({ kind, bucket, prefix }) });
        // A database named on the call is registered on the account when it
        // is new, before the load; a dry run registers nothing and says so.
        // A registration that fails is the call's failure: nothing is loaded.
        const other = otherDatabase(data, database);
        let into: Record<string, unknown> = {};
        if (other !== undefined && rest.dry_run) {
          const known = (await data.databases()).some((d) => d.name === other);
          into = {
            database: other,
            ...(known
              ? {}
              : {
                  database_note:
                    `${other} is not a database of this account yet; a run that is not a dry run ` +
                    "registers it first",
                }),
          };
          // The service cannot check a load into a database it does not hold.
          if (!known) return ok({ dry_run: true, ...into, request: body });
        } else if (other !== undefined) {
          into = { database: other, registered: (await data.ensureDatabase(other)) === "created" };
        }
        const t0 = performance.now();
        const answer = await data.client(other).hydrateSubmit(body);
        const tookMs = Math.round((performance.now() - t0) * 1000) / 1000;
        if (rest.dry_run) return ok({ dry_run: true, ...into, request: body, ...answer, took_ms: tookMs });
        forget(rest.table, other);
        return ok({
          ...into,
          request: body,
          ...answer,
          follow:
            `the load runs on the service; infino_hydrate_status with the table${other === undefined ? "" : " and the database"} follows it, and the table ` +
            "answers infino_sql, the searches and infino_find once its state is succeeded",
          took_ms: tookMs,
        });
      } catch (err) {
        return fail(`hydrate failed: ${agentErr(err)}`);
      }
    },
  );

  server.registerTool(
    "infino_hydrate_status",
    {
      title: "Where a load stands",
      annotations: READ_ONLY,
      description:
        "The record of the hydrate job that loads (or loaded) a table: its state (pending, running, " +
        "cancelling, stopped, succeeded, failed), the request it runs, its progress and the schema it found, " +
        "the usage billed so far, and the error when it failed. " +
        // A read-only server does not offer the load itself, so it is not named.
        (readOnly ? "Ask it again until " : "Ask it after infino_hydrate, and again until ") +
        "the state is succeeded; the table answers queries then.",
      inputSchema: {
        table: z.string().min(1).describe("The table the job loads."),
        ...jobDatabase,
      },
    },
    async ({ table, database }) => {
      try {
        const other = otherDatabase(data, database);
        const record = await data.client(other).hydrateJob(table);
        // The forget when the load was submitted is too early on its own: a
        // call made while the load ran remembered the table as it was then.
        if (hydrateEnded(record)) forget(table, other);
        return ok(other === undefined ? record : { database: other, ...record });
      } catch (err) {
        return fail(`hydrate_status failed: ${agentErr(err)}`);
      }
    },
  );

  registerWrite(
    "infino_hydrate_cancel",
    {
      title: "Stop a load, or clear an ended one",
      annotations: DESTRUCTIVE,
      description:
        "Cancel a running hydrate job (it stops at its next commit and keeps or drops the table as its " +
        "request's on_failure says), or clear the record of one that has ended so the table can be loaded " +
        "again. Only when the person asked for it.",
      inputSchema: {
        table: z.string().min(1).describe("The table the job loads."),
        ...jobDatabase,
      },
    },
    async ({ table, database }) => {
      try {
        const other = otherDatabase(data, database);
        const answer = await data.client(other).hydrateCancel(table);
        forget(table, other);
        return ok(
          answer === null
            ? { ...there(other), table, cleared: true }
            : { ...there(other), table, cancelling: answer },
        );
      } catch (err) {
        return fail(`hydrate_cancel failed: ${agentErr(err)}`);
      }
    },
  );
}
