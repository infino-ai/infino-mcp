// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The server's configuration, read once from the environment at startup.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ConnectOptions } from "@infino-ai/infino";
import { errText as translate } from "./guards.js";
import {
  isOpenSearchUri,
  openSearchTarget,
  strayOpenSearchSettings,
  type OpenSearchTarget,
} from "./opensearch/config.js";

// --- connection (env-configured, opened once at startup) -------------------
//
// The agent never manages connections: the server is pointed at the data via
// INFINO_MCP_URI, which selects the backend by its scheme:
//   - a local path or an s3://|az:// bucket  → an embedded catalog opened
//     in-process, with credentials from the standard AWS_*/AZURE_* variables
//     (AWS S3 uses the default endpoint; for an S3-compatible store — Cloudflare
//     R2, MinIO, Backblaze B2 — set AWS_ENDPOINT_URL alongside the AWS_* keys);
//   - an https://<host>/<database> URI       → the hosted Infino Cloud service,
//     authenticated with an API key (INFINO_API_KEY);
//   - an opensearch+https://<cluster> URI    → an OpenSearch cluster that runs
//     the Infino plugin, called as the person the server serves, with their
//     own OpenSearch credentials (INFINO_OPENSEARCH_USER and _PASSWORD, or
//     INFINO_OPENSEARCH_TOKEN), so the cluster's security applies to every
//     call. Always read-only.

/** How much of an Infino Cloud account a connection with the features on
 * reaches (INFINO_MCP_SCOPE), widest first:
 * - `account` (the default): the connected database, and any other database
 *   of the account a call names in `database`, with infino_list_databases to
 *   name them.
 * - `database`: the connected database alone. No tool takes `database`, and
 *   infino_list_databases is not offered.
 * - `table`: the fixed table (INFINO_MCP_TABLE) of the connected database
 *   alone. The Infino Cloud tools take neither `database` nor `table`, every
 *   other tool refuses another table, infino_sql refuses a statement that
 *   names one, and the tools that span tables are not offered. This one also
 *   holds a local catalog (a path or a bucket), and an account without the
 *   features, to its fixed table.
 * A narrower scope is added here, after the ones it narrows. */
export const SCOPES = ["account", "database", "table"] as const;
export type Scope = (typeof SCOPES)[number];

export interface ServerConfig {
  /** What the server serves: a local path, an s3://|az:// bucket, or https://<host>/<database>. */
  uri: string;
  /** Whether `uri` is a hosted Infino Cloud database. */
  isHosted: boolean;
  /** The API key for a hosted connection, if one is set. */
  apiKey: string | undefined;
  /** Whether infino_ask was asked for (INFINO_MCP_ASK). */
  askTool: boolean;
  /** Whether infino_web_fetch was asked for (INFINO_MCP_WEB_FETCH). */
  webFetchTool: boolean;
  /** Whether the server offers nothing that changes data (INFINO_MCP_READ_ONLY). */
  readOnly: boolean;
  /** Whether infino_table_card and infino_validate were asked for (INFINO_MCP_API_TOOLS). */
  apiTools: boolean;
  /** How much of the account the server reaches (INFINO_MCP_SCOPE). */
  scope: Scope;
  /** The table the server is set to (INFINO_MCP_TABLE), if one is named. */
  table: string | undefined;
  /** The column of that table a search, count or find reads when a call
   * names none (INFINO_MCP_TEXT_COLUMN), if the host named one. */
  textColumn: string | undefined;
  /** What to hand `connect`. */
  connectOptions: ConnectOptions;
  /** The OpenSearch cluster and the person's credentials, when `uri` is an
   * opensearch+https:// address; the binding is then not opened at all. */
  openSearch: OpenSearchTarget | undefined;
}

// When INFINO_MCP_URI is unset or blank, default to a durable per-user directory so a
// fresh install persists across restarts with no configuration. Fall back to
// an ephemeral in-process catalog if that directory can't be created (a
// sandboxed or read-only host, or a registry health-check spawn): the server
// must always start — a hard exit would leave it permanently "unhealthy".
// Real deployments set INFINO_MCP_URI to their own path or an s3://|az:// URI.
function defaultUri(): string {
  const dir = join(homedir(), ".infino", "mcp");
  try {
    mkdirSync(dir, { recursive: true });
    console.error(
      `INFINO_MCP_URI not set; using ${dir} (persistent). Set INFINO_MCP_URI to ` +
        "point at your own path, an s3://|az:// bucket, or a hosted " +
        "https://<host>/<database> endpoint.",
    );
    return dir;
  } catch (err) {
    console.error(
      `INFINO_MCP_URI not set and ${dir} is not writable ` +
        `(${translate(err)}); serving an ephemeral in-process ` +
        "catalog (memory://).",
    );
    return "memory://";
  }
}

