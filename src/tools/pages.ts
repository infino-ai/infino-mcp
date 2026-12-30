// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Two reads Infino Cloud makes on the caller's behalf, for accounts with the
// agent tools on: a row's page as its scanned image (page), for the tables
// whose card says they have pages and offered only where some table has
// them, and a web page's text (web_fetch), which is offered only when asked
// for.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SHAPE_CARD_TIER, type DataPlane } from "../platform/data.js";
import { agentErrFor, annotations, fail, type ToolContext } from "./context.js";

/** The largest result, in characters, infino_page declares to a client that
 * reads `anthropic/maxResultSizeChars` (whose ceiling this is). A page's
 * image travels as base64, and most scanned pages pass the 50,000 characters
 * such a client shows inline by default; at this size nearly all go through
 * whole. */
export const PAGE_RESULT_MAX_CHARS = 500_000;

/** How long startup waits to hear whether a table has pages. An MCP client
 * waits for `initialize` and commonly gives a server 30 s to start before it
 * runs the session without its tools; the process's own start, the connect
 * and the question about the account's features come out of the same
 * window. A database that is up answers in well under a second, so five
 * leave room for a slow link. */
export const TABLES_STARTUP_BUDGET_MS = 5_000;

/** Tables of the connected database startup asks about at most, one
 * request each, PAGES_READ_CONCURRENCY at a time.
 * ponytail: a table past this is not asked whether it has pages, so a
 * database whose only paged table is listed after it gets no infino_page;
 * ask in batches within the budget if such a database turns up. */
export const TABLES_READ_MAX = 50;

/** Requests startup has in flight at once while it asks which tables have
 * pages. Every session's server asks at its start, all on the same account,
 * and fifty at once from each is a burst on the service while the servers
 * starting beside it wait on their own startup check. */
export const PAGES_READ_CONCURRENCY = 16;

/** Whether the service says any table of the connected database has pages
 * (the `pages` beside a table's card), read at startup within `budgetMs`:
 * it decides whether infino_page is offered. Read through the client that
 * waits no cold start out and kept nowhere else, so the tools read each
 * table themselves as ever. A read that failed or ran past the budget is
 * false, with one line on stderr. `why` puts a failure in words. */
export async function anyTablePaged(
  data: DataPlane,
  why: (err: unknown) => string,
  budgetMs: number = TABLES_STARTUP_BUDGET_MS,
): Promise<boolean> {
  const without = "none of them is known to have pages, so infino_page is not offered";
  const quick = data.quick();
  // Set when the budget is spent, so the readers ask nothing more.
  let spent = false;
  // The tables listed, and how many were asked about: said when the budget runs out.
  let listed = 0;
  let asked = 0;
  const probing = (async () => {
    const names = (await quick.listTables()).slice(0, TABLES_READ_MAX);
    listed = names.length;
    // PAGES_READ_CONCURRENCY readers take the tables in order and all stop
    // at the first table with pages, or when the budget is spent.
    let next = 0;
    let found = false;
    const reader = async () => {
      while (!found && !spent && next < names.length) {
        const table = names[next++]!;
        asked++;
        const record = await quick.tableCard(table, SHAPE_CARD_TIER).catch(() => undefined);
        if (record?.pages === true) found = true;
      }
    };
    await Promise.all(Array.from({ length: Math.min(PAGES_READ_CONCURRENCY, names.length) }, reader));
    return found;
  })();
  let timer: NodeJS.Timeout | undefined;
  const cut = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, budgetMs, null);
  });
  try {
    const read = await Promise.race([probing, cut]);
    if (read !== null) return read;
    spent = true;
    probing.catch(() => {});
    console.error(
      `The tables of ${data.database} were not read within ${budgetMs / 1000} s of startup ` +
        `(${asked} of ${listed} asked about); ${without}.`,
    );
  } catch (err) {
    console.error(`The tables of ${data.database} could not be read (${why(err)}); ${without}.`);
  } finally {
    clearTimeout(timer);
  }
  return false;
}

