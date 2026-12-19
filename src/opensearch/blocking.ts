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
//
// While it waits, the main thread hears none of the worker's events, so the
// worker reports its own state in a shared word: started, or stopped (and
// then why, and every call it was making fails). Each call carries a
// deadline the worker's client holds to, so the client gives up, and says
// so, before the main thread would stop waiting.

import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from "node:worker_threads";
import {
  DEFAULT_COLD_START_SECS,
  DEFAULT_TIMEOUT_MS,
  PlatformError,
  type PlatformOptions,
  type PlatformTarget,
} from "../platform/client.js";

/** The client calls the worker makes: the reads the OpenSearch catalog
 * serves (connection.ts). The worker refuses any other name. */
export const READ_CALLS = [
  "listTables",
  "schema",
  "querySql",
  "bm25Search",
  "vectorSearch",
  "hybridSearchVector",
  "tokenMatch",
  "exactMatch",
  "count",
] as const;

/** The worker's state word: starting, serving calls, or stopped. */
export const WORKER_STARTING = 0;
export const WORKER_READY = 1;
export const WORKER_STOPPED = 2;

/** How long a call waits for the worker to start before it fails: loading
 * the client takes a fraction of this, and a worker that failed to load
 * never says so while the main thread waits. */
const STARTUP_WAIT_MS = 10_000;

/** One call sent to the worker. */
export interface Request {
  id: number;
  /** Set to 1 by the worker once the answer is posted. */
  signal: Int32Array;
  method: string;
  args: unknown[];
  /** The instant (`Date.now()` milliseconds) the worker's client gives up
   * at, retries and the attempt in flight included. */
  deadlineMs: number;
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

/** How long past a call's deadline the main thread waits before it gives
 * up on the worker: the client gives up first, and says so. */
const WAIT_MARGIN_MS = 5_000;

/** Calls a PlatformDb's methods by name and waits for each answer. */
export type Invoke = (method: string, args: unknown[]) => unknown;

/** A PlatformDb on a worker thread, called synchronously. */
export class BlockingPlatform {
  private readonly worker: Worker;
  private readonly port: MessagePort;
  /** One Int32 word the worker sets: WORKER_STARTING, _READY or _STOPPED. */
  private readonly state = new Int32Array(new SharedArrayBuffer(4));
  /** A call's budget: the client's per-attempt timeout and its cold-start
   * budget, which together bound its retries. */
  private readonly budgetMs: number;
  private seq = 0;
  private exited: string | undefined;

  constructor(target: PlatformTarget, options: BlockingOptions) {
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.worker = new Worker(new URL("./worker.js", import.meta.url), {
      workerData: { target, options, port: port2, state: this.state },
      transferList: [port2],
    });
    // The worker serves the calls; it never keeps the process alive.
    this.worker.unref();
    this.worker.on("error", (err: Error) => (this.exited ??= `the request thread stopped (${err.message})`));
    this.worker.on(
      "exit",
      (code) =>
        (this.exited ??= this.reasonGiven() ?? `the request thread stopped (it exited with code ${code})`),
    );
    this.budgetMs =
      (options.timeoutMs ?? DEFAULT_TIMEOUT_MS) + (options.coldStartSecs ?? DEFAULT_COLD_START_SECS) * 1000;
  }

  /** Why the worker cannot take `method`, or undefined when it can: it
   * stopped (and said why, or its `exit` was heard since), or it did not
   * start in time. Waits for a worker still starting. */
  private unavailable(method: string): PlatformError | undefined {
    if (this.exited !== undefined) return new PlatformError(method, 0, this.exited);
    if (Atomics.load(this.state, 0) === WORKER_STARTING) {
      Atomics.wait(this.state, 0, WORKER_STARTING, STARTUP_WAIT_MS);
    }
    const now = Atomics.load(this.state, 0);
    if (now === WORKER_READY) return undefined;
    if (now === WORKER_STOPPED) {
      this.exited = this.reasonGiven() ?? "the request thread stopped";
      return new PlatformError(method, 0, this.exited);
    }
    return new PlatformError(method, 0, `the request thread did not start within ${STARTUP_WAIT_MS} ms`);
  }

  /** The reason a worker that stopped posted (worker.ts), read off the port
   * with whatever else is waiting there: answers no call waits for. */
  private reasonGiven(): string | undefined {
    let reason: string | undefined;
    for (;;) {
      const received = receiveMessageOnPort(this.port);
      if (received === undefined) return reason;
      const reply = received.message as Reply;
      if (reply.id === 0 && !reply.ok && "message" in reply) reason = reply.message;
    }
  }

  /** `method` of the PlatformDb called with `args`, its answer returned or
   * its failure thrown: a PlatformError as the client threw it. */
  readonly invoke: Invoke = (method, args) => {
    const unavailable = this.unavailable(method);
    if (unavailable) throw unavailable;
    const id = ++this.seq;
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const deadlineMs = Date.now() + this.budgetMs;
    this.port.postMessage({ id, signal, method, args, deadlineMs } satisfies Request);
    const waitMs = this.budgetMs + WAIT_MARGIN_MS;
    if (Atomics.wait(signal, 0, 0, waitMs) === "timed-out") {
      throw new PlatformError(method, 0, `no answer within ${waitMs} ms`);
    }
    // Answers to calls given up on before are read and dropped.
    for (;;) {
      const received = receiveMessageOnPort(this.port);
      if (received === undefined) throw new PlatformError(method, 0, "the request thread sent no answer");
      const reply = received.message as Reply;
      // The reason a worker that stopped gave, kept for the calls after.
      if (reply.id === 0 && !reply.ok && "message" in reply) this.exited ??= reply.message;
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
