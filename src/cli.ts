#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The `infino-mcp` command. With no subcommand it is the MCP server
// (index.ts), as it has always been. The subcommands work on a repository's
// code index: `index` builds or syncs it, `status` says what it holds, and
// `chunk` cuts text the way the index cuts a file. Each is imported only when
// asked for, so the server does not load the parser and a subcommand does not
// start the server.

import { parseArgs } from "node:util";

const [command, ...rest] = process.argv.slice(2);

const USAGE = `usage:
  infino-mcp                      start the MCP server on stdio
  infino-mcp index [path]         build the code index of a repository, or bring it up to date
      --full                      rebuild from nothing
      -w, --watch                 keep syncing as files change
      --max-files <n>             cap on files indexed
      --no-ignore                 index gitignored files too
      --include <glob>            re-admit one gitignored path; repeatable
      --no-embed                  load the platform table without vectors
      --json                      machine-readable stats
  infino-mcp status [path]        what the code index holds
      --json                      machine-readable output
  infino-mcp chunk                cut the texts on stdin (JSON lines) into chunks`;

/** Exit with the error's message; a busy index has its own status so a
 * caller can tell "try again later" from a failure. */
async function fail(name: string, err: unknown): Promise<never> {
  const { EXIT_INDEX_BUSY, IndexBusyError } = await import("./code/index-lock.js");
  console.error(`infino-mcp ${name}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(err instanceof IndexBusyError ? EXIT_INDEX_BUSY : 1);
}

if (command === undefined) {
  await import("./index.js");
} else if (command === "chunk") {
  const { chunkCmd } = await import("./code/chunk-cmd.js");
  await chunkCmd().catch((e) => fail("chunk", e));
} else if (command === "index") {
  try {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        full: { type: "boolean" },
        watch: { type: "boolean", short: "w" },
        "max-files": { type: "string" },
        "no-ignore": { type: "boolean" },
        "no-embed": { type: "boolean" },
        include: { type: "string", multiple: true },
        json: { type: "boolean" },
      },
    });
    // The index is also written to Infino Cloud when the environment names
    // the database for it, as the server's is: for the repository the
    // database was named for (INFINO_MCP_CODE_ROOT, else this directory) and
    // no other, since the database holds one chunks table and a second
    // repository would replace the first's.
    const { configureHostedFromEnv, resolveRoot } = await import("./code/config.js");
    if (resolveRoot(positionals[0]) === resolveRoot()) {
      const missing = configureHostedFromEnv();
      if (missing) throw new Error(missing);
    } else if (process.env.INFINO_MCP_CODE_DATABASE?.trim()) {
      console.error(
        `INFINO_MCP_CODE_DATABASE holds the index of ${resolveRoot()}: ${resolveRoot(positionals[0])} is indexed on this machine only.`,
      );
    }
    const { indexCmd } = await import("./code/index-cmd.js");
    await indexCmd(positionals[0], {
      full: values.full,
      watch: values.watch,
      maxFiles: values["max-files"],
      include: values.include,
      json: values.json,
      ...(values["no-ignore"] ? { ignore: false } : {}),
      ...(values["no-embed"] ? { embed: false } : {}),
    });
  } catch (e) {
    await fail("index", e);
  }
} else if (command === "status") {
  try {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { json: { type: "boolean" } },
    });
    const { statusCmd } = await import("./code/status-cmd.js");
    await statusCmd({ json: values.json, path: positionals[0] });
  } catch (e) {
    await fail("status", e);
  }
} else if (command === "help" || command === "--help" || command === "-h") {
  console.log(USAGE);
} else {
  console.error(`infino-mcp: unknown command "${command}".\n${USAGE}`);
  process.exit(2);
}
