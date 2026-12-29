// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { jest } from "@jest/globals";
import fs from "node:fs";
import fsAsync from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../../utils/file.js";

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "is-file-test-"));
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

const expectOnlyFile = (filePath: string) => {
  expect(fs.readdirSync(path.dirname(filePath))).toEqual([path.basename(filePath)]);
};

const mockRenameFailure = (code: string, concurrentContent?: string) => {
  jest.spyOn(fsAsync, "rename").mockImplementationOnce(async (_, destination) => {
    if (concurrentContent != null) fs.writeFileSync(destination, concurrentContent);
    throw Object.assign(new Error("rename failed"), { code, syscall: "rename" });
  });
};

describe("writeFileAtomic", () => {
  test("creates missing parent directories", async () => {
    const filePath = path.join(directory, "nested", "file.txt");
    await writeFileAtomic(filePath, "content");
    expect(fs.readFileSync(filePath, "utf-8")).toBe("content");
    expectOnlyFile(filePath);
  });

  test("replaces an outdated file", async () => {
    const filePath = path.join(directory, "file.txt");
    fs.writeFileSync(filePath, "old");
    await writeFileAtomic(filePath, new Uint8Array(Buffer.from("new")));
    expect(fs.readFileSync(filePath, "utf-8")).toBe("new");
    expectOnlyFile(filePath);
  });

  test("leaves an up to date file untouched", async () => {
    const filePath = path.join(directory, "file.txt");
    fs.writeFileSync(filePath, "same");
    const inode = fs.statSync(filePath).ino;
    await writeFileAtomic(filePath, "same");
    expect(fs.statSync(filePath).ino).toBe(inode);
  });

  if (process.platform !== "win32") {
    test("keeps the permissions of the replaced file", async () => {
      const filePath = path.join(directory, "helper");
      fs.writeFileSync(filePath, "old");
      fs.chmodSync(filePath, 0o755);
      await writeFileAtomic(filePath, "new");
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o755);
    });
  }

  test("supports concurrent writers", async () => {
    const filePath = path.join(directory, "file.txt");
    fs.writeFileSync(filePath, "old");
    await Promise.all(Array.from({ length: 10 }, () => writeFileAtomic(filePath, "new")));
    expect(fs.readFileSync(filePath, "utf-8")).toBe("new");
    expectOnlyFile(filePath);
  });

  test("accepts EPERM on rename when another writer installed the same content", async () => {
    const filePath = path.join(directory, "version.txt");
    fs.writeFileSync(filePath, "old");
    mockRenameFailure("EPERM", "new");

    await writeFileAtomic(filePath, "new");

    expect(fs.readFileSync(filePath, "utf-8")).toBe("new");
    expectOnlyFile(filePath);
  });

  test("preserves the original file on EPERM when the bytes differ", async () => {
    const filePath = path.join(directory, "pty.node");
    // Both bytes decode to the same UTF-8 replacement character.
    const original = Buffer.from([0xff]);
    fs.writeFileSync(filePath, original);
    mockRenameFailure("EPERM");

    await expect(writeFileAtomic(filePath, new Uint8Array([0xfe]))).rejects.toMatchObject({ code: "EPERM" });
    expect(fs.readFileSync(filePath)).toEqual(original);
    expectOnlyFile(filePath);
  });

  test("propagates EPERM when the destination is missing", async () => {
    const filePath = path.join(directory, "version.txt");
    mockRenameFailure("EPERM");

    await expect(writeFileAtomic(filePath, "new")).rejects.toMatchObject({ code: "EPERM" });
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  test("propagates other rename errors even when the destination matches", async () => {
    const filePath = path.join(directory, "version.txt");
    mockRenameFailure("EIO", "new");

    await expect(writeFileAtomic(filePath, "new")).rejects.toMatchObject({ code: "EIO" });
    expectOnlyFile(filePath);
  });
});
