// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What the indexer asks of an embedder. The local index is keyword-only and
// the platform fills its own table's vectors, so a build runs without one.

export interface Embedder {
  /** Embed a batch of texts into vectors (one per text). */
  embed(texts: string[]): Promise<number[][]>;
  /** Embed a batch into one packed row-major Float32Array (n × dim). The
   * streaming index path prefers this: native f32 is half the bytes of boxed
   * doubles and writes straight to the vector spill. Optional so test fakes
   * keep working via `embed`. */
  embedToFloat32?(texts: string[]): Promise<{ vectors: Float32Array; dim: number }>;
  /** Vector dimension (learned from the first embedding when unknown). */
  dim(): Promise<number>;
  /** Release resources. Only the creator of an embedder calls this. Optional
   * and idempotent. */
  dispose?(): Promise<void>;
  provider: string;
  model: string;
  /** Quantization the model runs at ("fp32", "q8", …). */
  dtype?: string;
}

// ponytail: no local embedder for the platform table yet, so the `local`
// embed provider cannot be chosen; add one here when a build must ship its
// own vectors.
