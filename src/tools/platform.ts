// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Read tools over the tables of an Infino Cloud database, for accounts with
// the auto context layer on: find and read, table_card, validate and cite.
// Each names its table; a
// table's shape (its text column, its key, whether it holds documents) is
// read from the service on the first call that needs it and kept for the
// process. Each reads the connected database, or another of the account's
// when the call names it in `database`. Find and read also run over a local
// catalog set to a table (INFINO_MCP_TABLE), and over an Infino Cloud
// database of an account without those features set to one, by the shape
// its schema gives.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AgentApiError } from "../agent-api.js";
import {
  DEFAULT_FIND_LIMIT,
  MAX_FIND_LIMIT,
  READ_LINES_CAP,
  READ_PATHS_MAX,
  RERANK_POOL_ROWS,
  findRows,
  readNextCalls,
  readRanges,
  readRows,
} from "../platform/rows.js";
import { MAP_FAMILIES, SNIPPET_CHARS, WHOLE_COLUMNS, type TableShape } from "../platform/table-shape.js";
import {
  DATABASE_NOTE,
  agentErrFor,
  annotations,
  batched,
  databaseArg,
  fail,
  ok,
  otherDatabase,
  queriesArg,
  reachesAccount,
  readOffered,
  tableArg,
  tableOf,
  type ToolContext,
} from "./context.js";
import { fixedFindDescription, fixedTableLacks } from "./table-text.js";

/** The bytes a read's numbered lines may take as sent, JSON-escaped and
 * UTF-8 encoded, before each path's share (`readBudget`). MCP clients
 * commonly show a tool result inline only up to about 50,000 bytes and hand
 * the model a preview past that, so a read stays under it and pages. */
export const READ_BUDGET_BYTES = 45_000;

/** What one document of a read's result carries besides its lines and its
 * path, as sent: its span and total, its `more`, the note on a document the
 * budget left out, and its entry in `next`. */
const READ_FILE_FIELDS_BYTES = 320;

/** The bytes the numbered lines of a read of `paths` from `table` may take:
 * the budget less each path's share (its fields, the path itself twice, in
 * its entry and in `next`, and the table `next` names), so a read naming
 * sixteen long paths stays under the limit as one naming two does. */
export function readBudget(table: string, paths: readonly string[]): number {
  const perCall = Buffer.byteLength(JSON.stringify(table));
  return paths.reduce(
    (left, path) => left - READ_FILE_FIELDS_BYTES - perCall - 2 * Buffer.byteLength(JSON.stringify(path)),
    READ_BUDGET_BYTES,
  );
}

/** A value sent as the JSON text of itself, read as the value: `"[559, 592]"`
 * as the list, `"12"` as the number. Anything else passes through for the
 * schema to judge. */
function jsonOrAsIs(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** A line number or a list of them, for a read's from and to. A list sent
 * as its JSON text (`from: "[559, 592, 623]"`, which some models send) is
 * read as the list: a schema that refused it would cost the call a turn. */
export const lineOrLines = z.preprocess(
  jsonOrAsIs,
  z.union([z.number().int().positive(), z.array(z.number().int().positive()).min(1)]),
);

/** Whether a failure says the table is not there (dropped, renamed, or
 * never made): what the process remembers of it is then forgotten, so a
 * table made again under the name is read afresh. */
function tableGone(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    (err instanceof AgentApiError && err.status === 404) ||
    /not found|does not exist|no such table|unknown table/i.test(message)
  );
}

