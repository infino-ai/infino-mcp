// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Retrieval over one table: semantic, keyword and hybrid search, the unranked
// token and exact filters, and the keyword count. On an Infino Cloud account
// with the agent tools on, a hybrid search given the question it serves is
// run by the service, which orders the hits for that question.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentApi } from "../agent-api.js";
import { embed } from "../embedding.js";
import { LocalTables, type CompanionVectors } from "../local.js";
import type { PlatformDb, RowRecord } from "../platform/client.js";
import { resolveTableShape, type TableShape } from "../platform/table-shape.js";
import {
  assertVectorWidth,
  declaredTextColumn,
  inferTextColumn,
  vectorColumns,
  type SchemaHandle,
} from "./columns.js";
import { searchLeadText } from "./supergrep-text.js";
import {
  agentErrFor,
  annotations,
  batched,
  databaseArg,
  errTextFor,
  fail,
  ok,
  otherDatabase,
  queryArgs,
  reachesAccount,
  timed,
  type ToolContext,
} from "./context.js";

// Build the returned-column projection for a search hit. A caller-supplied
// `columns` list is honored so clients can retrieve the fields they need
// (e.g. a path + line range to cite), with `_id` and `score` always appended
// so every hit keeps its id and ranking score, and the table's link and
// title columns (`cite`) so every hit can be cited as its link. Defaults to
// the (searched) text column plus those.
function searchProjection(
  columns: string[] | undefined,
  textCol: string | undefined,
  cite: readonly string[] = [],
): string[] {
  const base = columns && columns.length > 0 ? columns : textCol ? [textCol] : [];
  return [...new Set([...base, ...cite, "_id", "score"])];
}

// The columns a batch asked for `links` names as the ask's projection: the
// row's key, so it can still be joined and cited, then its link and title.
// The engine's own row id is not a column of the table and is left out.
function linkProjection(shape: TableShape): string[] {
  return [shape.keyColumn, ...citeColumns(shape)].filter((c) => c && c !== "_id");
}

// The columns a hit of a table of this shape is cited by: its link column and
// the title that is the link's text. None where the table has no link column.
function citeColumns(shape: TableShape): string[] {
  return shape.linkColumn ? [shape.linkColumn, ...(shape.titleColumn ? [shape.titleColumn] : [])] : [];
}

// What a hit's `score` means differs per tool, and the direction flips: the
// engine reports vector kNN as a distance and BM25/RRF as relevance. Every
// search response says which, so a client never ranks or thresholds backwards.
const SCORE_KIND = {
  semantic: "distance: lower is closer, 0 is an identical vector",
  keyword: "bm25 relevance: higher is better",
  hybrid: "reciprocal-rank fusion of keyword and semantic ranks: higher is better",
  graded:
    "ordered by the service's grader, best first; score is how well the row answers the question, in " +
    "percent: higher is better. A row with no score came without a grade",
} as const;

/** The sentence a tool that embeds a query gains on an Infino Cloud account
 * with the features on, where the service may embed it instead. */
const SERVICE_EMBEDS_NOTE =
  " On Infino Cloud, the query for a table the service embedded is embedded by the service, with the " +
  "model that filled the table, not by this server.";

/** Whether a hit carries the table's link and title columns beyond the
 * columns asked for, so it can be cited as its link: only when asked for. */
const LINKS_PARAM = z
  .boolean()
  .optional()
  .describe(
    "true: each hit also carries the table's link column (each row's own permalink or URL) and its title, so " +
      "a row can be cited as a link. Pass it when the answer will cite rows.",
  );

/** What the three ranked searches say of `queries`, in their descriptions
 * and on the argument, on every kind of connection. */
const SEVERAL_SEARCHES = " Several searches at once: pass `queries`.";
const SEARCH_QUERIES_PARAM =
  "Several queries in one call, run at the same time over the one table and sharing the other arguments; " +
  "the result is then `results`, one search's result per query in the same order, each under its `query`, " +
  "a failed one as its `error`. Use it in place of one call per query. With it, `query` is not read.";

/** A keyword mode as the service's routes spell it. */
const wireMode = (mode: "or" | "and" | undefined): "Or" | "And" => (mode === "and" ? "And" : "Or");

// The card tier a table's shape is read from: the measured one, which every
// optimized table has and which carries the index roles.
const SHAPE_CARD_TIER = "lean";

/** `agent` is the Infino Cloud client of an account with the agent tools on,
 * or null on every other connection, where each tool is as it always was. */
