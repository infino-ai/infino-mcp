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
// INFINO_MCP_TABLE names the one table such a connection is for: the Infino
// Cloud tools read it when a call names none, and their descriptions and the
// server's instructions are written from its columns. It applies to a local
// catalog too, and to an account without the agent tools, where infino_find
// and infino_read then run over the binding (local.ts). The `table` scope
// holds the session to it.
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
import { AgentApi, CALL_TIMEOUT_MS, hostedEndpoint } from "./agent-api.js";
import { readConfig } from "./config.js";
import { BlockingPlatform } from "./opensearch/blocking.js";
import { OPENSEARCH_DATABASE, openSearchCatalog } from "./opensearch/connection.js";
import { OPENSEARCH_PREFIX } from "./platform/client.js";
import { embedderInfo, warmEmbedder } from "./embedding.js";
import { errText as translate } from "./guards.js";
import { LocalTables, catalogConnection, catalogSignature } from "./local.js";
import { DataPlane } from "./platform/data.js";
import { TextColumnError } from "./platform/table-shape.js";
import { registerAgentTools } from "./tools/agent.js";
import { registerCatalogTools } from "./tools/catalog.js";
import { codeInstructions, registerCodeTools } from "./tools/code.js";
import { codeDatabaseFromEnv, codeRootFromEnv, configureHostedFromEnv, hostedTarget } from "./code/config.js";
import { hostedDbFor } from "./code/context.js";
import {
  agentErrFor,
  heldTable,
  holdToTable,
  reachesAccount,
  type Db,
  type ToolContext,
} from "./tools/context.js";
import { registerDatabaseTools } from "./tools/databases.js";
import { registerDocumentTools } from "./tools/documents.js";
import { registerHydrateTools } from "./tools/hydrate.js";
import { registerPageTools } from "./tools/pages.js";
import { registerPlatformTools } from "./tools/platform.js";
import { registerSearchTools } from "./tools/search.js";
import { registerSqlTool } from "./tools/sql.js";
import {
  describeFixedTable,
  fixedTableInstructions,
  localDatabaseTables,
  readDatabaseTables,
} from "./tools/table-text.js";
import { DATA_WINDOWS_TEXT } from "./data-windows.js";

/** The budgets of one request by the tools that read rows over the service's
 * REST routes. An MCP client commonly gives a tool call a minute, so a
 * request that waits out a database coming up and is then answered has to
 * fit inside that: up to 15 s of retries on "not ready yet", then 40 s for
 * the answer. A database still not up by then is reported in the service's
 * words, with how long was waited, and the next call tries again. */
const PLATFORM_TIMEOUT_MS = 40_000;
const PLATFORM_COLD_START_SECS = 15;

const {
  uri,
  isHosted,
  apiKey,
  askTool,
  webFetchTool,
  readOnly,
  scope,
  table,
  textColumn,
  connectOptions,
  openSearch,
} = readConfig();

// The fixed table's main text column where the host named it
// (INFINO_MCP_TEXT_COLUMN): handed to whatever reads that table's shape.
const fixedText = table !== undefined && textColumn !== undefined ? { table, column: textColumn } : undefined;

/** Stop the server when `err` says the fixed table cannot be searched by the
 * column the host named, as a guard setting with a value it does not know
 * stops it: serving on would search another column than the host meant. */
function stopOnTextColumn(err: unknown): void {
  if (!(err instanceof TextColumnError)) return;
  console.error(`${err.message} The server did not start.`);
  process.exit(1);
}

// A local catalog set to a table (see below) is read through one connection
// that is reopened when the catalog changed; every other connection is
// opened once, here.
const reopened =
  !isHosted && !openSearch && !/^memory:/i.test(uri) && table !== undefined
    ? catalogConnection(
        (): Db => connect(uri, connectOptions),
        () => catalogSignature(uri),
      )
    : null;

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
    db = reopened ? reopened() : connect(uri, connectOptions);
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

// Asked of the service before the server is made, since the fixed table's
// description goes into the instructions and the tool text; nothing here is
// registered or served yet.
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
if (agentApi) {
  try {
    agentTools = await agentApi.agentApisEnabled();
  } catch (err) {
    console.error(
      `Could not ask whether this account has the agent tools (${agentErrFor(isHosted)(err)}); serving without them.`,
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
    ...(fixedText ? { textColumn: fixedText } : {}),
  });
}