export function registerPageTools(server: McpServer, ctx: ToolContext, webFetch: boolean): void {
  const { hosted, data } = ctx;
  if (!data) return;
  // Both reads are of the connected database.
  const platform = data.client();
  const { READ_ONLY } = annotations(hosted);
  const agentErr = agentErrFor(hosted);

  // Whether a table has pages is part of its shape, read the way the read
  // tools (tools/platform.ts) read it and kept in the same place (DataPlane),
  // so a table either group has asked about is not asked about again.
  const shapeOf = (table: string) => data.shape(data.database, table);

  // The text a row holds is a parse of its page; what the parse loses (a
  // chart's shading, a misread figure) is still on the page, and the service
  // hands back its scanned image. Offered only where startup heard the
  // service say some table of the connected database has pages
  // (`ctx.paged`): everywhere else the tool could only answer that there
  // are none.
  if (ctx.paged)
    server.registerTool(
      "infino_page",
      {
        title: "A row's page as it was printed",
        annotations: READ_ONLY,
        _meta: { "anthropic/maxResultSizeChars": PAGE_RESULT_MAX_CHARS },
        description:
          "The page a row came from, as its scanned image: pass the row's table, `document` and `page`. Use it " +
          "when the row's text cannot settle the question - a chart or a shading the text only describes " +
          "('[figure: ...]'), a figure that looks misread (digits that do not add up to the printed total), " +
          "columns the text has run together. The image is the page as printed: read the figures off it. Only " +
          "a table whose rows were parsed from scanned documents has pages; for any other table the call says so.",
        inputSchema: {
          table: z.string().min(1).describe("The table the row is in."),
          document: z.string().min(1).describe("The row's `document`, as the table holds it."),
          page: z.number().int().min(1).describe("The row's `page`, counted from 1."),
        },
      },
      async ({ table, document, page }) => {
        try {
          if (!(await shapeOf(table)).pages) {
            return fail(
              `page failed: ${table} has no pages: Infino Cloud holds no scanned documents for it, so a row ` +
                "of it has no page image; read the row's text with infino_sql",
            );
          }
          const image = await platform.page(table, document, page);
          return {
            content: [
              { type: "image" as const, data: String(image.data), mimeType: String(image.media_type) },
              {
                type: "text" as const,
                text: `${document}, page ${page} (${image.width} x ${image.height} px)`,
              },
            ],
          };
        } catch (err) {
          return fail(`page failed: ${agentErr(err)}`);
        }
      },
    );

  // A web page, read by the service: nothing is fetched from this machine,
  // and the service refuses any address not on the public internet. It lets
  // an agent have the service fetch a URL of its choosing, so it is offered
  // only when asked for (INFINO_MCP_WEB_FETCH).
  if (!webFetch) return;
  server.registerTool(
    "infino_web_fetch",
    {
      title: "A web page's text",
      annotations: { ...READ_ONLY, openWorldHint: true },
      description:
        "The text of a web page, read by Infino Cloud: pass its `url` (http or https), such as a page a web " +
        "search named. A markup page comes back as its words, a table's cells kept apart; a CSV, JSON or plain " +
        "text page as sent. A long page comes a stretch at a time: pass the answer's `next_offset` as `offset` " +
        "to read on. Use it for figures the database does not hold - a published series, an index's values - " +
        "and take them from the page, never from memory.",
      inputSchema: {
        url: z.string().min(1).describe("The page's address, http or https."),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("The character to start from: a previous answer's `next_offset`. 0 when absent."),
      },
    },
    async ({ url, offset }) => {
      try {
        const page = await platform.webFetch(url, offset ?? 0);
        const text = String(page.text ?? "");
        const from = Number(page.offset ?? 0);
        const next = page.next_offset == null ? "" : `; read on with offset ${page.next_offset}`;
        const header =
          `${page.url} (${page.content_type || "no stated type"}): characters ${from}-${from + Array.from(text).length} ` +
          `of ${page.total_chars}${next}`;
        return { content: [{ type: "text" as const, text: `${header}\n\n${text}` }] };
      } catch (err) {
        return fail(`web_fetch failed: ${agentErr(err)}`);
      }
    },
  );
}
