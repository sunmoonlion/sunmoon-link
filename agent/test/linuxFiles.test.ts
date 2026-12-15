import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LinuxFiles } from "../src/linuxFiles.js";

describe.skipIf(process.platform !== "linux")("Linux Link file RPC, private temporary fixture", () => {
  let base: string, root: string, target: string, files: LinuxFiles;
  const encode = (text: string) => Buffer.from(text).toString("base64");
  const uri = () => pathToFileURL(target).href;
  function stream(connection = "one", enabled = false) {
    return new LinuxFiles({ config: path.join(base, "config"), owner: "owner", device: "fixture", connection },
      { roots: () => [root], codexHome: path.join(base, "home"), enabled, bwrap: null });
  }
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "link-file-rpc-"));
    root = path.join(base, "root");
    fs.mkdirSync(root);
    target = path.join(root, "test.txt");
    files = stream();
  });
  afterEach(() => { fs.rmSync(base, { recursive: true }); });

  function write(id: number, text: string, client = files, extra = {}) {
    return client.write({ id, params: { path: uri(), dataBase64: encode(text), sandbox: null, ...extra } });
  }
  function read(id: number, client = files) {
    client.track({ id, method: "fs/readFile", params: { path: uri() } });
    client.observe(JSON.stringify({ id, result: { dataBase64: fs.readFileSync(target, "base64") } }));
  }
  it("reads the actual executor response, refuses unseen and stale writes, and never replays a completed request", async () => {
    fs.writeFileSync(target, "abc");
    expect(await write(1, "old")).toMatchObject({ error: { code: -32015 } });
    read(2);
    fs.writeFileSync(target, "xyz");
    expect(await write(3, "old")).toMatchObject({ error: { code: -32015 } });
    expect(fs.readFileSync(target, "utf8")).toBe("xyz");
    read(4);
    expect(await write(5, "checked")).toEqual({ result: {} });
    expect(fs.readFileSync(target, "utf8")).toBe("checked");
    fs.writeFileSync(target, "later");
    expect(await write(5, "checked", stream())).toEqual({ result: {} });
    expect(await write(5, "checked", stream("other"))).toMatchObject({ error: { code: -32015 } });
    expect(fs.readFileSync(target, "utf8")).toBe("later");
  });
  it("refuses unknown sandbox policies, changed directories, escaped paths, unavailable mandatory sandbox and forged bases", async () => {
    expect(await write(1, "x", files, { sandbox: {} })).toMatchObject({ error: { code: -32001 } });
    expect(await write(2, "x", files, { before: {} })).toMatchObject({ error: { code: -32001 } });
    expect(await write(3, "x", stream("protected", true))).toMatchObject({ error: { code: -32001 } });
    const alias = path.join(root, "alias");
    fs.symlinkSync(base, alias);
    expect(await write(4, "x", files, { path: pathToFileURL(path.join(alias, "outside")).href })).toMatchObject({ error: { code: -32001 } });
    expect(fs.existsSync(path.join(base, "outside"))).toBe(false);
    expect(await write(5, "x", files, { path: pathToFileURL(path.join(base, "outside")).href })).toMatchObject({ error: { code: -32001 } });
    expect(fs.existsSync(target)).toBe(false);
    expect(await write(6, "new")).toEqual({ result: {} });
    expect(fs.readFileSync(target, "utf8")).toBe("new");
  });
  it("does not treat a partial or mixed block read as a basis", async () => {
    fs.writeFileSync(target, "test");
    const request = (id: number, method: string, offset: number, result: object) => {
      files.track({ id, method, params: { path: uri(), handleId: "h", offset } });
      files.observe(JSON.stringify({ id, result }));
    };
    request(1, "fs/open", 0, { handleId: "h" });
    request(2, "fs/readBlock", 2, { chunk: encode("st"), eof: true });
    expect(await write(3, "fail")).toMatchObject({ error: { code: -32015 } });
    request(4, "fs/readBlock", 0, { chunk: encode("te"), eof: false });
    fs.writeFileSync(target, "peer");
    request(5, "fs/readBlock", 2, { chunk: encode("er"), eof: false });
    expect(await write(6, "fail")).toMatchObject({ error: { code: -32015 } });
    expect(fs.readFileSync(target, "utf8")).toBe("peer");
    request(7, "fs/open", 0, { handleId: "j" });
    request(8, "fs/close", 0, {});
    request(9, "fs/open", 0, { handleId: "h" });
    request(10, "fs/readBlock", 0, { chunk: encode("pe"), eof: false });
    request(11, "fs/readBlock", 2, { chunk: encode("er"), eof: false });
    expect(await write(12, "ok")).toEqual({ result: {} });
  });
});
