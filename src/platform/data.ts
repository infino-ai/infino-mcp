// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The account's data, reached from the one server: the connected database
// and every other database the API key may see, addressed per call by name.
//
// A database's client is made on first use and kept; a table's shape (its
// schema, its card, the record of the load that made it) is read on first
// use and kept, by database, so a table of the same name in two databases
// keeps two shapes. Nothing is asked when this is made: a session that never
// names another database costs nothing here beyond the connected one's own
// reads.

import {
  createDatabase,
  listDatabases,
  type AccountDatabase,
  type AccountTarget,
  type CreateOutcome,
} from "./account.js";
import { PlatformDb, type PlatformOptions } from "./client.js";
import { resolveTableShape, serviceEmbedsQueries, type TableShape } from "./table-shape.js";

/** How long a database's table names are kept before they are listed again:
 * a statement may name a table created a moment ago. */
export const TABLE_NAMES_TTL_MS = 60_000;

/** The card tier a table's shape is read from: the measured one, which
 * every optimized table has and which carries the index roles. */
export const SHAPE_CARD_TIER = "lean";

export interface DataPlaneOptions {
  /** The service and the key: one account holds many databases. */
  account: AccountTarget;
  /** The connected database: the one a call that names none acts on. */
  database: string;
  /** How every database's client is made (budgets, an injected fetch). */
  clientOptions?: PlatformOptions;
  /** The budget of one call through a `quick` client; the clients' own when absent. */
  quickTimeoutMs?: number;
  /** The card tier a table's shape is read from (SHAPE_CARD_TIER when absent). */
  cardTier?: string;
  /** How long table names are kept (TABLE_NAMES_TTL_MS when absent). */
  tableNamesTtlMs?: number;
  /** The main text column the host named for one table of the connected
   * database (INFINO_MCP_TEXT_COLUMN, of the fixed table): that table's
   * shape is read with it. */
  textColumn?: FixedTextColumn;
}

/** A table and the column of it the host named as its main text column. */
export interface FixedTextColumn {
  table: string;
  column: string;
}

/** How a table's shape is read. */
export interface ShapeRead {
  /** Whether the service is asked, on the read, to embed a query for the
   * table's vector column: true for a search by meaning the service runs,
   * false (the default) for everything that reads rows by their text. The
   * two reads are kept apart. */
  checkVector?: boolean;
}

/** The clients and the remembered shapes and table names of an account's
 * databases, keyed by database. */
export class DataPlane {
  /** The connected database. */
  readonly database: string;
  private readonly account: AccountTarget;
  private readonly clientOptions: PlatformOptions;
  private readonly quickTimeoutMs: number | undefined;
  private readonly cardTier: string;
  private readonly namesTtlMs: number;
  private readonly textColumn: FixedTextColumn | undefined;
  private readonly clients = new Map<string, PlatformDb>();
  private readonly quickClients = new Map<string, PlatformDb>();
  private readonly shapes = new Map<string, Promise<TableShape>>();
  private readonly embedded = new Map<string, Promise<boolean | undefined>>();
  private readonly names = new Map<string, { at: number; pending: Promise<string[]> }>();

  constructor(opts: DataPlaneOptions) {
    this.account = opts.account;
    this.database = opts.database;
    this.clientOptions = opts.clientOptions ?? {};
    this.quickTimeoutMs = opts.quickTimeoutMs;
    this.cardTier = opts.cardTier ?? SHAPE_CARD_TIER;
    this.namesTtlMs = opts.tableNamesTtlMs ?? TABLE_NAMES_TTL_MS;
    this.textColumn = opts.textColumn;
  }

  /** The service's address, for messages. */
  get baseUrl(): string {
    return this.account.baseUrl;
  }

  /** The name a call acts on: the one it gave, or the connected database. */
  resolve(database?: string): string {
    return database ?? this.database;
  }

  /** The client for `database` (the connected one when absent), with the
   * cold-start budget the options give. One per database, kept. */
  client(database?: string): PlatformDb {
    const name = this.resolve(database);
    let client = this.clients.get(name);
    if (!client) {
      client = new PlatformDb({ ...this.account, database: name }, this.clientOptions);
      this.clients.set(name, client);
    }
    return client;
  }

  /** The client for `database` that never waits a cold start out: for
   * listings, cards and join keys, where a database still coming up is
   * reported at once, with when the service said to try again. */
  quick(database?: string): PlatformDb {
    const name = this.resolve(database);
    let client = this.quickClients.get(name);
    if (!client) {
      client = new PlatformDb(
        { ...this.account, database: name },
        {
          ...this.clientOptions,
          coldStartSecs: 0,
          ...(this.quickTimeoutMs !== undefined ? { timeoutMs: this.quickTimeoutMs } : {}),
        },
      );
      this.quickClients.set(name, client);
    }
    return client;
  }

