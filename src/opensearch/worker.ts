// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The worker thread behind `BlockingPlatform` (blocking.ts): it runs each
// call the main thread sends on its own event loop, posts the answer back
// and wakes the main thread, which waits for it. The wire (routes,
// credential, retries, budgets, error text) is the client's. Only the read
// calls in READ_CALLS are made; any other name is refused.
//
// The main thread cannot hear this thread's `error` or `exit` while it
// waits, so this thread says itself that it stopped: in the shared state
// word, and in the answer to every call it was still making.

import { workerData, type MessagePort } from "node:worker_threads";
import { PlatformDb, PlatformError, type PlatformTarget } from "../platform/client.js";
import {
  READ_CALLS,
  WORKER_READY,
  WORKER_STOPPED,
  type BlockingOptions,
  type Reply,
  type Request,
} from "./blocking.js";

const { target, options, port, state } = workerData as {
  target: PlatformTarget;
  options: BlockingOptions;
  port: MessagePort;
  /** One Int32 word: WORKER_STARTING, then WORKER_READY or WORKER_STOPPED. */
  state: Int32Array;
};

const reads: ReadonlySet<string> = new Set(READ_CALLS);

/** The calls being made, by id, so a thread that stops fails each of them. */
const inFlight = new Map<number, Int32Array>();

/** `reply` in the main thread's port, then the main thread woken to read it. */
function send(reply: Reply, signal: Int32Array): void {
  port.postMessage(reply);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
}

/** Says this thread stopped, and why: each call in flight fails with the
 * reason, and the state word tells the main thread not to send more. */
function stop(err: unknown): void {
  const message = `the request thread stopped (${err instanceof Error ? err.message : String(err)})`;
  for (const [id, signal] of inFlight) send({ id, ok: false, message }, signal);
  inFlight.clear();
  // The reason, for the call that finds the thread stopped.
  port.postMessage({ id: 0, ok: false, message } satisfies Reply);
  Atomics.store(state, 0, WORKER_STOPPED);
  Atomics.notify(state, 0);
}

process.on("uncaughtException", (err) => {
  stop(err);
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  stop(err);
  process.exit(1);
});

try {
  // Checks the target once: a target with no credential is refused here,
  // before the first call, rather than on each.
  new PlatformDb(target, options);
  port.on("message", (request: Request) => {
    inFlight.set(request.id, request.signal);
    void answer(request);
  });
  Atomics.store(state, 0, WORKER_READY);
  Atomics.notify(state, 0);
} catch (err) {
  stop(err);
}

async function answer({ id, signal, method, args, deadlineMs }: Request): Promise<void> {
  let reply: Reply;
  try {
    if (!reads.has(method)) throw new Error(`${method} is not a read this connection makes`);
    // A client per call, so the call's deadline bounds its retries and its
    // last attempt: no answer arrives after the main thread stopped waiting.
    const db = new PlatformDb(target, { ...options, deadlineMs });
    const fn = (db as unknown as Record<string, (...call: unknown[]) => Promise<unknown>>)[method];
    reply = { id, ok: true, value: await fn.apply(db, args) };
  } catch (err) {
    reply =
      err instanceof PlatformError
        ? {
            id,
            ok: false,
            platform: {
              op: err.op,
              status: err.status,
              detail: err.detail,
              pastDeadline: err.pastDeadline,
              ...(err.retryAfterSecs !== undefined ? { retryAfterSecs: err.retryAfterSecs } : {}),
            },
          }
        : { id, ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  if (!inFlight.delete(id)) return;
  try {
    send(reply, signal);
  } catch (err) {
    // An answer that cannot cross between threads is said as a failure.
    send(
      { id, ok: false, message: `the answer could not be passed back: ${(err as Error).message}` },
      signal,
    );
  }
}
