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
  RESULT_CHAR_BUDGET,
  type ToolContext,
  sentSize,
} from "./context.js";
import { rowCitation } from "./row-citation.js";
import { fetchCard } from "../platform/table-shape.js";
import {
  AGENT_CARD_TIER,
  DESCRIBE_COLUMNS_DESCRIPTION,
  DESCRIBE_COLUMNS_PATTERN_PARAM,
  DESCRIBE_COLUMNS_QUESTION_PARAM,
  PREFER_SEVERAL_ASKS,
  TARGETED_ASKS,
} from "./supergrep-text.js";

/** The most tables named under a question's `other_tables`. */
export const OTHER_TABLES_SHOWN = 5;

/** The cards of a question with at most OTHER_TABLES_SHOWN of the tables the
 * ranking did not pick, the first the service lists; `more` counts the rest.
 * The service names every one, and on a database of many tables their lines
 * alone pass the result budget and leave no room for a card. */
function fewOtherTables(result: Record<string, unknown>): Record<string, unknown> {
  const cards = result.cards as { other_tables?: unknown } | undefined;
  const other = cards?.other_tables as { tables?: unknown } | undefined;
  if (!Array.isArray(other?.tables) || other.tables.length <= OTHER_TABLES_SHOWN) return result;
  const more = other.tables.length - OTHER_TABLES_SHOWN;
  const other_tables = { ...other, tables: other.tables.slice(0, OTHER_TABLES_SHOWN), more };
  return { ...result, cards: { ...cards, other_tables } };
}

/** The cards of a question held to the result budget (RESULT_CHAR_BUDGET),
 * so the client hands them to the model instead of keeping them in a file.
 * The service ranks the tables for the question, most relevant first: they
 * are kept whole in that order while they fit, and the first that does not
 * fit keeps the columns that do, leaving its joins out when they leave no
 * room for a column. Every table left out, and every column (and the joins)
 * of the one cut, is named in `left_out` with the call that returns it, so
 * the whole card is a call away. Cards that are not the service's list of
 * tables come as they are. The tables the ranking did not pick are cut to a
 * few first (fewOtherTables), whatever the size. */
