/**
 * The API key of a hosted connection, and what keeps a long-running server on
 * the current one.
 *
 * A key set as INFINO_API_KEY is read once, at startup: a host that rotates
 * the key has to restart the server, or every call fails once the old key is
 * revoked or expires. A key named by INFINO_API_KEY_FILE is read from that
 * file, and read again when a call is refused as unauthenticated: a host that
 * writes the new key to the file keeps the server working with no restart.
 *
 * One ApiKey is shared by everything that sends the key (the binding's
 * connection and the REST clients), so a re-read by any of them is seen by
 * all. The targets the REST clients are given are copied freely
 * (`{ ...target, database }`), which is why they carry this object rather
 * than a string: a copy still points at the one key.
 */

import { readFileSync } from "node:fs";
import { Table } from "@infino-ai/infino";
import type { connect } from "@infino-ai/infino";
import { isAuthRefusal } from "./guards.js";

type Db = ReturnType<typeof connect>;

/** The JSON field holding the key, in a key file written as a JSON object
 * (the shape of a sign-in a host saved, such as the Hermes plugin's
 * credentials.json). */
const JSON_KEY_FIELD = "api_key";

/** The key in `path`: the file's text, trimmed, or the `api_key` field of a
 * JSON object. Throws when the file cannot be read or holds no key. */
export function readKeyFile(path: string): string {
  const text = readFileSync(path, "utf8").trim();
  if (text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`${path} starts like JSON but is not: ${(err as Error).message}`, { cause: err });
    }
    const key = (parsed as Record<string, unknown> | null)?.[JSON_KEY_FIELD];
    if (typeof key !== "string" || key.trim().length === 0) {
      throw new Error(`${path} is a JSON object with no "${JSON_KEY_FIELD}"`);
    }
    return key.trim();
  }
  if (text.length === 0) throw new Error(`${path} is empty`);
  if (/\s/.test(text)) throw new Error(`${path} holds more than a key: write the key alone, on one line`);
  return text;
}

/** A hosted connection's key, from the environment (fixed) or a file (read
 * again on request). `generation` counts the changes, so a holder of
 * something built with the key can tell it is stale. */
export class ApiKey {
  private current: string;
  private changes = 0;

  constructor(
    value: string,
    /** The file the key was read from, if it was; only such a key can change. */
    readonly file?: string,
  ) {
    this.current = value;
  }

  /** The key named by INFINO_API_KEY_FILE, read now. */
  static fromFile(path: string): ApiKey {
    return new ApiKey(readKeyFile(path), path);
  }

  get value(): string {
    return this.current;
  }

  get generation(): number {
    return this.changes;
  }

  /** Read the file again; whether it now holds another key. A file that
   * cannot be read, or holds no key, leaves the key as it was: a host
   * rewriting it may be part way through. */
  reload(): boolean {
    if (this.file === undefined) return false;
    let next: string;
    try {
      next = readKeyFile(this.file);
    } catch {
      return false;
    }
    if (next === this.current) return false;
    this.current = next;
    this.changes++;
    return true;
  }
}

/** A key as the REST clients take it: a fixed string, or an ApiKey that can
 * change. */
export type KeyRef = string | ApiKey;

/** The key to send now. */
export function keyValue(key: KeyRef): string {
  return typeof key === "string" ? key : key.value;
}

/** Which version of the key `keyValue` gave (always 0 for a fixed one). */
export function keyGeneration(key: KeyRef): number {
  return typeof key === "string" ? 0 : key.generation;
}

/** After a call sent the key at `generation` and was refused as
 * unauthenticated: whether another key is there to try. Either another call
 * read it meanwhile, or the file holds one now. */
export function renewedSince(key: KeyRef, generation: number): boolean {
  if (typeof key === "string") return false;
  return key.generation !== generation || key.reload();
}

/**
 * `first`, a connection opened with `key`, as one that follows the key: a
 * call refused as unauthenticated re-reads the key file and, when it holds
 * another key, is made again on a connection opened with it (by `open`),
 * once. A call after another one moved to a new key is made on the new
 * connection straight away. Tables opened from it follow the same way: they
 * are opened again, by name, on the new connection.
 *
 * The binding's calls are synchronous, so no two run at once and the
 * connection is swapped between calls, never under one. Calls that answer
 * with a promise are followed through it.
 */
export function followingKey(first: Db, open: () => Db, key: ApiKey): Db {
  let connection = first;
  let openedAt = key.generation;

  /** The connection for the key as it is now. */
  const current = (): Db => {
    if (openedAt !== key.generation) {
      connection = open();
      openedAt = key.generation;
    }
    return connection;
  };

  /** `run` on the current connection, made again once on a new key after a
   * refusal that a re-read of the key file answers. */
  function call<T>(run: (db: Db) => T): T {
    const again = (err: unknown): T => {
      if (!isAuthRefusal(err) || !key.reload()) throw err;
      return run(current());
    };
    let out: T;
    try {
      out = run(current());
    } catch (err) {
      return again(err);
    }
    return isThenable(out) ? (out.then(undefined, again) as T) : out;
  }

  /** A table opened as `name`, kept open on whichever connection is current. */
  function followingTable(table: Table, name: string): Table {
    let opened = table;
    let tableAt = openedAt;
    const live = (db: Db): Table => {
      if (tableAt !== openedAt) {
        opened = db.openTable(name);
        tableAt = openedAt;
      }
      return opened;
    };
    return new Proxy(table, {
      get(_target, prop) {
        const member = Reflect.get(opened, prop, opened) as unknown;
        if (typeof member !== "function") return member;
        return (...args: unknown[]) =>
          call((db) => {
            const t = live(db);
            return (Reflect.get(t, prop, t) as (...a: unknown[]) => unknown).apply(t, args);
          });
      },
    });
  }

  return new Proxy(first, {
    get(_target, prop) {
      const member = Reflect.get(connection, prop, connection) as unknown;
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => {
        const out = call((db) => (Reflect.get(db, prop, db) as (...a: unknown[]) => unknown).apply(db, args));
        // A table, from openTable(name) or createTable(name, ...): opened
        // again by that name when the connection changes.
        if (out instanceof Table && typeof args[0] === "string") return followingTable(out, args[0]);
        return out;
      };
    },
  });
}

function isThenable(value: unknown): value is Promise<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === "function";
}