export function registerSearchTools(
  server: McpServer,
  ctx: ToolContext,
  agent: AgentApi | null = null,
): void {
  const { db, hosted, data, scope } = ctx;
  // `database` is offered, and said, only where the scope is the account.
  const account = reachesAccount({ data, scope });
  const { READ_ONLY } = annotations(hosted);
  const errText = errTextFor(hosted);
  const agentErr = agentErrFor(hosted);
  // Each table's shape as the service describes it (its full-text column,
  // the vector column the service fills), read on the first search that
  // needs it. The read asks the service, once, whether it embeds a query
  // for the table's vector column: a column this server's embedder filled
  // is not one it does, and the search is then ranked by keywords alone
  // rather than refused.
  const shapes = new Map<string, Promise<TableShape>>();
  const shapeOf = (table: string): Promise<TableShape> => {
    let shape = shapes.get(table);
    if (!shape) {
      shape = resolveTableShape(agent!.rows, table, SHAPE_CARD_TIER, undefined, true);
      shapes.set(table, shape);
    }
    return shape;
  };

  // A hybrid search the service runs, for a caller that gave the question it
  // is answering: the service embeds the query with the model that filled
  // the table's vector column, fuses that with BM25, and its grader orders a
  // wider pool for the question, returning the first `k`. A table with no
  // vector column the service fills is ranked by BM25 alone. Then, when the
  // caller asked (`expand`), the rows the service's graph links to the hits.
  // With `database`, another database of the account is searched, through
  // its own client and its own remembered shape (DataPlane).
  async function searchForQuestion(
    api: AgentApi,
    question: string,
    args: {
      table: string;
      query: string;
      k: number;
      column?: string;
      vectorColumn?: string;
      columns?: string[];
      links?: boolean;
      expand?: boolean;
      database?: string;
    },
  ) {
    const { table, query, k, database } = args;
    const rowsOf = database === undefined ? api.rows : data!.client(database);
    try {
      const shape =
        database === undefined
          ? await shapeOf(table)
          : await data!.shape(database, table, { checkVector: true });
      const textCol = args.column ?? shape.primaryText;
      if (!textCol) {
        return fail(`hybrid_search: no column of '${table}' is full-text indexed; pass 'column'.`);
      }
      const vecCol = args.vectorColumn ?? shape.vectorColumn;
      const projection = searchProjection(
        args.columns,
        textCol,
        args.links === true ? citeColumns(shape) : [],
      );
      const rerank = { question, k };
      const t0 = performance.now();
      const rows = vecCol
        ? await rowsOf.hybridSearch(table, textCol, vecCol, query, k, projection, rerank)
        : await rowsOf.bm25Search(table, textCol, query, k, projection, rerank);
      const tookMs = Math.round((performance.now() - t0) * 1000) / 1000;
      const ranking = vecCol ? "hybrid" : "keyword";
      // Why `expand` added nothing, said in the result in place of `connected`.
      let graph: string | undefined;
      const connected = args.expand
        ? await api.connected(table, rows, { query }, (reason) => (graph = reason))
        : null;
      return ok({
        table,
        ...(database === undefined ? {} : { database }),
        query,
        // A service that runs no grader returned the search's own order.
        score_kind: rowsOf.reranksOnRead ? SCORE_KIND.graded : SCORE_KIND[ranking],
        ranking,
        results: rows.slice(0, k),
        ...(connected ? { connected } : graph ? { graph } : {}),
        took_ms: tookMs,
      });
    } catch (err) {
      // A table dropped and made again is read afresh on the next search.
      if (database === undefined) shapes.delete(table);
      else data!.forget(database, table);
      return fail(`hybrid_search failed: ${agentErr(err)}`);
    }
  }

  // Who embeds a query for a table's vector column. On an Infino Cloud
  // account with the features on, a column the service filled when it loaded
  // the table is one the service embeds a query for too, with the model that
  // filled it: a vector from this server's embedder is of another model and
  // another width, and would rank against it meaninglessly. The service is
  // asked once per column (DataPlane.serviceEmbeds). Everywhere else, and
  // for a column this server filled, the query is embedded here.
  const serviceEmbeds = (table: string, column: string): Promise<boolean> =>
    data ? data.serviceEmbeds(undefined, table, column) : Promise.resolve(false);

  // The vector column a search runs over when the caller names none: the
  // table's vector column and, of several, the first the service embeds a
  // query for, else the first.
  async function vectorColumnOf(handle: SchemaHandle, table: string): Promise<string | undefined> {
    const found = vectorColumns(handle);
    if (found.length > 1) {
      for (const column of found) if (await serviceEmbeds(table, column)) return column;
    }
    return found[0];
  }

  // The text column a full-text search reads when the call names none: the
  // table's main full-text indexed column, the one infino_find names. A pick
  // by type alone can land on a text column no index covers, which the
  // engine refuses. On an Infino Cloud account with the features on it is
  // the shape's, as the service describes the table; everywhere else, and
  // where that names none, it is read from the engine's schema document,
  // which says which columns are indexed. null when that document indexes
  // no text column; where it cannot be read, the column the table names
  // itself (an OpenSearch index, which refuses when it names none), else
  // the pick by type, stands in.
  async function textColumnOf(handle: SchemaHandle, table: string): Promise<string | null | undefined> {
    if (data) {
      const described = await data.shape(undefined, table).then(
        (shape) => shape.primaryText,
        () => "",
      );
      if (described) return described;
    }
    try {
      return byBinding.shape(table).primaryText || null;
    } catch {
      return declaredTextColumn(handle) ?? inferTextColumn(handle);
    }
  }
  // The columns every hit of `table` carries so it can be cited: its link
  // column and the title that is the link's text, from the shape as the
  // service describes the table, else as the binding's schema documents do.
  // A table neither describes has none named, and its hits are as asked.
  async function citeColumnsOf(table: string): Promise<string[]> {
    if (data) {
      const described = await data.shape(undefined, table).then(citeColumns, () => null);
      if (described) return described;
    }
    try {
      return citeColumns(byBinding.shape(table));
    } catch {
      return [];
    }
  }

  // The tables as the binding's schema documents describe them.
  const byBinding = new LocalTables(db);
  // A local catalog's tables, for a table whose vectors sit in a table of
  // their own beside it (`<table>_vectors`, local.ts). Nothing of the kind is
  // looked for on Infino Cloud.
  const locals = hosted ? null : byBinding;

  // A search of `table` by the vectors `beside` holds for it: by distance
  // alone, or, with `keyword`, fused with a BM25 ranking of each column it
  // names (LocalTables.searchBeside). The rows are `table`'s. The embedder's
  // width is checked against the vectors' first, as for a table's own.
  async function searchBeside(
    beside: CompanionVectors,
    args: {
      table: string;
      query: string;
      k: number;
      columns: string[];
      keyword?: { columns: string[]; mode?: "or" | "and" };
    },
  ) {
    const { table, query, k, keyword } = args;
    await assertVectorWidth(db.openTable(beside.table), beside.table, beside.column);
    const vector = await embed(query);
    const { value: results, tookMs } = timed(() =>
      locals!.searchBeside(table, beside, vector, k, {
        projection: searchProjection(args.columns, undefined),
        ...(keyword ? { keyword: { ...keyword, query } } : {}),
      }),
    );
    const vectors = `${beside.table}.${beside.column}, paired with ${table} by ${beside.key}`;
    return ok({
      table,
      query,
      score_kind: keyword
        ? `reciprocal-rank fusion of keyword ranks over ${keyword.columns.join(", ")} and semantic ranks ` +
          `over ${vectors}: higher is better`
        : `distance over ${vectors}: lower is closer, 0 is an identical vector`,
      vectors: beside.table,
      results,
      took_ms: tookMs,
    });
  }

  /** What a full-text search answers for a table that indexes no text column. */
  const noIndexedText = (op: string, table: string) =>
    fail(
      `${op}: no column of '${table}' is full-text indexed, so there is no column to search by default. ` +
        "Pass 'column' to name one, or query the table with infino_sql.",
    );

  // A search the service runs because it embeds the query: the result the
  // tool returns when the binding runs it, from the service's rows. A table
  // the service refuses is asked about afresh on the next search.
  async function searchOnService(
    op: string,
    head: { table: string; query: string; score_kind: string },
    run: (rows: PlatformDb) => Promise<RowRecord[]>,
  ) {
    const t0 = performance.now();
    try {
      const results = await run(data!.client());
      return ok({ ...head, results, took_ms: Math.round((performance.now() - t0) * 1000) / 1000 });
    } catch (err) {
      data!.forget(undefined, head.table);
      return fail(`${op} failed: ${agentErr(err)}`);
    }
  }

  server.registerTool(
    "infino_semantic_search",
    {
      title: "Semantic (vector) search",
      annotations: READ_ONLY,
      description:
        "Use when searching for a concept by meaning and the exact wording is unknown — this retrieves paraphrases and " +
        "synonyms, not just literal matches. Embeds the query with a local model (no API key) and ranks a table's " +
        "embedding column by vector similarity. Each hit carries a score that is a DISTANCE (lower is closer) plus the " +
        "columns you project ('columns'; the full text column by default). Optional 'filter' restricts the ranking to rows " +
        "whose keyword column matches a predicate first (a pushdown pre-filter, e.g. semantic search only within rows " +
        "tagged 'billing'). For exact terms use infino_keyword_search; when the query has both literal terms and an " +
        "intent use infino_hybrid_search." +
        SEVERAL_SEARCHES +
        (data ? SERVICE_EMBEDS_NOTE : ""),
      inputSchema: {
        table: z.string().describe("Table to search."),
        ...queryArgs("Query text; embedded and matched by vector similarity.", SEARCH_QUERIES_PARAM),
        k: z.number().int().positive().max(100).default(10).describe("Maximum results."),
        column: z.string().optional().describe("Text column to return with each hit; inferred if omitted."),
        vectorColumn: z.string().optional().describe("Vector column to search; inferred if omitted."),
        columns: z
          .array(z.string())
          .optional()
          .describe(
            "Which of the table's columns each hit returns, with full values (a projection passed straight to the engine). Defaults to the text column; '_id' and 'score' are always included. Name the table's own columns, spelled as infino_describe_columns lists them: a name the table doesn't have is refused. Its id column alone keeps hits compact at a large k; add its text column to read each hit in full. Nothing is truncated; read fewer columns or a smaller k to keep results small.",
          ),
        links: LINKS_PARAM,
        filter: z
          .object({
            column: z.string().describe("Keyword-indexed (FTS) column the predicate applies to."),
            query: z.string().describe("Terms the column must match."),
            mode: z
              .enum(["or", "and"])
              .optional()
              .describe("Match any term ('or', the default) or every term ('and')."),
          })
          .optional()
          .describe(
            "Pre-filter: rank the kNN only among rows whose FTS 'column' matches 'query' (a pushdown pre-filter, not a post-filter on the results).",
          ),
      },
    },
    batched(
      "semantic_search",
      async ({ table, query, k, column, vectorColumn, columns, links, filter }) => {
        try {
          const handle = db.openTable(table);
          const vecCol = vectorColumn ?? (await vectorColumnOf(handle, table));
          // The text shown beside a hit needs no index, so the pick by type serves.
          const textCol = column ?? inferTextColumn(handle);
          if (!vecCol) {
            // A local table whose vectors sit in a table beside it.
            const beside = locals?.vectors(table);
            if (!beside) {
              return fail(
                `semantic_search: no vector column in '${table}', so there is nothing to rank its meaning by: ` +
                  "pass 'vectorColumn', or search its words with infino_keyword_search or infino_hybrid_search.",
              );
            }
            if (filter) {
              return fail(
                `semantic_search: 'filter' does not go with '${table}', whose vectors are kept in ` +
                  `'${beside.table}': the pre-filter runs inside one table. Drop 'filter', or use ` +
                  "infino_hybrid_search to rank by words and meaning together.",
              );
            }
            return await searchBeside(beside, {
              table,
              query,
              k,
              columns: columns && columns.length > 0 ? columns : textCol ? [textCol] : [],
            });
          }
          const projection = searchProjection(
            columns,
            textCol,
            links === true ? await citeColumnsOf(table) : [],
          );
          if (await serviceEmbeds(table, vecCol)) {
            return await searchOnService(
              "semantic_search",
              { table, query, score_kind: SCORE_KIND.semantic },
              (rows) =>
                rows.vectorSearchText(table, vecCol, query, k, {
                  projection,
                  ...(filter ? { filter: { ...filter, mode: wireMode(filter.mode) } } : {}),
                }),
            );
          }
          await assertVectorWidth(handle, table, vecCol);
          const vector = await embed(query);
          const { value: results, tookMs } = timed(() =>
            handle.vectorSearch(vecCol, vector, k, { projection, filter }),
          );
          return ok({
            table,
            query,
            score_kind: SCORE_KIND.semantic,
            results,
            took_ms: tookMs,
          });
        } catch (err) {
          return fail(`semantic_search failed: ${errText(err)}`);
        }
      },
      // On an account with the agent tools, a batch over the vector column
      // the service fills is one ask: the service embeds and searches each
      // query together, merges the hits and reranks
      // them once for the queries together: the tool takes no question. Another vector column or a `filter` sends the batch
      // one query at a time; `links` rides as the ask's projection.
      agent
        ? {
            ask: (request) => agent.ask(request),
            call: async ({ table, vectorColumn, filter }, query) => {
              if (filter) return null;
              const shape = await shapeOf(table);
              if (!shape.vectorColumn) return null;
              if (vectorColumn !== undefined && vectorColumn !== shape.vectorColumn) return null;
              return { tool: "vector_search", args: { table, query } };
            },
            question: () => undefined,
            k: ({ k }) => k,
            projection: async ({ table, links }) =>
              links === true ? linkProjection(await shapeOf(table)) : undefined,
          }
        : null,
    ),
  );

  server.registerTool(
    "infino_keyword_search",
    {
      title: "Keyword (BM25) search",
      annotations: READ_ONLY,
      description:
        "Use when the query is literal terms — identifiers, error codes, product names, exact phrases — and you want " +
        "results ranked by relevance. BM25 full-text search over a text column: ranks rows by how well the query's " +
        "tokens (and their stems) match, each with a relevance score (higher is better) plus the columns you project " +
        "('columns'; the full text column by default). Matches exact tokens, not synonyms or paraphrases. " +
        "Prefer this over SQL LIKE for known literal terms. For meaning-based search use infino_semantic_search; for " +
        "both at once use infino_hybrid_search." +
        SEVERAL_SEARCHES,
      inputSchema: {
        table: z.string().describe("Table to search."),
        ...queryArgs("Query terms, matched as literal tokens.", SEARCH_QUERIES_PARAM),
        k: z.number().int().positive().max(100).default(10).describe("Maximum results to return."),
        column: z
          .string()
          .optional()
          .describe("Text column to search; inferred from the table schema when omitted."),
        mode: z
          .enum(["or", "and"])
          .optional()
          .describe("Match any query token ('or', the default) or require every token ('and')."),
        columns: z
          .array(z.string())
          .optional()
          .describe(
            "Which of the table's columns each hit returns, with full values (a projection passed straight to the engine). Defaults to the searched column; '_id' and 'score' are always included. Name the table's own columns, spelled as infino_describe_columns lists them: a name the table doesn't have is refused. Its id column alone keeps hits compact at a large k; add its text column to read each hit in full. Nothing is truncated; read fewer columns or a smaller k to keep results small.",
          ),
        links: LINKS_PARAM,
      },
    },
    batched(
      "keyword_search",
      async ({ table, query, k, column, mode, columns, links }) => {
        try {
          const handle = db.openTable(table);
          const col = column ?? (await textColumnOf(handle, table));
          if (col === null) return noIndexedText("keyword_search", table);
          if (!col) {
            return fail(`keyword_search: no text column found in '${table}' — pass 'column' explicitly.`);
          }
          const projection = searchProjection(columns, col, links === true ? await citeColumnsOf(table) : []);
          const { value: results, tookMs } = timed(() =>
            handle.bm25Search(col, query, k, { mode, projection }),
          );
          return ok({
            table,
            column: col,
            query,
            score_kind: SCORE_KIND.keyword,
            results,
            took_ms: tookMs,
          });
        } catch (err) {
          return fail(`keyword_search failed: ${errText(err)}`);
        }
      },
      // On an account with the agent tools, a batch is one ask: the service
      // runs the keyword searches together, merges the hits and reranks
      // them once for the queries together: the tool takes no question. `links` rides as the ask's projection. Mode 'and' sends the batch one query
      // at a time.
      agent
        ? {
            ask: (request) => agent.ask(request),
            call: ({ table, column, mode }, query) =>
              mode === "and"
                ? null
                : { tool: "bm25_search", args: { table, query, ...(column ? { column } : {}) } },
            question: () => undefined,
            k: ({ k }) => k,
            projection: async ({ table, links }) =>
              links === true ? linkProjection(await shapeOf(table)) : undefined,
          }
        : null,
    ),
  );

  server.registerTool(
    "infino_hybrid_search",
    {
      title: "Hybrid (keyword + semantic) search",
      annotations: READ_ONLY,
      description:
        // SuperGrep's search text, word for word (tools/supergrep-text.ts).
        searchLeadText(data ? "infino_find" : "infino_token_match") +
        " Fuses BM25 over a text column with vector similarity over the embedding column in a single " +
        "ranking pass, so rows matching the literal terms AND the meaning rank highest; the score is the fused rank " +
        "(higher is better) plus the columns you project ('columns'; the full text column by default). Embeds the query with a local " +
        "model (no API key). Sits between infino_keyword_search (literal only) and infino_semantic_search (meaning only). " +
        "A table with no vector column is ranked by keyword matching alone, and the result says so (`ranking`, `note`)." +
        SEVERAL_SEARCHES +
        (agent
          ? " With `question`, Infino Cloud runs the search instead and its grader orders the hits for the question, " +
            "from a wider pool than `k`: the service embeds the query itself, so the semantic half needs a vector " +
            "column the service fills, and a table without one is ranked by keywords alone (the result's `ranking` " +
            "says which). " +
            "Without `question`, on a table whose vector column the service fills, the service runs the search " +
            "the same way and its grader orders the hits for the query itself, except under mode 'and'. " +
            "Wherever the service runs the search, `expand: true` also adds `connected`, the rows of other " +
            "tables and facts the service's graph links to the hits, for one more request to the service, " +
            "which may be metered."
          : "") +
        (agent && account
          ? " With `database`, the service searches that database of the account instead of the connected " +
            "one (infino_list_databases names them), with `question` or where it runs the search without one; " +
            "`expand` does not go with `database`."
          : "") +
        (data ? SERVICE_EMBEDS_NOTE : ""),
      inputSchema: {
        table: z.string().describe("Table to search."),
        ...queryArgs(
          "Query text; matched as keyword terms AND embedded for vector similarity.",
          SEARCH_QUERIES_PARAM,
        ),
        k: z.number().int().positive().max(100).default(10).describe("Maximum results."),
        column: z.string().optional().describe("Text column for the keyword half; inferred if omitted."),
        vectorColumn: z
          .string()
          .optional()
          .describe("Vector column for the semantic half; inferred if omitted."),
        mode: z
          .enum(["or", "and"])
          .optional()
          .describe(
            "Keyword half: match any query token ('or', the default) or require every token ('and').",
          ),
        columns: z
          .array(z.string())
          .optional()
          .describe(
            "Which of the table's columns each hit returns, with full values (a projection passed straight to the engine). Defaults to the text column; '_id' and 'score' are always included. Name the table's own columns, spelled as infino_describe_columns lists them: a name the table doesn't have is refused. Its id column alone keeps hits compact at a large k; add its text column to read each hit in full. Nothing is truncated; read fewer columns or a smaller k to keep results small.",
          ),
        links: LINKS_PARAM,
        ...(agent
          ? {
              question: z
                .string()
                .optional()
                .describe(
                  "The question you are answering, in the words it was asked. With it, Infino Cloud runs the " +
                    "search and its grader orders the hits for that question before they come back. The " +
                    "keyword half then matches any query token, so it does not go with mode 'and'. Absent, the " +
                    "grader orders the hits for the query itself on a table whose vector column the service fills, except " +
                    "under mode 'and'.",
                ),
            }
          : {}),
        ...(agent
          ? {
              expand: z
                .boolean()
                .optional()
                .describe(
                  "Only where the service runs the search: with `question`, or without it on a table whose " +
                    "vector column the service fills (except under mode 'and'). true asks the service's graph " +
                    "for the rows of other tables and the " +
                    "facts it links to the hits, returned as `connected` when it links any. It is one more " +
                    "request to the service, which may be metered, and can add up to five seconds. Absent or " +
                    "false, no such request is made.",
                ),
            }
          : {}),
        ...(agent && account
          ? {
              database: databaseArg(
                "Only where the service runs the search: with `question`, or without it on a table whose " +
                  "vector column the service fills (except under mode 'and'). Another database of the account " +
                  "to search instead of the connected one, by the name infino_list_databases gives. Absent, the " +
                  "connected database.",
              ),
            }
          : {}),
      },
    },
    batched(
      "hybrid_search",
      async (args) => {
        const { table, query, k, column, vectorColumn, mode, columns, links, question, expand, database } =
          args;
        const given = question?.trim();
        let asked = agent ? given : undefined;
        // Another database is searched by the service alone: the search without
        // a question runs in the binding, which reaches the connected database.
        const other = agent ? otherDatabase(data, database) : undefined;
        // Every query is a question: without one the grader orders the hits for
        // the query itself, wherever the service runs the whole search - a table
        // whose vector column the service fills. A query with mode 'and' keeps
        // its every-term match, and a table this server embedded, or one with no
        // vector column, is searched here as before.
        if (agent && !given && mode !== "and") {
          try {
            const shape =
              other === undefined
                ? await shapeOf(table)
                : await data!.shape(other, table, { checkVector: true });
            if (shape.vectorColumn && (vectorColumn === undefined || vectorColumn === shape.vectorColumn)) {
              asked = query.trim() || undefined;
            }
          } catch {
            // The search below reads the table itself, and says why it cannot.
            // The failed read is not kept, as searchForQuestion keeps none: a
            // failure that passes leaves the next search ordered by default.
            if (other === undefined) shapes.delete(table);
            else data!.forget(other, table);
          }
        }
        if (other !== undefined && !asked) {
          return fail(
            "hybrid_search: 'database' goes with 'question', since only the search the service runs reaches " +
              "another database; pass the question, or drop 'database'.",
          );
        }
        if (other !== undefined && expand) {
          return fail(
            "hybrid_search: 'expand' reads the connected database's graph and does not go with 'database'; drop one.",
          );
        }
        if (agent && expand && !asked) {
          return fail("hybrid_search: 'expand' goes with 'question'; pass the question, or drop 'expand'.");
        }
        if (agent && asked) {
          if (mode === "and" && given) {
            return fail(
              "hybrid_search: with 'question' the keyword half matches any query token; " +
                "drop mode 'and', or drop 'question' to search as before.",
            );
          }
          return searchForQuestion(agent, asked, {
            table,
            query,
            k,
            column,
            vectorColumn,
            columns,
            links,
            expand,
            ...(other === undefined ? {} : { database: other }),
          });
        }
        try {
          const handle = db.openTable(table);
          const textCol = column ?? (await textColumnOf(handle, table));
          if (textCol === null) return noIndexedText("hybrid_search", table);
          if (!textCol) return fail(`hybrid_search: no text column in '${table}' — pass 'column'.`);
          const projection = searchProjection(
            columns,
            textCol,
            links === true ? await citeColumnsOf(table) : [],
          );
          const vecCol = vectorColumn ?? (await vectorColumnOf(handle, table));
          if (!vecCol) {
            // A local table whose vectors sit in a table beside it: the keyword
            // half ranks the column named, or every full-text column.
            const beside = locals?.vectors(table);
            // No vectors anywhere, and the call named no vector column: the
            // keyword half is the whole search, and the result says so. A
            // vector column the call names and the table lacks is the
            // engine's to refuse, below.
            if (!beside) {
              const { value: results, tookMs } = timed(() =>
                handle.bm25Search(textCol, query, k, { mode, projection }),
              );
              return ok({
                table,
                column: textCol,
                query,
                score_kind: SCORE_KIND.keyword,
                // The field the search the service runs for a question says
                // the same thing in, and why in words.
                ranking: "keyword",
                note: `${table} has no vector column, so this is ranked by keyword matching alone`,
                results,
                took_ms: tookMs,
              });
            }
            const searched = column ? [column] : locals!.shape(table).textColumns;
            return await searchBeside(beside, {
              table,
              query,
              k,
              columns: columns && columns.length > 0 ? columns : searched,
              keyword: { columns: searched, mode },
            });
          }
          if (await serviceEmbeds(table, vecCol)) {
            return await searchOnService(
              "hybrid_search",
              { table, query, score_kind: SCORE_KIND.hybrid },
              (rows) =>
                rows.hybridSearch(table, textCol, vecCol, query, k, projection, undefined, wireMode(mode)),
            );
          }
          await assertVectorWidth(handle, table, vecCol);
          const vector = await embed(query);
          const { value: results, tookMs } = timed(() =>
            handle.hybridSearch(textCol, query, vecCol, vector, k, {
              mode,
              projection,
            }),
          );
          return ok({
            table,
            query,
            score_kind: SCORE_KIND.hybrid,
            results,
            took_ms: tookMs,
          });
        } catch (err) {
          return fail(`hybrid_search failed: ${errText(err)}`);
        }
      },
      // On an account with the agent tools, a batch is one ask: the service
      // runs the queries' searches together, merges the hits and grades them
      // once for the question, or for the queries together without one. A query the
      // service would not search as this tool does (mode 'and', `expand`,
      // another database, a vector column other than the one it fills) sends
      // the batch one query at a time; `links` rides as the ask's projection.
      agent
        ? {
            ask: (request) => agent.ask(request),
            call: async ({ table, column, vectorColumn, mode, expand, database }, query) => {
              if (mode === "and" || expand || otherDatabase(data, database) !== undefined) return null;
              const shape = await shapeOf(table);
              if (vectorColumn !== undefined && vectorColumn !== shape.vectorColumn) return null;
              return shape.vectorColumn
                ? {
                    tool: "hybrid_search",
                    args: { table, query, ...(column ? { text_column: column } : {}) },
                  }
                : { tool: "bm25_search", args: { table, query, ...(column ? { column } : {}) } };
            },
            question: ({ question }) => question,
            k: ({ k }) => k,
            projection: async ({ table, links }) =>
              links === true ? linkProjection(await shapeOf(table)) : undefined,
          }
        : null,
    ),
  );

  server.registerTool(
    "infino_token_match",
    {
      title: "Token match (unranked keyword filter)",
      annotations: READ_ONLY,
      description:
        "Use when you need the SET of rows containing a keyword, not a ranked order — a fast unranked keyword filter. " +
        "Returns rows whose text column contains the token(s), matching indexed tokens and their stems. For ranked " +
        "results use infino_keyword_search; for analytical filtering across columns use infino_sql.",
      inputSchema: {
        table: z.string().describe("Table to search."),
        query: z.string().describe("Token(s) to match."),
        column: z.string().optional().describe("Text column to match; inferred if omitted."),
        mode: z
          .enum(["or", "and"])
          .optional()
          .describe("Match any token ('or', the default) or every token ('and')."),
        limit: z
          .number()
          .int()
          .positive()
          .max(1000)
          .default(100)
          .describe("Max rows to return; matches beyond this are counted in 'matched' but not returned."),
      },
    },
    async ({ table, query, column, mode, limit }) => {
      try {
        const handle = db.openTable(table);
        const col = column ?? (await textColumnOf(handle, table));
        if (col === null) return noIndexedText("token_match", table);
        if (!col) return fail(`token_match: no text column in '${table}' — pass 'column'.`);
        const { value: rows, tookMs } = timed(() =>
          handle.tokenMatch(col, query, { mode, projection: [col, "_id"] }),
        );
        return ok({
          table,
          column: col,
          query,
          matched: rows.length,
          results: rows.slice(0, limit),
          took_ms: tookMs,
        });
      } catch (err) {
        return fail(`token_match failed: ${errText(err)}`);
      }
    },
  );

  server.registerTool(
    "infino_exact_match",
    {
      title: "Exact match (unranked exact filter)",
      annotations: READ_ONLY,
      description:
        "Use to fetch rows whose column exactly equals a value — a tag, status, or id string. Unranked exact-equality " +
        "filter over an indexed column. For ranked text relevance use infino_keyword_search; for multi-column " +
        "analytical filtering use infino_sql.",
      inputSchema: {
        table: z.string().describe("Table to search."),
        value: z.string().describe("The exact value the column must equal."),
        column: z.string().optional().describe("Column to match; inferred (first text column) if omitted."),
        limit: z
          .number()
          .int()
          .positive()
          .max(1000)
          .default(100)
          .describe("Max rows to return; matches beyond this are counted in 'matched' but not returned."),
      },
    },
    async ({ table, value, column, limit }) => {
      try {
        const handle = db.openTable(table);
        const col = column ?? inferTextColumn(handle);
        if (!col) return fail(`exact_match: no column found in '${table}' — pass 'column'.`);
        const { value: rows, tookMs } = timed(() =>
          handle.exactMatch(col, value, { projection: [col, "_id"] }),
        );
        return ok({
          table,
          column: col,
          value,
          matched: rows.length,
          results: rows.slice(0, limit),
          took_ms: tookMs,
        });
      } catch (err) {
        return fail(`exact_match failed: ${errText(err)}`);
      }
    },
  );

  server.registerTool(
    "infino_count",
    {
      title: "Count keyword matches",
      annotations: READ_ONLY,
      description:
        "Use when you only need HOW MANY rows match a keyword query, not the rows themselves — a fast tally over a text " +
        "column, without fetching or ranking. Cheaper than infino_keyword_search when a number is all you need (e.g. " +
        "'how many docs mention X'). For the matching rows use infino_keyword_search or infino_token_match.",
      inputSchema: {
        table: z.string().describe("Table to search."),
        query: z.string().describe("Query terms, matched as literal tokens."),
        column: z
          .string()
          .optional()
          .describe("Text column to search; inferred from the table schema when omitted."),
        mode: z
          .enum(["or", "and"])
          .optional()
          .describe("Match any token ('or', the default) or every token ('and')."),
      },
    },
    async ({ table, query, column, mode }) => {
      try {
        const handle = db.openTable(table);
        const col = column ?? (await textColumnOf(handle, table));
        if (col === null) return noIndexedText("count", table);
        if (!col) {
          return fail(`count: no text column found in '${table}' — pass 'column' explicitly.`);
        }
        const { value: count, tookMs } = timed(() => handle.count(col, query, { mode }));
        return ok({ table, column: col, query, count, took_ms: tookMs });
      } catch (err) {
        return fail(`count failed: ${errText(err)}`);
      }
    },
  );
}