// A local catalog (a path or a bucket) set to a table (INFINO_MCP_TABLE) has
// its tables read by their shape too, from the engine's own schema
// (local.ts): infino_find and infino_read then run over them. With no table
// named, a local catalog is served as it always was. The in-process catalog
// (memory://) is not one of them: it starts empty on every run, so there is
// no table of it to set the server to.
//
// Such a catalog is commonly written by another process while this server
// reads it, and an open connection keeps each table as it first read it: it
// never sees a later commit of another connection's. So here every use of
// the catalog asks for the connection (local.ts, `catalogConnection`): the
// held one while the catalog is unchanged, a new one once it changed. On a
// folder the change is read off the engine's commit pointers before each
// use, so the call after a commit reads it; on a bucket, where there is
// nothing cheap to read, the held connection serves for RECHECK_WINDOW_MS.
// ponytail: the engine keeps memory for each connection that ran a query,
// after the connection is gone, and the binding cannot refresh one. Measured
// on 0.13: about 0.2 MB a connection over a small table, more with the
// number of segments the table is in (about 2 MB over 300 unoptimized
// appends). So memory grows by that much per change this server observes
// (on a bucket, per window it is used in), not per call, and a server that
// reads an unchanging folder does not grow. The way past it is a refresh in
// the binding, called here in place of a reopen.
if (reopened) {
  ctx.db = new Proxy(db, {
    get: (_held, name) =>
      typeof name === "symbol" || name === "then"
        ? undefined
        : (...args: unknown[]) =>
            (reopened() as unknown as Record<string, (...call: unknown[]) => unknown>)[name](...args),
  });
  ctx.local = new LocalTables(db, reopened, fixedText);
}

// The fixed table (INFINO_MCP_TABLE) is read by the tools that read a table
// by its shape, so it means something where those are: an Infino Cloud
// connection, or a local catalog. On an account with the features on its
// shape and card are read here, once and within a budget, for the tool
// descriptions
// (tools/table-text.ts); a table not described in time is still the default,
// under the general text. In the same window the connected database's other
// tables are asked about: whether any has pages decides whether infino_page
// is offered, in every scope, and with a fixed table outside the `table`
// scope their columns go into the infino_sql description, and whether any
// holds documents decides, with the fixed table's own, whether infino_read
// is offered (tools/context.ts, `readOffered`).
//
// An Infino Cloud account without the agent tools has no card and none of
// the routes that read one, but the binding describes its tables as it does
// a local catalog's: the fixed table is read the same way there (local.ts,
// `remote`), through the one connection, each call a request of its own. So
// it is the default table, the descriptions are written from its columns,
// the `table` scope holds, and infino_find and infino_read run as plain
// statements. Nothing that needs the agent routes is offered or asked for.
if (isHosted && !ctx.data && table !== undefined) {
  ctx.local = new LocalTables(db, undefined, fixedText, true);
  console.error(
    `INFINO_MCP_TABLE=${table} is on without the agent tools, which this account does not have (or the ` +
      `service could not be asked): ${table} is read by its columns, through the regular API, with no card.`,
  );
}
if (table !== undefined && !ctx.data && !ctx.local) {
  // The `table` scope cannot be kept on a connection with no fixed table,
  // and serving without it would offer every table to someone meant to have
  // one: the server stops, as it does for a scope it does not know.
  if (scope === "table") {
    console.error(
      `INFINO_MCP_SCOPE=table holds the server to ${table}, which takes an Infino Cloud connection, or a ` +
        "local catalog on a path or in a bucket, and this is neither. The server did not start.",
    );
    process.exit(1);
  }
  console.error(
    `INFINO_MCP_TABLE=${table} is ignored: a fixed table applies to an Infino Cloud connection, or to a ` +
      "local catalog on a path or in a bucket." +
      (textColumn === undefined ? "" : " INFINO_MCP_TEXT_COLUMN is ignored with it."),
  );
} else if (ctx.local && table !== undefined) {
  ctx.table = table;
  ctx.textColumn = textColumn;
  try {
    // No card and no service: the schema describes the table, and this
    // server's embedder embeds a query for its vector column.
    // Its vectors may sit in a table of their own beside it.
    const vectors = ctx.local.vectors(table) ?? undefined;
    ctx.described = {
      shape: ctx.local.shape(table),
      serviceEmbeds: false,
      local: true,
      ...(vectors ? { vectors } : {}),
    };
    // The tables beside it are read on a local catalog alone. Over the
    // hosted transport each is a blocking request with no budget, made
    // before the client is answered, so there the fixed table's one read
    // is all startup makes: infino_list_tables names the rest.
    if (scope !== "table" && !isHosted) {
      ctx.tables = localDatabaseTables(ctx.local, table, vectors?.table);
    }
  } catch (err) {
    stopOnTextColumn(err);
    console.error(
      `INFINO_MCP_TABLE: ${table} could not be described (${translate(err, { hosted: isHosted })}); the tool ` +
        `descriptions stay the general ones, and the tools still read ${table} by default.`,
    );
  }
} else if (ctx.data) {
  const why = agentErrFor(isHosted);
  if (table !== undefined) {
    ctx.table = table;
    ctx.textColumn = textColumn;
  }
  // A table read in time that the host's text column does not fit stops the
  // server here; one not read in time fails each call that reads it instead.
  const describing =
    table === undefined
      ? undefined
      : describeFixedTable(ctx.data, table, why).catch((err: unknown) => {
          stopOnTextColumn(err);
          throw err;
        });
  const [described, beside] = await Promise.all([
    describing,
    // The tables beside the fixed one are listed outside the `table` scope.
    readDatabaseTables(
      ctx.data,
      table,
      scope === "table" ? Promise.resolve(false) : (describing ?? Promise.resolve(false)),
      why,
    ),
  ]);
  ctx.described = described;
  ctx.tables = {
    pages: described?.shape.pages === true || (beside?.pages ?? false),
    others: beside?.others ?? [],
    otherCount: beside?.otherCount ?? 0,
    // Whether a table beside the fixed one holds documents, where the read
    // of them could tell: it decides whether infino_read is offered.
    ...(beside?.documents === undefined ? {} : { documents: beside.documents }),
  };
}