export function fitCards(sent: Record<string, unknown>): Record<string, unknown> {
  const result = fewOtherTables(sent);
  if (sentSize(result) <= RESULT_CHAR_BUDGET) return result;
  const cards = result.cards as { tables?: unknown } | undefined;
  if (!cards || typeof cards !== "object" || !Array.isArray(cards.tables)) return result;
  const tables = cards.tables as Record<string, unknown>[];
  const nameOf = (table: Record<string, unknown>) => String(table.table ?? "");
  const call = (name: string) => `infino_describe_columns with table "${name}" and your question`;
  const kept: Record<string, unknown>[] = [];
  // Every table counted as left out first, so a table kept frees its entry
  // and the size measured is always the size sent.
  const leftOut: {
    table: string;
    columns?: string[];
    call: string;
    joins?: string[];
    joins_call?: string;
  }[] = tables.map((t) => ({
    table: nameOf(t),
    call: call(nameOf(t)),
  }));
  const shaped = () => ({ ...result, cards: { ...cards, tables: kept }, left_out: leftOut });
  const fits = () => sentSize(shaped()) <= RESULT_CHAR_BUDGET;
  for (const table of tables) {
    const name = nameOf(table);
    const entry = leftOut.shift()!;
    kept.push(table);
    if (fits()) continue;
    kept.pop();
    // The first table that does not fit whole keeps the columns that do.
    const schema = Array.isArray(table.schema) ? (table.schema as Record<string, unknown>[]) : [];
    const part: Record<string, unknown> = { ...table, schema: [] as unknown[] };
    const columns = schema.map((c) => String(c.name ?? ""));
    leftOut.unshift({ ...entry, columns });
    kept.push(part);
    // A wide table's joins can outweigh its columns: when they leave no room
    // for one, they are left out and named with the call that returns them.
    const joined = Array.isArray(table.joins) && table.joins.length > 0;
    const leaveJoinsOut = () => {
      delete part.joins;
      const others = [
        ...new Set(
          (table.joins as Record<string, unknown>[])
            .flatMap((j) => [j.from_table, j.to_table])
            .filter((t): t is string => typeof t === "string" && t !== name),
        ),
      ];
      leftOut[0] = {
        ...leftOut[0]!,
        joins: others,
        joins_call: `infino_join_keys with tables ["${name}", "<a table in joins>"]: the keys the two join on`,
      };
    };
    // The columns that fit, in the card's order, up to the first that does not.
    const keepColumns = () => {
      for (const column of schema) {
        (part.schema as unknown[]).push(column);
        columns.shift();
        if (!fits()) {
          (part.schema as unknown[]).pop();
          columns.unshift(String(column.name ?? ""));
          break;
        }
      }
    };
    if (!fits() && joined) leaveJoinsOut();
    keepColumns();
    // Joins that fit alone can still leave no room for the first column.
    if ((part.schema as unknown[]).length === 0 && joined && "joins" in part) {
      leaveJoinsOut();
      keepColumns();
    }
    if ((part.schema as unknown[]).length === 0) {
      kept.pop();
      leftOut[0] = entry;
    } else if (columns.length === 0) {
      // Every column kept: what is left to name is the joins, if they were left out.
      if (leftOut[0]!.joins === undefined) leftOut.shift();
      else delete leftOut[0]!.columns;
    }
    break;
  }
  return leftOut.length === 0 ? { ...result, cards: { ...cards, tables: kept } } : shaped();
}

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
      title: "A table's column entries, whole, by name or family",
      annotations: READ_ONLY,
      description: DESCRIBE_COLUMNS_DESCRIPTION + databaseNote,
      inputSchema: {
        question: z.string().optional().describe(DESCRIBE_COLUMNS_QUESTION_PARAM),
        table: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The table: one of the tables in the database. Absent with a question: the cards of the tables " +
              "the question needs.",
          ),
        tables: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe(
            "With a question and no table: rank only these tables' cards. Each entry is a table's " +
              "name or a pattern where `*` matches any run of characters (`prod_*`); case does not " +
              "matter. Pass it when the question is about one set of tables, such as one environment, " +
              "tenant or source named in the tables' names, so that tables from other sets with the " +
              "same kind of data are not ranked. Absent: every table in the database is ranked.",
          ),
        pattern: z.string().min(1).optional().describe(DESCRIBE_COLUMNS_PATTERN_PARAM),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Entries to list, most rows with a value first (default 40)."),
        ...(account ? { database: databaseArg() } : {}),
      },
    },
    async ({ table: namedTable, tables: scope, pattern: named, limit, question, database }) => {
      const asked = question?.trim() || undefined;
      // `tables` scopes the ranking of a question's cards; with `table` there
      // is no ranking for it to scope, so the two together are refused.
      if (scope !== undefined && namedTable !== undefined) {
        return fail("describe_columns takes `table` or `tables`, not both");
      }
      if (scope !== undefined && !asked) {
        return fail("describe_columns needs `question` with `tables`");
      }
      // A table alone lists its columns, every one matched (`*`).
      if (named === undefined && !asked && namedTable === undefined) {
        return fail("describe_columns needs `table`, or `question` (what you need the columns for)");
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
          let names = await data.tableNames(other);
          if (scope !== undefined) {
            // Every entry must match a table: one that matches none is named,
            // never dropped, so a mistyped scope does not rank the rest alone.
            const unmatchedIn = (listed: string[]) =>
              scope.filter((entry) => !listed.some(columnMatcher(entry)));
            let unmatched = unmatchedIn(names);
            // A table the kept list lacks may have been made since it was
            // read, so the list is read once more before an entry is refused.
            if (unmatched.length > 0) {
              names = await data.tableNames(other, true);
              unmatched = unmatchedIn(names);
            }
            if (unmatched.length > 0) {
              return fail(
                `describe_columns: no table matches ${unmatched.map((e) => `\`${e}\``).join(", ")}` +
                  (other === undefined ? "" : ` in database ${other}`),
              );
            }
            const matchers = scope.map(columnMatcher);
            names = names.filter((name) => matchers.some((match) => match(name)));
          }
          if (names.length !== 1) {
            const rendered = await data.quick(other).tableCards(names, AGENT_CARD_TIER, asked);
            let cards: unknown = rendered.cards;
            try {
              cards = JSON.parse(rendered.cards);
            } catch {
              // Not JSON: handed over as it came.
            }
            return ok(
              fitCards({
                ...there,
                question: asked,
                cards,
                // Tables with no card yet: describe_columns with the table
                // answers from its schema.
                ...(rendered.missing.length > 0 ? { missing: rendered.missing } : {}),
                ...(rendered.vocabulary ? { vocabulary: rendered.vocabulary } : {}),
                ...(rendered.note ? { note: rendered.note } : {}),
              }),
            );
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
            : await fetchCard(
                data!.quick(other),
                table,
                AGENT_CARD_TIER,
                (line) => console.error(line),
                lookup,
              );
        const card = (record.card ?? record) as { schema?: unknown; data_source?: { rules?: unknown } };
        const columns = Array.isArray(card.schema) ? card.schema : [];
        const matched = typeof record.matched === "number" ? record.matched : columns.length;
        // What the service says of the order it gave the columns for the question.
        const note = asked && typeof record.note === "string" ? { note: record.note } : {};
        // The dataset's rules the card carries for this table, word for word:
        // what its data cannot say about itself, such as how its rows are
        // counted and what its flags exclude.
        const given = card.data_source?.rules;
        const texts = Array.isArray(given) ? given.filter((r): r is string => typeof r === "string") : [];
        const rules = texts.length > 0 ? { rules: texts } : {};
        return ok({
          table,
          ...there,
          pattern,
          matched,
          listed: columns.length,
          columns,
          ...rules,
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
        title: "Ask the database: one retrieval, the rows back",
        annotations: READ_ONLY,
        description:
          // SuperGrep's ask text, word for word, its tool names mapped and its
          // code wording (repository, path:line, files, `under`) said of a
          // database's tables and rows.
          "Ask the database a question or task in plain language: a read-only retrieval subagent " +
          "on the platform chooses and runs the searches itself - keyword, hybrid, vector and SQL, as the " +
          "question needs - over the database's tables and returns the rows it found (`facts`), " +
          "plus aggregate rows (counts, rankings) and the SQL whose rows answer the question (`statement`) - " +
          "never a summary. " +
          "Use it for most questions, before your own infino_sql or search. " +
          `${PREFER_SEVERAL_ASKS} ${TARGETED_ASKS} ` +
          "A question that spans tables is one ask per part: follow up from the rows they return. " +
          "Leave `table` and `tables` out unless a result has already named the table: the ask reads the " +
          "tables' cards and picks the tables itself. If an ask did not bring back what " +
          "you wanted, rephrase it - more specific, or broader - and ask again; a second ask is cheaper than " +
          "reading the rows yourself. Every row holding one exact string is infino_find's. Answer from the rows and " +
          "cite each row by its link.",
        inputSchema: {
          question: z
            .string()
            .min(1)
            .describe(
              "One targeted question or task, in plain language: what you need back, not your whole task.",
            ),
          table: z
            .string()
            .min(1)
            .optional()
            .describe("The one table the question is about, only when a result has already named it."),
          tables: z
            .array(z.string().min(1))
            .min(1)
            .max(8)
            .optional()
            .describe(
              "The few tables the question is about, which the agent may join, only when a result has already " +
                "named them.",
            ),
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
