// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// An OpenSearch cluster that runs the Infino plugin, read through the same
// interface the tools read the binding's catalog through: `listTables`,
// `querySql`, and `openTable(name)` with `schema`, the searches and `count`.
// Each call is one request to the plugin's mirror of Infino's API
// (`/_plugins/_infino/v1/<op>/<db>`, OPENSEARCH_PREFIX), made as the person
// the server serves: the cluster's security plugin authorizes it for every
// index it reads and holds the answer to that person's document, field and
// masking rules. Each index the person may read is a table.
//
// Read-only: anything that would write, and anything the binding offers
// that the plugin does not serve, is refused with a message saying so.
// A refusal by OpenSearch security (401, 403) is said as one: what the
// person's credentials or role do not allow, and that nothing was read.

import {
  Bool,
  DateDay,
  DateMillisecond,
  Decimal,
  Field,
  FixedSizeList,
  Float32,
  Float64,
} from "apache-arrow";
import { Int32, Int64, LargeUtf8, TimeUnit, Timestamp, Uint32, Uint64, Utf8 } from "apache-arrow";
import { PlatformError, type RowRecord } from "../platform/client.js";
import type { Invoke } from "./blocking.js";

/** The database segment every URL carries. The hosted API's routes name a
 * database; the plugin serves the cluster's indices whatever it names. */
export const OPENSEARCH_DATABASE = "default";

/** A failed call to the cluster, in words for the agent. Carries no
 * `status`, so the binding's readings of a status (guards.ts: a 403 there is
 * an API key without write) never stand in for what OpenSearch said. */
export class OpenSearchError extends Error {
  constructor(
    message: string,
    /** The HTTP status the cluster answered, 0 when none came. */
    readonly httpStatus: number,
  ) {
    super(message);
    this.name = "OpenSearchError";
  }
}

/** The actions a security refusal names: `no permissions for [a, b] and User [...]`. */
const NO_PERMISSIONS = /no permissions for \[([^\]]*)\]/i;

/** `err` from a call to the cluster as the agent should read it. A 401 says
 * the credentials were not accepted; a 403 names what the person's role
 * does not allow, on what, and that nothing was read; anything else is the
 * cluster's own words. */
export function openSearchError(err: unknown, caller: string, reading?: string): Error {
  if (!(err instanceof PlatformError)) return err instanceof Error ? err : new Error(String(err));
  const { op, status, detail } = err;
  const on = reading ? ` ${reading}` : "";
  if (status === 401) {
    return new OpenSearchError(
      `${op} refused: OpenSearch did not accept the credentials of ${caller} (401: ${detail}). Nothing was ` +
        "read. Check INFINO_OPENSEARCH_USER and INFINO_OPENSEARCH_PASSWORD, or INFINO_OPENSEARCH_TOKEN, and " +
        "restart the server.",
      status,
    );
  }
  if (status === 403) {
    const actions = NO_PERMISSIONS.exec(detail)?.[1];
    const what = actions ? `${actions}${on}` : `this call${on}`;
    return new OpenSearchError(
      `${op} refused: OpenSearch security does not allow ${caller} ${what} (403: ${detail}). Nothing was ` +
        "read. This is the person's role on the cluster, not a fault to retry: say what could not be read, " +
        "and ask the cluster's administrator for access if it is needed.",
      status,
    );
  }
  const said = status > 0 ? `${op}: OpenSearch answered ${status}: ${detail}` : `${op}: ${detail}`;
  return new OpenSearchError(`${said}${adviceFor(detail)}`, status);
}

/** What to do about a failure the cluster's words name, for the agent or
 * the person who set the server up; empty when they name nothing known. */
