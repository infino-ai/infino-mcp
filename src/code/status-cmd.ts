// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// `infino-mcp status [path]` - what the code index of a repository holds:
// chunks and files, when it was built, its languages, and the platform table
// when the index is also written to one. An index an earlier version built,
// which this engine does not open, is reported as needing a rebuild and not
// as ready.

import { openIndex, type IndexHandle } from "./context.js";
import { autoIndexEnabled } from "./config.js";
import { readPlatformManifest, type Manifest } from "./manifest.js";
import { analyzerOf, builtByEarlierVersion } from "./analyzer.js";
import { bold, dim, yellow, fmtAge, fmtCount, fmtMs } from "./output.js";

export interface StatusCmdOptions {
  json?: boolean;
  path?: string;
}

export async function statusCmd(opts: StatusCmdOptions): Promise<void> {
  const handle: IndexHandle = openIndex(opts.path);
  const m = handle.manifest;
  const platform = readPlatformManifest(handle.dir);
  const rebuild = builtByEarlierVersion(m)
    ? `built by an earlier version (analyzer ${analyzerOf(m)}), which this version cannot read`
    : null;
  if (opts.json) {
    console.log(
      JSON.stringify({ ...m, ...(platform ? { platform } : {}), ...(rebuild ? { rebuild } : {}) }, null, 2),
    );
    return;
  }
  console.log(`${bold("infino-mcp")} - ${handle.root}`);
  if (rebuild) {
    console.log(
      yellow(
        `  rebuild    ${rebuild}: run \`infino-mcp index\` here to rebuild it` +
          (autoIndexEnabled() ? " (the MCP server rebuilds it on its first query)" : ""),
      ),
    );
  }
  console.log(`  chunks     ${fmtCount(m.chunks)} from ${fmtCount(m.files)} files`);
  if (m.truncatedFiles) {
    console.log(
      yellow(
        `  partial    ${fmtCount(m.truncatedFiles)} files over the ${fmtCount(m.maxFiles ?? 0)}-file cap were skipped ` +
          `(raise INFINO_MCP_CODE_MAX_FILES / --max-files)`,
      ),
    );
  }
  console.log(`  vectors    ${m.vectors}${embedderNote(m)}`);
  console.log(
    `  indexed    ${fmtAge(m.indexedAt)}${dim(` (keyword ${fmtMs(m.indexMs)}${m.embedMs ? `, vectors ${fmtMs(m.embedMs)}` : ""})`)}`,
  );
  const langs = Object.entries(m.languages)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([lang, n]) => `${lang} ${fmtCount(n)}`)
    .join(" · ");
  if (langs) console.log(`  languages  ${langs}`);
  if (platform) {
    console.log(
      `  platform   ${fmtCount(platform.chunks)} chunks from ${fmtCount(platform.files)} files, ` +
        `vectors ${platform.vectors}${embedderNote(platform)}, written ${fmtAge(platform.indexedAt)}`,
    );
  }
}

function embedderNote(m: Manifest): string {
  return m.embedder
    ? dim(
        `  (${m.embedder.provider} ${m.embedder.model}${m.embedder.dim !== undefined ? `, ${m.embedder.dim}d` : ""})`,
      )
    : "";
}
