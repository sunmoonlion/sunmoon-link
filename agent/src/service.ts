// SDD 0022: a bounded JSON-RPC service. Never forwards to exec-server.
// Only the test computer (ledger 129) may create or remove runs/ folders.
// Inspection is read-only. Local actions have a dedicated, stream-bound confirmation path.
// New projects from a computer that is not this one (ledger 165): projects/folder and projects/clone go to the
// same LocalProjects as the loopback API, with the same rules (only under the workspace roots, never config).
// fs/digest hashes a whole file here, so learning a large file's sha256 does not mean carrying it through the relay.
// The local knowledge base directory is gone since 0.5.4 (data topology v4 ①, SDD 0043 §4.1).
import { LINK_UUID } from "./config.js";
import { inventory } from "./uiInventory.generated.js";
import { inspectDriver } from "./uiInventory.js";
import { UiStream, uiMethods } from "./uiService.js";
import type { Pair } from "./uiJournal.js";
import { FileChanged, fileRevision, readVersioned, validVersion } from "./fileRevision.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LocalError, LocalFiles } from "./localFiles.js";
import { UiOriginal } from "./uiOriginal.js";
import { canonicalPath, isUnderAny } from "./pathuri.js";

export const SERVICE_CAPABILITY = "service-v1";
export const SERVICE_RUNS_CAPABILITY = "service-runs-v1";
export const SERVICE_PROJECTS_CAPABILITY = "service-projects-v2";
export const SERVICE_DIGEST_CAPABILITY = "service-digest-v1";
/** projects/* refusals carry LocalProjects' code (auth_required, target_not_empty, …) as the message. */
export const SERVICE_PROJECT_REFUSED = -32020;
const PROJECTS = ["projects/folder", "projects/clone", "projects/receipt", "incubations/folder", "incubations/receipt"];
export const RUNS_DIR = "runs";
const RUN_NAME = /^[A-Za-z0-9._-]{1,128}$/;
const READS = ["fs/readDirectory", "fs/getMetadata", "fs/readFile", "fs/digest"];
const WRITES = ["fs/createDirectory", "fs/remove"];
export const SERVICE_MAX_FRAME = 1024 * 1024;
export const SERVICE_MAX_READ = 512 * 1024;
const MAX_FILE = 64 * 1024 * 1024;
const MAX_ENTRIES = 2000;
const errors: Record<number, string> = {
  [-32014]: "local_denied",
  [-32016]: "machine_not_connected", [-32015]: "file_changed", [-32010]: "outside_whitelist", [-32011]: "too_large", [-32012]: "not_found", [-32013]: "rate_limited",
  [-32700]: "Parse error", [-32600]: "Invalid Request", [-32601]: "Method not found", [-32602]: "Invalid params",
};
class ServiceError extends Error { constructor(readonly code: number) { super(errors[code]); } }
export class ServiceFrameError extends Error {}
export interface ServiceFiles { call(method: string, params: object): Promise<any>; close(): Promise<void> }
export type ServiceProjects = Pick<import("./projectOperations.js").ProjectOperations, "run">;
export interface ServiceOptions {
  deviceId?: string;
  uiPair?: Pair;
  version: string;
  roots: () => readonly string[];
  configDir: string;
  codexHome: string;
  platform?: NodeJS.Platform;
  files?: ServiceFiles;
  now?: () => number;
  onRequest?: (method: string, code?: number) => void;
  /** Test computer only (Linux): allow fs/createDirectory and fs/remove for <root>/runs/<name>. */
  runsWritable?: boolean;
  /** New projects (ledger 165): the LocalProjects the loopback API uses. Absent = methods not offered. */
  projects?: ServiceProjects;
}
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const metadata = (s: fs.Stats) => ({ type: s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : s.isFile() ? "file" : "other", size: s.size, mtime: Math.trunc(s.mtimeMs) });

