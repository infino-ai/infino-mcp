#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// MCP server for Infino. Lets an agent run retrieval and writes over data on
// object storage from any MCP client. Exposes catalog discovery and management
// (list/describe/create/drop), keyword (BM25), semantic (local-embedding
// vector), and hybrid (fused) search, unranked token/exact match, SQL, and
// document writes (add/update/delete).
//
// Scope rule: one tool per operation the `@infino-ai/infino` binding exposes,
// plus the one piece of glue the engine's bring-your-own-vectors model forces
// on an agent: turning text into a vector (see embedding.ts). Nothing else is
// invented here; bulk ingestion, chunking, and upsert live in the CLI, the
// SDKs, or the engine.
//
// One deliberate exception: on Infino Cloud, an account can have the agent
// routes switched on, which describe a table, find the keys tables join on,
// and answer a question with the service's own retrieval loop. Those are not
// binding operations, so they are called over HTTPS (see agent-api.ts), and
// their tools are offered only on a hosted connection whose account has them
// on, checked once at startup. Everywhere else they do not appear.
//
// The binding's surface is always advertised. Who may write is decided by the
// hosted API key's capabilities (a read-scoped key gets 403 on writes) and by
// whoever configured the local path or bucket credentials; how much a client
// confirms before a destructive call is the client's decision, driven by the
// tool annotations (tools/context.ts). There is no server-side write gate.
//
// One extra a host can turn on: INFINO_MCP_READ_ONLY, for a client that embeds
// this server for someone who must not change the data. The tools that write
// are then not registered and infino_sql runs reads only, on every kind of
// connection. It is off unless asked for, and off is the design above.
// INFINO_MCP_SCOPE is the other: `database` holds an Infino Cloud connection
// to the database it was pointed at, whatever else the key could see.
//
// A third backend: an OpenSearch cluster that runs the Infino plugin
// (INFINO_MCP_URI=opensearch+https://<cluster>). The binding is not opened;
// the same read tools call the plugin's mirror of the hosted API over REST
// (opensearch/), as the person the server serves, with their own OpenSearch
// credentials, so the cluster's security applies to every call. It is always
// read-only.
//
// Layout: config.ts reads the environment; each file under tools/ registers
// one group of tools; this file connects, builds the server, and registers the
// groups in the order a client lists them.

import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { connect } from "@infino-ai/infino";
import { AgentApi, CALL_TIMEOUT_MS, hostedEndpoint, transientFailure } from "./agent-api.js";
import { readConfig } from "./config.js";
import { BlockingPlatform } from "./opensearch/blocking.js";
import { OPENSEARCH_DATABASE, openSearchCatalog } from "./opensearch/connection.js";
import { OPENSEARCH_PREFIX } from "./platform/client.js";
import { embedderInfo, warmEmbedder } from "./embedding.js";
import { errText as translate } from "./guards.js";
import { DataPlane } from "./platform/data.js";
import { registerAgentTools } from "./tools/agent.js";
import { registerCatalogTools } from "./tools/catalog.js";
import { codeInstructions, registerCodeTools } from "./tools/code.js";
import { codeDatabaseFromEnv, codeRootFromEnv, configureHostedFromEnv, hostedTarget } from "./code/config.js";
import { hostedDbFor } from "./code/context.js";
import { agentErrFor, reachesAccount, type Db, type ToolContext } from "./tools/context.js";
import { registerDatabaseTools } from "./tools/databases.js";
import { registerDocumentTools } from "./tools/documents.js";
import { registerHydrateTools } from "./tools/hydrate.js";
import { anyTablePaged, registerPageTools } from "./tools/pages.js";
import { registerPlatformTools } from "./tools/platform.js";
import { registerSearchTools } from "./tools/search.js";
import { registerSqlTool } from "./tools/sql.js";
import { apiToolsLines, routingText } from "./tools/supergrep-text.js";
import { DATA_WINDOWS_TEXT } from "./data-windows.js";

/** The budgets of one request by the tools that read rows over the service's
 * REST routes. An MCP client commonly gives a tool call a minute, so a
 * request that waits out a database coming up and is then answered has to
 * fit inside that: up to 15 s of retries on "not ready yet", then 40 s for
 * the answer. A database still not up by then is reported in the service's
 * words, with how long was waited, and the next call tries again. */
