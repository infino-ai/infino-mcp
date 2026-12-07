// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The code tools with the index also written to an Infino Cloud database:
// what names that database, that the first call's build loads the table
// there, that search and a statement embedding a query run there while
// everything else stays on this machine, and that a repository named by
// `path` never reaches it. The local side is a real index in a temp dir; a
// fake answers the service's routes.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  codeRootFromEnv,
  configureHosted,
  configureHostedFromEnv,
  hostedAccount,
  hostedTarget,
  indexDir,
} from "../../src/code/config.js";
import { HostedDb } from "../../src/code/hosted.js";
import { registerCodeTools } from "../../src/tools/code.js";

type Row = Record<string, unknown>;

const TARGET = {
  baseUrl: "https://api.example.test",
  database: "my-repo",
  apiKey: "inf_test_key_do_not_log",
};

/** A database of the service holding one chunks table: it keeps the rows
 * appended to it, answers a search with the rows whose content holds a word
 * of the query, and records every call. */
function fakeService() {
  const calls: Array<{ op: string; json?: Row }> = [];
  const tables = new Set<string>();
  let rows: Row[] = [];
  const respond = (value: unknown) =>
    new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  const holding = (text: string) => {
    const words = text.toLowerCase().split(/\W+/).filter(Boolean);
    return rows.filter((r) => words.some((w) => String(r.content).toLowerCase().includes(w)));
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const op = String(input).split("/v1/")[1].split(/[/?]/)[0];
    const json = typeof init?.body === "string" ? (JSON.parse(init.body) as Row) : undefined;
    calls.push({ op, json });
    switch (op) {
      case "list_tables":
        return respond([...tables]);
      case "databases":
        return respond({ name: TARGET.database });
      case "create_table":
        tables.add(String(json!.table_name));
        rows = [];
        return respond({});
      case "drop_table":
        tables.delete(String(json!.table_name));
        rows = [];
        return respond({});
      case "append":
        rows.push(...(json!.data as Row[]));
        return respond({});
      case "delete":
        return respond({ matched: 0, n_tombstoned: 0, n_not_found: 0 });
      case "hybrid_search":
        return respond(holding(String(json!.text_query)));
      case "query_sql": {
        const sql = String(json!.query);
        if (sql.includes("hybrid_search")) return respond(holding("quokka").map(({ path }) => ({ path })));
        if (sql.includes("GROUP BY lang")) return respond([{ lang: "ts", n: rows.length }]);
        return respond([{ n: rows.length, f: new Set(rows.map((r) => r.path)).size }]);
      }
      default:
        return new Response(`unexpected op ${op}`, { status: 400 });
    }
  };
  return { calls, ops: () => calls.map((c) => c.op), db: () => new HostedDb(TARGET, { fetch: fetchImpl }) };
}

