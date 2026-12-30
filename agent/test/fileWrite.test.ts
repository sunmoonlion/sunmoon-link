import fs from "node:fs";
import { createHmac } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileReader, checkedWrite, digest, WriteConflict } from "../src/fileWrite.js";
import { FileReceipts } from "../src/fileReceipts.js";
import { FileChanged } from "../src/fileRevision.js";

let config: string, target: string;
beforeEach(() => {
  config = fs.mkdtempSync(path.join(os.tmpdir(), "link-receipts-"));
  target = path.join(config, "private-document.txt");
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(config, { recursive: true, force: true }); });
const b = (text: string) => Buffer.from(text);
function read() {
  const fd = fs.openSync(target, "r");
  try { return new FileReader(fd, target).read(0, 1024).snapshot!; }
  finally { fs.closeSync(fd); }
}

describe("sandboxed file revision", () => {
  it("creates exclusively, verifies shorter and empty replacements, never recreates a deleted baseline", () => {
    const first = checkedWrite(target, b("first"));
    expect(first).toEqual(read());
    expect(() => checkedWrite(target, b("replace"))).toThrow(WriteConflict);
    const second = checkedWrite(target, b("x"), first);
    expect(read()).toEqual(second);
    expect(fs.readFileSync(target, "utf8")).toBe("x");
    const third = checkedWrite(target, b(""), second);
    expect(read()).toEqual(third);
    fs.unlinkSync(target);
    expect(() => checkedWrite(target, b("y"), third)).toThrow(WriteConflict);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("checks the digest even with matching metadata, and identity even with equal bytes", () => {
    const first = checkedWrite(target, b("abc"));
    fs.writeFileSync(target, "xyz");
    expect(() => checkedWrite(target, b("ABC"), first)).toThrow(WriteConflict);
    expect(() => checkedWrite(target, b("ABC"), { ...read(), digest: first.digest })).toThrow(WriteConflict);
    const previous = read();
    fs.renameSync(target, target + ".old");
    fs.writeFileSync(target, "xyz");
    expect(() => checkedWrite(target, b("ABC"), previous)).toThrow(WriteConflict);
    expect(fs.readFileSync(target, "utf8")).toBe("xyz");
  });

  it("will not use a snapshot from a different directory or write a newly hardlinked file", () => {
    const first = checkedWrite(target, b("a"));
    const other = path.join(config, "second");
    fs.mkdirSync(other);
    const second = path.join(other, path.basename(target));
    fs.writeFileSync(second, "a");
    expect(() => checkedWrite(second, b("b"), first)).toThrow(WriteConflict);
    fs.linkSync(target, target + ".alias");
    expect(() => checkedWrite(target, b("b"), first)).toThrow(WriteConflict);
    expect(fs.readFileSync(target, "utf8")).toBe("a");
  });

  it("requires contiguous bytes for a complete snapshot and stops on a cross-version block", () => {
    const first = checkedWrite(target, b("abcdef"));
    const fd = fs.openSync(target, "r");
    try {
      const reader = new FileReader(fd, target);
      expect(reader.read(3, 3).snapshot).toBeUndefined();
      expect(reader.read(0, 1).snapshot).toBeUndefined();
      expect(reader.read(2, 4).snapshot).toBeUndefined();
      expect(reader.read(0, 3).snapshot).toBeUndefined();
      expect(reader.read(3, 3).snapshot).toEqual(first);
      expect(reader.read(6, 1).content.length).toBe(0);
      reader.read(0, 1);
      fs.writeFileSync(target, "uvwxyz!");
      expect(() => reader.read(1, 5)).toThrow(FileChanged);
    } finally { fs.closeSync(fd); }
  });
});

describe("durable write outcomes", () => {
  const journal = (connection = "stream", owner = "person", device = "device") =>
    new FileReceipts({ config, owner, device, connection });
  it("persists no clear path or content and returns the original response after lost delivery", async () => {
    const content = b("private contents");
    const before = checkedWrite(target, b("earlier"));
    const execute = vi.fn(async () => ({ result: { snapshot: checkedWrite(target, content, before) } }));
    await journal().write(7, target, content, before, execute);
    const after = read();
    fs.writeFileSync(target, "external edit");
    expect(await journal().write(7, target, content, undefined, execute)).toEqual({ result: {} });
    expect((await journal().write(7, target, b("other"), before, execute)).error?.code).toBe(-32017);
    expect((await journal().write(7, target + ".other", content, before, execute)).error?.code).toBe(-32017);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(target, "utf8")).toBe("external edit");
    const dir = path.join(config, "file-receipts", fs.readdirSync(path.join(config, "file-receipts"))[0]);
    const rows = fs.readdirSync(dir).map(name => fs.readFileSync(path.join(dir, name), "utf8")).join("\n");
    for (const word of ["private", "external", "earlier", "person", "device", "stream", content.toString("base64")]) expect(rows).not.toContain(word);
    for (const snapshot of [before, after]) {
      expect(rows).toContain(snapshot.version);
      expect(rows).toContain(snapshot.digest);
    }
  });

  it("does not retry a write whose worker died or whose receipt was incomplete", async () => {
    const content = b("private");
    const execute = vi.fn(async () => { checkedWrite(target, content); throw new Error("dropped after flush"); });
    for (let i = 0; i < 2; i++) expect((await journal().write(1, target, content, undefined, execute)).error?.code).toBe(-32016);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(read().digest).toBe(digest(content));
    const incomplete = vi.fn(async () => ({ result: { snapshot: { ...read(), digest: digest("different") } } }));
    for (let i = 0; i < 2; i++) expect((await journal().write(2, target, content, undefined, incomplete)).error?.code).toBe(-32016);
    expect(incomplete).toHaveBeenCalledTimes(1);
  });

  it("reserves before hand-off, isolates owners, devices, streams and string ids", async () => {
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const execute = vi.fn(async () => { await wait; return { error: { code: -32015, message: "file_changed" } }; });
    const send = (j: FileReceipts, id: number | string = 1) => j.write(id, target, b("value"), undefined, execute);
    const first = send(journal());
    expect((await send(journal())).error?.code).toBe(-32016);
    expect((await send(journal("racer"))).error?.code).toBe(-32001);
    finish();
    expect((await first).error?.code).toBe(-32015);
    expect((await send(journal())).error?.code).toBe(-32015);
    expect(execute).toHaveBeenCalledTimes(1);
    await send(journal("other")); await send(journal("stream", "other")); await send(journal("stream", "person", "other")); await send(journal(), "1");
    expect(execute).toHaveBeenCalledTimes(5);
  });
});

describe("bridge receipt queries", () => {
  const id = "smw1-" + "a".repeat(64);
  const key = digest(id);
  const paired = (connection: string, scope?: string, device = "device", owner = "owner") =>
    new FileReceipts({ config, owner, device, connection, recoveryScope: () => scope });
  it("recovers a missing parent as a signed non-write, never a second directory request", async () => {
    const missing = { error: { code: -32004, message: "missing directory" } };
    const execute = vi.fn(async () => missing);
    expect(await paired("first", "original").write(id, target, b("v1"), undefined, execute)).toEqual(missing);
    const later = paired("later", "original");
    const mac = createHmac("sha256", id).update("file-receipt-v1:refused").digest("hex");
    expect(later.lookup(key)).toEqual({ state: "refused", mac });
    expect((await later.write(id, target, b("v1"), undefined, execute)).error?.code).toBe(-32001);
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("verifies pairing and policy across streams without reopening a file or transferring the signing id", async () => {
    const before = checkedWrite(target, b("v1"));
    const execute = vi.fn(async () => ({ result: { snapshot: checkedWrite(target, b("v2"), before) } }));
    await paired("first", "original").write(id, target, b("v2"), before, execute);
    fs.writeFileSync(target, "newer");
    const second = paired("later", "original");
    const mac = createHmac("sha256", id).update("file-receipt-v1:written").digest("hex");
    expect(second.lookup(key)).toEqual({ state: "written", mac });
    expect(second.lookup(id)).toBeNull();
    expect(second.lookup("../" + key)).toBeNull();
    expect(paired("later", undefined).lookup(key)).toBeNull();
    expect(paired("later", "original", "new-device").lookup(key)).toBeNull();
    expect(paired("later", "original", "device", "other").lookup(key)).toBeNull();
    expect(paired("later", "revoked").lookup(key)).toBeNull();
    expect((await paired("later", "revoked").write(id, target, b("v2"), before, execute)).error?.code).toBe(-32016);
    expect(await second.write(id, target, b("v2"), before, execute)).toEqual({ result: {} });
    expect((await second.write(id, target, b("other"), before, execute)).error?.code).toBe(-32017);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(target, "utf8")).toBe("newer");
    const dir = path.join(config, "file-receipts", fs.readdirSync(path.join(config, "file-receipts"))[0]);
    for (const name of fs.readdirSync(dir)) {
      const row = fs.readFileSync(path.join(dir, name), "utf8");
      expect(row).not.toContain(id);
      expect(row).not.toContain(target);
    }
  });
  it("never recovers a missing result, temporary permission, or ordinary request", async () => {
    const a = paired("first", "current");
    const other = paired("second", "current");
    await a.write(id, target, b("a"), undefined, async () => { throw Error("worker lost"); });
    expect(other.lookup(key)).toBeNull();
    const refusal = async () => ({ error: { code: -32001, message: "refused" } });
    const temp = "smw1-" + "b".repeat(64);
    await a.write(temp, target, b("b"), undefined, refusal, false);
    expect(other.lookup(digest(temp))).toBeNull();
    await a.write(16, target, b("c"), undefined, refusal);
    expect(other.lookup(digest("16"))).toBeNull();
  });
});
