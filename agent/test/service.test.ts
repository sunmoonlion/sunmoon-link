import { randomUUID } from "node:crypto";
import { ProjectOperations } from "../src/projectOperations.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceHandler, ServiceFrameError, SERVICE_MAX_FRAME, SERVICE_MAX_READ } from "../src/service.js";
import { LocalError, LocalFiles } from "../src/localFiles.js";

let base: string, root: string, handler: ServiceHandler;
const rpc = async (method: string, params?: object, h = handler, id = 1) => JSON.parse((await h.receive(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })))!);
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "sunmoon-service-"));
  root = path.join(base, "root"); fs.mkdirSync(root);
  handler = new ServiceHandler({ deviceId: "device-A", version: "0.4.0", roots: () => [root], configDir: path.join(base, "config"), codexHome: path.join(base, "home"), platform: "linux" });
});
afterEach(async () => { await handler.close(); fs.rmSync(base, { recursive: true, force: true }); });
describe("service-v1 read boundary", () => {
  it("does not open a local UI action from an unpaired, unsupported or notification stream", async () => {
    const params = JSON.parse(fs.readFileSync(new URL("../contracts/link-ui.sample.json",import.meta.url),"utf8"));
    for (const method of ["ui/begin","ui/decision","ui/receipt","ui/selectOriginal","ui/releaseOriginal"]) {
      expect((await rpc(method,params)).error.code).toBe(-32016);
      expect(await handler.receive(JSON.stringify({jsonrpc:"2.0",method,params}))).toBeNull();
      const result = await handler.receive(JSON.stringify({jsonrpc:"2.0",id:null,method,params}));
      expect(JSON.parse(result!).error.code).toBe(-32600);
    }
    expect((await rpc("ui/input",params)).error.code).toBe(-32601);
    expect(fs.existsSync(path.join(base,"config","ui-receipts"))).toBe(false);
  });

  it("requires a paired device, a fresh challenge and a response channel for UI inspection", async () => {
    const method = "ui/inventory";
    const params = { protocol: "link-ui/v1", device_id: randomUUID(), challenge: randomUUID() };
    await handler.close();
    handler = new ServiceHandler({ deviceId: params.device_id, version: "0.5.9", roots: () => [root], configDir: path.join(base, "config"), codexHome: base });
    expect((await rpc(method, { ...params, device_id: "device-B" })).error.code).toBe(-32016);
    expect((await rpc(method, { challenge: params.challenge })).error.code).toBe(-32016);
    for (const change of [{ challenge: "old" }, { tool: "run_script" }, { port: 9222 }, { pid: 1 }, { profile: "default" }]) {
      expect((await rpc(method, { ...params, ...change })).error.code).toBe(-32602);
    }
    expect(await handler.receive(JSON.stringify({ jsonrpc: "2.0", method, params }))).toBeNull();
    const invalid = await handler.receive(JSON.stringify({ jsonrpc: "2.0", id: null, method, params }));
    expect(JSON.parse(invalid!).error.code).toBe(-32600);
    if (process.platform === "win32") return;
    const reply = await rpc(method, params);
    expect(reply.result).toEqual({ ...params, status: "unsupported" });
    expect(JSON.stringify(reply)).not.toContain(root);
  });
  it("checks the actual target before returning roots or resolving a filename", async () => {
    expect((await rpc("service/hello", { device_id: "device-A" })).result.roots).toEqual([root]);
    expect((await rpc("service/hello", { device_id: "device-B" })).error.code).toBe(-32016);
    for (const method of ["fs/readFile", "fs/readDirectory", "fs/getMetadata"]) {
      expect((await rpc(method, { device_id: "device-B", path: root })).error.code).toBe(-32016);
    }
  });
  it("returns only the contracted hello and metadata fields", async () => {
    expect((await rpc("service/hello")).result).toEqual({ agent: "sunmoon-agent", version: "0.4.0", roots: [root], capabilities: ["service-v1", "service-digest-v1"] });
    fs.writeFileSync(path.join(root, "中文.txt"), "hello");
    expect((await rpc("fs/getMetadata", { path: path.join(root, "中文.txt") })).result).toEqual({ type: "file", size: 5, mtime: expect.any(Number) });
  });
  it("rejects outside, dot-dot escape, protected homes and reserved names without exposing paths", async () => {
    for (const target of [base, root + "-sibling", path.join(root, "..", "outside"), path.join(root, "auth.json"), path.join(root, ".sandbox-secrets", "x")]) {
      const reply = await rpc("fs/readFile", { path: target });
      expect(reply.error).toEqual({ code: -32010, message: "outside_whitelist" });
      expect(JSON.stringify(reply)).not.toContain(target);
    }
    const h = new ServiceHandler({ version: "0.4.0", roots: () => [base], configDir: path.join(base, "config"), codexHome: path.join(base, "home") });
    for (const target of [path.join(base, "config", "x"), path.join(base, "home", "x")]) expect((await rpc("fs/readFile", { path: target }, h)).error.code).toBe(-32010);
    await h.close();
  });
  it("blocks symlinks and hardlinks but lists links without traversing", async () => {
    const outside = path.join(base, "outside"); fs.writeFileSync(outside, "private");
    const link = path.join(root, "link"); fs.symlinkSync(outside, link);
    expect((await rpc("fs/readFile", { path: link })).error.code).toBe(-32010);
    expect((await rpc("fs/getMetadata", { path: link })).error.code).toBe(-32010);
    expect((await rpc("fs/readDirectory", { path: root })).result.entries[0]).toMatchObject({ name: "link", type: "link" });
    const hard = path.join(root, "hard"); fs.linkSync(outside, hard);
    expect((await rpc("fs/readFile", { path: hard })).error.code).toBe(-32010);
  });
  it("bounds and reconstructs a 5 MiB file in ten responses under the frame limit", async () => {
    const target = path.join(root, "large"); const original = Buffer.alloc(5 * 1024 * 1024, 173); fs.writeFileSync(target, original);
    let version: string | undefined;
    const chunks: Buffer[] = [];
    for (let i = 0; i < 10; i++) {
      const reply = await rpc("fs/readFile", { path: target, offset: i * SERVICE_MAX_READ, version });
      version ??= reply.result.version; expect(reply.result.version).toBe(version);
      expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(SERVICE_MAX_FRAME);
      expect(reply.result.eof).toBe(i === 9); expect(reply.result.size).toBe(original.length);
      chunks.push(Buffer.from(reply.result.content, "base64"));
    }
    expect(Buffer.concat(chunks).equals(original)).toBe(true);
    expect((await rpc("fs/readFile", { path: target, offset: original.length, version })).result).toMatchObject({ content: "", eof: true });
    for (const invalid of [{ length: SERVICE_MAX_READ + 1 }, { offset: -1 }, { length: 0 }, { length: 1.5 }]) expect((await rpc("fs/readFile", { path: target, ...invalid })).error.code).toBe(-32602);
  });
  it("rejects files above 64 MiB before reading and reports not-found", async () => {
    const target = path.join(root, "huge"); fs.closeSync(fs.openSync(target, "w")); fs.truncateSync(target, 64 * 1024 * 1024 + 1);
    expect((await rpc("fs/readFile", { path: target })).error).toEqual({ code: -32011, message: "too_large" });
    expect((await rpc("fs/readFile", { path: path.join(root, "absent") })).error).toEqual({ code: -32012, message: "not_found" });
  });
  it("truncates directories at 2000 entries", async () => {
    for (let i = 0; i < 2001; i++) fs.writeFileSync(path.join(root, String(i)), "");
    const result = (await rpc("fs/readDirectory", { path: root })).result;
    expect(result.entries).toHaveLength(2000); expect(result.truncated).toBe(true);
    expect(result.entries[0]).toEqual({ name: expect.any(String), type: "file", size: 0, mtime: expect.any(Number) });
  });
  it("validates JSON-RPC and never exposes process, writes or helper methods", async () => {
    for (const method of ["process/start", "fs/writeFile", "service/readFile", "environmentConfig/read", "fs/createDirectory", "fs/remove"]) expect((await rpc(method, { path: path.join(root, "runs", "x") })).error.code).toBe(-32601);
    expect((await rpc("fs/readFile", { path: "file:///tmp/x" })).error.code).toBe(-32010);
    expect((await rpc("fs/readFile", { path: root, sandbox: null })).error.code).toBe(-32602);
    expect(JSON.parse((await handler.receive("not json"))!).error.code).toBe(-32700);
    for (const text of ["null", "[]", '{"method":"service/hello"}']) expect(JSON.parse((await handler.receive(text))!).error.code).toBe(-32600);
    expect(await handler.receive('{"jsonrpc":"2.0","method":"service/hello"}')).toBeNull();
  });
  it("rejects request 51 in one instant, refills and rejects oversized/binary frames", async () => {
    let time = 0; const h = new ServiceHandler({ version: "test", roots: () => [], codexHome: base, configDir: base, now: () => time });
    for (let i = 0; i < 50; i++) expect((await rpc("service/hello", undefined, h)).result).toBeTruthy();
    expect((await rpc("service/hello", undefined, h)).error.code).toBe(-32013);
    time = 1000; expect((await rpc("service/hello", undefined, h)).result).toBeTruthy();
    await expect(h.receive("x".repeat(SERVICE_MAX_FRAME + 1))).rejects.toBeInstanceOf(ServiceFrameError);
    await expect(h.receive("{}", true)).rejects.toBeInstanceOf(ServiceFrameError); await h.close();
  });
  it("rejects a stale or missing version instead of joining two file revisions", async () => {
    const target = path.join(root, "v.md");
    fs.writeFileSync(target, "before");
    const head = (await rpc("fs/readFile", { path: target, length: 3 })).result;
    expect(head.version).toMatch(/^[0-9a-f]{64}$/);
    expect((await rpc("fs/readFile", { path: target, offset: 3 })).error.code).toBe(-32602);
    const tail = { path: target, offset: 3, version: head.version };
    expect((await rpc("fs/readFile", tail)).result.version).toBe(head.version);
    fs.writeFileSync(target, "second");
    expect((await rpc("fs/readFile", tail)).error.code).toBe(-32015);
  });
  it("rejects an equal-time, equal-size edit outside the requested page on both read paths", async () => {
    const target = path.join(root, "same-tick");
    const bytes = Buffer.alloc(2 * SERVICE_MAX_READ + 7, 65);
    fs.writeFileSync(target, bytes);
    const local = new LocalFiles({ roots: () => [root], configDir: path.join(base, "config"), codexHome: path.join(base, "home"), platform: "linux" });
    const head = (await rpc("fs/readFile", { path: target, length: 3 })).result;
    const offset = bytes.length - 4;
    expect((await local.read("file", target, offset, 4, head.version)).content).toEqual(bytes.subarray(offset));

    const original = fs.statSync(target, { bigint: true });
    bytes[SERVICE_MAX_READ + 1] = 66;
    fs.writeFileSync(target, bytes);
    // Simulate a filesystem whose timestamps have not advanced. Read real bytes.
    const freeze = (s: fs.Stats | fs.BigIntStats) => {
      if (s.ino === original.ino && s.dev === original.dev) {
        Object.assign(s, { mtimeNs: original.mtimeNs, ctimeNs: original.ctimeNs });
      }
      return s;
    };
    const { lstatSync, fstatSync } = fs;
    const named = vi.spyOn(fs, "lstatSync").mockImplementation((file, opts) => {
      const stats = lstatSync(file, opts);
      return stats && freeze(stats);
    });
    const opened = vi.spyOn(fs, "fstatSync").mockImplementation((fd, opts) => freeze(fstatSync(fd, opts)));
    try {
      const tail = await rpc("fs/readFile", { path: target, offset, version: head.version });
      expect(tail.error).toEqual({ code: -32015, message: "file_changed" });
      await expect(local.read("file", target, offset, 4, head.version)).rejects.toMatchObject({ status: 409, code: "file_changed" });
      const fresh = await local.read("file", target, 0, 3);
      expect(fresh.version).not.toBe(head.version);
      const page = (await rpc("fs/readFile", { path: target, offset: SERVICE_MAX_READ - 1, length: 4, version: fresh.version })).result;
      expect(Buffer.from(page.content, "base64").toString()).toBe("AABA");
    } finally {
      named.mockRestore();
      opened.mockRestore();
      await local.close();
    }
  });
  it("uses Windows helper only, checks case/aliases and caps four pending requests", async () => {
    let release!: (value: object) => void;
    const pending = new Promise<object>(resolve => { release = resolve; });
    const call = vi.fn(() => pending), close = vi.fn(async () => {});
    const h = new ServiceHandler({ version: "test", platform: "win32", roots: () => ["C:\\Allowed"], configDir: "C:\\Agent", codexHome: "C:\\Agent\\home", files: { call, close } });
    for (const target of ["C:\\ALLOWED~1\\x", "C:\\Allowed\\a:stream", "\\\\?\\C:\\Allowed\\x", "C:\\Allowed\\..\\outside"]) expect((await rpc("fs/readFile", { path: target }, h)).error.code).toBe(-32010);
    const reads = Array.from({ length: 4 }, (_, i) => rpc("fs/getMetadata", { path: "c:\\ALLOWED\\x" }, h, i));
    expect((await rpc("fs/getMetadata", { path: "C:\\Allowed\\x" }, h, 9)).error.code).toBe(-32013);
    expect(call).toHaveBeenCalledTimes(4); expect(call.mock.calls[0]).toEqual(["service/getMetadata", { path: expect.stringContaining("ALLOWED") }]);
    release({ result: { type: "file", size: 1, mtime: 0 } }); await Promise.all(reads);
    await h.close(); expect(close).toHaveBeenCalledOnce();
  });
  it("discards results after disconnect and keeps logs limited to method/code", async () => {
    const records: any[] = []; const h = new ServiceHandler({ version: "test", roots: () => [root], configDir: base, codexHome: base, onRequest: (...args) => records.push(args) });
    await rpc("fs/readFile", { path: path.join(root, "secret") }, h);
    expect(records).toEqual([["fs/readFile", -32010]]);
    await h.close(); expect(await h.receive('{"jsonrpc":"2.0","id":1,"method":"service/hello"}')).toBeNull();
  });
});

