// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The diff against the stored file state: a path is only "seen" once its
// content is known to be there.
import { describe, expect, it } from "vitest";
import { diffFiles, emptyFileState, hashContent, type FileState } from "../../src/code/filestate.js";

function entry(content: string, mtimeMs = 1): FileState["files"][string] {
  return { size: Buffer.byteLength(content), mtimeMs, hash: hashContent(Buffer.from(content)) };
}

describe("diffFiles", () => {
  it("reports a candidate that vanishes before it is read as deleted", () => {
    const prev: FileState = {
      version: 1,
      files: { "gone.ts": entry("old", 1), "keep.ts": entry("same", 1) },
    };
    const diff = diffFiles(
      [
        { path: "gone.ts", size: 4, mtimeMs: 2 },
        { path: "keep.ts", size: 4, mtimeMs: 1 },
      ],
      prev,
      () => undefined,
    );
    expect(diff.deleted).toEqual(["gone.ts"]);
    expect(diff.next.files).not.toHaveProperty("gone.ts");
    expect(diff.next.files["keep.ts"]).toEqual(prev.files["keep.ts"]);
    expect(diff.unchanged).toBe(1);
  });

  it("keeps a candidate it could read out of deleted", () => {
    const prev: FileState = { version: 1, files: { "a.ts": entry("old", 1) } };
    const diff = diffFiles([{ path: "a.ts", size: 3, mtimeMs: 2 }], prev, () => Buffer.from("new"));
    expect(diff.changed).toEqual(["a.ts"]);
    expect(diff.deleted).toEqual([]);
    expect(diff.next.files["a.ts"].hash).toBe(hashContent(Buffer.from("new")));
  });

  it("does not report an unchanged candidate as deleted", () => {
    const prev: FileState = { version: 1, files: { "a.ts": entry("same", 7) } };
    const diff = diffFiles([{ path: "a.ts", size: 4, mtimeMs: 7 }], prev, () => undefined);
    expect(diff.deleted).toEqual([]);
    expect(diff.unchanged).toBe(1);
    expect(diff.next.files["a.ts"]).toEqual(prev.files["a.ts"]);
  });

  it("leaves an empty state empty when nothing is indexable", () => {
    const diff = diffFiles([], emptyFileState(), () => undefined);
    expect(diff).toMatchObject({ added: [], changed: [], deleted: [], unchanged: 0 });
  });
});