function adviceFor(detail: string): string {
  if (/KV metadata key "inf\.fts\./.test(detail)) {
    return (
      ". That field is not full-text indexed in this OpenSearch index (a keyword field is matched whole): " +
      "pass 'column' naming a text field, match the value with infino_exact_match, or query with infino_sql"
    );
  }
  if (/KV metadata key "inf\.vec\./.test(detail)) {
    return (
      ". That field is not vector indexed in this OpenSearch index: search its words with infino_keyword_search, or " +
      "query with infino_sql"
    );
  }
  if (TLS_FAILURE.test(detail)) {
    return (
      ". The cluster's TLS certificate was not trusted. If it is signed by a CA of your own (the security " +
      "plugin's demo certificates are self-signed), start the server with NODE_EXTRA_CA_CERTS set to that " +
      "CA's PEM file"
    );
  }
  if (/unexpected redirect/.test(detail)) {
    return (
      ". The cluster answered with a redirect, which this connection does not follow: set INFINO_MCP_URI to " +
      "the address that answers"
    );
  }
  return "";
}

/** The codes and words Node gives a certificate it does not trust. */
const TLS_FAILURE =
  /SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|CERT_HAS_EXPIRED|CERT_UNTRUSTED|ERR_TLS_CERT_ALTNAME_INVALID|self[- ]signed certificate/i;

/** A column as the plugin describes it (`schema`): `{name, type, dim?, nullable}`,
 * in the service's type vocabulary. A full-text (OpenSearch `text`) field
 * is told from a keyword one in either of two ways: `full_text: true`, or
 * the type `large_utf8` where a keyword is `utf8`. */
export interface ColumnDescriptor {
  name: string;
  type: string;
  dim?: number;
  nullable?: boolean;
  precision?: number;
  scale?: number;
  tz?: string;
  full_text?: boolean;
}

/** The string types of the vocabulary. */
const STRING_TYPES = new Set(["utf8", "large_utf8"]);

/** The full-text columns of `columns`, in schema order: those marked
 * `full_text: true` where any is, else the `large_utf8` ones not marked
 * otherwise. A keyword field is never one: it is matched whole, and a
 * BM25 search on it ranks nothing the agent asked for. */
export function fullTextColumns(columns: ColumnDescriptor[]): string[] {
  const marked = columns.filter((c) => c.full_text === true);
  if (marked.length > 0) return marked.map((c) => c.name);
  return columns.filter((c) => c.type === "large_utf8" && c.full_text !== false).map((c) => c.name);
}

/** A type the plugin names outside the vocabulary below, by its own name. */
const named = (name: string) => ({ toString: () => name });

const TIMESTAMP_UNITS: Record<string, TimeUnit> = {
  s: TimeUnit.SECOND,
  ms: TimeUnit.MILLISECOND,
  us: TimeUnit.MICROSECOND,
  ns: TimeUnit.NANOSECOND,
};

/** The Arrow type the binding's schema gives a column the service describes
 * as `c`, so the tools read a column's kind the same way on either
 * (columns.ts: `LargeUtf8` text, `FixedSizeList[384]<Float32>` vectors with
 * their `listSize`). */
export function arrowType(c: ColumnDescriptor): unknown {
  // A full-text field reads as the binding's full-text type, so the tools'
  // pick by type (columns.ts) takes it over a keyword field.
  if (c.full_text === true && STRING_TYPES.has(c.type)) return new LargeUtf8();
  switch (c.type) {
    case "utf8":
      return new Utf8();
    case "large_utf8":
      return new LargeUtf8();
    case "bool":
      return new Bool();
    case "i32":
      return new Int32();
    case "i64":
      return new Int64();
    case "u32":
      return new Uint32();
    case "u64":
      return new Uint64();
    case "f32":
      return new Float32();
    case "f64":
      return new Float64();
    case "date32":
      return new DateDay();
    case "date64":
      return new DateMillisecond();
    case "decimal":
      return typeof c.precision === "number" && typeof c.scale === "number"
        ? new Decimal(c.scale, c.precision, 128)
        : named("decimal");
    case "vector":
      return typeof c.dim === "number"
        ? new FixedSizeList(c.dim, new Field("item", new Float32(), true))
        : named("vector");
    case "list":
      return named("List");
    default: {
      const unit = /^timestamp_(s|ms|us|ns)$/.exec(c.type)?.[1];
      if (unit) return new Timestamp(TIMESTAMP_UNITS[unit], c.tz ?? null);
      return named(c.type);
    }
  }
}

