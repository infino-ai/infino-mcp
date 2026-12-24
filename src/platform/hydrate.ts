// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// A hydrate (bulk load) request as a caller names it, turned into the
// service's own request shape. The two sources the service reads itself are
// taken: a bucket it is granted read on, and a prefix already under the
// database's own storage.

import type { RowRecord } from "./client.js";

/** Where a load reads from. */
export type HydrateSource =
  { kind: "bucket"; bucket: string; prefix: string } | { kind: "prefix"; prefix: string };

/** The source kinds, as the service spells them. */
export const HYDRATE_SOURCE_KINDS = ["bucket", "prefix"] as const;

/** How the files of a source are read. */
export const HYDRATE_FORMATS = ["auto", "parquet", "csv", "ndjson", "iceberg", "documents"] as const;

/** A load as a caller names it: the table (absent, one table per folder of
 * the source), the source, and the load's options. `options` carries any
 * other field of the service's request as it is spelled there; the service
 * refuses a field it does not know, by name. */
export interface HydrateRequest {
  table?: string;
  source: HydrateSource;
  format?: (typeof HYDRATE_FORMATS)[number];
  fts?: string[];
  embed?: { column: string; source: string[] };
  no_embed?: boolean;
  chunk?: RowRecord;
  if_exists?: "refuse" | "append";
  json_mode?: "promote" | "paths";
  dry_run?: boolean;
  notify_email?: string;
  options?: RowRecord;
}

/** The format a load is given when the caller names none: each file is read
 * by its extension. The service's own default is parquet, which refuses a
 * folder of CSV or JSON. */
const DEFAULT_FORMAT = "auto";

/** The states a load is still under way in, as its job record names them. */
const LIVE_JOB_STATES: ReadonlySet<string> = new Set(["pending", "running", "cancelling"]);

/** The source of a load from the flat fields a caller fills: the kind, and
 * the fields that kind reads. Throws, in words for the caller, when the
 * kind's own field is missing. */
export function hydrateSource(given: {
  kind: (typeof HYDRATE_SOURCE_KINDS)[number];
  bucket?: string;
  prefix?: string;
}): HydrateSource {
  if (given.kind === "bucket") {
    if (!given.bucket) throw new Error("a bucket source names the bucket");
    return { kind: "bucket", bucket: given.bucket, prefix: given.prefix ?? "" };
  }
  if (!given.prefix) throw new Error("a prefix source names the prefix under the database's root");
  return { kind: "prefix", prefix: given.prefix };
}

/** The body of `POST /v1/hydrate/{db}` for `req`. */
export function hydrateBody(req: HydrateRequest): RowRecord {
  return {
    ...(req.options ?? {}),
    ...(req.table !== undefined ? { table: req.table } : {}),
    source: { ...req.source },
    format: req.format ?? DEFAULT_FORMAT,
    ...(req.fts !== undefined ? { fts: req.fts.map((column) => ({ column })) } : {}),
    ...(req.embed !== undefined ? { embed: req.embed } : {}),
    ...(req.no_embed !== undefined ? { no_embed: req.no_embed } : {}),
    ...(req.chunk !== undefined ? { chunk: req.chunk } : {}),
    ...(req.if_exists !== undefined ? { if_exists: req.if_exists } : {}),
    ...(req.json_mode !== undefined ? { json_mode: req.json_mode } : {}),
    ...(req.dry_run ? { dry_run: true } : {}),
    ...(req.notify_email !== undefined ? { notify: { email: req.notify_email } } : {}),
  };
}

/** Whether a job record says its load has ended (stopped, succeeded, failed,
 * or a state not known here): it may then have added, rewritten or dropped
 * its table. */
export function hydrateEnded(record: RowRecord | null | undefined): boolean {
  const state = record?.state;
  return typeof state !== "string" || !LIVE_JOB_STATES.has(state);
}