describe("the database the code index is also written to", () => {
  afterEach(() => configureHosted(null));

  it("is none unless INFINO_MCP_CODE_DATABASE names one", () => {
    expect(
      configureHostedFromEnv({ INFINO_MCP_URI: "https://api.example.test/main", INFINO_API_KEY: "k" }),
    ).toBeNull();
    expect(hostedTarget()).toBeNull();
  });

  it("is that database of the account the server is connected to, registered on a first build", () => {
    const missing = configureHostedFromEnv({
      INFINO_MCP_URI: "https://api.example.test/tenant/main",
      INFINO_API_KEY: "k",
      INFINO_MCP_CODE_DATABASE: " my-repo ",
    });
    expect(missing).toBeNull();
    expect(hostedTarget()).toEqual({
      baseUrl: "https://api.example.test/tenant",
      database: "my-repo",
      apiKey: "k",
    });
    expect(hostedAccount()).toEqual({ baseUrl: "https://api.example.test/tenant", apiKey: "k" });
  });

  it("is none for a placeholder the host left unfilled", () => {
    const env = { INFINO_MCP_URI: "https://api.example.test/main", INFINO_API_KEY: "k" };
    expect(
      configureHostedFromEnv({ ...env, INFINO_MCP_CODE_DATABASE: "${user_config.code_database}" }),
    ).toBeNull();
    expect(hostedTarget()).toBeNull();
  });

  it("goes with a code root, which a host that always passes one switches on or off", () => {
    expect(codeRootFromEnv({})).toBeUndefined();
    expect(codeRootFromEnv({ INFINO_MCP_CODE_ROOT: "/repo" })).toBe("/repo");
    expect(codeRootFromEnv({ INFINO_MCP_CODE_ROOT: "${CLAUDE_PROJECT_DIR}" })).toBeUndefined();
    for (const on of ["1", "true", "YES"]) {
      expect(codeRootFromEnv({ INFINO_MCP_CODE_ROOT: "/repo", INFINO_MCP_CODE_TOOLS: on })).toBe("/repo");
    }
    for (const off of ["false", "0", "${user_config.code_search}"]) {
      expect(codeRootFromEnv({ INFINO_MCP_CODE_ROOT: "/repo", INFINO_MCP_CODE_TOOLS: off })).toBeUndefined();
    }
    expect(codeRootFromEnv({ INFINO_MCP_CODE_ROOT: "/repo", INFINO_MCP_CODE_TOOLS: " " })).toBeUndefined();
  });

  it("says what is missing when there is no account to hold it, and installs nothing", () => {
    for (const env of [
      { INFINO_MCP_CODE_DATABASE: "my-repo" },
      { INFINO_MCP_CODE_DATABASE: "my-repo", INFINO_MCP_URI: "/data/catalog", INFINO_API_KEY: "k" },
      { INFINO_MCP_CODE_DATABASE: "my-repo", INFINO_MCP_URI: "https://api.example.test/main" },
    ]) {
      expect(configureHostedFromEnv(env)).toMatch(
        /INFINO_MCP_CODE_DATABASE=my-repo .* INFINO_MCP_URI .* INFINO_API_KEY/,
      );
      expect(hostedTarget()).toBeNull();
    }
  });
});

