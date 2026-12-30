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
    return client.write({ id, params: { path: uri(), dataBase64: encode(text), sandbox: policy(), ...extra } });
  }
  function read(id: number, client = files) {
    client.track({ id, method: "fs/readFile", params: { path: uri() } });
    client.observe(JSON.stringify({ id, result: { dataBase64: fs.readFileSync(target, "base64") } }));
  }
  it("reports missing parents for new files, leaving directory creation to the executor", async () => {
    const parent = path.join(root, "作品", "初稿");
    target = path.join(parent, "结果.md");
    expect(await write(1, "abc")).toMatchObject({ error: { code: -32004 } });
    expect(fs.existsSync(path.dirname(parent))).toBe(false);
    fs.mkdirSync(parent, { recursive: true });
    expect(await write(1, "abc")).toMatchObject({ error: { code: -32001 } });
    expect(fs.existsSync(target)).toBe(false);
    expect(await write(2, "abc")).toEqual({ result: {} });
    fs.rmSync(parent, { recursive: true });
    expect(await write(2, "abc")).toEqual({ result: {} });
    expect(await write(3, "changed")).toMatchObject({ error: { code: -32015 } });
    expect(fs.existsSync(parent)).toBe(false);
  });
  it("does not signal directory creation through an alias, file or missing project", async () => {
    const peer = path.join(base, "peer");
    fs.mkdirSync(peer);
    fs.symlinkSync(peer, path.join(root, "alias"));
    fs.symlinkSync(path.join(peer, "absent"), path.join(root, "broken"));
    fs.writeFileSync(path.join(root, "regular"), "x");
    let id = 0;
    for (const part of ["alias", "broken", "regular", ".git", ".codex"]) {
      target = path.join(root, part, "absent", "note");
      expect(await write(++id, "no")).toMatchObject({ error: { code: -32001 } });
    }
    fs.renameSync(root, path.join(base, "old"));
    target = path.join(root, "nested", "note");
    expect(await write(++id, "no")).toMatchObject({ error: { code: -32001 } });
    expect(fs.readdirSync(peer)).toEqual([]);
  });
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
  // Captured from a network-none Linux 0.170.0 apply_patch request. Only
  // the synthetic project path changes before applying individual mutations.
  function policy() {
    const fixture = fs.readFileSync(path.join(__dirname, "linux-write-policy-0.170.0.json"), "utf8");
    return JSON.parse(fixture.replaceAll("file:///tmp/project", pathToFileURL(root).href));
  }
  it("refuses unscoped retries including fresh streams and fresh file reads", async () => {
    fs.writeFileSync(target, "outside edit");
    for (const sandbox of [null, undefined]) {
      const reconnected = stream("reconnected");
      read(10, reconnected);
      expect(await write(11, "no", reconnected, { sandbox, followSymlinks: false })).toMatchObject({ error: { code: -32001 } });
      expect(await write(12, "no", reconnected, { sandbox })).toMatchObject({ error: { code: -32001 } });
    }
    expect(fs.readFileSync(target, "utf8")).toBe("outside edit");
  });
  it("recognizes the repeated .codex restriction on KnowBench turn/start without dropping any other rule", async () => {
    const sandbox = policy();
    const rule = { access: "read", missing_path_behavior: "skip",
      path: { type: "path", path: pathToFileURL(path.join(root, ".codex")).href } };
    sandbox.permissions.file_system.entries.push(rule);
    expect(await write(1, "created", files, { sandbox })).toEqual({ result: {} });
    read(2);
    rule.path.path = uri();
    expect(await write(3, "blocked", files, { sandbox })).toMatchObject({ error: { code: -32001 } });
    expect(fs.readFileSync(target, "utf8")).toBe("created");
  });
  it("keeps read and conflict checks on a restricted project write", async () => {
    const sandbox = policy();
    fs.writeFileSync(target, "abc");
    expect(await write(1, "new", files, { sandbox })).toMatchObject({ error: { code: -32015 } });
    read(2);
    fs.writeFileSync(target, "xyz");
    expect(await write(3, "new", files, { sandbox })).toMatchObject({ error: { code: -32015 } });
    expect(fs.readFileSync(target, "utf8")).toBe("xyz");
    read(4);
    expect(await write(14, "new", files, { sandbox: null, followSymlinks: false })).toMatchObject({ error: { code: -32001 } });
    expect(fs.readFileSync(target, "utf8")).toBe("xyz");
    expect(await write(5, "new", files, { sandbox })).toEqual({ result: {} });
    expect(fs.readFileSync(target, "utf8")).toBe("new");
    expect(await write(6, "blocked", stream("mandatory", true), { sandbox })).toMatchObject({ error: { code: -32001 } });
  });
  it("requires the exact managed policy and refuses any protected path, alias or different project", async () => {
    let count = 0;
    const refuse = async (sandbox: any, file = target) => {
      const params = { path: pathToFileURL(file).href, sandbox };
      expect(await write(++count, "no", files, params)).toMatchObject({ error: { code: -32001 } });
      expect(fs.existsSync(file)).toBe(false);
    };
    for (const part of [".git", ".agents", ".codex", ".aws"]) {
      const folder = path.join(root, part);
      fs.mkdirSync(folder);
      await refuse(policy(), path.join(folder, "x"));
    }
    const alias = path.join(root, "alias");
    fs.symlinkSync(path.join(root, ".git"), alias);
    await refuse(policy(), path.join(alias, "gitconfig"));
    for (const mutate of [
      (p: any) => { p.permissions.type = "unmanaged"; },
      (p: any) => { p.permissions.network = "enabled"; },
      (p: any) => { p.permissions.file_system.entries[1].access = "read"; },
      (p: any) => { p.permissions.file_system.entries.pop(); },
      (p: any) => { p.permissions.file_system.entries.push({ access: "none", path: p.cwd }); },
      (p: any) => { p.workspaceRoots.push(p.cwd); },
      (p: any) => { p.policyContext.cwd += "/nested"; },
      (p: any) => { p.unknownConstraint = true; },
    ]) {
      const p = policy();
      mutate(p);
      await refuse(p);
    }
    const sibling = path.join(root, "sibling");
    fs.mkdirSync(sibling);
    await refuse(JSON.parse(JSON.stringify(policy()).replaceAll(pathToFileURL(root).href, pathToFileURL(sibling).href)));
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