describe("no local knowledge base since 0.5.4 (data topology v4 ①)", () => {
  it("hello no longer reports a library, and a directory outside the roots stays unreadable", async () => {
    const outside = path.join(base, "library"); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "年报.txt"), "营业收入");
    const h = new ServiceHandler({ version: "0.5.4", roots: () => [root], configDir: path.join(base, "config"), codexHome: path.join(base, "home"), platform: "linux" });
    expect("libraryDir" in (await rpc("service/hello", undefined, h)).result).toBe(false);
    expect((await rpc("fs/readFile", { path: path.join(outside, "年报.txt") }, h)).error.code).toBe(-32010);
    await h.close();
  });
});

describe("fs/digest: the link hashes a picked file (SDD 0042)", () => {
  it("hashes a file under the roots whole, under the same boundary as reads", async () => {
    const folder = path.join(root, "资料"); fs.mkdirSync(folder);
    const body = Buffer.alloc(3 * 1024 * 1024 + 7, 7); fs.writeFileSync(path.join(folder, "年报.pdf"), body);
    const h = new ServiceHandler({ version: "0.5.4", roots: () => [root], configDir: path.join(base, "config"), codexHome: path.join(base, "home"), platform: "linux" });
    const got = (await rpc("fs/digest", { path: path.join(folder, "年报.pdf") }, h)).result;
    expect(got).toEqual({ size: body.length, mtime: expect.any(Number), sha256: createHash("sha256").update(body).digest("hex") });
    expect((await rpc("fs/digest", { path: path.join(base, "config", "x") }, h)).error.code).toBe(-32010);
    expect((await rpc("fs/digest", { path: path.join(folder, "absent") }, h)).error.code).toBe(-32012);
    expect((await rpc("fs/digest", { path: path.join(folder, "年报.pdf"), offset: 0 }, h)).error.code).toBe(-32602);
    await h.close();
  });
  it("on Windows hashes the helper's blocks and refuses a file that changes midway", async () => {
    const body = Buffer.alloc(SERVICE_MAX_READ * 2 + 3, 1);
    const block = (offset: number, size = body.length) => ({ result: { content: body.subarray(offset, offset + SERVICE_MAX_READ).toString("base64"), size, version: "c".repeat(64), mtime: 5, eof: offset + SERVICE_MAX_READ >= body.length } });
    const call = vi.fn(async (_m: string, params: any) => block(params.offset)), close = vi.fn(async () => {});
    const h = new ServiceHandler({ version: "test", platform: "win32", roots: () => ["C:\\Allowed"], configDir: "C:\\Agent", codexHome: "C:\\Agent\\home", files: { call, close } });
    const got = (await rpc("fs/digest", { path: "C:\\Allowed\\a.pdf" }, h)).result;
    expect(got).toEqual({ size: body.length, mtime: 5, sha256: createHash("sha256").update(body).digest("hex") });
    expect(call.mock.calls.map(c => [c[0], (c[1] as any).offset])).toEqual([["service/readFile", 0], ["service/readFile", SERVICE_MAX_READ], ["service/readFile", SERVICE_MAX_READ * 2]]);
    call.mockImplementation(async (_m: string, params: any) => block(params.offset, params.offset ? body.length + 1 : body.length));
    expect((await rpc("fs/digest", { path: "C:\\Allowed\\a.pdf" }, h, 2)).error.code).toBe(-32010);
    call.mockImplementation(async (_m: string, {offset}: any) => ({result: { ...block(offset).result, version: (offset ? "d" : "c").repeat(64) }}));
    expect((await rpc("fs/digest", { path: "C:\\Allowed\\a.pdf" }, h, 4)).error.code).toBe(-32015);
    call.mockImplementation(async () => ({ error: { code: -32004 } }) as any);
    expect((await rpc("fs/digest", { path: "C:\\Allowed\\a.pdf" }, h, 3)).error.code).toBe(-32012);
    await h.close();
  });
});