describe("the code tools with the index also on Infino Cloud", () => {
  let tmp: string;
  let other: string;
  let client: Client;
  const service = fakeService();

  const call = async (name: string, args: Row) => {
    const result = await client.callTool({ name, arguments: args });
    return { text: (result.content as Array<{ text: string }>)[0].text, isError: result.isError === true };
  };

  /** A call that waits out the load of the table, which runs behind the build. */
  const whenLoaded = async (name: string, args: Row) => {
    for (let i = 0; i < 100; i++) {
      const result = await call(name, args);
      if (!/retry/.test(result.text)) return result;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the table never loaded");
  };

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "infino-mcp-code-cloud-"));
    const repo = join(tmp, "repo");
    other = join(tmp, "other");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(other);
    writeFileSync(
      join(repo, "src", "alpha.ts"),
      "export function countQuokkas(n: number): number {\n  return n + 1;\n}\n",
    );
    writeFileSync(join(other, "gamma.ts"), "export const wombat = 1;\n");
    const server = new McpServer({ name: "code-cloud", version: "0.0.0" });
    registerCodeTools(server, repo, service.db());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  });

  afterAll(async () => {
    await client.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("offers search beside find, read and SQL", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["infino_code_find", "infino_code_read", "infino_code_search", "infino_code_sql"]);
  });

  it("loads the table on the first call's build, and find answers from this machine", async () => {
    const found = await call("infino_code_find", { query: "countQuokkas", chunks: false });
    expect(found.text).toMatch(/^1 matching line in 1 file/);
    const hit = await whenLoaded("infino_code_search", { query: "quokkas" });
    expect(hit.isError).toBe(false);
    expect(service.ops()).toEqual(expect.arrayContaining(["create_table", "append"]));
    const result = JSON.parse(hit.text) as { index: string; hits: Array<{ path: string; content: string }> };
    expect(result.index).toBe("cloud");
    expect(result.hits[0].path).toBe("src/alpha.ts");
    expect(result.hits[0].content).toContain("1: export function countQuokkas");
  });

  it("runs a statement that embeds a query on the service, and any other on this machine", async () => {
    const before = service.calls.length;
    const local = await call("infino_code_sql", { query: "SELECT count(*) AS n FROM chunks" });
    expect(JSON.parse(local.text).rows).toEqual([{ n: 1 }]);
    expect(JSON.parse(local.text).index).toBeUndefined();
    expect(service.calls.slice(before).filter((c) => c.op === "query_sql")).toEqual([]);

    const ranked = await whenLoaded("infino_code_sql", {
      query: "SELECT path FROM hybrid_search('chunks','content','quokka','embedding', {{q}}, 5)",
      embed: { q: "counting marsupials" },
    });
    expect(ranked.isError).toBe(false);
    expect(JSON.parse(ranked.text)).toMatchObject({ rows: [{ path: "src/alpha.ts" }], index: "cloud" });
    const sent = service.calls.filter((c) => c.op === "query_sql").at(-1)!.json!;
    expect(String(sent.query)).toContain("counting marsupials");
    expect(String(sent.query)).not.toContain("{{q}}");
  });

  it("keeps a repository named by path on this machine", async () => {
    const before = service.calls.length;
    const found = await call("infino_code_find", { query: "wombat", path: other, chunks: false });
    expect(found.text).toMatch(/gamma\.ts:1:export const wombat/);
    const search = await call("infino_code_search", { query: "wombat", path: other });
    expect(search.isError).toBe(true);
    expect(search.text).toMatch(/only the repository the server was started for is also on Infino Cloud/);
    // The started repository's own background sync may look at its table
    // meanwhile; nothing of the other repository is written or searched.
    const since = service.calls.slice(before);
    expect(since.filter((c) => c.op !== "list_tables")).toEqual([]);
    expect(JSON.stringify(since)).not.toContain("wombat");
  });

  it("refuses a search over another repository before building its index", async () => {
    const fresh = join(tmp, "unindexed-search");
    mkdirSync(fresh);
    writeFileSync(join(fresh, "delta.ts"), "export const quoll = 1;\n");
    const search = await call("infino_code_search", { query: "quoll", path: fresh });
    expect(search.isError).toBe(true);
    expect(search.text).toMatch(/only the repository the server was started for is also on Infino Cloud/);
    expect(existsSync(join(fresh, ".infino", "codecontext.json"))).toBe(false);
  });

  it("refuses a statement embedding a query over another repository before building its index", async () => {
    const fresh = join(tmp, "unindexed-sql");
    mkdirSync(fresh);
    writeFileSync(join(fresh, "delta.ts"), "export const quoll = 1;\n");
    const refused = await call("infino_code_sql", {
      query: "SELECT path FROM hybrid_search('chunks','content','quoll','embedding', {{q}}, 5)",
      embed: { q: "quoll" },
      path: fresh,
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/only the repository the server was started for is also on Infino Cloud/);
    expect(existsSync(join(fresh, ".infino", "codecontext.json"))).toBe(false);

    // A statement that embeds nothing still builds and reads the local index.
    const local = await call("infino_code_sql", { query: "SELECT count(*) AS n FROM chunks", path: fresh });
    expect(local.isError).toBe(false);
    expect(JSON.parse(local.text).rows).toEqual([{ n: 1 }]);
    expect(existsSync(join(fresh, ".infino", "codecontext.json"))).toBe(true);
  });
});

describe("a checkout that leaves the platform table to another", () => {
  let tmp: string;
  let repo: string;
  let client: Client;
  const service = fakeService();

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "infino-mcp-code-read-only-"));
    repo = join(tmp, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(
      join(repo, "src", "alpha.ts"),
      "export function countQuokkas(n: number): number {\n  return n + 1;\n}\n",
    );
    const server = new McpServer({ name: "code-read-only", version: "0.0.0" });
    registerCodeTools(server, repo, service.db());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  });

  afterAll(async () => {
    await client.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("builds the local index with INFINO_MCP_CODE_CLOUD_READ_ONLY set, and writes no table", async () => {
    const saved = process.env.INFINO_MCP_CODE_CLOUD_READ_ONLY;
    process.env.INFINO_MCP_CODE_CLOUD_READ_ONLY = "1";
    try {
      const before = service.calls.length;
      const found = await client.callTool({
        name: "infino_code_find",
        arguments: { query: "countQuokkas", chunks: false },
      });
      const text = (found.content as Array<{ text: string }>)[0].text;
      expect(text).toMatch(/^1 matching line in 1 file/);
      expect(service.calls.slice(before)).toEqual([]);
      expect(existsSync(join(indexDir(repo), "codecontext.json"))).toBe(true);
      expect(existsSync(join(indexDir(repo), "platform.json"))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.INFINO_MCP_CODE_CLOUD_READ_ONLY;
      else process.env.INFINO_MCP_CODE_CLOUD_READ_ONLY = saved;
    }
  });
});