export function readConfig(): ServerConfig {
  // A blank value counts as unset. Clients that template the environment from
  // optional settings, such as the Claude Code plugin's userConfig, pass an empty
  // string when the user leaves the field blank, and that has to mean "use the
  // default", not "open a catalog at the empty path".
  const uri = process.env.INFINO_MCP_URI?.trim() || defaultUri();

  // A hosted (Infino Cloud) target is an https:// URI that carries the database
  // in its path (https://<host>/<database>); any other scheme is an embedded
  // catalog on a local path or an object-storage bucket. The two authenticate
  // differently — a hosted connection with an API key, an embedded one with the
  // object store's own AWS_*/AZURE_* variables — so the scheme selects which
  // credential we hand to connect below.
  const isHosted = /^https?:\/\//i.test(uri);

  // An OpenSearch cluster is called as the person, with credentials of their
  // own. Settings that do not name exactly one way to sign in stop the
  // server: calling the cluster as anyone else, or as no one, is not a
  // fallback this backend has. So do OpenSearch credentials beside a URI
  // that is not an OpenSearch address: the server would otherwise open
  // something other than the cluster they were set for.
  let openSearch: OpenSearchTarget | undefined;
  const stray = strayOpenSearchSettings(uri, process.env);
  if (stray) {
    console.error(`${stray}. The server did not start.`);
    process.exit(1);
  }
  if (isOpenSearchUri(uri)) {
    try {
      openSearch = openSearchTarget(uri, process.env);
    } catch (err) {
      console.error(`${(err as Error).message}. The server did not start.`);
      process.exit(1);
    }
  }

  // For an embedded catalog, infino reads no credentials from the environment, so
  // gather the standard provider variables here and hand them to connect as
  // storageOptions, keyed by object_store's aws_*/azure_* config strings. Leaving
  // them all unset falls back to ambient cloud identity (an IAM instance role or
  // Azure managed identity). These are ignored for a hosted connection.
  const storageOptions: Record<string, string> = {};
  const addStorageOption = (key: string, value: string | undefined) => {
    if (value) storageOptions[key] = value;
  };

  // S3, and S3-compatible stores (Cloudflare R2 / MinIO / Backblaze B2) via a
  // custom endpoint.
  addStorageOption("aws_access_key_id", process.env.AWS_ACCESS_KEY_ID);
  addStorageOption("aws_secret_access_key", process.env.AWS_SECRET_ACCESS_KEY);
  addStorageOption("aws_session_token", process.env.AWS_SESSION_TOKEN);
  addStorageOption("aws_region", process.env.AWS_REGION);
  const s3Endpoint = process.env.AWS_ENDPOINT_URL;
  if (s3Endpoint) {
    storageOptions.aws_endpoint = s3Endpoint;
    // A custom endpoint needs a region; default to "auto" (what R2 expects).
    if (!storageOptions.aws_region) storageOptions.aws_region = "auto";
    // object_store rejects a plain-HTTP endpoint unless HTTP is allowed.
    if (s3Endpoint.startsWith("http://")) storageOptions.aws_allow_http = "true";
  }

  // Azure Blob.
  addStorageOption("azure_storage_account_name", process.env.AZURE_STORAGE_ACCOUNT);
  addStorageOption("azure_storage_account_key", process.env.AZURE_STORAGE_KEY);

  // API key for a hosted (https://) connection. The binding also reads
  // INFINO_API_KEY on its own, but we pass it explicitly so the credential path
  // is visible here and we can warn on an obvious misconfiguration.
  const apiKey = process.env.INFINO_API_KEY?.trim() || undefined;

  // Opt into a connect-time probe so bad credentials or an unreachable bucket
  // fail at startup instead of on the first search.
  const validate = ["1", "true", "yes"].includes((process.env.INFINO_MCP_VALIDATE ?? "").toLowerCase());

  // infino_ask runs a model loop billed to the account, so it is offered only
  // when asked for, and only on an account with the agent tools on.
  const askTool = ["1", "true", "yes"].includes((process.env.INFINO_MCP_ASK ?? "").toLowerCase());

  // infino_web_fetch has the service fetch an address the agent chooses, so it
  // too is offered only when asked for, on an account with the agent tools on.
  const webFetchTool = ["1", "true", "yes"].includes((process.env.INFINO_MCP_WEB_FETCH ?? "").toLowerCase());

  // Read-only mode is an extra a host turns on when it embeds this server for
  // someone who must not change the data: the tools that write are not
  // offered, and infino_sql runs reads only. Off, nothing here holds a write
  // back, on any kind of connection. It is a safety switch, so unlike the
  // settings above a value it does not know stops the server: a typo read as
  // off would serve writes to someone who was meant to have none.
  const readOnlyNamed = (process.env.INFINO_MCP_READ_ONLY ?? "").trim().toLowerCase();
  const readOnlyAsked = ["1", "true", "yes", "on"].includes(readOnlyNamed);
  if (!readOnlyAsked && !["", "0", "false", "no", "off"].includes(readOnlyNamed)) {
    console.error(
      `INFINO_MCP_READ_ONLY=${readOnlyNamed} is not understood: set it to 1, true, yes or on for read-only ` +
        "mode, to 0, false, no or off (or leave it unset) for none. The server did not start.",
    );
    process.exit(1);
  }
  // An OpenSearch connection is always read-only: the cluster takes writes
  // through its own APIs (bulk indexing), and the plugin serves none here.
  if (openSearch && readOnlyNamed !== "" && !readOnlyAsked) {
    console.error(
      `INFINO_MCP_READ_ONLY=${readOnlyNamed} is overridden: an OpenSearch connection is always read-only.`,
    );
  }
  const readOnly = readOnlyAsked || openSearch !== undefined;

  // infino_table_card and infino_validate give a caller driving its own
  // retrieval the table's card and the check of a result as tools of their
  // own; infino_sql then carries neither. Off, the card of a fixed table is in
  // the infino_sql description and the check comes back with a statement's
  // rows. It decides what the tools return, so a value it does not know stops
  // the server, as read-only mode does.
  const apiToolsNamed = (process.env.INFINO_MCP_API_TOOLS ?? "").trim().toLowerCase();
  const apiTools = ["1", "true", "yes", "on"].includes(apiToolsNamed);
  if (!apiTools && !["", "0", "false", "no", "off"].includes(apiToolsNamed)) {
    console.error(
      `INFINO_MCP_API_TOOLS=${apiToolsNamed} is not understood: set it to 1, true, yes or on to offer ` +
        "infino_table_card and infino_validate, to 0, false, no or off (or leave it unset) for neither. " +
        "The server did not start.",
    );
    process.exit(1);
  }

  // How much of the account the server reaches. Blank is the default, as for
  // every setting a client may template in empty. A value that names no scope
  // stops the server here, as one read-only mode does not know does: starting
  // anyway could only mean falling back to the whole account, which is more
  // than whoever set a scope meant to offer.
  const scopeNamed = (process.env.INFINO_MCP_SCOPE ?? "").trim().toLowerCase() || "account";
  if (!(SCOPES as readonly string[]).includes(scopeNamed)) {
    console.error(
      `INFINO_MCP_SCOPE=${scopeNamed} is not a scope: set it to one of ${SCOPES.join(", ")}, or leave it unset ` +
        "for account. The server did not start.",
    );
    process.exit(1);
  }
  const scope = scopeNamed as Scope;

  // The one table a host points the server at for its user. Blank is unset.
  // The `table` scope holds the session to it, so that scope with no table
  // named stops the server, as a value that names no scope does.
  const table = process.env.INFINO_MCP_TABLE?.trim() || undefined;
  if (scope === "table" && table === undefined) {
    console.error(
      "INFINO_MCP_SCOPE=table holds the server to one table and INFINO_MCP_TABLE names none: set " +
        "INFINO_MCP_TABLE to the table, or choose another scope. The server did not start.",
    );
    process.exit(1);
  }

  // The fixed table's main text column, where the host says which it is
  // rather than leaving it to the table's card or its column names. It
  // decides what a search, a count and a find read, so it stops the server
  // when it cannot apply: here with no fixed table to name a column of, and
  // at startup when the table has no such full-text indexed column.
  const textColumn = process.env.INFINO_MCP_TEXT_COLUMN?.trim() || undefined;
  if (textColumn !== undefined && table === undefined) {
    console.error(
      `INFINO_MCP_TEXT_COLUMN=${textColumn} names a column of the fixed table and INFINO_MCP_TABLE names ` +
        "none: set INFINO_MCP_TABLE to the table, or drop INFINO_MCP_TEXT_COLUMN. The server did not start.",
    );
    process.exit(1);
  }

  const connectOptions: ConnectOptions = {};
  if (openSearch) {
    // Nothing is handed to `connect`: the binding is not opened. The
    // object-store variables do not apply to a cluster.
  } else if (isHosted) {
    // Hosted (Infino Cloud): authenticate with the API key; the platform owns the
    // storage, so the object-store credentials don't apply.
    // A plain http:// address to a host other than this machine is refused
    // unless asked for, since it sends the API key and the data unencrypted.
    // INFINO_MCP_ALLOW_HTTP is for a service inside a private network that
    // has no TLS. A value it does not know is off, the safe side.
    if (["1", "true", "yes", "on"].includes((process.env.INFINO_MCP_ALLOW_HTTP ?? "").trim().toLowerCase())) {
      connectOptions.allowHttp = true;
    }
    if (apiKey) {
      connectOptions.apiKey = apiKey;
    } else {
      console.error(
        "INFINO_MCP_URI is a hosted https:// endpoint but INFINO_API_KEY is not " +
          "set — requests will likely be rejected with an authentication error.",
      );
    }
  } else {
    if (Object.keys(storageOptions).length > 0) connectOptions.storageOptions = storageOptions;
    if (apiKey) {
      console.error(
        "INFINO_API_KEY is set but INFINO_MCP_URI is not a hosted https:// " +
          "endpoint — the key is ignored for local and object-storage connections.",
      );
    }
  }
  if (validate) connectOptions.validate = true;

  return {
    uri,
    isHosted,
    apiKey,
    askTool,
    webFetchTool,
    readOnly,
    apiTools,
    scope,
    table,
    textColumn,
    connectOptions,
    openSearch,
  };
}