export function registerPlatformTools(server: McpServer, ctx: ToolContext): void {
  const { hosted, data, local, scope, described } = ctx;
  // Find and read run wherever a table's shape can be read: over the service
  // on an Infino Cloud account with the features on, over the binding on a
  // local catalog or an account without them, where a fixed table is set.
  if (!data && !local) return;
  // With a fixed table (INFINO_MCP_TABLE) a call may leave `table` out.
  const pick = tableOf(ctx);
  const { READ_ONLY } = annotations(hosted);
  const agentErr = agentErrFor(hosted);
  // `database` is offered, and said, only where the scope is the account.
  const account = reachesAccount({ data, scope });
  const databaseNote = account ? DATABASE_NOTE : "";
  // infino_read is offered where a table in reach may hold documents, as
  // startup read it; nothing here names it where it is not.
  const reads = readOffered(ctx);

  // Each call reads the database it names, the connected one when it names
  // none. Each table's shape, read on the first call that names it and kept
  // by database (DataPlane): its schema, its card when it has one, and the
  // record of the load that made it. No search by meaning runs here, so the
  // service is not asked whether it embeds queries for the table's vector
  // column. A shape that could not be read is not remembered: the next call
  // asks again.
  // A local catalog's shape is read from its schema on every call.
  const shapeOf = async (table: string, database?: string): Promise<TableShape> =>
    data ? data.shape(database, table) : local!.shape(table);
  const rowsOf = (database?: string) => (data ? data.client(database) : local!);
  const failed = (tool: string, table: string, err: unknown, database?: string) => {
    if (tableGone(err)) data?.forget(database, table);
    return fail(`${tool} failed: ${agentErr(err)}`);
  };
  // Said beside a result read from another database, so it is not taken for
  // the connected one's.
  const from = (database?: string) => {
    const other = otherDatabase(data, database);
    return other === undefined ? {} : { database: other };
  };

  server.registerTool(
    "infino_find",
    {
      title: "Find exact text in a table (every row, like grep)",
      annotations: READ_ONLY,
      description:
        // Written from the fixed table's own columns where startup read them.
        ((described && fixedFindDescription(described)) ??
          "Every row of a table whose text holds every word of an exact string, like grep over a table: complete " +
            "and unranked, with the table-wide total. Matching is by the index's words - case-insensitive, whole " +
            "words, punctuation ignored - so a match holds the words, not necessarily the phrase in that order; the " +
            "literal is not checked character by character. Use it where you would grep: a name, a product, an " +
            "error code, a phrase that must appear. The words are matched in the table's full-text columns, " +
            "the main one named in the result as `column`. Each match is a row: its key (`key` names the column), the scalar " +
            `columns, and the text columns as snippets of at most ${SNIPPET_CHARS} characters; the whole row is one ` +
            "infino_sql statement away by its key. `total` counts every matching row; a result cut at `limit` says " +
            "`truncated` and gives `next_skip`, the `skip` that returns the next rows. For meaning or 'which rows are about X' use infino_hybrid_search; for counts and rankings " +
            "use infino_sql." +
            (reads
              ? " Where the table holds documents (a path column), read the ones a find names whole with " +
                "infino_read, never page one through infino_sql."
              : "")) +
        " Several finds at once: pass `queries`." +
        // A table is matched in every full-text column it has, on every
        // connection (platform/rows.ts).
        " In a table with several full-text columns the words are looked for in each, and a row matches " +
        "when one of them holds every word: `column` is then the main one, `columns` names them all, and " +
        "each match says which held the words (`matched_in`)." +
        (described ? fixedTableLacks(described, "full text") : "") +
        databaseNote,
      inputSchema: {
        ...tableArg(ctx, z.string().min(1).describe("The table to look in.")),
        query: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The exact text to find, as it appears in the rows - a name, an identifier, a phrase. One line.",
          ),
        queries: queriesArg(
          "Several exact strings in one call, found at the same time in the one table and sharing the " +
            "other arguments; the result is then `results`, one find's result per string in the same " +
            "order, each under its `query`, a failed one as its `error`. Use it in place of one call per " +
            "string. With it, `query` is not read.",
        ),
        limit: z
          .number()
          .int()
          .positive()
          .max(MAX_FIND_LIMIT)
          .default(DEFAULT_FIND_LIMIT)
          .describe("Rows one result carries at most; the result reports the total either way."),
        skip: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe(
            "Matching rows to leave out before the first one returned, to page through a find cut at `limit`: " +
              "pass the `next_skip` the last result gave. Every page comes in the same order, so pages neither " +
              "repeat nor miss a row of a table that has not changed between them. A skip past the last match " +
              "returns no matches and no `total`." +
              (data
                ? ` With \`question\`, pages follow the grader's order, which covers the first ${RERANK_POOL_ROWS} ` +
                  "matches: the page that reaches their end is cut there and says `pages_end` in place of `next_skip`, " +
                  "and a skip past them is refused. Without `question` every match can be paged."
                : ""),
          ),
        // The grader is the service's: a local catalog has none to order by.
        ...(data
          ? {
              question: z
                .string()
                .optional()
                .describe(
                  "The question you are answering, in the words it was asked. With it, the service's grader orders " +
                    "the matches for that question before they come back, and the first `limit` of that order are returned.",
                ),
            }
          : {}),
        ...(account ? { database: databaseArg() } : {}),
      },
    },
    batched("find", async ({ table: named, query, limit, skip, question, database }) => {
      const table = pick(named);
      try {
        const shape = await shapeOf(table, database);
        if (shape.primaryText === "") {
          return fail(
            `find failed: no column of ${table} is full-text indexed, so there is no find over it; ` +
              "infino_sql filters its columns",
          );
        }
        // One statement over every full-text column, on the service or over
        // the binding, which has no grader to hand the question to.
        const found = await findRows(rowsOf(database), shape, query, { limit, skip, question });
        return ok({ ...from(database), ...found });
      } catch (err) {
        return failed("find", table, err, database);
      }
    }),
  );

  // Offered only where a table in reach may hold documents (`readOffered`):
  // everywhere else the tool could only answer that there are none.
  if (reads)
    server.registerTool(
      "infino_read",
      {
        title: "Read whole documents of a table (several at once)",
        annotations: READ_ONLY,
        description:
          "The whole text of the documents named, several in one call, from a table that holds documents as " +
          "rows: a document is every row sharing a path (the table's text column named `path`, or ending in " +
          "`_path`), put in passage order and joined, each row starting a line, and comes back numbered by line. " +
          "Use it after infino_find, a search or infino_sql has named the documents you want, by their path " +
          "values, for every document at once, in place of paging one through infino_sql. from and to cut every " +
          "document to a line range; lists in both name several ranges in one call, paired in order (from " +
          "[559, 1938], to [610, 1975] reads 559-610 and 1938-1975), for the windows around several places in a " +
          `document - never one read per range. A document over ${READ_LINES_CAP} lines, or past the result's ` +
          "budget, comes back a page at a time, with `more` saying where its next page starts, and the result's " +
          "`next` lists the infino_read calls that fetch the rest of every document cut short - make them, all in " +
          "one reply. A path the table does not hold comes back as a miss beside the others. A table with no " +
          "path column holds no documents, and the call says so: read its rows with infino_sql by their key." +
          (described ? fixedTableLacks(described, "documents") : "") +
          databaseNote,
        inputSchema: {
          ...tableArg(ctx, z.string().min(1).describe("The table holding the documents.")),
          paths: z
            .array(z.string().min(1))
            .min(1)
            .max(READ_PATHS_MAX)
            .describe(
              "The documents' path values, as infino_find, a search or infino_sql returned them - every " +
                "document you want, in one call.",
            ),
          from: lineOrLines
            .optional()
            .describe(
              "First line to return, in every document named - or a list, one per range, paired with to. Default 1.",
            ),
          to: lineOrLines
            .optional()
            .describe(
              "Last line to return, in every document named - or a list, one per range, paired with from. " +
                "Default the end.",
            ),
          ...(account ? { database: databaseArg() } : {}),
        },
      },
      async ({ table: named, paths, from: first, to, database }) => {
        const table = pick(named);
        try {
          const ranges = readRanges(first, to);
          const shape = await shapeOf(table, database);
          if (!shape.document) {
            return fail(
              `read failed: ${table} has no document column (a text column named path, or ending in _path, ` +
                "beside a full-text column), so it holds no documents to read; read its rows with infino_sql by " +
                `${shape.keyColumn}`,
            );
          }
          // The calls `next` lists name the database too, so the rest of a
          // document is read from where its first page was; their share of the
          // budget grows by that much.
          const there = from(database);
          const named =
            there.database === undefined ? 0 : paths.length * Buffer.byteLength(JSON.stringify(there));
          const files = await readRows(rowsOf(database), shape, paths, {
            ranges,
            budget: readBudget(table, paths) - named,
          });
          const next = readNextCalls(files).map((call) => ({ table, ...there, ...call }));
          return ok({ table, ...there, files, ...(next.length > 0 ? { next } : {}) });
        } catch (err) {
          return failed("read", table, err, database);
        }
      },
    );

  // The card, the check of a result and the check of an answer's citations,
  // on an Infino Cloud account with the features on: routes of the service,
  // which a local catalog has none of.
  if (!data) return;

  server.registerTool(
    "infino_table_card",
    {
      title: "A table's measured shape, before the first query",
      annotations: READ_ONLY,
      description:
        "What to know about a table before its first query: its columns with their index roles, per-column " +
        "statistics (rows with a value, min, max, distinct counts) and sample rows, as Infino Cloud last " +
        "measured them from the table itself. Use it to choose columns and write a statement without " +
        "discovering the shape by trial; call it once per table, before infino_sql or a search. A wide table's " +
        `card is laid out within a budget: the ${WHOLE_COLUMNS} columns with the most values whole, and the rest ` +
        "as one entry per name family (`property_*`), which infino_describe_columns lists. A table that has " +
        "not been optimized since it was created has no card yet, and the call says so; infino_describe_table " +
        "gives its columns." +
        databaseNote,
      inputSchema: {
        ...tableArg(ctx, z.string().min(1).describe("The table to describe.")),
        tier: z
          .enum(["lean", "enriched"])
          .optional()
          .describe(
            "The card's depth: lean (the measured shape) or enriched (adds column descriptions and " +
              "synonyms). Absent, the best the service has.",
          ),
        whole: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(`Columns listed whole, most rows with a value first (default ${WHOLE_COLUMNS}).`),
        families: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `Name families the map of the remaining columns holds at most (default ${MAP_FAMILIES}).`,
          ),
        ...(account ? { database: databaseArg() } : {}),
      },
    },
    async ({ table: named, tier, whole, families, database }) => {
      const table = pick(named);
      try {
        const record = await data.client(database).tableCard(table, tier, {
          whole: whole ?? WHOLE_COLUMNS,
          families: families ?? MAP_FAMILIES,
        });
        return ok(record.card ?? record);
      } catch (err) {
        return failed("table_card", table, err, database);
      }
    },
  );

  server.registerTool(
    "infino_validate",
    {
      title: "Did this result answer this question?",
      annotations: READ_ONLY,
      description:
        "Did this result answer this question? Infino Cloud's own check, for a caller driving its own " +
        "retrieval: pass the table, the question you are answering, the statement that ran and the rows it " +
        "returned. `valid` means the rows would be accepted as answering the question's terms - no rows, an " +
        "aggregate of zeros, or rows naming nothing the question named are refused with the reason - not that " +
        "they are correct. A refusal names the question's terms that occur nowhere in the table's text " +
        "(`absent`: no query will find them, so do not search for them again) and carries a `suggestion` " +
        "statement when the one that ran should be rewritten. Sent with no rows, it is the diagnosis alone: " +
        "which of the question's terms the table holds, to check before a query. The terms are looked up in " +
        "the table's main full-text column." +
        databaseNote,
      inputSchema: {
        ...tableArg(ctx, z.string().min(1).describe("The table the statement ran over.")),
        question: z
          .string()
          .min(1)
          .describe("The question the rows are meant to answer, as the user asked it."),
        statement: z
          .string()
          .min(1)
          .describe(
            "The statement that produced the rows, as it ran - a SQL statement, or the search or find call.",
          ),
        rows: z
          .array(z.record(z.string(), z.unknown()))
          .describe(
            "The rows it returned, as objects; an empty array checks the question's terms against the table alone.",
          ),
        ...(account ? { database: databaseArg() } : {}),
      },
    },
    async ({ table: named, question, statement, rows, database }) => {
      const table = pick(named);
      try {
        const shape = await shapeOf(table, database);
        if (shape.primaryText === "") {
          return fail(
            `validate failed: no column of ${table} is full-text indexed, so there is no text to check the ` +
              "question's terms against",
          );
        }
        return ok(
          await data
            .client(database)
            .validate({ table, column: shape.primaryText, statement, rows, question }),
        );
      } catch (err) {
        return failed("validate", table, err, database);
      }
    },
  );

  server.registerTool(
    "infino_cite",
    {
      title: "Check an answer's citations before giving it",
      annotations: READ_ONLY,
      description:
        "Check a drafted answer's citations against the table its rows came from, before giving it. Over a " +
        "table whose rows each have their own link (infino_list_databases with the table names it as " +
        "`link_column`), every link written in the answer is looked up among the table's rows: `unheld` names " +
        "each link no row has - made up or copied wrong, so drop it or find the row it meant - and `held` counts " +
        "the rest. Over a table of code, the answer's `path:line` citations are checked and repaired where the " +
        "index says they belong. Where Infino Cloud runs its grading model, each cited sentence is also read " +
        "against the row or lines it cites, and `graded.doubted` names the ones they do not bear out: rewrite " +
        "those from the rows, or drop them. Call it once on the finished draft, then give the answer." +
        databaseNote,
      inputSchema: {
        ...tableArg(ctx, z.string().min(1).describe("The table the answer's rows came from.")),
        answer: z.string().min(1).describe("The drafted answer, whole, with its citations as written."),
        question: z
          .string()
          .optional()
          .describe(
            "The question the answer is for, in the words it was asked: what the grading reads it against.",
          ),
        ...(account ? { database: databaseArg() } : {}),
      },
    },
    async ({ table: named, answer, question, database }) => {
      const table = pick(named);
      try {
        const shape = await shapeOf(table, database);
        if (shape.primaryText === "") {
          return fail(
            `cite failed: no column of ${table} is full-text indexed, so there is no row text to read a ` +
              "citation against",
          );
        }
        return ok({
          ...from(database),
          ...(await data.client(database).cite({
            table,
            column: shape.primaryText,
            answer,
            ...(question ? { question } : {}),
          })),
        });
      } catch (err) {
        return failed("cite", table, err, database);
      }
    },
  );
}