/** The schema of a table as the binding's `Table.schema()` gives it: its fields. */
export interface OpenSearchSchema {
  fields: { name: string; type: unknown; nullable: boolean }[];
}

type Mode = "or" | "and" | undefined;
const wire = (mode: Mode): "Or" | "And" => (mode === "and" ? "And" : "Or");

/** A call the binding offers that the plugin does not serve. */
const notServed = (name: string) =>
  new OpenSearchError(
    `${name} is not served over OpenSearch: this connection reads the cluster's indices through the Infino ` +
      "plugin and changes nothing. Write through the cluster's own APIs (bulk indexing).",
    0,
  );

/** `target` with every method it lacks answering `notServed`, so a call the
 * backend does not serve says why instead of failing as "not a function". */
function refusingTheRest<T extends object>(target: T): T {
  return new Proxy(target, {
    get(held, name, receiver) {
      if (typeof name === "symbol" || name in held) return Reflect.get(held, name, receiver) as unknown;
      if (name === "then") return undefined;
      return () => {
        throw notServed(name);
      };
    },
  });
}

/** One index of the cluster, read as a table. */
export class OpenSearchTable {
  /** The columns, read on the first call that needs them: the tools read a
   * table's schema several times within one call, and a handle lives for one. */
  private columns: OpenSearchSchema | undefined;
  /** The columns as the plugin described them. */
  private described: ColumnDescriptor[] = [];

  constructor(
    private readonly catalog: OpenSearchCatalog,
    readonly name: string,
  ) {}

  schema(): OpenSearchSchema {
    if (!this.columns) {
      this.described =
        (this.catalog.call("schema", [this.name], this.name) as ColumnDescriptor[] | null) ?? [];
      this.columns = {
        fields: this.described.map((c) => ({
          name: c.name,
          type: arrowType(c),
          nullable: c.nullable !== false,
        })),
      };
    }
    return this.columns;
  }

  /** The column a full-text search reads when the call names none: the
   * first full-text field (`fullTextColumns`). A table whose description
   * marks none is refused, naming its string fields, rather than searched
   * by a keyword field: an OpenSearch keyword and text field are both
   * strings, and only the cluster's description tells them apart. */
  fullTextColumn(): string {
    this.schema();
    const text = fullTextColumns(this.described)[0];
    if (text !== undefined) return text;
    const strings = this.described.filter((c) => STRING_TYPES.has(c.type)).map((c) => c.name);
    throw new OpenSearchError(
      strings.length === 0
        ? `'${this.name}' has no text field to search: query it with infino_sql or infino_exact_match.`
        : `the cluster does not say which field of '${this.name}' is full-text (text) indexed, so none is ` +
            `searched by default and a keyword field is not taken for one: pass 'column' naming the text ` +
            `field to search (its string fields: ${strings.join(", ")}).`,
      0,
    );
  }

  bm25Search(
    column: string,
    query: string,
    k: number,
    opts: { mode?: Mode; projection?: string[]; arrow?: boolean; k1?: number; b?: number } = {},
  ): RowRecord[] {
    refuseOptions("bm25Search", opts, ["arrow", "k1", "b"]);
    return this.catalog.call(
      "bm25Search",
      [this.name, column, query, k, opts.projection ?? [], undefined, wire(opts.mode)],
      this.name,
    ) as RowRecord[];
  }

  vectorSearch(
    column: string,
    query: number[] | Float32Array,
    k: number,
    opts: {
      projection?: string[];
      filter?: { column: string; query: string; mode?: Mode };
      arrow?: boolean;
    } = {},
  ): RowRecord[] {
    refuseOptions("vectorSearch", opts, ["arrow"]);
    const { projection, filter } = opts;
    return this.catalog.call(
      "vectorSearch",
      [
        this.name,
        column,
        Array.from(query),
        k,
        {
          ...(projection ? { projection } : {}),
          ...(filter
            ? { filter: { column: filter.column, query: filter.query, mode: wire(filter.mode) } }
            : {}),
        },
      ],
      this.name,
    ) as RowRecord[];
  }