const PLATFORM_TIMEOUT_MS = 40_000;
const PLATFORM_COLD_START_SECS = 15;

const { uri, isHosted, apiKey, askTool, webFetchTool, readOnly, scope, connectOptions, openSearch } =
  readConfig();

let db: Db;
try {
  if (openSearch) {
    // The cluster's indices, read through the interface the binding's
    // catalog offers: every call one request to the plugin, made as the
    // person, on the budgets of the other REST reads.
    const platform = new BlockingPlatform(
      {
        baseUrl: openSearch.baseUrl,
        database: OPENSEARCH_DATABASE,
        authorization: openSearch.authorization,
        prefix: OPENSEARCH_PREFIX,
        refuseRedirects: true,
      },
      { timeoutMs: PLATFORM_TIMEOUT_MS, coldStartSecs: PLATFORM_COLD_START_SECS },
    );
    // It serves the read calls the tools make and refuses every other with
    // the reason (opensearch/connection.ts).
    db = openSearchCatalog(platform.invoke, openSearch.caller) as unknown as Db;
    // INFINO_MCP_VALIDATE: credentials the cluster refuses stop the server
    // now rather than on the first call.
    if (connectOptions.validate) db.listTables();
  } else {
    db = connect(uri, connectOptions);
  }
} catch (err) {
  const refusal = translate(err, { hosted: isHosted });
  // The refusal of a plain http:// address names the SDK's options; here the
  // way to turn it on is the server's own setting.
  const hint = /http:\/\/ is only allowed for loopback/.test(refusal)
    ? " In this server, set INFINO_MCP_ALLOW_HTTP=1 to allow it."
    : "";
  console.error(`Failed to connect to ${uri}: ${refusal}${hint}`);
  process.exit(1);
}

// Writes used to sit behind INFINO_MCP_ENABLE_WRITES. The variable is accepted
// and ignored so an existing config keeps booting; it is never honored, because
// honoring it would make writes something a config has to switch on again.
// Read-only mode is its own variable, INFINO_MCP_READ_ONLY, read in config.ts.
if (process.env.INFINO_MCP_ENABLE_WRITES !== undefined) {
  console.error(
    "INFINO_MCP_ENABLE_WRITES is set but no longer read: writes are on unless INFINO_MCP_READ_ONLY is set. " +
      "Remove the variable; scope the API key instead to restrict a hosted connection.",
  );
}

// --- server ----------------------------------------------------------------

// Server-level instructions are returned to the client on initialize and shown
// to the model — the highest-leverage place to position Infino and steer which
// tool fires when. Kept factual and answer-first (no keyword stuffing).
// The version a client is told is the package's own: package.json ships in the
// npm tarball beside dist/.
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

// An OpenSearch cluster is reached over the network as a hosted database
// is, so its tools say so too (`openWorldHint`).
const ctx: ToolContext = { db, hosted: isHosted || openSearch !== undefined, readOnly, scope };

// --- Infino Cloud: the account's features, asked once at startup -------------
//
// Asked before the tools that depend on it are registered, so the tool list a
// client sees is fixed for the session. Any failure to ask reads as off: the
// binding's tools still serve, and the reason goes to stderr.

const endpoint = isHosted ? hostedEndpoint(uri) : null;
const agentApi = endpoint && apiKey ? new AgentApi(endpoint, apiKey) : null;
let agentTools = false;
// Set when the check got no answer and the agent tools are served anyway:
// the binding's own table tools are then served beside them.
let agentToolsUnconfirmed = false;
if (agentApi) {
  try {
    agentTools = await agentApi.agentApisEnabled();
  } catch (err) {
    // A check that got no answer (no response, a dropped connection, the
    // service busy or failing) says nothing about the account, and serving
    // without the agent tools would quietly take the tables' cards from every
    // answer this session gives. They are served, with infino_list_tables and
    // infino_describe_table beside them for an account that turns out not to
    // have them. A refusal is the service's answer: served without them.
    agentTools = agentToolsUnconfirmed = transientFailure(err);
    console.error(
      `Could not ask whether this account has the agent tools (${agentErrFor(isHosted)(err)}); ` +
        (agentTools
          ? "serving them anyway, with infino_describe_table beside them in case it does not."
          : "serving without them."),
    );
  }
}

