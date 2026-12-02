// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors

// `JSON.rawJSON` is in every Node this package runs on (engines: >=22.19),
// but not in the ES2022 library the compiler targets.
declare global {
  interface JSON {
    rawJSON(text: string): unknown;
  }
}

/** JSON.stringify that survives bigint values. The Infino Cloud client parses
 * every integer past 2^53 the service writes into a bigint (`keepBigIntegers`
 * in client.ts): a row's `_id`, a nanosecond timestamp in a log table, a
 * card's statistics over such a column. JSON.stringify refuses a bigint
 * outright, so a value read from the service could not be written back out,
 * to the service or to a tool's caller. Written as its exact digits, a JSON
 * number of any size, and never through Number(), which rounds it: a
 * timestamp or an id written rounded names a different value. */
export function jsonify(value: unknown, pretty = false): string {
  return JSON.stringify(
    value,
    (_k, v) => (typeof v === "bigint" ? JSON.rawJSON(v.toString()) : v),
    pretty ? 2 : undefined,
  );
}
