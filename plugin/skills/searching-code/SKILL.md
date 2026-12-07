---
name: searching-code
description: How to answer questions about a codebase with the Infino MCP server's infino_code_* tools, which run over an index of the repository. Use when the infino_code_* tools are available and you would otherwise grep for an identifier or literal, read several files to learn how something works, or count and rank code across a repository. Also use when those tools are listed but deferred and need loading. Not for data in Infino tables; that is the using-infino skill.
---

# Searching code with Infino

The Infino MCP server keeps an index of the repository it was started for, in
`.infino/` at the repository root. Every file's lines are in it. The
`infino_code_*` tools answer from that index, so a lookup you would do with
grep, or by opening files one at a time, is one call.

`infino_code_find`, `infino_code_read` and `infino_code_sql` run on this
machine. `infino_code_search` is offered only when the index is also kept in
Infino Cloud, and runs there.

## If the tools are deferred

When the tool names appear in a deferred-tools listing without their schemas,
load them in one ToolSearch call before the first use, with `select:` and the
exact names listed. Name only the tools that appear: `infino_code_search` is
not always there.

## Choosing the tool

| Situation | Use |
| --- | --- |
| Every occurrence of an exact identifier, string or key | `infino_code_find` |
| Where a name is declared | `infino_code_find` with `defines: true` |
| Files whose paths you already know | `infino_code_read`, every path in one call |
| "How does X work", "where is Y handled" | `infino_code_search` when present, else `infino_code_sql` with `bm25_search` |
| Counts, rankings, GROUP BY across the repository | `infino_code_sql` |
| Several independent lookups | one call with `queries`, or several calls in the same turn |

## infino_code_find

- Pass the exact text as it appears in the code. It is literal, not a regex,
  matches within one line, and is case-sensitive unless `ignoreCase`.
- The result is complete, not ranked. It is written as `grep -n` writes it,
  with the total and the count per file after the matches.
- By default each match comes in the block of code around it. `chunks: false`
  gives the matching line alone, for a list of places or a count.
- `under` scopes to a path prefix. Use it when a common name would match
  thousands of lines.
- When a result names further pages, ask for all of them in the same reply
  with `skip`. Do not follow a find with one read per match.
- Find a definition by its bare name with `defines`, never by a signature you
  composed: one character off matches nothing.

## infino_code_read

- Repository-relative paths, as the other tools cite them, up to 16 a call.
- `from` and `to` cut every file to a line range. Lists in both name several
  ranges, paired in order.
- A long file comes back a page at a time. The result's `next` lists the calls
  that fetch the rest; make them all in one reply.

## infino_code_search (when present)

- Pass terms, a phrase or a plain description. One pass fuses keyword
  matching with meaning, so it works whether or not you know the words.
- Put the identifiers you know and the intent into one query. One good search
  beats several narrow ones.
- Each hit carries its path, its line range and the block's content with each
  line numbered. Answer from the content and cite the lines you used, not the
  hit's whole range.
- `k` bounds the hits (default 10, at most 50). `lines: true` returns only the
  lines carrying the query's words, for logs and other long records.
- It answers only for the repository the server was started for.

## infino_code_sql

One read-only `SELECT` or `WITH` over
`chunks(path, start_line, end_line, lang, symbol, content)`. `lang` is the file
extension. The search functions are table-valued, so one statement can rank
and aggregate:

- `bm25_search('chunks','content','<terms>', k)`: the top k rows by keyword.
- `token_match('chunks','content','<words>','and')`: every row holding every
  word, unranked and complete. Count with this one.
- `hybrid_search('chunks','content','<terms>','embedding', {{q}}, k)` and
  `vector_search('chunks','embedding', {{q}}, k)`: ranking by meaning, with
  `{{q}}` filled from the `embed` argument. Only where `infino_code_search`
  is offered; elsewhere they are refused.

Which files have the most code about a topic:

```sql
SELECT path, SUM(end_line - start_line + 1) AS ranked_lines, COUNT(*) AS chunks
FROM bm25_search('chunks','content','merge small files', 300)
WHERE lang IN ('rs','ts','py')
GROUP BY path ORDER BY ranked_lines DESC LIMIT 15
```

A total over a search relation covers its top k rows, never a file's length or
the repository's count. Report it as "lines ranked in the top 300 for X". For a
question with no topic in it, such as the largest files, select from `chunks`
with no search function, and name the languages you mean so generated data and
fixtures do not top the list.

## The index looks after itself

- The first call on a repository with no index builds it and answers on the
  same call. Do not build it yourself first.
- Later calls pick up changed files in the background. An edit is in the index
  a moment after it is saved.
- There is no reindex tool. If the index is wrong, and not merely a moment
  behind, `npx -y @infino-ai/mcp-server index --full` from a shell rebuilds it.
- A git worktree is its own root and builds its own index on first use.

## Other repositories

Every tool takes `path`, the absolute root of another repository on the
machine. It gets its own index. `infino_code_search` does not reach it; rank
there with `infino_code_sql` and `bm25_search`.

## Reading results honestly

A result carrying a `partial` marker means the repository went over the
index's file cap and some files were left out. Treat a missing match there as
possibly unindexed, not as proof the code does not exist.