  hybridSearch(
    textColumn: string,
    textQuery: string,
    vectorColumn: string,
    vectorQuery: number[] | Float32Array,
    k: number,
    opts: { mode?: Mode; projection?: string[]; arrow?: boolean } = {},
  ): RowRecord[] {
    refuseOptions("hybridSearch", opts, ["arrow"]);
    return this.catalog.call(
      "hybridSearchVector",
      [
        this.name,
        textColumn,
        textQuery,
        vectorColumn,
        Array.from(vectorQuery),
        k,
        opts.projection ?? [],
        wire(opts.mode),
      ],
      this.name,
    ) as RowRecord[];
  }

  tokenMatch(
    column: string,
    query: string,
    opts: { mode?: Mode; projection?: string[]; arrow?: boolean } = {},
  ) {
    refuseOptions("tokenMatch", opts, ["arrow"]);
    return this.catalog.call(
      "tokenMatch",
      [
        this.name,
        column,
        query,
        { mode: wire(opts.mode), ...(opts.projection ? { projection: opts.projection } : {}) },
      ],
      this.name,
    ) as RowRecord[];
  }

  exactMatch(column: string, value: string, opts: { projection?: string[]; arrow?: boolean } = {}) {
    refuseOptions("exactMatch", opts, ["arrow"]);
    return this.catalog.call(
      "exactMatch",
      [this.name, column, value, opts.projection ? { projection: opts.projection } : {}],
      this.name,
    ) as RowRecord[];
  }

  count(column: string, query: string, opts: { mode?: Mode } = {}): number {
    return this.catalog.call("count", [this.name, column, query, wire(opts.mode)], this.name) as number;
  }
}

/** An option of the binding's the plugin has no request field for: refused
 * rather than dropped, so a call never runs as something it did not ask. */
function refuseOptions(name: string, opts: object, unserved: string[]): void {
  for (const option of unserved) {
    const value = (opts as Record<string, unknown>)[option];
    if (value !== undefined && value !== false) {
      throw new OpenSearchError(`${name}: the '${option}' option is not served over OpenSearch`, 0);
    }
  }
}

/** The cluster's Infino-backed indices the person may read, as a catalog. */
export class OpenSearchCatalog {
  constructor(
    private readonly invoke: Invoke,
    /** Who the calls are made as, for refusals: a user name, or a token's holder. */
    private readonly caller: string,
  ) {}

  /** `method` of the REST client called with `args`, its failure said as
   * OpenSearch's (`openSearchError`); `table` names what it read. */
  call(method: string, args: unknown[], table?: string): unknown {
    try {
      return this.invoke(method, args);
    } catch (err) {
      throw openSearchError(err, this.caller, table === undefined ? undefined : `on ${table}`);
    }
  }

  /** The Infino-backed indices the person may read. */
  listTables(): string[] {
    return (this.call("listTables", []) as string[] | null) ?? [];
  }

  /** The engine's schema document (which columns an index covers, the
   * schema's ids) is not served over the plugin; the tools then read a
   * table's columns from `openTable(name).schema()`, as for any table whose
   * document cannot be read. */
  schema(name: string): never {
    throw new OpenSearchError(`the engine's schema document of ${name} is not served over OpenSearch`, 0);
  }

  openTable(name: string): OpenSearchTable {
    return refusingTheRest(new OpenSearchTable(this, name));
  }

  /** `sql` run by the plugin over the person's views of the indices it reads. */
  querySql(sql: string, opts: { arrow?: boolean } = {}): RowRecord[] {
    refuseOptions("querySql", opts, ["arrow"]);
    return (this.call("querySql", [sql]) as RowRecord[] | null) ?? [];
  }
}

/** `invoke` as a catalog with the binding's connection interface, every
 * call it does not serve refused with the reason. */
export const openSearchCatalog = (invoke: Invoke, caller: string): OpenSearchCatalog =>
  refusingTheRest(new OpenSearchCatalog(invoke, caller));
