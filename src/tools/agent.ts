// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The agent tools, for Infino Cloud accounts with the agent routes on:
// describe_columns, join_keys and, when asked for, ask.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DESCRIBE_COLUMNS_LIMIT, columnMatcher, noCard, type AgentApi } from "../agent-api.js";
import {
  DATABASE_NOTE,
  agentErrFor,
  annotations,
  databaseArg,
  errTextFor,
  fail,
  ok,
  otherDatabase,
  reachesAccount,
  type ToolContext,
} from "./context.js";
import { rowCitation } from "./row-citation.js";

export function registerAgentTools(
  server: McpServer,
  ctx: ToolContext,
  agentApi: AgentApi,
  askTool: boolean,
): void {
  const { db, hosted, data, scope } = ctx;
  const { READ_ONLY } = annotations(hosted);
  const errText = errTextFor(hosted);
  const agentErr = agentErrFor(hosted);
  // Where the account's other databases are reached, the two reads here take
  // `database`; without it each asks the connected database as it always has.
  const account = reachesAccount({ data, scope });
  const databaseNote = account ? DATABASE_NOTE : "";

  server.registerTool(
    "infino_describe_columns",
    {
      title: "A table's column entries, by name or name family",
      annotations: READ_ONLY,
      description:
        "List a table's column entries from its card, as Infino Cloud last computed them from the table itself: " +
        "type, index role, rows with a value, distinct count, range and most frequent values. A wide table has " +
        "many columns; call this with a column's name, or a family " +
        "prefix such as `property_*`, before a statement names one of them. Returns how many columns matched " +
        "and the first 40 by rows with a value, or `limit` of them. A table with no card yet is answered from " +
        "its schema, names and types only, with `card: false`. With `question`, the matching columns that " +
        "question needs come first, and `pattern` may be left out to rank every column. With `question` and no " +
        "table, the cards of the tables the question needs, best first: call it that way first, before searching." +
        databaseNote,
      inputSchema: {
        table: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The table to describe. With a `question` and no table, the question is asked across the database " +
              "instead: the result is `cards`, the cards of the tables the question needs.",
          ),
        pattern: z
          .string()
          .min(1)
          .optional()
          .describe(
            "A column name, matched whole; `*` matches any run of characters, for a prefix (`property_*`) " +
              "or a word anywhere in the name (`*monthly*`); or `*` for every column. Case does not matter. " +
              "Needed unless `question` is given; every column when it is and this is absent.",
          ),
        question: z
          .string()
          .optional()
          .describe(
            "What you need the columns for, in a sentence: the matching columns that question needs come " +
              "first, best first, the rest after by rows with a value, and the result carries the service's " +
              "`note` on the order when it gives one. Absent, the columns come by rows with a value alone.",
          ),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Entries to list, most rows with a value first (default 40)."),
        ...(account ? { database: databaseArg() } : {}),
      },
    },
    async ({ table: namedTable, pattern: named, limit, question, database }) => {
      const asked = question?.trim() || undefined;
      if (named === undefined && !asked) {
        return fail("describe_columns needs `pattern`, or `question` (what you need the columns for)");
      }
      const other = otherDatabase(data, database);
      const there = other === undefined ? {} : { database: other };
      // A question and no table: the cards of the tables the question needs,
      // ranked and laid out by the service, as SuperGrep's describe_columns
      // answers it. A database of one table is described as that table.
      let table = namedTable;
      if (table === undefined) {
        if (!asked)
          return fail("describe_columns needs `table`, or `question` (what you need the columns for)");
        if (!data) return fail("describe_columns needs `table` on this connection");
        try {
          const names = await data.tableNames(other);
          if (names.length !== 1) {
            const rendered = await data.quick(other).tableCards(names, undefined, asked);
            let cards: unknown = rendered.cards;
            try {
              cards = JSON.parse(rendered.cards);
            } catch {
              // Not JSON: handed over as it came.
            }
            return ok({
              ...there,
              question: asked,
              cards,
              ...(rendered.note ? { note: rendered.note } : {}),
            });
          }
          table = names[0]!;
        } catch (err) {
          return fail(`describe_columns failed: ${agentErr(err)}`);
        }
      }
      // Which column holds each row's own link and how an answer cites a
      // row by it: what a reader opens to check the answer.
      const citeOf = (name: string) =>
        data
          ? data.shape(other, name).then(
              (shape) => ({
                key_column: shape.keyColumn,
                link_column: shape.linkColumn,
                cite: rowCitation(shape),
              }),
              (err: unknown) => ({ cite: `the table's link column could not be read: ${agentErr(err)}` }),
            )
          : Promise.resolve({});
      const pattern = named ?? "*";
      const lookup = { pattern, limit, ...(asked ? { question: asked } : {}) };
      try {
        const record =
          other === undefined
            ? await agentApi.describeColumns(table, lookup)
            : await data!.quick(other).tableCard(table, undefined, lookup);
        const card = (record.card ?? record) as { schema?: unknown };
        const columns = Array.isArray(card.schema) ? card.schema : [];
        const matched = typeof record.matched === "number" ? record.matched : columns.length;
        // What the service says of the order it gave the columns for the question.
        const note = asked && typeof record.note === "string" ? { note: record.note } : {};
        return ok({
          table,
          ...there,
          pattern,
          matched,
          listed: columns.length,
          columns,
          ...note,
          ...(await citeOf(table)),
        });
      } catch (err) {
        if (!noCard(err)) return fail(`describe_columns failed: ${agentErr(err)}`);
      }
      // No card for the table yet: answer from its schema.
      try {
        const matches = columnMatcher(pattern);
        // The binding reaches the connected database alone, so another
        // database's schema is read from the service.
        const fields =
          other === undefined
            ? db.openTable(table).schema().fields
            : ((await data!.quick(other).schema(table)) as unknown as { name: string; type: unknown }[]);
        const all = fields
          .map((f: { name: string; type: unknown }) => ({ name: f.name, type: String(f.type) }))
          .filter((c: { name: string }) => matches(c.name));
        const columns = all.slice(0, limit ?? DESCRIBE_COLUMNS_LIMIT);
        return ok({
          table,
          ...there,
          pattern,
          matched: all.length,
          listed: columns.length,
          columns,
          card: false,
          ...(await citeOf(table)),
        });
      } catch (err) {
        return fail(`describe_columns failed: ${other === undefined ? errText(err) : agentErr(err)}`);
      }
    },
  );

  server.registerTool(
    "infino_join_keys",
    {
      title: "The keys two or more tables join on, found on their values",
      annotations: READ_ONLY,
      description:
        "The keys the named tables join on, found by Infino Cloud on the tables' values, never by matching " +
        "column names: which columns hold each other's values, and through which expression where they meet " +
        "only through one. Each join comes back with its two sides, the share of the referencing side's values " +
        "found on the other, and `predicate`, the ON clause ready to paste into infino_sql. Call it before " +
        "writing a statement across tables. When a table has no card yet there are no keys (`card: false`): " +
        "write the join from infino_describe_columns, and infino_sql runs it as written. A call may ask a " +
        "language model, and so spend model tokens on the account." +
        databaseNote,
      inputSchema: {
        tables: z.array(z.string().min(1)).min(2).max(8).describe("The tables the statement will span."),
        ...(account ? { database: databaseArg() } : {}),
      },
    },
    async ({ tables, database }) => {
      const other = otherDatabase(data, database);
      try {
        if (other !== undefined)
          return ok({ database: other, ...(await data!.quick(other).joinKeys(tables)) });
        return ok(await agentApi.joinKeys(tables));
      } catch (err) {
        if (!noCard(err)) return fail(`join_keys failed: ${agentErr(err)}`);
        // A table with no card yet has no keys found on its values: the join is
        // written from the regular API's columns and infino_sql runs it unchecked.
        return ok({
          joins: [],
          card: false,
          note:
            `No keys yet: ${agentErr(err)}. Write the join on columns from infino_describe_columns; ` +
            "infino_sql runs it as written.",
        });
      }
    },
  );

  if (askTool) {
    server.registerTool(
      "infino_ask",
      {
        title: "Ask a question of the data: one retrieval, the rows back",
        annotations: READ_ONLY,
        description:
          "Ask a question about this database in plain language. A retrieval agent on Infino Cloud reads the " +
          "tables' cards, chooses and runs the searches and SQL itself (joins included), checks the result " +
          "against the question, and returns the rows it found (`facts`), the statement whose rows answer the " +
          "question (`statement`), and how many rows that statement returned (`coverage`). It never writes a " +
          "summary: read the rows, and reuse `statement` with infino_sql to go further. Use it for any question " +
          "that is not one statement you already know how to write: where a value lives, which column holds a " +
          "name, counts and rankings across tables. Several asks in one reply run at the same time. When the " +
          "database holds several tables and the question is about one or a few, name them in `table` or " +
          "`tables`. Each ask runs a model loop on the service: it takes seconds to a few minutes and its model " +
          "calls are billed to the account, so when you already know the statement, run it with infino_sql " +
          "instead. A loop that found no answer still returns, with `terminate` saying why; if an ask comes back " +
          "thin, rephrase it, narrower or broader, and ask again.",
        inputSchema: {
          question: z
            .string()
            .min(1)
            .describe(
              "The question, about the data, in plain language. Its names, numbers and quoted terms are what " +
                "the result is checked for, so put only the question here.",
            ),
          table: z.string().min(1).optional().describe("The one table the question is about."),
          tables: z
            .array(z.string().min(1))
            .min(1)
            .max(8)
            .optional()
            .describe("The few tables the question is about, which the agent may join."),
          k: z.number().int().min(1).max(1000).optional().describe("Rows to return at most (default 10)."),
          context: z
            .string()
            .optional()
            .describe(
              "Anything the agent should know beside the question (a convention, a definition); not checked for.",
            ),
          maxWallSecs: z
            .number()
            .int()
            .min(10)
            .max(600)
            .optional()
            .describe("A shorter time budget in seconds than the service's own, for a cheaper, faster ask."),
        },
      },
      async (request) => {
        try {
          return ok(await agentApi.ask(request));
        } catch (err) {
          return fail(`ask failed: ${agentErr(err)}`);
        }
      },
    );
  }
}