  /** The account's databases, as the service lists them. Asked every time:
   * a database made since the last call must show. */
  databases(): Promise<AccountDatabase[]> {
    return listDatabases(this.account, this.clientOptions.fetch ? { fetch: this.clientOptions.fetch } : {});
  }

  /** Register `name` on the account when it does not hold it yet, for a
   * load into a database named on the call: whether it had to be made. */
  ensureDatabase(name: string): Promise<CreateOutcome> {
    return createDatabase(
      this.account,
      name,
      this.clientOptions.fetch ? { fetch: this.clientOptions.fetch } : {},
    );
  }

  /** The names of `database`'s tables, kept for a minute, or until `forget`;
   * `fresh` reads them again first. A read that failed is not kept. */
  tableNames(database?: string, fresh = false): Promise<string[]> {
    const name = this.resolve(database);
    const kept = this.names.get(name);
    if (kept && !fresh && performance.now() - kept.at < this.namesTtlMs) return kept.pending;
    const pending = this.quick(name).listTables();
    const entry = { at: performance.now(), pending };
    this.names.set(name, entry);
    pending.catch(() => {
      if (this.names.get(name) === entry) this.names.delete(name);
    });
    return pending;
  }

  /** The shape of `table` in `database`, read once and kept: its schema, its
   * card at the tier, and the record of the load that made it. A read that
   * failed is not kept, so the next call asks again. */
  shape(database: string | undefined, table: string, read: ShapeRead = {}): Promise<TableShape> {
    const name = this.resolve(database);
    const key = shapeKey(name, table, read.checkVector === true);
    let pending = this.shapes.get(key);
    if (!pending) {
      // The host's column is the connected database's table's alone: a
      // table of the same name in another database keeps its own.
      const named = name === this.database && table === this.textColumn?.table;
      const reading = resolveTableShape(this.client(database), table, this.cardTier, undefined, true, {
        ...(read.checkVector === true ? {} : { checkVector: false }),
        ...(named ? { textColumn: this.textColumn!.column } : {}),
      });
      pending = reading;
      this.shapes.set(key, reading);
      reading.catch(() => {
        if (this.shapes.get(key) === reading) this.shapes.delete(key);
      });
    }
    return pending;
  }

  /** Whether the service embeds a query for `column` of `table` in
   * `database`: whether a search of it by meaning sends the query's text for
   * the service to embed, or a vector the caller embedded itself. Asked of
   * the service once per column, with one search for one row through the
   * client that waits out no cold start (`serviceEmbedsQueries`), and its
   * yes or no kept until `forget`. Only the service's refusal of the request
   * as written is a no. A failure that may pass (an embedding server that is
   * down or starting, a service that did not answer) rejects with an
   * `EmbeddingUnavailableError` and is not kept, so the caller fails its
   * call rather than embedding with a model the column was not filled by,
   * and the next call asks again.
   *
   * ponytail: an answer outlives a table dropped and made again under the
   * same name by a route that does not call `forget`; a search the service
   * then refuses forgets it, a statement does not. Call `forget` from the
   * drop and create tools if that turns out to matter. */
  serviceEmbeds(database: string | undefined, table: string, column: string): Promise<boolean> {
    const key = `${this.resolve(database)}\n${table}\n${column}`;
    let pending = this.embedded.get(key);
    if (!pending) {
      pending = serviceEmbedsQueries(this.quick(database), table, column);
      this.embedded.set(key, pending);
      const drop = () => {
        if (this.embedded.get(key) === pending) this.embedded.delete(key);
      };
      void pending.then((answer) => {
        if (answer === undefined) drop();
      }, drop);
    }
    return pending.then((answer) => answer === true);
  }

  /** Forget what was read of `database`: its table names, and the shape of
   * `table` and who embeds its queries or, with none named, of every table.
   * After a load into it, which adds a table, rewrites one or drops one, or
   * when the service no longer finds a table. */
  forget(database?: string, table?: string): void {
    const name = this.resolve(database);
    this.names.delete(name);
    const prefix = table === undefined ? `${name}\n` : `${name}\n${table}\n`;
    for (const kept of [this.shapes, this.embedded]) {
      for (const key of [...kept.keys()]) if (key.startsWith(prefix)) kept.delete(key);
    }
  }
}

/** A shape's place in the cache. A newline separates the parts: neither a
 * database nor a table is named with one. */
function shapeKey(database: string, table: string, checkVector: boolean): string {
  return `${database}\n${table}\n${checkVector ? "vector" : "text"}`;
}
