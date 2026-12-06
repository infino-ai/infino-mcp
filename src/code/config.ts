// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Settings of the code index: the walk, the chunker and the lock read them
// from here.

/** Directory name of the on-disk code index, created in the repository root. */
export const INDEX_DIR_NAME = ".infino";

/** Character cap on the text handed to the embedding model per chunk. The
 * model truncates to its token window anyway, so anything past a few thousand
 * characters never influences the vector, but it does size the tokenizer's
 * buffers. Capping here bounds their growth on pathological inputs (minified
 * bundles, single-line data files) without changing retrieval. */
export const EMBED_MAX_CHARS = Number(process.env.INFINO_MCP_CODE_EMBED_MAX_CHARS ?? 8000);
