#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The `infino-mcp` command. With no subcommand it is the MCP server
// (index.ts), as it has always been. `infino-mcp chunk` cuts text into chunks
// (code/chunk-cmd.ts). Each is imported only when asked for, so the server
// does not load the parser and a subcommand does not start the server.

const [command] = process.argv.slice(2);

if (command === "chunk") {
  const { chunkCmd } = await import("./code/chunk-cmd.js");
  try {
    await chunkCmd();
  } catch (e) {
    console.error(`infino-mcp chunk: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
} else if (command !== undefined) {
  console.error(`infino-mcp: unknown command "${command}". Run it with no command to start the MCP server.`);
  process.exit(2);
} else {
  await import("./index.js");
}
