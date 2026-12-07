// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The code index's tests (test/code) run on vitest, against the TypeScript
// source. Every other test is a `.mjs` file run by `node --test` against the
// built server.

import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["test/code/**/*.test.ts"] } });
