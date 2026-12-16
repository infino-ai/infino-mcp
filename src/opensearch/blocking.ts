// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// A PlatformDb whose calls return their answer, rather than a promise of it.
//
// The tools call the catalog synchronously: the binding answers a local
// read in-process, and blocks on each request of a hosted connection. A
// catalog served over REST (an OpenSearch cluster, connection.ts) has to
// answer the same way, so its calls go to a PlatformDb on a worker thread
// (worker.ts) and the main thread waits, with Atomics.wait, until the worker
// posts the answer. The main thread is held for one request, as the binding
// holds it for a hosted one.

import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from "node:worker_threads";
import {
  DEFAULT_COLD_START_SECS,
  DEFAULT_TIMEOUT_MS,
  PlatformError,
  type PlatformOptions,
  type PlatformTarget,
} from "../platform/client.js";

/** One call sent to the worker. */
export interface Request {
  id: number;
  /** Set to 1 by the worker once the answer is posted. */
  signal: Int32Array;
  method: string;
  args: unknown[];
}

/** What the worker posts back: the value, a PlatformError's parts, or another error's message. */
export type Reply =
  | { id: number; ok: true; value: unknown }
  | {
      id: number;
      ok: false;
      platform: {
        op: string;
        status: number;
        detail: string;
        pastDeadline: boolean;
        retryAfterSecs?: number;
      };
    }
  | { id: number; ok: false; message: string };

/** The client's budgets, as the worker's PlatformDb takes them. */
export type BlockingOptions = Pick<PlatformOptions, "timeoutMs" | "coldStartSecs">;

/** How long past the client's own budgets the main thread waits before it
 * gives up on the worker: the client times out first, and says so. */
const WAIT_MARGIN_MS = 5_000;

/** Calls a PlatformDb's methods by name and waits for each answer. */
export type Invoke = (method: string, args: unknown[]) => unknown;

/** A PlatformDb on a worker thread, called synchronously. */
export class BlockingPlatform {
  private readonly worker: Worker;
  private readonly port: MessagePort;
  private readonly waitMs: number;
  private seq = 0;
  private exited: string | undefined;

  constructor(target: PlatformTarget, options: BlockingOptions) {
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.worker = new Worker(new URL("./worker.js", import.meta.url), {
      workerData: { target, options, port: port2 },
      transferList: [port2],
    });
    // The worker serves the calls; it never keeps the process alive.
    this.worker.unref();
    this.worker.on("error", (err: Error) => (this.exited = err.message));
    this.worker.on("exit", (code) => (this.exited ??= `it exited with code ${code}`));
    this.waitMs =
      (options.timeoutMs ?? DEFAULT_TIMEOUT_MS) +
      (options.coldStartSecs ?? DEFAULT_COLD_START_SECS) * 1000 +
      WAIT_MARGIN_MS;
  }

  /** `method` of the PlatformDb called with `args`, its answer returned or
   * its failure thrown: a PlatformError as the client threw it. */
  readonly invoke: Invoke = (method, args) => {
    if (this.exited !== undefined) {
      throw new PlatformError(method, 0, `the request thread stopped (${this.exited})`);
    }
    const id = ++this.seq;
    const signal = new Int32Array(new SharedArrayBuffer(4));
    this.port.postMessage({ id, signal, method, args } satisfies Request);
    if (Atomics.wait(signal, 0, 0, this.waitMs) === "timed-out") {
      throw new PlatformError(method, 0, `no answer within ${this.waitMs} ms`);
    }
    // Answers to calls given up on before are read and dropped.
    for (;;) {
      const received = receiveMessageOnPort(this.port);
      if (received === undefined) throw new PlatformError(method, 0, "the request thread sent no answer");
      const reply = received.message as Reply;
      if (reply.id !== id) continue;
      if (reply.ok) return reply.value;
      if ("platform" in reply) {
        const { op, status, detail, pastDeadline, retryAfterSecs } = reply.platform;
        throw new PlatformError(op, status, detail, {
          pastDeadline,
          ...(retryAfterSecs !== undefined ? { retryAfterSecs } : {}),
        });
      }
      throw new Error(reply.message);
    }
  };
}