// The table the session is held to (INFINO_MCP_SCOPE=table), if it is. The
// service's own retrieval loop reads whatever tables its question needs, so
// infino_ask is not offered there.
const held = heldTable(ctx);
const ask = askTool && held === undefined;
if (askTool && !ask) console.error("INFINO_MCP_ASK is ignored in the table scope: an ask reads any table.");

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

/** How an answer over an Infino Cloud database names the rows it rests on:
 * as links a reader opens, on every table that has them, and checked before
 * it is given. */
const CITE_ROWS_TEXT =
  "Cite the rows an answer rests on. Where a table's rows each have their own link - a message's permalink, a " +
  "page's URL - infino_describe_table names it as `link_column`. Pass `links: true` to " +
  "a search or infino_sql to have every row come back with it (a find always does): cite each row as a " +
  "markdown link to that link, with words " +
  "naming the row as its text, never by an id, and never give a row a link it did not carry. Before giving the " +
  "answer, check the draft with infino_cite: it names every link no row has and every sentence its linked row " +
  "does not bear out.";

const server = new McpServer(
  { name: "infino", version },
  {
    instructions:
      // With a fixed table that startup described, the opening and the
      // routing are that table's own (tools/table-text.ts), each line for a
      // tool registered below; without one, the general text.
      (ctx.described
        ? fixedTableInstructions(ctx.described, {
            held: held !== undefined,
            otherTables: ctx.tables?.otherCount ?? 0,
            describeColumns: agentApi !== null && agentTools,
            joinKeys: agentApi !== null && agentTools && held === undefined,
            apiTools: ctx.data !== undefined,
            account: reachesAccount(ctx),
            hydrate: ctx.data !== undefined && !readOnly,
            hydrateStatus: ctx.data !== undefined && readOnly,
          }) + "\n\n"
        : "Infino is an embedded retrieval engine for data on object storage: full-text (BM25), vector, " +
          "hybrid, and SQL search over one copy of the data, in-process, with no separate server or managed " +
          "service. Tables are stored as valid Parquet; DuckDB or pyarrow can read the same files. These tools " +
          "retrieve from a connected catalog of tables.\n\n" +
          "Pick a tool by the question shape:\n" +
          "- infino_keyword_search — literal terms, identifiers, error codes, names (ranked BM25).\n" +
          "- infino_semantic_search — meaning or paraphrase when the exact wording is unknown; its optional " +
          "'filter' restricts the ranking to rows matching a keyword predicate first.\n" +
          "- infino_hybrid_search — a query carrying both specific terms and an intent (fuses keyword + semantic in one pass).\n" +
          "- infino_sql — counts, joins, aggregates, and filtering by exact column value (structural, not relevance).\n" +
          "- infino_token_match / infino_exact_match — unranked keyword / exact-equality filters.\n" +
          "- infino_list_tables / infino_describe_table — discover the tables and their columns before searching.\n\n") +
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

// In the `table` scope every tool registered below is held to the fixed
// table: a call that names another is refused before its handler runs.
if (held !== undefined) holdToTable(server, held);

registerCatalogTools(server, ctx);

// The search tools come second in the list; on an account with the agent
// tools on, the hybrid search can also be run by the service.
registerSearchTools(server, ctx, agentApi && agentTools ? agentApi : null);
registerSqlTool(server, ctx, agentApi ? { api: agentApi, tools: agentTools } : null);
if (!readOnly) registerDocumentTools(server, ctx);

// --- agent tools (Infino Cloud accounts with the agent routes on) ----------

if (agentApi && agentTools) registerAgentTools(server, ctx, agentApi, ask);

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
// infino_find and infino_read, over the service or a local catalog, and
// beside them, when asked for, infino_table_card and infino_validate.
registerPlatformTools(server, ctx);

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
    `ask: ${agentTools && ask ? "on" : "off"}, read-only: ${readOnly ? "on" : "off"}, scope: ${scope}, ` +
    `table: ${ctx.table ?? "none"})`,
);
