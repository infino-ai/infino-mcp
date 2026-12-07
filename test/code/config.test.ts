// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The code index's caps come from the environment, but an empty or malformed
// value must not become a zero/NaN cap that filters every file out before the
// truncation count can report it.

import { afterEach, describe, expect, it, vi } from "vitest";

const DEFAULTS = { maxFiles: 500_000, maxFileBytes: 1024 * 1024 };
const FILES = "INFINO_MCP_CODE_MAX_FILES";
const FILE_BYTES = "INFINO_MCP_CODE_MAX_FILE_BYTES";

/** `DEFAULT_CAPS` as the process sees `env`; the module reads it at import. */
async function capsWith(env: Record<string, string>): Promise<{ maxFiles: number; maxFileBytes: number }> {
  vi.resetModules();
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return (await import("../../src/code/config.js")).DEFAULT_CAPS;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("DEFAULT_CAPS", () => {
  it.each(["", "nonsense", "0", "-1", "Infinity", "NaN"])(
    "falls back to both defaults for %j in either variable",
    async (value) => {
      expect(await capsWith({ [FILES]: value, [FILE_BYTES]: value })).toEqual(DEFAULTS);
    },
  );

  it("falls back for one cap without discarding a valid other", async () => {
    expect(await capsWith({ [FILES]: "12", [FILE_BYTES]: "0" })).toEqual({
      maxFiles: 12,
      maxFileBytes: DEFAULTS.maxFileBytes,
    });
    expect(await capsWith({ [FILES]: "0", [FILE_BYTES]: "4096" })).toEqual({
      maxFiles: DEFAULTS.maxFiles,
      maxFileBytes: 4096,
    });
  });

  it("uses positive finite values from both variables", async () => {
    expect(await capsWith({ [FILES]: "12", [FILE_BYTES]: "4096" })).toEqual({
      maxFiles: 12,
      maxFileBytes: 4096,
    });
  });
});

describe("EMBED_MAX_CHARS", () => {
  const ENV = "INFINO_MCP_CODE_EMBED_MAX_CHARS";
  const embedMaxChars = async (value: string): Promise<number> => {
    vi.resetModules();
    vi.stubEnv(ENV, value);
    return (await import("../../src/code/config.js")).EMBED_MAX_CHARS;
  };

  it("keeps the default when the environment variable is empty", async () => {
    expect(await embedMaxChars("")).toBe(8000);
  });

  it("uses a non-empty environment value", async () => {
    expect(await embedMaxChars("1234")).toBe(1234);
  });
});
