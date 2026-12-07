// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// INFINO_MCP_CODE_FIND_LIMIT is read when config loads, and the find tool's
// schema takes DEFAULT_FIND_LIMIT as its default: a value the schema rejects
// would fail every call, so config must fall back to MAX_FIND_LIMIT.

import { afterEach, describe, expect, it, vi } from "vitest";

const KEY = "INFINO_MCP_CODE_FIND_LIMIT";
const saved = process.env[KEY];

afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
  vi.resetModules();
});

/** Load config fresh with KEY set to `value` (deleted when undefined). */
async function loadDefaultFindLimit(value: string | undefined): Promise<number> {
  if (value === undefined) delete process.env[KEY];
  else process.env[KEY] = value;
  vi.resetModules();
  const { DEFAULT_FIND_LIMIT } = await import("../../src/code/config.js");
  return DEFAULT_FIND_LIMIT;
}

describe("DEFAULT_FIND_LIMIT", () => {
  it("uses the env value when it is a positive integer within the cap", async () => {
    expect(await loadDefaultFindLimit("25")).toBe(25);
    expect(await loadDefaultFindLimit("500")).toBe(500);
  });

  it("falls back to MAX_FIND_LIMIT for a value the find schema would reject", async () => {
    for (const bad of [undefined, "", "abc", "0", "-3", "1.5", "501", "1000"]) {
      expect(await loadDefaultFindLimit(bad), `INFINO_MCP_CODE_FIND_LIMIT=${JSON.stringify(bad)}`).toBe(500);
    }
  });
});