describe("service-runs-v1 on the test computer (ledger 129)", () => {
  let runsHandler: ServiceHandler;
  const runs = () => path.join(root, "runs");
  beforeEach(() => { runsHandler = new ServiceHandler({ version: "0.5.1", roots: () => [root], configDir: path.join(base, "config"), codexHome: path.join(base, "home"), platform: "linux", runsWritable: true }); });
  afterEach(async () => { await runsHandler.close(); });
  it("announces the capability only when switched on", async () => {
    expect((await rpc("service/hello", undefined, runsHandler)).result.capabilities).toEqual(["service-v1", "service-digest-v1", "service-runs-v1"]);
    expect((await rpc("service/hello")).result.capabilities).toEqual(["service-v1", "service-digest-v1"]);
  });
  it("creates runs/<name> (and runs/ itself), idempotently, and removes it recursively", async () => {
    const mine = path.join(runs(), "20261023-abc");
    expect((await rpc("fs/createDirectory", { path: mine, recursive: true }, runsHandler)).result).toEqual({});
    expect(fs.statSync(mine).isDirectory()).toBe(true);
    expect((await rpc("fs/createDirectory", { path: mine, recursive: true }, runsHandler)).result).toEqual({});
    fs.mkdirSync(path.join(mine, "deep", "er"), { recursive: true }); fs.writeFileSync(path.join(mine, "deep", "er", "f.txt"), "x");
    expect((await rpc("fs/remove", { path: mine }, runsHandler)).result).toEqual({});
    expect(fs.existsSync(mine)).toBe(false);
    expect((await rpc("fs/remove", { path: mine }, runsHandler)).result).toEqual({});
    fs.rmSync(runs(), { recursive: true });
    expect((await rpc("fs/remove", { path: mine }, runsHandler)).result).toEqual({});
  });
  it.skipIf(process.getuid?.() === 0)("removes read-only folders a test left, without touching what links point to", async () => {
    // Fable review P1-3: a 0555 folder inside runs/<name> made rm fail with EACCES and every later test stuck
    const mine = path.join(runs(), "20261024-ro"), outside = path.join(base, "outside-ro");
    fs.mkdirSync(path.join(mine, "cache", "mod"), { recursive: true }); fs.writeFileSync(path.join(mine, "cache", "mod", "a.js"), "x");
    fs.mkdirSync(outside, { recursive: true }); fs.symlinkSync(outside, path.join(mine, "cache", "link"));
    for (const dir of [path.join(mine, "cache", "mod"), path.join(mine, "cache"), outside]) fs.chmodSync(dir, 0o555);
    expect((await rpc("fs/remove", { path: mine }, runsHandler)).result).toEqual({});
    expect(fs.existsSync(mine)).toBe(false);
    expect(fs.statSync(outside).mode & 0o777).toBe(0o555); // the link was removed, its destination left alone
    fs.chmodSync(outside, 0o755);
  });
  it("refuses anything that is not exactly <root>/runs/<name>", async () => {
    fs.mkdirSync(runs());
    for (const target of [root, runs(), path.join(root, "other", "x"), path.join(runs(), "a", "b"), path.join(runs(), "bad name"), path.join(runs(), ".."), path.join(base, "runs", "x"), path.join(root + "-sibling", "runs", "x")]) {
      expect((await rpc("fs/remove", { path: target }, runsHandler)).error.code).toBe(-32010);
      expect((await rpc("fs/createDirectory", { path: target }, runsHandler)).error.code).toBe(-32010);
    }
    expect(fs.existsSync(root)).toBe(true);
    for (const params of [{ path: path.join(runs(), "x"), recursive: "yes" }, { path: path.join(runs(), "x"), mode: 7 }, { recursive: true }]) expect((await rpc("fs/createDirectory", params, runsHandler)).error.code).toBe(-32602);
  });
  it("never follows links: a linked runs/ is refused and a link inside runs/ is removed itself", async () => {
    const outside = path.join(base, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
    fs.symlinkSync(outside, runs());
    expect((await rpc("fs/createDirectory", { path: path.join(runs(), "x") }, runsHandler)).error.code).toBe(-32010);
    expect((await rpc("fs/remove", { path: path.join(runs(), "keep.txt") }, runsHandler)).error.code).toBe(-32010);
    fs.unlinkSync(runs()); fs.mkdirSync(runs());
    const link = path.join(runs(), "planted"); fs.symlinkSync(outside, link);
    expect((await rpc("fs/remove", { path: link }, runsHandler)).result).toEqual({});
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep");
  });
  it("stays off on Windows even when asked", async () => {
    const w = new ServiceHandler({ version: "0.5.1", roots: () => [root], configDir: path.join(base, "config"), codexHome: path.join(base, "home"), platform: "win32", runsWritable: true });
    expect((await rpc("service/hello", undefined, w)).result.capabilities).toEqual(["service-v1", "service-digest-v1"]);
    expect((await rpc("fs/createDirectory", { path: path.join(runs(), "x") }, w)).error.code).toBe(-32601);
    await w.close();
  });
});

describe("projects over the service stream (ledger 165)", () => {
  const receipt = { request_id:randomUUID(), device_id:"device-one", project_id:randomUUID() };
  const attach = (executor: any) => new ProjectOperations({...executor, close: async()=>{},target: (p:string)=>p},path.join(base,"config"),"owner",receipt.device_id);
  it("offers projects/folder and projects/clone only with a LocalProjects, passing its refusals by code", async () => {
    const calls: unknown[] = [];
    let seenSignal: AbortSignal | undefined;
    const projects = {
      folder: async (input: unknown) => { calls.push(["folder", input]); return { path: String(input), created: true }; },
      clone: async (body: { url?: unknown; path?: unknown; auth?: unknown }, signal?: AbortSignal) => {
        calls.push(["clone", body]); seenSignal = signal;
        if (!body.auth) throw new LocalError(401, "auth_required");
        return { path: String(body.path), branch: "main" };
      },
    };
    const h = new ServiceHandler({ version: "0.5.2", roots: () => [root], configDir: path.join(base, "config"), codexHome: path.join(base, "home"), platform: "linux", projects: attach(projects) });
    expect((await rpc("service/hello", undefined, h)).result.capabilities).toEqual(["service-v1", "service-digest-v1", "service-projects-v2"]);
    expect((await rpc("service/hello")).result.capabilities).toEqual(["service-v1", "service-digest-v1"]);
    expect((await rpc("projects/folder", { path: path.join(root, "p1") })).error.code).toBe(-32601);
    expect((await rpc("projects/folder", { ...receipt,path: path.join(root, "p1") }, h)).result).toEqual({ ...receipt,operation:"folder",path: path.join(root, "p1"), created: true });
    expect((await rpc("projects/receipt", { ...receipt,path:path.join(root,"p1"),operation:"folder" },h)).result.created).toBe(true);
    const target = path.join(root, "repo");
    expect((await rpc("projects/clone", { ...receipt, request_id:randomUUID(), url: "https://github.com/a/b", path: target }, h)).error).toEqual({ code: -32020, message: "auth_required" });
    expect((await rpc("projects/clone", { ...receipt, request_id:randomUUID(), url: "https://github.com/a/b", path: target, auth: { token: "t" } }, h)).result).toMatchObject({ ...receipt,request_id:expect.any(String),operation:"clone",path: target, branch: "main" });
    const before = calls.length;
    for (const remember of [true, false]) {
      const reply = await rpc("projects/clone", { ...receipt, request_id: randomUUID(), url: "https://github.com/a/b", path: target, auth: { token: "t", remember } }, h);
      expect(reply.error.code).toBe(-32602);
    }
    expect(calls).toHaveLength(before);
    expect(calls.at(-1)).toEqual(["clone", { url: "https://github.com/a/b", path: target, auth: { token: "t" } }]);
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    for (const params of [{ path: target, extra: 1 }, { url: "x", path: target, sandbox: null }]) {
      expect((await rpc(params.hasOwnProperty("url") ? "projects/clone" : "projects/folder", { ...receipt,...params }, h)).error.code).toBe(-32602);
    }
    expect(calls).toHaveLength(before);
    await h.close();
  });
  it("aborts a clone in flight when the stream closes", async () => {
    let aborted = false;
    const projects = {
      folder: async () => ({}),
      clone: (_body: object, signal?: AbortSignal) => new Promise<object>((_, reject) => { signal?.addEventListener("abort", () => { aborted = true; reject(new LocalError(499, "aborted")); }); }),
    };
    const h = new ServiceHandler({ version: "0.5.2", roots: () => [root], configDir: path.join(base, "config"), codexHome: path.join(base, "home"), platform: "linux", projects: attach(projects) });
    const pending = h.receive(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "projects/clone", params: { ...receipt,url: "https://h/a/b", path: path.join(root, "r") } }));
    await new Promise(resolve => setTimeout(resolve, 10));
    await h.close();
    expect(await pending).toBeNull();
    expect(aborted).toBe(true);
  });
});

it("scopes the fixed incubation folder to its round before a project exists", async () => {
  const target = path.join(root,"孵化");
  const input = {request_id:randomUUID(),incubation_id:"knowlab-inc-0001",path:target,device_id:"d02"};
  const folder = vi.fn(async () => ({path:target,created:true}));
  const projects = new ProjectOperations({
    target: () => target, folder, clone:vi.fn(), close: async () => {},
  },path.join(base,"config"), "actor", "d02");
  const service = new ServiceHandler({ version: "test",roots:()=>[root],configDir:path.join(base,"config"),codexHome:path.join(base,"home"),projects });
  const query = {...input,operation:"folder"};
  expect((await rpc("incubations/receipt",query,service)).error.message).toBe("project_receipt_missing");
  expect((await rpc("incubations/folder",input,service)).result).toEqual({...query,created:true});
  expect((await rpc("incubations/receipt",query,service)).result).toEqual({...query,created:true});
  expect((await rpc("incubations/folder",{...input,path:path.join(root,"other")},service)).error.code).toBe(-32602);
  expect((await rpc("projects/folder",input,service)).error.code).toBe(-32602);
  expect(folder).toHaveBeenCalledTimes(1);
  await service.close();
});
