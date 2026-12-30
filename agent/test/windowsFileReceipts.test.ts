import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WindowsBridge } from "../src/windowsBridge.js";
import { WindowsFiles } from "../src/windowsRuntime.js";
import { digest } from "../src/fileWrite.js";

describe("stream-local Windows write basis", () => {
  it("only uses private worker snapshots, strips them from replies and consults policy on a repeated id", async () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), "link-scope-"));
    const options = { roots: ["C:\\Allowed"], home: "C:\\Agent\\home", mode: "unelevated" as const,
      helper: { node: "node.exe", script: "helper.mjs" }, ceiling: { sandbox: "workspace-write" as const, network: false },
      url: () => "ws://127.0.0.1:1", fileScope: { config, owner: "test", device: "local", connection: "one" } };
    const first = new WindowsBridge(options);
    const denied = new WindowsBridge({ ...options, ceiling: { sandbox: "read-only", network: false } });
    const stream = new WindowsBridge({ ...options, fileScope: { ...options.fileScope, connection: "two" } });
    const call = async (bridge: WindowsBridge, id: number, method: string, params: any) =>
      JSON.parse((await bridge.receive(JSON.stringify({ id, method, params }), false)).response!);
    const snapshot = { version: digest("v1"), digest: digest("abc") };
    const after = { version: digest("v2"), digest: digest("xyz") };
    const worker = vi.spyOn(WindowsFiles.prototype, "call");
    try {
      const file = { path: "file:///C:/Allowed/p.txt" };
      const write = { ...file, dataBase64: "eHl6" };
      worker.mockResolvedValueOnce({ result: { dataBase64: "YWJj", snapshot } });
      expect(await call(first, 1, "fs/readFile", file)).toEqual({ id: 1, result: { dataBase64: "YWJj" } });
      expect((await call(first, 2, "fs/writeFile", { ...write, before: after })).error.code).toBe(-32001);
      worker.mockResolvedValueOnce({ result: { snapshot: after } });
      expect(await call(first, 2, "fs/writeFile", write)).toEqual({ id: 2, result: {} });
      expect(worker).toHaveBeenLastCalledWith("fs/writeFile", { ...write, before: snapshot });
      expect((await call(denied, 2, "fs/writeFile", write)).error.code).toBe(-32001);
      expect(await call(first, 2, "fs/writeFile", write)).toEqual({ id: 2, result: {} });
      expect(worker).toHaveBeenCalledTimes(2);
      worker.mockResolvedValue({ error: { code: -32015, message: "file_changed" } });
      await call(first, 3, "fs/writeFile", write);
      expect(worker).toHaveBeenLastCalledWith("fs/writeFile", { ...write, before: after });
      await call(stream, 2, "fs/writeFile", write);
      expect(worker).toHaveBeenLastCalledWith("fs/writeFile", { ...write, before: undefined });
      worker.mockResolvedValueOnce({ result: { handleId: "1" } }).mockResolvedValueOnce({ result: { chunk: "YWJj", eof: false, snapshot } });
      await call(stream, 3, "fs/open", { ...file, handleId: "1" });
      expect((await call(stream, 4, "fs/readBlock", { handleId: "1", offset: 0, len: 3 })).result).toEqual({ chunk: "YWJj", eof: false });
      await call(stream, 5, "fs/writeFile", write);
      expect(worker).toHaveBeenLastCalledWith("fs/writeFile", { ...write, before: snapshot });
      const missing = { error: { code: -32004, message: "missing directory" } };
      worker.mockResolvedValueOnce(missing).mockResolvedValueOnce(missing);
      const nested = { ...write, path: "file:///C:/Allowed/new/p.txt" };
      expect(await call(first, 6, "fs/writeFile", nested)).toEqual({ id: 6, ...missing });
      expect((await call(first, 7, "fs/writeFile", write)).error.code).toBe(-32015);
    } finally {
      worker.mockRestore();
      await Promise.all([first.close(), denied.close(), stream.close()]);
      fs.rmSync(config, { recursive: true });
    }
  });
});