// The same accounts reach their data over the service's REST routes, through
// one owner of the clients and the table shapes (platform/data.ts): the
// connected database by default, another of the account's when a call names it.
if (endpoint && apiKey && agentTools) {
  ctx.data = new DataPlane({
    account: { baseUrl: endpoint.base, apiKey },
    database: endpoint.database,
    clientOptions: { timeoutMs: PLATFORM_TIMEOUT_MS, coldStartSecs: PLATFORM_COLD_START_SECS },
    quickTimeoutMs: CALL_TIMEOUT_MS,
  });
}

// Whether a table of the connected database has pages decides whether
// infino_page is offered (tools/pages.ts). It is asked here, once and within
// a budget, before the tools are registered.
// Not where the features check got no answer: the service it asks is the one
// that did not answer, and the time is the client's startup budget.
if (ctx.data && !agentToolsUnconfirmed) ctx.paged = await anyTablePaged(ctx.data, agentErrFor(isHosted));

// The repository whose code the code tools answer over, when the host named one.
const codeRoot = codeRootFromEnv();
const codeDatabase = codeDatabaseFromEnv();
// The Infino Cloud database its index is also written to, when the host
// named one (INFINO_MCP_CODE_DATABASE): only then does code leave the
// machine. A database named with no account to hold it is said and left
// out: the code stays on this machine, which is the safe side of the
// setting, and every other tool is still served.
let codeCloud: ReturnType<typeof hostedDbFor> | undefined;
if (codeRoot) {
  const missing = configureHostedFromEnv();
  if (missing) console.error(`${missing}. The code index stays on this machine.`);
  const target = hostedTarget();
  if (target) codeCloud = hostedDbFor(target);
} else if (codeDatabase) {
  const root = process.env.INFINO_MCP_CODE_ROOT?.trim();
  const reason =
    root && !root.startsWith("${")
      ? "INFINO_MCP_CODE_TOOLS is off"
      : "INFINO_MCP_CODE_ROOT names no repository";
  console.error(`INFINO_MCP_CODE_DATABASE is ignored: ${reason}.`);
}

// On an account with the agent tools a table is read from its card
// (infino_describe_columns), and infino_describe_table is not offered.
const describeTool = agentApi && agentTools ? "infino_describe_columns" : "infino_describe_table";

/** What citing a row needs on an Infino Cloud database, beyond how a row is
 * cited, which the routing says in SuperGrep's words (tools/supergrep-text.ts,
 * `citeRows`): where a row's link comes from, and the check of a draft. */
const CITE_ROWS_TEXT =
  `A row's link - a message's permalink, a page's URL - is in the column ${describeTool} names as ` +
  "`link_column`. Pass `links: true` to a search or infino_sql to have every row come back with it (a find always " +
  "does). Before giving the answer, check the draft with infino_cite: it names every link no row has and every " +
  "sentence its linked row does not bear out.";

