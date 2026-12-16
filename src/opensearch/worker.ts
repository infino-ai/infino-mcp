// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The worker thread behind `BlockingPlatform` (blocking.ts): it holds one
// PlatformDb, runs each call the main thread sends on its own event loop,
// posts the answer back and wakes the main thread, which waits for it. The
// wire (routes, credential, retries, budgets, error text) is the client's.

import { workerData, type MessagePort } from "node:worker_threads";
import { PlatformDb, PlatformError, type PlatformOptions, type PlatformTarget } from "../platform/client.js";
import type { Reply, Request } from "./blocking.js";

const { target, options, port } = workerData as {
  target: PlatformTarget;
  options: Pick<PlatformOptions, "timeoutMs" | "coldStartSecs">;
  port: MessagePort;
};

const db = new PlatformDb(target, options);

port.on("message", (request: Request) => {
  void answer(request);
});

async function answer({ id, signal, method, args }: Request): Promise<void> {
  let reply: Reply;
  try {
    const fn = (db as unknown as Record<string, (...call: unknown[]) => Promise<unknown>>)[method];
    if (typeof fn !== "function") throw new Error(`${method} is not a call of the client`);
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
  // The answer is in the main thread's port before it is woken to read it.
  port.postMessage(reply);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
}
