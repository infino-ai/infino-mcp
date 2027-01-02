# Infino MCP server

[![npm](https://img.shields.io/npm/v/@infino-ai/mcp-server.svg)](https://www.npmjs.com/package/@infino-ai/mcp-server)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.infino--ai%2Fmcp--server-blue)](https://registry.modelcontextprotocol.io/?search=io.github.infino-ai/mcp-server)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-green.svg)](./LICENSE)

[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Infino-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522infino%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522%2540infino-ai%252Fmcp-server%2522%255D%257D)
[![Install in VS Code Insiders](https://img.shields.io/badge/VS_Code_Insiders-Install_Infino-24bfa5?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode-insiders%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522infino%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522%2540infino-ai%252Fmcp-server%2522%255D%257D)
[![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=infino&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBpbmZpbm8tYWkvbWNwLXNlcnZlciJdfQ%3D%3D)

An [MCP](https://modelcontextprotocol.io) server for [Infino](https://github.com/infino-ai/infino) — it lets an AI agent run **keyword**, **semantic**, **hybrid**, and **SQL** retrieval over your data on object storage — the retrieval layer for RAG, persistent agent memory, and search over your own files — from any MCP-compatible client (Claude Code, Claude Desktop, Cursor, VS Code, and others). Published on npm as [`@infino-ai/mcp-server`](https://www.npmjs.com/package/@infino-ai/mcp-server) and listed on the [official MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.infino-ai/mcp-server` (which propagates to catalogs like Smithery, Glama, and PulseMCP).

- **Local embeddings, no key.** Semantic search embeds queries with a local model — nothing leaves the machine for embedding.
- **The agent owns the data.** Every data tool, writes included, is always available. On Infino Cloud the API key's capabilities decide what a connection may do; every tool carries MCP annotations so your client can ask before a destructive call.
- **Local or hosted.** Point it at a local path, your own bucket (S3, Azure, or any S3-compatible store), or a hosted Infino Cloud endpoint with an API key.
- **The index is a valid Parquet file.** A table stores the data and its search indexes in plain Parquet on the storage — open the same file with DuckDB or pyarrow. No export, no lock-in.

---

## Contents

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Claude Code plugin (one-step install)](#claude-code-plugin-one-step-install)
- [Client setup](#client-setup)
  - [Claude Code](#claude-code)
  - [Claude Desktop](#claude-desktop)
  - [Cursor](#cursor)
  - [VS Code](#vs-code)
  - [Docker](#docker)
  - [Other MCP clients](#other-mcp-clients)
- [Configuration](#configuration)
  - [Environment variables](#environment-variables)
  - [Storage backends](#storage-backends)
  - [Connecting through OpenSearch](#connecting-through-opensearch)
- [Tools](#tools)
- [Cutting text into chunks](#cutting-text-into-chunks)
- [Code index](#code-index)
- [Security & data handling](#security--data-handling)
- [How retrieval works](#how-retrieval-works)
- [Troubleshooting](#troubleshooting)
- [Local development](#local-development)
- [License](#license)

---

## Requirements

- **Node.js ≥ 22.19** (the server runs as a Node process over stdio).
- **An MCP-compatible client** (Claude Code, Claude Desktop, Cursor, VS Code, …).
- **Data reachable by Infino** — a local directory, a bucket with credentials available in the environment, or a hosted Infino Cloud endpoint with an API key (see [Storage backends](#storage-backends)).
- On first run the server downloads the local embedding model (~90 MB) once and caches it; subsequent runs are offline for embedding.

---

## Quick start

The server is launched by your MCP client over stdio — you don't run it directly in normal use. Every client config follows the same shape: command `npx -y @infino-ai/mcp-server`, with configuration supplied via environment variables. Set `INFINO_MCP_URI` to the data you want to serve — a local path or a bucket URI. If it's omitted, the server uses a durable per-user directory (`~/.infino/mcp`) so data persists across restarts; point `INFINO_MCP_URI` at your own path or bucket to serve existing data.

```jsonc
{
  "command": "npx",
  "args": ["-y", "@infino-ai/mcp-server"],
  "env": {
    "INFINO_MCP_URI": "/Users/me/.infino/memory",
  },
}
```

To serve a **hosted Infino Cloud** database instead, point `INFINO_MCP_URI` at
the `https://<host>/<database>` endpoint and supply your API key. Everything
else is identical:

```jsonc
{
  "command": "npx",
  "args": ["-y", "@infino-ai/mcp-server"],
  "env": {
    "INFINO_MCP_URI": "https://api.platform.infino.ws/my-database",
    "INFINO_API_KEY": "inf_…",
  },
}
```

The sections below show the exact place each client expects this block.

---

## Claude Code plugin (one-step install)

For [Claude Code](https://claude.com/claude-code), this repo is also a plugin marketplace. Installing the plugin wires up the MCP server **plus** two skills and an `/infino-search` command in one step, with no JSON to edit. Inside Claude Code:

```
/plugin marketplace add infino-ai/infino-mcp
/plugin install infino@infino-ai
```

On enable you'll be asked for an **Infino data URI** (`INFINO_MCP_URI`) and, for Infino Cloud, an **API key**. Both are optional: leave the URI blank to keep data in `~/.infino/mcp`. You then have the `infino_*` tools, the `using-infino` skill (how to call those tools), the `search-with-infino` skill (how to add Infino search to your own Python, Node.js or Rust code), and `/infino-search <query>`.

To search the code of the project you open, turn on **Code search** in the plugin's settings. It is off by default. It adds the [code tools](#code-tools) over an index of the project's files, kept in `.infino/` at the project root, and the `searching-code` skill says how to use them. Naming an **Infino Cloud database for code** as well adds [search by meaning](#search-by-meaning-infino-cloud); leave it blank and your code stays on your machine.

(Other clients: use the [Client setup](#client-setup) configs below.)

---

## Client setup

### Claude Code

Add the server with the CLI. Use `--scope user` to make it available in every project, or `--scope project` to commit it to the repo (writes a shared `.mcp.json`); the default scope is `local` (this project only).

```sh
claude mcp add infino \
  --scope user \
  -e INFINO_MCP_URI=/Users/me/.infino/memory \
  -- npx -y @infino-ai/mcp-server
```

Add more knobs with repeated `-e` flags, e.g. `-e INFINO_MCP_VALIDATE=true`. Verify with:

```sh
claude mcp list
claude mcp get infino
```

### Claude Desktop

Edit the configuration file (create it if it doesn't exist), then fully restart Claude Desktop.

| OS      | Path                                                              |
| ------- | ----------------------------------------------------------------- |
| macOS   | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json`                     |
| Linux   | `~/.config/Claude/claude_desktop_config.json`                     |

```jsonc
{
  "mcpServers": {
    "infino": {
      "command": "npx",
      "args": ["-y", "@infino-ai/mcp-server"],
      "env": {
        "INFINO_MCP_URI": "/Users/me/.infino/memory",
      },
    },
  },
}
```

### Cursor

[![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=infino&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBpbmZpbm8tYWkvbWNwLXNlcnZlciJdfQ%3D%3D)

The button installs the server with its defaults (data in `~/.infino/mcp`). To serve a bucket or Infino Cloud, add an `env` block afterwards, or configure it by hand.

Add the server to **`~/.cursor/mcp.json`** (available in all projects) or **`<project>/.cursor/mcp.json`** (this project only), then reload. The format matches Claude Desktop:

```jsonc
{
  "mcpServers": {
    "infino": {
      "command": "npx",
      "args": ["-y", "@infino-ai/mcp-server"],
      "env": {
        "INFINO_MCP_URI": "/Users/me/.infino/memory",
      },
    },
  },
}
```

### VS Code

[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Infino-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522infino%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522%2540infino-ai%252Fmcp-server%2522%255D%257D) [![Install in VS Code Insiders](https://img.shields.io/badge/VS_Code_Insiders-Install_Infino-24bfa5?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode-insiders%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522infino%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522%2540infino-ai%252Fmcp-server%2522%255D%257D)

The buttons install the server with its defaults (data in `~/.infino/mcp`). To serve a bucket or Infino Cloud, add an `env` block afterwards, or configure it by hand.

VS Code (1.102+) reads MCP servers from **`.vscode/mcp.json`** in the workspace (or your user `mcp.json` via the command palette → _MCP: Open User Configuration_). Note the top-level key is `servers` and each entry declares `"type": "stdio"`:

```jsonc
{
  "servers": {
    "infino": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@infino-ai/mcp-server"],
      "env": {
        "INFINO_MCP_URI": "/Users/me/.infino/memory",
      },
    },
  },
}
```

### Docker

The repository's `Dockerfile` builds an image with the server and its local embedding model, so semantic search works offline. Data goes to a named volume so it survives across sessions:

```sh
docker build -t infino-mcp .
docker run -i --rm -v infino-data:/home/node/.infino infino-mcp
```

Pass `-e INFINO_MCP_URI=s3://...` (with the bucket's credentials) or an Infino Cloud `https://<host>/<database>` endpoint with `-e INFINO_API_KEY=...` to serve data outside the container.

### Other MCP clients

Any client that speaks MCP over stdio works. Configure it to launch:

```
command: npx
args:    -y @infino-ai/mcp-server
env:     INFINO_MCP_URI=<path-or-bucket-uri>   (plus any options below)
```

Logs are written to **stderr** so they never corrupt the JSON-RPC stream on stdout — point your client's log capture there when debugging.

---

## Configuration

All configuration is via environment variables — there are no config files and no command-line flags to manage.

### Environment variables

| Variable                              | Required                                                  | Default                                                                | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INFINO_MCP_URI`                      | No                                                        | `~/.infino/mcp` (persistent)                                           | Data to serve: a local path (`/Users/me/.infino/memory`), a bucket URI (`s3://…`, `az://…`), a hosted endpoint (`https://<host>/<database>`, Infino Cloud), or an OpenSearch cluster that runs the Infino plugin (`opensearch+https://<host>:<port>`, see [Connecting through OpenSearch](#connecting-through-opensearch)). If unset, a durable per-user directory (`~/.infino/mcp`) is used so data persists across restarts; it falls back to an ephemeral in-process catalog (`memory://`) only if that directory can't be created. |
| `INFINO_API_KEY`                      | With a hosted URI                                         | —                                                                      | API key (`inf_…`) for a hosted `https://` endpoint. Required when `INFINO_MCP_URI` is an `https://` URI; ignored for local and object-storage connections. Set beside an `opensearch+https://` URI, it stops the server: that connection never uses an Infino key.                                                                                                                                                                                                                                                                     |
| `INFINO_OPENSEARCH_USER`              | With an `opensearch+` URI, for basic auth                 | —                                                                      | The OpenSearch user the server calls the cluster as: the person the agent works for. Goes with `INFINO_OPENSEARCH_PASSWORD`.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `INFINO_OPENSEARCH_PASSWORD`          | With `INFINO_OPENSEARCH_USER`                             | —                                                                      | That user's password, sent with basic auth.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `INFINO_OPENSEARCH_TOKEN`             | With an `opensearch+` URI, instead of a user and password | —                                                                      | A bearer token the cluster's security plugin accepts for the person (for example a JWT from the identity provider). Set either this or a user and password; both, or neither, stops the server at startup. Any of the three `INFINO_OPENSEARCH_*` settings beside an `INFINO_MCP_URI` that is not `opensearch+` also stops it, rather than being ignored.                                                                                                                                                                              |
| `INFINO_MCP_EMBED_PROVIDER`           | No                                                        | `local`                                                                | Embedding provider: `local` (Hugging Face transformers.js, no key, nothing leaves the machine) or `openai` (any OpenAI-compatible `/embeddings` endpoint — OpenAI, Azure OpenAI's `/openai/v1` surface, or a compatible server). Inferred as `openai` when `INFINO_MCP_EMBED_BASE_URL` is set.                                                                                                                                                                                                                                         |
| `INFINO_MCP_EMBED_BASE_URL`           | With `openai`                                             | —                                                                      | Base URL of the OpenAI-compatible embeddings API, e.g. `https://api.openai.com/v1` or `https://<resource>.openai.azure.com/openai/v1`. The server POSTs to `<base>/embeddings`.                                                                                                                                                                                                                                                                                                                                                        |
| `INFINO_MCP_EMBED_API_KEY`            | No                                                        | —                                                                      | API key for the `openai` provider. Sent as both `Authorization: Bearer` and `api-key`, so one value works for OpenAI and Azure OpenAI. Omit to call an unauthenticated or ambient-identity endpoint.                                                                                                                                                                                                                                                                                                                                   |
| `INFINO_MCP_EMBED_MODEL`              | No                                                        | `Xenova/all-MiniLM-L6-v2` (local) · `text-embedding-3-small` (openai)  | The embedding model. For `local`, a Hugging Face feature-extraction model; for `openai`, the model/deployment name. **Must match the model that produced the table's stored vectors** — and therefore its vector-index dimension (e.g. `text-embedding-3-small` is 1536-dim; the default local model is 384-dim).                                                                                                                                                                                                                      |
| `INFINO_MCP_EMBED_WARM`               | No                                                        | off                                                                    | `1`, `true`, `on` or `yes` starts loading the local model as the server starts, so the first search by meaning does not wait for its download (about 90 MB for the default model, once). Has no effect with a remote provider.                                                                                                                                                                                                                                                                                                         |
| `INFINO_MCP_EMBED_CACHE`              | No                                                        | `$XDG_CACHE_HOME/infino-mcp/models`, else `~/.cache/infino-mcp/models` | Where the local model's files are kept: outside the package, so a reinstall or a new `npx` version does not download it again. An absolute path: `~` is not expanded.                                                                                                                                                                                                                                                                                                                                                                  |
| `INFINO_MCP_EMBED_LOAD_WAIT_S`        | No                                                        | `120`                                                                  | The longest a call waits for the local model to load before it answers that the model is still loading; the load goes on. A value that is not a positive number of seconds falls back to the default.                                                                                                                                                                                                                                                                                                                                  |
| `INFINO_MCP_EMBED_DOWNLOAD_TIMEOUT_S` | No                                                        | `600`                                                                  | The longest one of the local model's files may take to download. A download that stalls is cut there, its partial file removed, and the next call downloads it afresh. Raise it on slow links.                                                                                                                                                                                                                                                                                                                                         |
| `INFINO_MCP_EMBED_REMOTE_HOST`        | No                                                        | `https://huggingface.co/`                                              | Where the local model is downloaded from: a mirror, or a copy inside a network with no internet access.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `INFINO_MCP_VALIDATE`                 | No                                                        | _off_                                                                  | When set (`1`/`true`/`yes`), probes the object store at startup so bad credentials or an unreachable bucket fail then instead of on the first search. On an OpenSearch connection it lists the person's tables at startup, so credentials the cluster refuses stop the server then.                                                                                                                                                                                                                                                    |
| `INFINO_MCP_ASK`                      | No                                                        | _off_                                                                  | When set (`1`/`true`/`yes`), offers `infino_ask` on an Infino Cloud account with the agent tools on. Each ask runs a model loop billed to the account.                                                                                                                                                                                                                                                                                                                                                                                 |
| `INFINO_MCP_WEB_FETCH`                | No                                                        | _off_                                                                  | When set (`1`/`true`/`yes`), offers `infino_web_fetch` on an Infino Cloud account with the agent tools on. It lets the agent have the service fetch any public web address.                                                                                                                                                                                                                                                                                                                                                            |
| `INFINO_MCP_ALLOW_HTTP`               | No                                                        | _off_                                                                  | When on (`1`/`true`/`yes`/`on`), a hosted `http://` address on a host other than this machine is accepted: a service inside a private network that has no TLS. The API key and the data are then sent unencrypted, so leave it off for anything reached over the internet. `http://localhost` needs no setting. The same goes for an `opensearch+http://` cluster, whose OpenSearch credentials would otherwise cross the network in the clear.                                                                                        |
| `INFINO_MCP_READ_ONLY`                | No                                                        | _off_                                                                  | When on (`1`/`true`/`yes`/`on`), the server offers nothing that changes data, on any kind of connection: the tools that write are not listed and `infino_sql` runs reads only. `0`/`false`/`no`/`off`, blank or unset is off. Any other value stops the server at startup, so a typo cannot leave writes on. See [Read-only mode](#read-only-mode).                                                                                                                                                                                    |
| `INFINO_MCP_SCOPE`                    | No                                                        | `account`                                                              | How much of an Infino Cloud account with the agent tools on the server reaches. `account`: the connected database, and any other the key may see when a call names it in `database`. `database`: the connected database only, so no tool takes `database` and `infino_list_databases` is not listed. Any other value stops the server at startup. `account` and `database` have no effect on a local or bucket connection, or on an account without the agent tools.                                                                   |
| `INFINO_MCP_CODE_ROOT`                | No                                                        | _unset_                                                                | The root of a repository on this machine to answer code questions over. Adds `infino_code_find`, `infino_code_read` and `infino_code_sql` over an index of its files. See [Code tools](#code-tools), which lists the other code settings.                                                                                                                                                                                                                                                                                              |
| `INFINO_MCP_CODE_TOOLS`               | No                                                        | _unset_                                                                | A switch for a host that always passes `INFINO_MCP_CODE_ROOT`, as the Claude Code plugin does with the project folder: set to `1`, `true` or `yes` the code tools are offered, set to anything else they are not. Unset, `INFINO_MCP_CODE_ROOT` alone decides.                                                                                                                                                                                                                                                                         |
| `INFINO_MCP_CODE_DATABASE`            | No                                                        | _unset_                                                                | With `INFINO_MCP_CODE_ROOT` and an Infino Cloud connection: the database the code index is also written to, which adds `infino_code_search`. Unset, no code leaves the machine. See [Search by meaning](#search-by-meaning-infino-cloud).                                                                                                                                                                                                                                                                                              |

Cloud credentials are read from the standard provider environment variables — the server maps them to the store's config and introduces no credential vars of its own. Omit them entirely to use ambient cloud identity (an IAM instance role or Azure managed identity).

**Serving a catalog embedded with OpenAI / Azure OpenAI.** If your tables were vectorized with a hosted embedding model rather than the local default, point the server at that same model so query and document vectors align:

```jsonc
"env": {
  "INFINO_MCP_URI": "s3://my-bucket/infino",
  "INFINO_MCP_EMBED_PROVIDER": "openai",
  "INFINO_MCP_EMBED_BASE_URL": "https://my-resource.openai.azure.com/openai/v1",
  "INFINO_MCP_EMBED_API_KEY": "…",
  "INFINO_MCP_EMBED_MODEL": "text-embedding-3-small"
}
```

The model must match what produced the stored vectors — a mismatch yields meaningless similarity or a dimension error. Keyword and SQL search are unaffected by the embedder.

| Backend                           | Credentials                                                                                                                      |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| AWS S3                            | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (+ `AWS_SESSION_TOKEN`, `AWS_REGION` if used)                                       |
| S3-compatible (R2/MinIO/B2)       | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` **and** `AWS_ENDPOINT_URL`                                                          |
| Azure Blob                        | `AZURE_STORAGE_ACCOUNT`, `AZURE_STORAGE_KEY`                                                                                     |
| Infino Cloud (hosted)             | `INFINO_API_KEY` — no object-storage credentials needed (the platform owns the storage)                                          |
| OpenSearch with the Infino plugin | The person's own OpenSearch credentials: `INFINO_OPENSEARCH_USER` and `INFINO_OPENSEARCH_PASSWORD`, or `INFINO_OPENSEARCH_TOKEN` |

### Storage backends

```jsonc
// Local directory
"env": { "INFINO_MCP_URI": "/Users/me/.infino/memory" }

// AWS S3 — ambient AWS_* credentials, default endpoint
"env": {
  "INFINO_MCP_URI": "s3://my-bucket/infino",
  "AWS_ACCESS_KEY_ID": "…",
  "AWS_SECRET_ACCESS_KEY": "…"
}

// S3-compatible (Cloudflare R2 / MinIO / Backblaze B2) — custom endpoint
"env": {
  "INFINO_MCP_URI": "s3://my-bucket/infino",
  "AWS_ENDPOINT_URL": "https://<account>.r2.cloudflarestorage.com",
  "AWS_ACCESS_KEY_ID": "…",
  "AWS_SECRET_ACCESS_KEY": "…"
}

// Azure Blob
"env": {
  "INFINO_MCP_URI": "az://my-container/infino",
  "AZURE_STORAGE_ACCOUNT": "…",
  "AZURE_STORAGE_KEY": "…"
}

// Infino Cloud (hosted) — the database is the last path segment
"env": {
  "INFINO_MCP_URI": "https://api.platform.infino.ws/my-database",
  "INFINO_API_KEY": "inf_…"
}
```

On a hosted connection the search, SQL, and write tools all
behave exactly as they do locally — the only difference is where the data
lives. Compaction and garbage collection are handled server-side, so they are
not exposed as client operations. Note that semantic and hybrid search still
embed queries **locally** in this server, so `INFINO_MCP_EMBED_MODEL` must match
the model that produced the hosted table's stored vectors (see the OpenAI /
Azure OpenAI note above) — this matters especially when someone else ingested
the data.

### Connecting through OpenSearch

Where OpenSearch runs with the [Infino plugin](https://github.com/infino-ai/opensearch-infino), the cluster serves Infino's API at `/_plugins/_infino/v1/<op>/<database>`, the same requests and answers as Infino Cloud's `/v1/<op>/<database>`, with each index the caller may read as a table. Point the server at the cluster with an `opensearch+https://` URI and the credentials of the person the agent works for:

```jsonc
// Basic auth
"env": {
  "INFINO_MCP_URI": "opensearch+https://search.example.com:9200",
  "INFINO_OPENSEARCH_USER": "alice",
  "INFINO_OPENSEARCH_PASSWORD": "…"
}

// A bearer token from the identity provider
"env": {
  "INFINO_MCP_URI": "opensearch+https://search.example.com:9200",
  "INFINO_OPENSEARCH_TOKEN": "eyJ…"
}
```

Every tool call is one request to the plugin, made as that person. OpenSearch security authorizes it for each index it reads and holds the answer to the person's document, field and masking rules, as it does for a search or a SQL query. The server adds no access of its own, and it never uses an Infino API key.

- **Signing in.** Basic auth (a user and password) or a bearer token, nothing else. Request signing with cloud credentials (AWS SigV4 / IAM, as Amazon OpenSearch Service uses) is not supported; on such a domain, sign in as a user of its internal user database, with basic auth.
- **TLS.** The server checks the cluster's certificate and has no setting that skips the check. A cluster whose certificate is signed by a CA of your own (the security plugin's demo certificates are self-signed) is refused with the reason, such as `DEPTH_ZERO_SELF_SIGNED_CERT`; start the server with `NODE_EXTRA_CA_CERTS` set to that CA's PEM file to trust it. Redirects are not followed: a cluster that answers with one fails the call, so point `INFINO_MCP_URI` at the address that answers.
- **Tools.** `infino_list_tables` lists the indices the person may read; `infino_describe_table`, the keyword, semantic and hybrid searches, `infino_token_match`, `infino_exact_match`, `infino_count` and `infino_sql` read them. Their descriptions and the server's instructions are the same as on any other connection.
- **Always read-only.** The connection is in [read-only mode](#read-only-mode) whatever `INFINO_MCP_READ_ONLY` says: no tool that writes is offered, and `infino_sql` runs reads only. Write to the indices through OpenSearch's own APIs.
- **Refusals reach the agent as refusals.** When OpenSearch security answers 401, the tool says the person's credentials were not accepted. When it answers 403, the tool names the action the person's role does not allow and the table it was for, and says nothing was read. No call is retried as anyone else.
- **Searches by meaning** embed the query in this server, as on Infino Cloud, so `INFINO_MCP_EMBED_MODEL` must match the model that produced the index's vectors.
- **Answered only on a cluster connected to Infino Cloud:** a semantic search with `filter`, and a hybrid search with a `mode` other than `"or"` (such as `"and"`). The plugin hands these to Infino Cloud, so a cluster that is not connected to it refuses them.
- **The column a search reads by default** is the index's first full-text (`text`) field, as the plugin's description of the index marks it. A keyword field is never taken for one: when the description marks no field as full-text, the keyword, hybrid and token-match searches and `infino_count` ask for `column` rather than search a keyword field. Pass `column` to name the field to search.
- **Not offered on this connection:** the agent tools (`infino_find`, `infino_read`, `infino_table_card`, `infino_validate`, `infino_ask`, the database listing and pages).

---

## Tools

On every connection, the three ranked searches and `infino_sql` take either one `query` or `queries`, up to 16 in one call, and so does `infino_find` wherever it is offered. The queries run at the same time and share the call's other arguments, and the result is `{ results, took_ms }`: one entry per query in the order given, each the result that query returns alone under its `query`, or `{ query, error }` when it failed, so one failure does not cost the others. With `queries`, `query` is not read. In `infino_sql` a batch runs reads only: a statement that writes is refused there and goes alone, as `query`. A call with `query` alone returns what it always has.

| Tool                      | Arguments                                                                             | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infino_semantic_search`  | `table`, `query` or `queries`, `k`, `column?`, `vectorColumn?`, `columns?`, `filter?` | Find passages by **meaning** — embeds the query with a local model (no key) and ranks by vector similarity. Handles paraphrase and synonyms. `score` is a **distance** (lower is closer). Optional `filter` (`{column, query, mode?}`) restricts the ranking to rows whose keyword column matches first (a pushdown pre-filter). Optional `columns` chooses which fields each hit returns (e.g. a path + line range to cite); defaults to the text column, with `_id` and `score` always included. |
| `infino_keyword_search`   | `table`, `query` or `queries`, `k`, `column?`, `mode?`, `columns?`                    | BM25 full-text search — for exact terms, identifiers, error codes, product names. `score` is a relevance (higher is better). `mode` is `or` (default) or `and`.                                                                                                                                                                                                                                                                                                                                    |
| `infino_hybrid_search`    | `table`, `query` or `queries`, `k`, `column?`, `vectorColumn?`, `mode?`, `columns?`   | **Fused** keyword + semantic search in one ranking pass — BM25 over the text column combined with vector similarity, so rows matching the literal terms _and_ the meaning rank highest. `score` is the fused rank (higher is better). On an Infino Cloud account with the agent tools on it also takes `question?` and `expand?`, and a table whose vector column the service fills is searched by the service even without them: see [Checked SQL](#checked-sql-infino-cloud).                    |
| `infino_token_match`      | `table`, `query`, `column?`, `mode?`, `limit?`                                        | Unranked keyword filter — the set of rows whose text column contains the token(s). Use when you need the matches, not a relevance order.                                                                                                                                                                                                                                                                                                                                                           |
| `infino_exact_match`      | `table`, `value`, `column?`, `limit?`                                                 | Unranked exact-equality filter over an indexed column (tag, status, id string).                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `infino_count`            | `table`, `query`, `column?`, `mode?`                                                  | Count how many rows match a keyword query, without fetching them — a fast tally over the text column. For the matching rows use `infino_keyword_search` or `infino_token_match`.                                                                                                                                                                                                                                                                                                                   |
| `infino_sql`              | `query` or `queries`, `embed?`, `question?`                                           | SQL for counts, filters, joins, aggregates. The engine's search table functions are callable inside it; a `{{name}}` placeholder is filled with the vector of `embed[name]`. Any single statement, DDL/DML included. On Infino Cloud a read is checked against `question`, and on an account with the agent tools on it is also ordered for it and held to a size budget, and takes `expand?`: see [Checked SQL](#checked-sql-infino-cloud).                                                       |
| `infino_list_tables`      | —                                                                                     | List the tables in the connected catalog. Not offered on an account with `infino_describe_columns`, which returns the cards of the tables a question needs.                                                                                                                                                                                                                                                                                                                                        |
| `infino_describe_table`   | `table`                                                                               | Column names and types for a table.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `infino_create_database`  | —                                                                                     | Provision the database the connection names (Infino Cloud); a no-op success locally. Idempotent.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `infino_create_table`     | `table`, `columns`, `fts?`, `vector?`                                                 | Create a table from a `{column: type}` descriptor. Full-text indexes on `fts` (default: every `large_utf8` column). `vector: true` adds an `embedding` column sized to the server's embedder, with a cosine index.                                                                                                                                                                                                                                                                                 |
| `infino_drop_table`       | `table`, `purge?`                                                                     | Drop a table and, by default, delete its storage objects; `purge: false` only unregisters the name.                                                                                                                                                                                                                                                                                                                                                                                                |
| `infino_add_documents`    | `table`, `documents`                                                                  | Append rows (one call = one commit). Rows without a vector are embedded from the text column, all in one batch; the result reports `appended` and `embedded`. A key that is not a column is an error.                                                                                                                                                                                                                                                                                              |
| `infino_update_documents` | `table`, `predicate`, `documents`                                                     | Replace the rows matching a SQL predicate with new documents, 1:1 (missing vectors are embedded). Durable storage only.                                                                                                                                                                                                                                                                                                                                                                            |
| `infino_delete_documents` | `table`, `predicate`                                                                  | Delete the rows matching a SQL predicate. Durable storage only.                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Whole numbers come back as JSON numbers on every connection and from every tool, whatever the column's type: a count, a sum, an `int64` column. The one exception is an integer past 2^53, which a reader parsing the JSON would round to another value. That comes back as a string of its exact digits, most often a row's `_id`. So an `int64` column whose values straddle 2^53 comes back as numbers in some rows and strings in others. Read such a column as a string, or with a JSON parser that keeps large integers exact.

Search hits return **full column values** — the `columns` argument is a projection passed straight to the engine (embedded or hosted), so any column in the table can come back with each hit: `["id"]` for compact hits at a large `k`, `["id", "text"]` for the full text alongside an id to cite, metadata columns for filtering. It defaults to the text column, with `_id` and `score` always included, and nothing is ever truncated; to keep results small, project fewer columns or ask for a smaller `k`. Every search response also carries `score_kind`, stating whether its `score` is a distance (semantic: lower is closer) or a relevance (keyword and hybrid: higher is better).

A keyword, hybrid, token-match or count call that names no `column` reads the table's main full-text indexed column, the one `infino_find` reports as `column`. A table that indexes no text column is refused with a pointer to `infino_sql` rather than searched on a guess.

`infino_hybrid_search` on a table with no vector column (and, on a local catalog, no `<table>_vectors` table beside it) ranks by BM25 over the text column alone rather than failing, on every connection and for each query of a batch. The result then carries `ranking: "keyword"`, the keyword `score_kind`, the `column` searched, and a `note` saying the table has no vector column. This applies when the call names no `vectorColumn`; a `vectorColumn` the table does not have still fails. `infino_semantic_search` has nothing to fall back to there: it fails, and its message points at `infino_keyword_search` and `infino_hybrid_search`.

On Infino Cloud the service embeds the query for a vector column it filled, and the server asks it once per column whether it does. Only the service's refusal counts as a no. When its embedding server is down or starting, a search by meaning fails with the service's words and a note to retry, rather than embedding the query here with a model the column was not filled by.

For plain retrieval prefer the dedicated search tools, which embed and project for you. `infino_sql` is for filters, joins, and aggregates, including over a search table function's results, so one query can rank and aggregate at once.

### Checked SQL (Infino Cloud)

On a hosted connection, a read whose statement runs a text search (`bm25_search`, `bm25_search_prefix`, `hybrid_search`, `token_match` or `exact_match`) is sent to Infino Cloud with a check of its rows. The result carries `validation` beside the rows: whether they answer `question`, and, when they do not, the question's terms the searched column holds nowhere, so the agent knows no query will find them. A `GROUP BY` over a search function with a `k` under 300 is refused before it runs, because its totals rank a share of the top `k` rather than the table. The check's engine work is metered with the query. Statements without a text search, writes, and local or bucket connections run as before.

Over a table whose rows each have their own link, a read of `infino_sql` that names that one table, called with `links: true`, returns the link with each row. Where the statement left the link out but selected the table's key (or `_id`), the server reads the rows' links by that key in one more statement and sets them on the rows. Where the rows carry neither the link nor a key, and they hold the table's text, the result says so in `links`. With `links: true` the ranked searches add the link column and the title to every hit beyond the `columns` asked for. Without it, both return what was asked.

On an account with the agent tools on, a statement that joins tables is also checked against the keys `infino_join_keys` finds on their values. A statement joined on one of them, with a JOIN or as `col IN (SELECT col2 FROM other ...)`, runs. A statement joined on other columns runs too, a read or a write, and its result names the keys found. Nothing is refused for its join.

On those accounts a read (a `SELECT` or `WITH`) through `infino_sql` is also ordered and held to a size budget, and can be expanded; writes, and every other connection, are untouched:

- **`question`: ordered for the question.** The service's grader also orders the rows for the question, in the call that runs the statement, unless the statement groups them or orders them by anything but a search's score. Without `question`, a read that embeds a text (`embed`) is ordered for that text. `over_pool` says when rows past the grader's pool were left out. A statement with no text search is sent for its order alone, and runs as before if that fails.
- **A size budget, always.** As SuperGrep's `sql` does, every row is kept, but a text cell over 12,000 characters is cut, and once a result passes 24,000 characters the remaining rows carry their short cells only, so a result stays under the 50,000 characters past which Claude Code and Hermes keep a tool's result in a file. `hint` says what was cut; the text is one narrower statement away. Statements sent together as `queries` share the budget. The facts the check reports about a ranked aggregate's groups also move from `validation.groups` onto the rows, as `file_lines` (the whole length of what the group names) and `term_lines` (its lines holding each search term), so a ranked total reads as a share and not a size. If even the short cells pass 40,000 characters, the last rows are left out and `more` says how many and how to read them: the `OFFSET` (and the lowered `LIMIT`, when the statement has one) that returns them under its `ORDER BY`. A statement with no `ORDER BY` has no stable order to page, and rows the grader ordered are not in the statement's own order, so for those `more` says to narrow the statement instead.
- **`expand: true`: connected rows.** For a read over one table, `connected` holds rows of other tables and facts the service's graph links to the result, when it links any. It is one more request to the service, which may be metered, and can add up to five seconds. It is skipped for the session when the service has no graph, and shows a row once a session. When `expand` was asked and nothing is connected, the result carries `graph` instead: one sentence saying why (the service builds no graph here, the rows gave it nothing to start from, the request failed, and so on).

`infino_hybrid_search` on those accounts takes an optional `question`. With it the search is run by Infino Cloud instead of with the local embedder: the service embeds the query itself, and its grader orders a wider pool for the question and returns the first `k`. The semantic half then needs a vector column the service fills; a table whose vectors this server embedded is ranked by keywords alone, and the result's `ranking` (`hybrid` or `keyword`) says which. `mode: "and"` is refused with `question`. Without `question`, on a table whose vector column the service fills, the search runs on Infino Cloud the same way with the query itself as the question, except under `mode: "and"`. A table this server embedded, or one with no vector column, is searched here as before. Wherever the service runs the search, with `question` or without it, `expand: true` adds `connected` as above, for the same one more request, and `database` names another database of the account to search.

### Result size

Every tool's result is held to 40,000 characters as sent, so it reaches the model whole: past 50,000 characters Claude Code and Hermes keep a result in a file and hand the model only its path, and a client may count the result after escaping it into a JSON string, as Hermes does, so the 40,000 is measured on the escaped text. `infino_sql` and `infino_describe_columns` fit their own results, as above. Any other result past it keeps the first entries of its longest list of rows (`rows`, `hits`, `matches`, ...) that fit, and `more` says how many were left out and how to ask for them. A call with `queries` keeps every query's entry: one past its share of the budget is cut within itself, the same way, never left out whole. A field too large to fit beside any rows (a long `validation` or `connected`) is left out and named, with its size, in `too_large`, since no smaller page would make room for it; and a first row that alone passes the budget is said to, with no page offered for it.

### Agent tools (Infino Cloud)

On a hosted connection, the server asks Infino Cloud once at startup whether the account has the agent tools switched on (`GET /v1/account/features`). When it does, `infino_describe_columns` and `infino_join_keys` appear, and `infino_ask` too when `INFINO_MCP_ASK` is set; otherwise, and on every local or bucket connection, they are not offered at all. The same accounts get the tools below them in the table. `infino_table_card`, `infino_validate` and `infino_cite` are among them, and the check also comes back with a statement's rows. `infino_page` is listed only when the service says a table of the connected database has pages, which the server asks once at startup.

| Tool                                             | Arguments                                                                                                                                                      | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infino_describe_columns`                        | `table`, `pattern?`, `question?`, `tables?`, `limit?`                                                                                                          | A table's column entries from the card Infino Cloud computed from the table itself: type, index role, rows with a value, distinct count, range and most frequent values. `pattern` is a column name or a `*` pattern (`property_*`, `*monthly*`). With `question` (what you need the columns for), the matching columns it needs come first, and `pattern` may be left out to rank every column; one of the two is needed. For wide tables, call it before a statement names a column. A table with no card yet (it has not been optimized since it was created) is answered from its schema, names and types only, with `card: false`. Asked with a question, the cards come in the order the service ranked them for it, as far as 40,000 characters reach, and `other_tables` names at most five of the tables it did not pick, with `more` counting the rest; `left_out` names each table (and the columns of a table cut short) with the call that returns it. The cards carry no joins: `infino_join_keys` returns the keys. With a question and no table, `tables` (names, or patterns such as `prod_*`) ranks only the tables it reaches; an entry that matches no table is refused by name. |
| `infino_join_keys`                               | `tables` (2 to 8)                                                                                                                                              | The keys the tables join on, found on their values rather than by column name, each with its `predicate`, the `ON` clause to paste into `infino_sql`. When a table has no card yet there are no keys (`joins: []`, `card: false`), and `infino_sql` runs a join on it as written.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `infino_ask` (with `INFINO_MCP_ASK`)             | `question`, `table?`, `tables?`, `k?`, `context?`, `maxWallSecs?`                                                                                              | A plain-language question answered by a retrieval agent on Infino Cloud, which runs the searches and SQL itself and returns the rows it found (`facts`), the statement whose rows answer the question (`statement`) and `coverage`, never a summary. Each ask runs a model loop billed to the account and takes seconds to a few minutes; when you already know the statement, use `infino_sql`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `infino_list_databases`                          | `database?`, `table?`                                                                                                                                          | What the account holds beyond the connected database: with no argument, every database the API key may see with its state and its tables (the first 50 databases' tables in one call), and `connected` naming the one the other tools act on; with `database`, that database's tables; with `database` and `table`, the table's columns, full-text and vector columns and key. For the tables a question needs in the connected database, `infino_describe_columns` with the question returns their cards.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `infino_find`                                    | `table`, `query` or `queries`, `limit?`, `skip?`, `question?`                                                                                                  | Every row of the table holding every word of `query` in one of its full-text columns, like grep over a table: complete and unranked, with the table-wide `total`. Matching is by the index's words (case-insensitive, whole words), not character by character. Each match is a row: its key, its scalar columns and its text as snippets. `column` names the table's main text column; for a table with several full-text columns, `columns` names them all and each match says which held the words (`matched_in`). Up to 500 rows a call. A result cut at `limit` says `truncated` and gives `next_skip`: pass it as `skip` for the next rows, in the same order every time. A `skip` past the last match returns no matches and no `total`. With `question`, the service orders the matches for it first, and `skip` pages through that order, which covers the first 1,000 matches: the page that reaches their end is cut there and says `pages_end` in place of `next_skip`, and a `skip` at or past 1,000 is refused. See [Find across full-text columns](#find-across-full-text-columns).                                                                                                   |
| `infino_read`                                    | `table`, `paths` (1 to 16), `from?`, `to?`                                                                                                                     | Whole documents of a table that holds them as rows sharing a `path` (or `*_path`) column: each document's rows joined in order and returned as numbered lines, several documents in one call. `from` and `to` cut to a line range, or to several as paired lists. A long document comes back a page at a time, and `next` lists the calls that fetch the rest. A table with no path column is refused with a pointer to `infino_sql`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `infino_table_card`                              | `table`, `tier?`, `whole?`, `families?`                                                                                                                        | The table's card as Infino Cloud last measured it from the table itself: columns with their index roles, per-column statistics and sample rows. `tier` is `lean` or `enriched`. A wide table is laid out within a budget: `whole` columns listed whole (default 200) and the rest as at most `families` name families (default 20), which `infino_describe_columns` lists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `infino_validate`                                | `table`, `question`, `statement`, `rows`                                                                                                                       | Infino Cloud's verdict on whether `rows`, returned by `statement`, answer `question`: `valid`, or a refusal with the reason, the question's terms found nowhere in the table's text (`absent`) and a `suggestion` where the statement should be rewritten. `valid` means the rows would be accepted as an answer, not that they are correct. With `rows: []` it only checks which of the question's terms the table holds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `infino_cite`                                    | `table`, `answer`, `question?`                                                                                                                                 | A drafted answer's citations checked against the table its rows came from. Over a table whose rows each have their own link (`link_column`), every link written in the answer is looked up among the rows: `unheld` names each one no row has, `held` counts the rest. Over a table of code, the `path:line` citations are checked and repaired where the index says they belong. Where Infino Cloud runs its grading model, each cited sentence is read against the row or lines it cites, and `graded.doubted` names those they do not bear out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `infino_page` (where a table has pages)          | `table`, `document`, `page`                                                                                                                                    | The page a row came from, as its scanned image, for a table whose rows were parsed from scanned documents: pass the row's `document` and `page` (counted from 1). For what the row's text cannot settle, such as a chart or a figure that looks misread. A table without pages is refused with a pointer to `infino_sql`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `infino_web_fetch` (with `INFINO_MCP_WEB_FETCH`) | `url`, `offset?`                                                                                                                                               | The text of a web page (http or https), fetched by Infino Cloud, not from this machine: a markup page as its words, a CSV, JSON or plain text page as sent. A long page comes a stretch at a time; pass the answer's `next_offset` as `offset` to read on. The service refuses an address that is not on the public internet.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `infino_hydrate`                                 | `kind`, `table?`, `bucket?`, `prefix?`, `format?`, `fts?`, `embed?`, `no_embed?`, `chunk?`, `if_exists?`, `dry_run?`, `notify_email?`, `options?`, `database?` | Starts a load of a dataset into a table of the connected database and returns at once with the job. `kind` is `bucket` (with `bucket` and an optional key `prefix`) or `prefix` (a `prefix` under the database's own storage). Parquet, CSV, NDJSON and Iceberg are read by their extension (`format: auto`, the default), documents with `format: documents`. `fts` and `embed` name the columns to index and embed; left out, the service picks from the data. Without `table`, one table per folder of the source. `dry_run` checks the load and writes nothing. A load spends the account's storage and credit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `infino_hydrate_status`                          | `table`, `database?`                                                                                                                                           | The record of the job that loads (or loaded) the table: its state (`pending`, `running`, `cancelling`, `stopped`, `succeeded`, `failed`), its request, progress, usage and, when it failed, the error. The table answers queries once the state is `succeeded`. Still offered in [read-only mode](#read-only-mode).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `infino_hydrate_cancel`                          | `table`, `database?`                                                                                                                                           | Cancels the table's running load, or clears the record of one that has ended so the table can be loaded again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

A hydrate load reads from a bucket Infino Cloud is granted read on or from a prefix in the database's own storage; local files are not taken, so put them in a bucket first or use the CLI below.

On those accounts the read tools (`infino_find`, `infino_read`, `infino_table_card`, `infino_validate`, `infino_cite`, `infino_describe_columns`, `infino_join_keys`, `infino_sql` and, where the service runs the search, `infino_hybrid_search`) also take an optional `database`: another database of the account to read in place of the connected one, by the name `infino_list_databases` gives. Without it nothing changes. With it the call goes to Infino Cloud's REST routes for that database, so `infino_sql` runs reads only there (a statement that writes is refused and nothing is sent), a join is held to that database's keys, and `expand` does not go with it. Beside `database`, `infino_sql` takes an optional `table`: the table of that database the statement is about, whose main full-text column its rows are then checked against; without it the check reads the table and column the statement's own text search names, as before. `table` without `database` is refused.

The three hydrate tools take `database` too: the database of the account to load into, and the one a load's status or cancel is asked of. A database the account does not hold yet is registered first, and a registration that fails fails the call with nothing loaded; a `dry_run` registers nothing and says the database would be. Without `database` they act on the connected database. Writes and every other tool act on the connected database. The API key decides which databases a connection can reach.

To hold the server to the database it was pointed at, set `INFINO_MCP_SCOPE=database`: `infino_list_databases` is then not listed, no tool has a `database` argument, and one sent anyway is dropped, so every call acts on the connected database (`infino_list_tables`, or `infino_describe_columns` on an account with the agent tools, still reads its tables). Nothing else changes. The default, `account`, is the behaviour described above, and a value that is neither stops the server at startup with the reason on stderr, rather than serving more than was meant.

### Find across full-text columns

`infino_find` matches in every full-text indexed column of a table. A row matches when any one of those columns holds every word, so a phrase that sits only in a second indexed column (a `tool_result` beside a `content`) is found.

- For a table with one full-text column nothing changes: the statement and the result are the ones it always had.
- For a table with several, `column` still names the main one, `columns` names every column matched in, and each match carries `matched_in`, the columns that held the words in that row. `total` counts rows, each once whichever columns matched, and `truncated` marks a result cut at `limit`. Matches come in a fixed order: rows matching in an earlier column of the table first, by row id within.
- It is one statement whatever matches, so one request to the service: each column's matches by row id, grouped so a row counts once, joined to the table for the first `limit` rows.
- With `question`, on an account with the agent tools, the same statement fetches the rerank pool (the first 1,000 rows of that order, drawn from every column) and the service's grader returns the `limit` it puts first; `over_pool` says when rows were left past the pool. Without `question` a find keeps that fixed order and fetches `limit` rows, so every match can be paged with `skip`.
- A table on Infino Cloud with no card yet has no record of which columns are indexed, and a match over an unindexed column is refused, so it is matched in its main text column alone until it has one.

### Vectors in a table beside the text

Some writers keep a table's text and its vectors apart: the rows in `<table>`, with no vector column, and one vector per row in `<table>_vectors`. On a local catalog (a path, a bucket or `memory://`) the server reads the second table as the first one's vectors when all of this holds:

- `<table>` has no vector column of its own, and the catalog holds a table named `<table>_vectors`;
- that table carries `<table>`'s key column (the first column named `id` or ending in `_id`) under the same name, which pairs a vector with its row;
- that table has exactly one column with a vector index.

Then, on `<table>`:

- `infino_semantic_search` ranks the vectors by distance and returns the rows of `<table>` they belong to, with the columns you project read from `<table>`. `filter` is refused there, since the pre-filter runs inside one table.
- `infino_hybrid_search` ranks `<table>` by BM25 over each full-text column (or the one `column` names) and the vectors by distance, each three times `k` deep, and fuses the rankings by reciprocal rank on the key: a row scores the sum of `1 / (60 + rank)` over the rankings that found it. A row with no vector yet is still found by its words, a row found by its vector alone is read from `<table>` by its key, and a vector whose row is gone returns nothing. An empty `<table>_vectors` leaves the keyword rankings.
- Both results carry `vectors`, the name of the table searched, and a `score_kind` that says what was ranked or fused and by which key.
- The embedder must be the one that made the vectors. When its width differs from the vector column's, the search fails with both numbers and names `INFINO_MCP_EMBED_MODEL`.
  Nothing is written to either table by any of this. A table with no `<table>_vectors` beside it is searched exactly as before. On Infino Cloud nothing here applies.

### Writing data

The write path an agent follows, each step one tool call and one commit:

1. `infino_create_database` if a hosted database answers 404.
2. `infino_create_table` with a `utf8` key column, `large_utf8` text columns, and `vector: true` for semantic search. The server sizes the vector column to its embedder; the agent never types a dimension. Keep the result: its `indexes` field is the only record of which columns are indexed.
3. `infino_add_documents`, tens of rows per call, always including the key. Missing vectors are embedded in one batch.
4. To replace rows, `infino_delete_documents` by key predicate, then add again. To remove rows, check the predicate with `infino_count` first.

A tool call carries tens of documents. For a whole corpus, use the [`infino` CLI](https://github.com/infino-ai/infino-cli) (`infino ingest` takes Parquet or NDJSON against the same URI) or an SDK. The CLI is bring-your-own-vectors like the engine, so include the `embedding` column in the rows or load text and search by keyword.

By default there is no server-side write gate, and the retired `INFINO_MCP_ENABLE_WRITES` variable is ignored (the server says so on stderr if it is set). On Infino Cloud the API key's capabilities bound what the connection may do: a read-scoped key is refused every write, and the tool result says to mint one with write capability. Locally, point the server only at data the agent may change.

### Read-only mode

`INFINO_MCP_READ_ONLY=1` is an extra a host can turn on when it embeds this server for someone who must not change the data, such as a chat assistant reading a team's database. It is off unless set, and it applies to a local path, a bucket and Infino Cloud alike. A value the server does not know stops it at startup with the reason on stderr. With it on:

- These tools are not listed at all: `infino_create_database`, `infino_create_table`, `infino_drop_table`, `infino_add_documents`, `infino_update_documents`, `infino_delete_documents`, and on Infino Cloud `infino_hydrate` and `infino_hydrate_cancel`. `infino_hydrate_status` stays: reading where a load stands changes nothing.
- `infino_sql` runs one `SELECT`, or a `WITH` that only selects, per call. Any other statement is refused before anything is embedded, sent or run, and the tool is annotated read-only. The check reads the statement's words rather than parsing it, and errs toward refusing: `EXPLAIN`, `SHOW` and `DESCRIBE` are refused, and so is a read that names a column `insert`, `update`, `delete`, `merge`, `create`, `drop`, `alter`, `truncate` or `into` outside quotes. Quote such a column name to read it.
- The server's instructions say it is read-only and leave out how to write.

Read-only mode is a guard in this server, not a credential. On Infino Cloud pair it with a read-scoped API key, which the service enforces whatever the client sends; locally, anything else that can reach the path or bucket can still write to it.

---

## Cutting text into chunks

`infino-mcp chunk` cuts long text into chunks before you store it, so each piece is indexed whole and nothing past a length limit is dropped. It does not start the server and needs no connection.

It reads JSON lines on stdin, one per text, and writes JSON lines on stdout, one per chunk, in order:

```bash
printf '%s\n' '{"id": 1, "path": "notes.md", "text": "# Cache\n\nWarm it first.\n\n# Shards\n\nFour per table."}' | npx -y @infino-ai/mcp-server chunk
```

```json
{
  "id": 1,
  "chunk": 0,
  "start_line": 1,
  "end_line": 7,
  "content": "# Cache\n\nWarm it first.\n\n# Shards\n\nFour per table.",
  "symbol": "Cache, Shards",
  "kind": "section"
}
```

A text this short stays one chunk; a long one comes back as several, numbered from 0 by `chunk`, each with the lines it covers.

`path` picks how the text is cut, as a file of that name would be: source code at its definitions, Markdown at its headings, a `.log` at its records, anything else in overlapping line windows. `id` is yours and comes back on every chunk of its text. Text that is only whitespace gives no chunks. A line that is not JSON, or has no string `path` and string `text`, stops the command with exit status 1 and the line's number.

---

## Code index

`infino-mcp index [path]` builds a keyword index of a repository's files in `.infino/` under its root, and brings it up to date on later runs by re-reading only the files that changed. `infino-mcp status [path]` says what the index holds. Neither starts the server or needs a connection.

```bash
npx -y @infino-ai/mcp-server index .      # first run builds, later runs sync
npx -y @infino-ai/mcp-server status .
```

Files are cut the way [`chunk`](#cutting-text-into-chunks) cuts them. `.gitignore` is honoured; a `.cxignore` file in the same format leaves more out without touching git. `.cxignore` is read at every level with git's precedence: the deepest matching rule wins, so a nested `!keep.log` re-includes a file a parent `.cxignore` excluded, unless a parent directory is excluded. `--no-ignore` and `--include` never override it.

| Flag               | Variable                         | What it does                                                                                     |
| ------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------ |
| `--full`           |                                  | Rebuild from nothing.                                                                            |
| `-w`, `--watch`    |                                  | Keep syncing as files change.                                                                    |
| `--max-files <n>`  | `INFINO_MCP_CODE_MAX_FILES`      | Cap on files indexed (default 500000). A tree over it is indexed in part, and every run says so. |
|                    | `INFINO_MCP_CODE_MAX_FILE_BYTES` | Largest file indexed (default 1 MiB).                                                            |
| `--no-ignore`      | `INFINO_MCP_CODE_NO_IGNORE=1`    | Index gitignored files too.                                                                      |
| `--include <glob>` | `INFINO_MCP_CODE_INCLUDE`        | Re-admit one gitignored path. The flag repeats; the variable is a comma-separated list.          |
|                    | `INFINO_MCP_CODE_INDEX_DIR`      | Keep the index somewhere other than `.infino/` in the repository.                                |
| `--json`           |                                  | Machine-readable output, on both commands.                                                       |

Only one process writes an index at a time. A second `index` on the same repository writes nothing and exits with status 75; run it again when the first is done.

### Code tools

Set `INFINO_MCP_CODE_ROOT` to a repository's root and the server also offers three tools over that repository's index. They read the index on this machine, and nothing leaves it unless you [name a Cloud database for it](#search-by-meaning-infino-cloud).

| Tool               | What it does                                                                                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infino_code_find` | Every line containing an exact string, as `grep -n` writes it, with the total and the per-file counts. `defines` keeps only where a name is declared; `under` scopes to a subtree. |
| `infino_code_read` | The numbered lines of the files named, up to 16 in one call, whole or by line range.                                                                                               |
| `infino_code_sql`  | One read-only `SELECT` or `WITH` over `chunks(path, start_line, end_line, lang, symbol, content)`, with `bm25_search` for ranking and `token_match` for complete counts.           |

```json
{
  "mcpServers": {
    "infino": {
      "command": "npx",
      "args": ["-y", "@infino-ai/mcp-server"],
      "env": { "INFINO_MCP_CODE_ROOT": "/path/to/repo" }
    }
  }
}
```

There is no step before the first question: a call on a repository with no index builds it, and later calls re-read the files that changed, in the background, so an edit is in the index a moment after it is saved. Every tool takes `path`, the root of another repository on the machine, which gets its own index in its own `.infino/`. `infino_code_find` and `infino_code_sql` take `queries` to run several at once.

The index on this machine ranks by keyword. A statement using `hybrid_search` or `vector_search` is refused unless the index is also on Infino Cloud.

### Search by meaning (Infino Cloud)

A repository's code stays on the machine unless you name a database for it. Set `INFINO_MCP_CODE_DATABASE` to a database of the account the server is connected to (`INFINO_MCP_URI`, `INFINO_API_KEY`), and every build and sync also writes the index to a `chunks` table there, where the service embeds it. The database is created if the account does not have it. `infino-mcp index` reads the same setting for that repository; a different path given to it is indexed on this machine only.

```json
"env": {
  "INFINO_MCP_URI": "https://<your-endpoint>/<database>",
  "INFINO_API_KEY": "inf_...",
  "INFINO_MCP_CODE_ROOT": "/path/to/repo",
  "INFINO_MCP_CODE_DATABASE": "my-repo"
}
```

With it set, the server adds `infino_code_search`, a ranked search fusing keyword and meaning, and `infino_code_sql` accepts `hybrid_search` and `vector_search` with `{{name}}` placeholders filled from its `embed` argument. Those two run on the service. Find, read and every other statement still run on this machine. A repository named with `path` is never sent anywhere.

Use a database of its own for each repository: a build replaces the `chunks` table of the database it names.

| Variable                             | What it does                                                                                                   |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `INFINO_MCP_CODE_ROOT`               | The repository the code tools answer over. Unset, they are not offered.                                        |
| `INFINO_MCP_CODE_AUTO_INDEX=0`       | Do not build an index on the first call; a repository without one is answered with the command that builds it. |
| `INFINO_MCP_CODE_AUTO_SYNC=0`        | Do not re-read changed files in the background; run `infino-mcp index` to bring the index up to date.          |
| `INFINO_MCP_CODE_SYNC_INTERVAL_SECS` | Least time between two background syncs of one repository (default 30).                                        |
| `INFINO_MCP_CODE_FIND_LIMIT`         | Matching lines one `infino_code_find` result carries when the call names no limit (default 500).               |
| `INFINO_MCP_CODE_DATABASE`           | The Infino Cloud database the index is also written to. Unset, no code leaves the machine.                     |
| `INFINO_MCP_CODE_CLOUD_READ_ONLY=1`  | Search the Cloud copy without writing it, for a checkout that reads an index another process keeps current.    |
| `INFINO_MCP_CODE_SEARCH_K`           | Hits one `infino_code_search` returns when the call names no `k` (default 10).                                 |

---

## Security & data handling

This server runs locally, beside the client, and keeps data and credentials on the user's machine.

- **Local execution, no inbound listener.** It runs as a subprocess of your MCP client over stdio and opens no network listener. In the default local/bucket mode it contacts no remote service. When `INFINO_MCP_URI` is a hosted `https://` endpoint, it makes **outbound** TLS calls to that endpoint to serve searches, SQL, and (if enabled) writes — so the data in those requests reaches the hosted service you configured, and nothing else.
- **No data sent for embedding, by default.** With the default provider, query and document embedding uses a local model, so text is never sent to a third-party embedding API and there is no embedding API key to provision or leak. In hosted mode only the resulting vector, not the text, reaches the Infino Cloud endpoint. If you configure the OpenAI-compatible provider, the text being embedded is sent to the endpoint you name.
- **A repository's code is sent only when you name where.** The code index is built and read on this machine. Its contents go to Infino Cloud only with `INFINO_MCP_CODE_DATABASE` set, and then only for the repository named by `INFINO_MCP_CODE_ROOT`.
- **Through OpenSearch, the person's own access.** With an `opensearch+https://` URI every call reaches the cluster as the person whose OpenSearch credentials the server holds, so the cluster's index permissions and document, field and masking rules decide what the agent reads, and the connection never writes. See [Connecting through OpenSearch](#connecting-through-opensearch).
- **Credentials stay in the environment.** Storage credentials (`AWS_*`/`AZURE_*`), the hosted API key (`INFINO_API_KEY`) and OpenSearch credentials (`INFINO_OPENSEARCH_*`) are read from environment variables and used only to reach the store or endpoint you configured. They are never logged or returned in tool output.
- **Who can write is decided outside the server, unless you turn on read-only mode.** By default every data tool, writes included, is available to the agent; with `INFINO_MCP_READ_ONLY` set the write tools are not offered and `infino_sql` runs reads only (see [Read-only mode](#read-only-mode)). On Infino Cloud the API key's capabilities bound what the connection may do (a read-scoped key is refused every write). Locally, point the server only at data the agent may change. Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`) so your client can ask for confirmation on its own terms.
- **Least privilege.** Point `INFINO_MCP_URI` at the narrowest dataset the task needs, and supply storage credentials scoped to that bucket/prefix.

---

## How retrieval works

Semantic search embeds locally with Hugging Face transformers.js (`all-MiniLM-L6-v2`, 384-dim by default; override with `INFINO_MCP_EMBED_MODEL`). The server embeds **both** the documents it ingests (via `infino_add_documents`) and your queries with the same model, so they align in the same vector space.

If you change `INFINO_MCP_EMBED_MODEL`, the table's vector index must match the new model's dimension — embeddings produced by different models are not comparable, and a dimension mismatch will fail at search time.

---

## Troubleshooting

| Symptom                                                       | Likely cause / fix                                                                                                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Client shows no Infino tools                                  | Server didn't start — check the client's MCP logs (stderr). Confirm `npx` is on `PATH` and `INFINO_MCP_URI` is set. Fully restart the client after editing config. |
| `INFINO_MCP_URI is required`                                  | The env var isn't reaching the subprocess. In GUI clients, env must be inside the server's `env` block (the process won't inherit your shell).                     |
| A write says the key "was rejected or lacks write capability" | On Infino Cloud the API key is read-scoped (HTTP 403) or wrong. Mint a key with write capability and restart the server with it.                                   |
| A write says "another writer won the commit race"             | Two writers hit the same table at once and this call did not land. Reissue it.                                                                                     |
| Slow first query                                              | One-time embedding-model download (~90 MB). Subsequent runs use the cache.                                                                                         |
| Auth error against a hosted `https://` URI                    | `INFINO_API_KEY` is missing, wrong, or lacks access to that database. Confirm the key (`inf_…`) and that the URI's last path segment is a database you can reach.  |
| Dimension / vector errors on semantic search                  | The table's vector index doesn't match the embedding model's dimension. Re-ingest, or set `INFINO_MCP_EMBED_MODEL` to the model the index was built with.          |

---

## Local development

The server depends on the published [`@infino-ai/infino`](https://www.npmjs.com/package/@infino-ai/infino) Node binding, which resolves from public npm like any other dependency.

```sh
npm install
npm run build
INFINO_MCP_URI=/path/to/data node dist/index.js   # runs on stdio
```

Point a client at `node /absolute/path/dist/index.js` over stdio to dogfood a local build, or use the [MCP Inspector](https://github.com/modelcontextprotocol/inspector):

```sh
npx @modelcontextprotocol/inspector node dist/index.js
```

---

## License

[Apache-2.0](./LICENSE)