const server = new McpServer(
  { name: "infino", version },
  {
    instructions:
      "Infino is an embedded retrieval engine for data on object storage: full-text (BM25), vector, " +
      "hybrid, and SQL search over one copy of the data, in-process, with no separate server or managed " +
      "service. Tables are stored as valid Parquet; DuckDB or pyarrow can read the same files. These tools " +
      "retrieve from a connected catalog of tables." +
      // SuperGrep's routing, word for word (tools/supergrep-text.ts); the
      // lines for the tools SuperGrep does not have are infino-mcp's own.
      routingText({ rows: Boolean(ctx.data), ask: Boolean(agentApi && agentTools && askTool) }, [
        // SuperGrep's OVERVIEW_PREAMBLE, its tool's name mapped: on an account with
        // infino_describe_columns the cards are how a table is read, and
        // infino_describe_table's names and types say nothing a card does not.
        agentApi && agentTools
          ? "- infino_describe_columns — no card is shown until a question needs one: call " +
            "infino_describe_columns with your question for the cards of the tables it needs, then with a table " +
            "for its columns.\n"
          : "- infino_list_tables / infino_describe_table — discover the tables and their columns before searching.\n",
        "- infino_keyword_search — literal terms, identifiers, error codes, names (ranked BM25).\n",
        "- infino_semantic_search — meaning or paraphrase when the exact wording is unknown; its optional " +
          "'filter' restricts the ranking to rows matching a keyword predicate first.\n",
        "- infino_token_match / infino_exact_match — unranked keyword / exact-equality filters.\n",
        ...apiToolsLines({ joins: agentTools, cardAndValidate: Boolean(ctx.data) }),
      ]) +
      "\n\n" +
      // How a window relative to now is read, after what the tables are and
      // before the code and writing paragraphs (data-windows.ts).
      DATA_WINDOWS_TEXT +
      "\n\n" +
      (ctx.data ? CITE_ROWS_TEXT + "\n\n" : "") +
      (codeRoot ? codeInstructions(codeCloud !== undefined) + "\n\n" : "") +
      // The last paragraph: how to write, or, in read-only mode, that there is no writing here.
      (readOnly
        ? "This server is read-only: it offers no tool that creates, changes, loads or deletes data, and " +
          "infino_sql runs reads only (a SELECT, or a WITH that only selects). Do not attempt a write; say " +
          "that this connection cannot change data."
        : "Writing data, in order: infino_create_database if a hosted database answers 404; infino_create_table " +
          "with a utf8 key column, large_utf8 text columns, and vector: true for semantic search (the server sizes " +
          "the vector column to its embedder); infino_add_documents with tens of rows per call, always including " +
          "the key; rows without a vector are embedded from their text. To replace rows, infino_delete_documents " +
          "by key predicate then add again; before any delete, check the predicate with infino_count or infino_sql. " +
          "Every write is one commit and is durable when the tool returns. For a whole corpus use the infino CLI " +
          "(infino ingest) or an SDK, not this server. There is no server-side write gate: the API key's " +
          "capabilities decide what a hosted connection may do, and you are responsible for what you change."),
  },
);

registerCatalogTools(server, ctx, {
  describeTable: describeTool === "infino_describe_table" || agentToolsUnconfirmed,
});

// The search tools come second in the list; on an account with the agent
// tools on, the hybrid search can also be run by the service.
registerSearchTools(server, ctx, agentApi && agentTools ? agentApi : null);
registerSqlTool(server, ctx, agentApi ? { api: agentApi, tools: agentTools } : null);
if (!readOnly) registerDocumentTools(server, ctx);

// --- agent tools (Infino Cloud accounts with the agent routes on) ----------

if (agentApi && agentTools) registerAgentTools(server, ctx, agentApi, askTool);

// The same accounts get the listing of the account's databases
// (tools/databases.ts) and the tools that read a table's rows over the
// service's REST routes (tools/platform.ts). The hydrate tools
// (tools/hydrate.ts) share the table shapes the read tools keep, so a load
// drops what is remembered of its table. A read-only server offers the
// status of a load alone: reading it changes nothing, and a load and its
// cancel write.
if (ctx.data) {
  // The listing of the account's databases goes with reaching them: a server
  // held to its own database (INFINO_MCP_SCOPE) does not offer it.
  if (reachesAccount(ctx)) registerDatabaseTools(server, ctx);
  registerHydrateTools(server, ctx);
  registerPageTools(server, ctx, webFetchTool);
}
// infino_find and infino_read, and beside them, when asked for,
// infino_table_card and infino_validate.
registerPlatformTools(server, ctx, describeTool, agentApi && agentTools ? agentApi : null);

// The code tools, over the index of a repository on this machine, when the
// host named one (INFINO_MCP_CODE_ROOT). They read that index and no table of
// the connected catalog.
if (codeRoot) registerCodeTools(server, codeRoot, codeCloud);

// --- transport -------------------------------------------------------------
// stdio for desktop/CLI clients (Claude Desktop/Code, Cursor). Logs go to
// stderr so they never corrupt the JSON-RPC stream on stdout.

const transport = new StdioServerTransport();
await server.connect(transport);
// Once the client is answered, the local model starts loading if asked to.
warmEmbedder();
console.error(
  `infino MCP server ready on stdio (uri: ${uri}, ` +
    `mode: ${openSearch ? `opensearch, as ${openSearch.caller}` : isHosted ? "hosted" : "embedded"}, ` +
    `embedder: ${embedderInfo()}, agent tools: ${agentTools ? "on" : "off"}, ` +
    `ask: ${agentTools && askTool ? "on" : "off"}, read-only: ${readOnly ? "on" : "off"}, scope: ${scope})`,
);
