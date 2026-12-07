// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Environment parsing for the code index.
import { afterEach, describe, expect, it, vi } from "vitest";

const ENV = "INFINO_MCP_CODE_EMBED_MAX_CHARS";
const original = process.env[ENV];

afterEach(() => {
  if (original === undefined) delete process.env[ENV];
  else process.env[ENV] = original;
  vi.resetModules();
});

async function embedMaxChars(): Promise<number> {
  vi.resetModules();
  return (await import("../../src/code/config.js")).EMBED_MAX_CHARS;
}

describe("EMBED_MAX_CHARS", () => {
  it("keeps the default when the environment variable is empty", async () => {
    process.env[ENV] = "";
    expect(await embedMaxChars()).toBe(8000);
  });

  it("uses a non-empty environment value", async () => {
    process.env[ENV] = "1234";
    expect(await embedMaxChars()).toBe(1234);
  });
});
