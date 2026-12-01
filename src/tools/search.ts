// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Retrieval over one table: semantic, keyword and hybrid search, the unranked
// token and exact filters, and the keyword count.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { embed } from "../embedding.js";
import { assertVectorWidth, inferTextColumn, inferVectorColumn } from "./columns.js";
import { annotations, errTextFor, fail, ok, timed, type ToolContext } from "./context.js";

// Build the returned-column projection for a search hit. A caller-supplied
// `columns` list is honored so clients can retrieve the fields they need
// (e.g. a path + line range to cite), with `_id` and `score` always appended
// so every hit keeps its id and ranking score. Defaults to the (searched)
// text column plus `_id`/`score`.
function searchProjection(columns: string[] | undefined, textCol: string | undefined): string[] {
  const base = columns && columns.length > 0 ? columns : textCol ? [textCol] : [];
  return [...new Set([...base, "_id", "score"])];
}

// What a hit's `score` means differs per tool, and the direction flips: the
// engine reports vector kNN as a distance and BM25/RRF as relevance. Every
// search response says which, so a client never ranks or thresholds backwards.
const SCORE_KIND = {
  semantic: "distance: lower is closer, 0 is an identical vector",
  keyword: "bm25 relevance: higher is better",
  hybrid: "reciprocal-rank fusion of keyword and semantic ranks: higher is better",
} as const;

export function registerSearchTools(server: McpServer, { db, hosted }: ToolContext): void {
  const { READ_ONLY } = annotations(hosted);
  const errText = errTextFor(hosted);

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
        "intent use infino_hybrid_search.",
      inputSchema: {
        table: z.string().describe("Table to search."),
        query: z.string().describe("Query text; embedded and matched by vector similarity."),
        k: z.number().int().positive().max(100).default(10).describe("Maximum results."),
        column: z.string().optional().describe("Text column to return with each hit; inferred if omitted."),
        vectorColumn: z.string().optional().describe("Vector column to search; inferred if omitted."),
        columns: z
          .array(z.string())
          .optional()
          .describe(
            "Which of the table's columns each hit returns, with full values (a projection passed straight to the engine). Defaults to the text column; '_id' and 'score' are always included. Any column works: ['id'] for compact hits at a large k, ['id', 'text'] to get the full text alongside an id to cite, ['title', 'created_at'] for metadata. Nothing is truncated; read fewer columns or a smaller k to keep results small.",
          ),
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
    async ({ table, query, k, column, vectorColumn, columns, filter }) => {
      try {
        const handle = db.openTable(table);
        const vecCol = vectorColumn ?? inferVectorColumn(handle);
        if (!vecCol) return fail(`semantic_search: no vector column in '${table}' — pass 'vectorColumn'.`);
        const textCol = column ?? inferTextColumn(handle);
        await assertVectorWidth(handle, table, vecCol);
        const vector = await embed(query);
        const projection = searchProjection(columns, textCol);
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
        "both at once use infino_hybrid_search.",
      inputSchema: {
        table: z.string().describe("Table to search."),
        query: z.string().describe("Query terms, matched as literal tokens."),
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
            "Which of the table's columns each hit returns, with full values (a projection passed straight to the engine). Defaults to the searched column; '_id' and 'score' are always included. Any column works: ['id'] for compact hits at a large k, ['id', 'text'] to get the full text alongside an id to cite, ['title', 'created_at'] for metadata. Nothing is truncated; read fewer columns or a smaller k to keep results small.",
          ),
      },
    },
    async ({ table, query, k, column, mode, columns }) => {
      try {
        const handle = db.openTable(table);
        const col = column ?? inferTextColumn(handle);
        if (!col) {
          return fail(`keyword_search: no text column found in '${table}' — pass 'column' explicitly.`);
        }
        const { value: results, tookMs } = timed(() =>
          handle.bm25Search(col, query, k, { mode, projection: searchProjection(columns, col) }),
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
  );

  server.registerTool(
    "infino_hybrid_search",
    {
      title: "Hybrid (keyword + semantic) search",
      annotations: READ_ONLY,
      description:
        "Use when a query carries both specific terms and an intent — you want exact-term precision without giving up " +
        "paraphrase recall. Fuses BM25 over a text column with vector similarity over the embedding column in a single " +
        "ranking pass, so rows matching the literal terms AND the meaning rank highest; the score is the fused rank " +
        "(higher is better) plus the columns you project ('columns'; the full text column by default). Embeds the query with a local " +
        "model (no API key). Sits between infino_keyword_search (literal only) and infino_semantic_search (meaning only).",
      inputSchema: {
        table: z.string().describe("Table to search."),
        query: z
          .string()
          .describe("Query text; matched as keyword terms AND embedded for vector similarity."),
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
            "Which of the table's columns each hit returns, with full values (a projection passed straight to the engine). Defaults to the text column; '_id' and 'score' are always included. Any column works: ['id'] for compact hits at a large k, ['id', 'text'] to get the full text alongside an id to cite, ['title', 'created_at'] for metadata. Nothing is truncated; read fewer columns or a smaller k to keep results small.",
          ),
      },
    },
    async ({ table, query, k, column, vectorColumn, mode, columns }) => {
      try {
        const handle = db.openTable(table);
        const textCol = column ?? inferTextColumn(handle);
        if (!textCol) return fail(`hybrid_search: no text column in '${table}' — pass 'column'.`);
        const vecCol = vectorColumn ?? inferVectorColumn(handle);
        if (!vecCol) return fail(`hybrid_search: no vector column in '${table}' — pass 'vectorColumn'.`);
        await assertVectorWidth(handle, table, vecCol);
        const vector = await embed(query);
        const { value: results, tookMs } = timed(() =>
          handle.hybridSearch(textCol, query, vecCol, vector, k, {
            mode,
            projection: searchProjection(columns, textCol),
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
        const col = column ?? inferTextColumn(handle);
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
        const col = column ?? inferTextColumn(handle);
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