export class ServiceHandler {
  private active = 0;
  private readonly ui?: UiStream;
  private readonly original?: UiOriginal;
  private tokens = 50;
  private last: number;
  private closed = false;
  private readonly platform: NodeJS.Platform;
  private readonly runsWritable: boolean;
  private readonly aborts = new Set<AbortController>();
  constructor(private readonly opts: ServiceOptions) {
    this.platform = opts.platform ?? process.platform;
    if (process.platform === "win32" && process.arch === "x64" && this.platform === "win32" &&
        opts.uiPair && opts.deviceId === opts.uiPair.device && opts.configDir === opts.uiPair.config) {
      this.ui = new UiStream(opts.uiPair,opts.version);
      if (opts.files) this.original = new UiOriginal(opts.uiPair, new LocalFiles(opts));
    }
    this.last = (opts.now ?? Date.now)();
    this.runsWritable = opts.runsWritable === true && this.platform !== "win32";
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.aborts) controller.abort(); // a clone in flight stops when the stream goes
    await Promise.all([this.ui?.close(),this.original?.close(),this.opts.files?.close()]);
  }
  async receive(text: string, binary = false): Promise<string | null> {
    if (this.closed) return null;
    if (binary || Buffer.byteLength(text) > SERVICE_MAX_FRAME) throw new ServiceFrameError("invalid service frame");
    let frame: any;
    try { frame = JSON.parse(text); } catch { return this.error(null, -32700); }
    const validId = !Object.hasOwn(frame ?? {}, "id") || frame.id === null
      || (typeof frame.id === "string" && frame.id.length <= 128) || (typeof frame.id === "number" && Number.isSafeInteger(frame.id));
    if (!object(frame) || frame.jsonrpc !== "2.0" || typeof frame.method !== "string" || !validId
      || Object.keys(frame).some(k => !["jsonrpc", "id", "method", "params"].includes(k))) return this.error(null, -32600);
    const notification = !Object.hasOwn(frame, "id");
    if ((frame.method === inventory.method || uiMethods.includes(frame.method)) && (notification || frame.id === null)) {
      return notification ? null : this.error(null, -32600);
    }
    const method = ["service/hello", inventory.method, ...uiMethods, ...READS, ...WRITES, ...PROJECTS].includes(frame.method) ? frame.method : "unknown";
    const now = (this.opts.now ?? Date.now)();
    this.tokens = Math.min(50, this.tokens + Math.max(0, now - this.last) * .05); this.last = now;
    if (this.tokens < 1 || this.active >= 4) {
      this.opts.onRequest?.(method, -32013);
      return notification ? null : this.error(frame.id, -32013);
    }
    this.tokens--; this.active++;
    try {
      const result = await this.dispatch(frame.method, frame.params);
      if (this.closed) return null;
      this.opts.onRequest?.(method);
      const response = JSON.stringify({ jsonrpc: "2.0", id: frame.id, result });
      if (Buffer.byteLength(response) > SERVICE_MAX_FRAME) throw new ServiceFrameError("service response limit");
      return notification ? null : response;
    } catch (error) {
      if (error instanceof ServiceFrameError) throw error;
      if (error instanceof LocalError && PROJECTS.includes(frame.method)) {
        this.opts.onRequest?.(method, SERVICE_PROJECT_REFUSED);
        return this.closed || notification ? null : JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: SERVICE_PROJECT_REFUSED, message: error.code } });
      }
      const code = error instanceof FileChanged ? error.rpcCode : error instanceof ServiceError ? error.code : ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") ? -32012 : -32010;
      this.opts.onRequest?.(method, code);
      return this.closed || notification ? null : this.error(frame.id, code);
    } finally { this.active--; }
  }
  private error(id: unknown, code: number): string { return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: errors[code] } }); }
  private async dispatch(method: string, params: unknown): Promise<object> {
    if ((method === "service/hello" || READS.includes(method)) && object(params) && Object.hasOwn(params, "device_id")) {
      if (!this.opts.deviceId || params.device_id !== this.opts.deviceId) throw new ServiceError(-32016);
      const { device_id: _, ...payload } = params;
      params = payload;
    }
    if (method === "service/hello") {
      if (params !== undefined && (!object(params) || Object.keys(params).length)) throw new ServiceError(-32602);
      return { agent: "sunmoon-agent", version: this.opts.version, roots: [...this.opts.roots()], capabilities: [SERVICE_CAPABILITY, SERVICE_DIGEST_CAPABILITY, ...(this.runsWritable ? [SERVICE_RUNS_CAPABILITY] : []), ...(this.opts.projects ? [SERVICE_PROJECTS_CAPABILITY] : [])] };
    }
    if (uiMethods.includes(method)) {
      if (!this.ui) throw new ServiceError(-32016);
      if (method === inventory.actions.select || method === inventory.actions.release) {
        if (!this.original) throw new ServiceError(-32016);
        try {
          return method === inventory.actions.select
            ? await this.original.select(params)
            : await this.original.release(params);
        } catch { throw new ServiceError(-32014); }
      }
      try { return this.ui.request(method,params); }
      catch { throw new ServiceError(-32602); }
    }
    if (method === inventory.method) {
      const device = this.opts.deviceId;
      if (!device || !LINK_UUID.test(device) || !object(params) || params.device_id !== device) {
        throw new ServiceError(-32016);
      }
      if (Object.keys(params).length !== 3 || params.protocol !== inventory.protocol ||
          typeof params.challenge !== "string" || !LINK_UUID.test(params.challenge)) {
        throw new ServiceError(-32602);
      }
      const controller = new AbortController();
      this.aborts.add(controller);
      try {
        const receipt = await inspectDriver(this.opts.configDir, this.opts.version, controller.signal);
        return { protocol: inventory.protocol, challenge: params.challenge, device_id: device, ...receipt };
      } finally { this.aborts.delete(controller); }
    }
    if (PROJECTS.includes(method)) {
      if (!this.opts.projects) throw new ServiceError(-32601);
      if (!object(params)) throw new ServiceError(-32602);
      if (method === "projects/clone" && object(params.auth) && Object.hasOwn(params.auth, "remember")) throw new ServiceError(-32602);
      const controller = new AbortController(); this.aborts.add(controller);
      const action = method.startsWith("incubations/") ? method : method.slice("projects/".length);
      try { return await this.opts.projects.run(action, params, controller.signal); }
      catch (e) {
        if (e instanceof LocalError && e.code === "invalid_params") throw new ServiceError(-32602);
        throw e;
      } finally { this.aborts.delete(controller); }
    }
    if (WRITES.includes(method)) {
      if (!this.runsWritable) throw new ServiceError(-32601);
      return this.writeRun(method, params);
    }
    if (!READS.includes(method)) throw new ServiceError(-32601);
    if (!object(params) || typeof params.path !== "string"
      || Object.keys(params).some(k => !(method === "fs/readFile" ? ["path", "offset", "length", "version"] : ["path"]).includes(k))) throw new ServiceError(-32602);
    const target = params.path;
    const normalized = canonicalPath(target, this.platform);
    if (!normalized || !isUnderAny(target, this.opts.roots(), this.platform)
      || isUnderAny(target, [this.opts.configDir, this.opts.codexHome], this.platform)
      || normalized.split(this.platform === "win32" ? "\\" : "/").some(bit => ["auth.json", ".sandbox-secrets"].includes(bit))) throw new ServiceError(-32010);
    const version = params.version;
    const offset = params.offset ?? 0, length = params.length ?? SERVICE_MAX_READ;
    if (method === "fs/readFile" && (offset > 0 || version !== undefined) && !validVersion(version)) throw new ServiceError(-32602);
    if (method === "fs/readFile" && (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > SERVICE_MAX_READ)) throw new ServiceError(-32602);
    if (this.platform === "win32") {
      if (!this.opts.files) throw new ServiceError(-32010);
      if (method === "fs/digest") return this.digestThroughHelper(pathToFileURL(target).href);
      // Only these locally selected read operations reach the existing sandboxed helper.
      const reply = await this.opts.files.call("service/" + method.slice(3), { path: pathToFileURL(target).href, ...(method === "fs/readFile" ? { offset, length, version } : {}) });
      if (reply.error) throw new ServiceError(reply.error.code === -32004 ? -32012 : [-32011, -32015, -32602].includes(reply.error.code) ? reply.error.code : -32010);
      if (method === "fs/readFile" && (!validVersion(reply.result?.version) || (version && version !== reply.result.version))) throw new FileChanged();
      return reply.result;
    }
    // Linux path is for tests. Check each ancestor, then the opened file identity.
    this.inspect(normalized);
    const stat = fs.lstatSync(normalized);
    if (method === "fs/getMetadata") return metadata(stat);
    if (method === "fs/readDirectory") {
      if (!stat.isDirectory()) throw new ServiceError(-32602);
      const entries: object[] = [];
      const dir = fs.opendirSync(normalized);
      let truncated = false, bytes = 512;
      try {
        let entry: fs.Dirent | null;
        while ((entry = dir.readSync())) {
          if (entries.length === MAX_ENTRIES) { truncated = true; break; }
          // lstat only: listing a link never resolves its destination.
          const s = fs.lstatSync(path.join(normalized, entry.name));
          const item = { name: entry.name, ...metadata(s) };
          bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
          if (bytes > SERVICE_MAX_FRAME - 2048) { truncated = true; break; }
          entries.push(item);
        }
      } finally { dir.closeSync(); }
      return { entries, truncated };
    }
    if (!stat.isFile()) throw new ServiceError(-32602);
    const fd = fs.openSync(normalized, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fs.fstatSync(fd);
      this.inspect(normalized);
      const named = fs.lstatSync(normalized);
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== named.dev || opened.ino !== named.ino) throw new ServiceError(-32010);
      if (opened.size > MAX_FILE) throw new ServiceError(-32011);
      if (method === "fs/digest") {
        const initial = fileRevision(fd, normalized);
        const hash = createHash("sha256"), chunk = Buffer.alloc(1024 * 1024);
        let at = 0, n: number;
        while (at < opened.size && (n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, opened.size - at), at)) > 0) { hash.update(chunk.subarray(0, n)); at += n; }
        if (at !== opened.size || fileRevision(fd, normalized) !== initial) throw new FileChanged();
        return { size: opened.size, mtime: Math.trunc(opened.mtimeMs), sha256: hash.digest("hex") };
      }
      const block = readVersioned(fd, normalized, offset, length, version);
      return { ...block, content: block.content.toString("base64") };
    } finally { fs.closeSync(fd); }
  }
  /** Windows: the sandboxed helper reads; hash its blocks here. Every block must belong to the same revision. */
  private async digestThroughHelper(uri: string): Promise<object> {
    const hash = createHash("sha256");
    let version: string | undefined;
    let offset = 0, size = -1, mtime = 0;
    for (;;) {
      const reply = await this.opts.files!.call("service/readFile", { path: uri, offset, length: SERVICE_MAX_READ, version });
      if (reply.error) throw new ServiceError(reply.error.code === -32004 ? -32012 : [-32011, -32015, -32602].includes(reply.error.code) ? reply.error.code : -32010);
      const { content, size: now, mtime: stamp, eof } = reply.result ?? {};
      if (typeof content !== "string" || !Number.isSafeInteger(now) || (size >= 0 && now !== size)) throw new ServiceError(-32010);
      if (now > MAX_FILE) throw new ServiceError(-32011);
      if (!validVersion(reply.result.version) || (version && version !== reply.result.version)) throw new FileChanged();
      version = reply.result.version;
      size = now; mtime = stamp;
      const bytes = Buffer.from(content, "base64");
      hash.update(bytes); offset += bytes.length;
      if (eof || offset >= size) break;
      if (!bytes.length) throw new ServiceError(-32010);
    }
    if (offset !== size) throw new ServiceError(-32010);
    return { size, mtime: Math.trunc(mtime), sha256: hash.digest("hex") };
  }
  /** Only <root>/runs/<name>: create (making runs/ if missing) or remove recursively. Removing what is gone succeeds. */
  private writeRun(method: string, params: unknown): object {
    if (!object(params) || typeof params.path !== "string"
      || Object.keys(params).some(k => !["path", "recursive", "force"].includes(k))
      || (params.recursive !== undefined && typeof params.recursive !== "boolean")
      || (params.force !== undefined && typeof params.force !== "boolean")) throw new ServiceError(-32602);
    const target = canonicalPath(params.path, this.platform);
    if (!target || isUnderAny(params.path, [this.opts.configDir, this.opts.codexHome], this.platform)) throw new ServiceError(-32010);
    const runs = path.dirname(target), name = path.basename(target), root = path.dirname(runs);
    const roots = this.opts.roots().map(r => canonicalPath(r, this.platform));
    if (path.basename(runs) !== RUNS_DIR || !roots.includes(root) || !RUN_NAME.test(name) || name === "." || name === "..") throw new ServiceError(-32010);
    this.inspect(root);
    if (method === "fs/remove") {
      if (!fs.existsSync(runs)) return {};
      this.inspect(runs);
      // rm never follows links: a link Codex left in runs/ is removed itself, not its destination.
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch (error) {
        if (!["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        // A test left read-only folders (module caches, chmod -R a-w): give our own folders back
        // u+rwx, without following links, then remove. Otherwise every later test is stuck.
        makeRemovable(target);
        fs.rmSync(target, { recursive: true, force: true });
      }
      return {};
    }
    if (!fs.existsSync(runs)) fs.mkdirSync(runs);
    this.inspect(runs);
    if (!fs.existsSync(target)) fs.mkdirSync(target);
    this.inspect(target);
    if (!fs.lstatSync(target).isDirectory()) throw new ServiceError(-32010);
    return {};
  }
  private inspect(target: string): void {
    let p = target;
    for (;;) {
      const s = fs.lstatSync(p);
      if (s.isSymbolicLink() || (!s.isDirectory() && (!s.isFile() || s.nlink !== 1)) || fs.realpathSync.native(p) !== p) throw new ServiceError(-32010);
      const parent = path.dirname(p); if (parent === p) break; p = parent;
    }
  }
}

/** Add u+rwx to a directory and every directory under it; links and files are left alone (lstat, never followed). */
export function makeRemovable(dir: string): void {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) return;
  fs.chmodSync(dir, (stat.mode & 0o7777) | 0o700);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) makeRemovable(path.join(dir, entry.name));
  }
}
