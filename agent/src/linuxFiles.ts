import { spawn } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FileReceipts, type FileWriteScope } from "./fileReceipts.js";
import { revisionOf } from "./fileRevision.js";
import type { FileSnapshot } from "./fileWrite.js";
import { wrapCommand } from "./outerSandbox.js";
import { isUnderAny, uriToPath } from "./pathuri.js";

type Id = number | string;
type Read = { target: string; version: string; size: number; next: number; hash: Hash };
type Options = { enabled: boolean; bwrap: string | null; codexHome: string; roots: () => readonly string[] };
const refused = { error: { code: -32001, message: "file_write_refused" } };

function revision(target: string) {
  const file = fs.lstatSync(target, { bigint: true });
  if (fs.realpathSync.native(target) !== target || !file.isFile() || file.nlink !== 1n) throw new Error("not a regular file");
  return { target, version: revisionOf(target, file), size: Number(file.size) };
}

// Observe successful reads on the existing executor channel. Do not broaden
// reads, substitute an extra read, or infer a base from metadata alone.
export class LinuxFiles {
  private readonly reads = new Map<Id, { read: Read; method: string; offset: number; handle: string }>();
  private readonly handles = new Map<string, Read>();
  private readonly bases = new Map<string, FileSnapshot>();
  private readonly receipts: FileReceipts;
  constructor(private scope: FileWriteScope, private opts: Options) {
    this.receipts = new FileReceipts(scope);
  }

  private target(uri: string) {
    const target = uriToPath(uri, "linux");
    if (!target || path.normalize(target) !== target || !isUnderAny(target, this.opts.roots(), "linux") ||
        isUnderAny(target, [this.scope.config, this.opts.codexHome], "linux") ||
        target.split("/").some(bit => bit === "auth.json" || bit === ".sandbox-secrets")) return;
    return target;
  }

  track({ id, method, params }: any) {
    this.reads.delete(id);
    if (!params || this.reads.size >= 256) return;
    const handle = params.handleId;
    if (method === "fs/close") this.handles.delete(handle);
    if (method === "fs/readBlock") {
      const read = this.handles.get(handle);
      if (read) this.reads.set(id, { read, method, handle, offset: params.offset });
    } else if (method === "fs/readFile" || method === "fs/open") {
      const target = this.target(params.path);
      if (!target) return;
      try {
        const read = { ...revision(target), next: 0, hash: createHash("sha256") };
        this.reads.set(id, { read, method, handle, offset: 0 });
      } catch { /* native executor owns read errors */ }
    }
  }

  observe(raw: string) {
    if (!this.reads.size) return;
    try {
      const { id, result, error } = JSON.parse(raw);
      const request = this.reads.get(id);
      if (!request) return;
      this.reads.delete(id);
      if (!result || error) return;
      const { read, method, handle, offset } = request;
      if (revision(read.target).version !== read.version) return;
      if (method === "fs/open") {
        if (typeof handle === "string" && result.handleId === handle && this.handles.size < 64) this.handles.set(handle, read);
        return;
      }
      const encoded = method === "fs/readFile" ? result.dataBase64 : result.chunk;
      if (offset === 0) { read.next = 0; read.hash = createHash("sha256"); }
      if (offset !== read.next || typeof encoded !== "string") { read.next = -1; return; }
      const bytes = Buffer.from(encoded, "base64");
      if (bytes.toString("base64") !== encoded) return;
      read.hash.update(bytes);
      read.next += bytes.length;
      if (read.next === read.size) this.bases.set(read.target, { version: read.version, digest: read.hash.copy().digest("hex") });
    } catch { /* no evidence for writing */ }
  }

  async write({ id, params }: any) {
    const target = this.target(params?.path);
    if (!target || !(Number.isSafeInteger(id) || typeof id === "string") || typeof params.dataBase64 !== "string" ||
        Object.keys(params).some(k => !["path", "dataBase64", "sandbox", "followSymlinks"].includes(k)) ||
        params.sandbox != null || (params.followSymlinks != null && params.followSymlinks !== false) || (this.opts.enabled && !this.opts.bwrap)) return refused;
    const content = Buffer.from(params.dataBase64, "base64");
    if (content.toString("base64") !== params.dataBase64) return refused;
    try {
      const parent = path.dirname(target);
      if (fs.realpathSync.native(parent) !== parent) return refused;
    } catch { return refused; }
    const before = this.bases.get(target);
    const reply = await this.receipts.write(id, target, content, before, () =>
      this.execute({ target, dataBase64: params.dataBase64, before }));
    if (reply.error) return { error: reply.error };
    if (reply.result?.snapshot) this.bases.set(target, reply.result.snapshot);
    return { result: {} };
  }

  private execute(input: object) {
    const worker = fileURLToPath(new URL("../dist/linuxWriteWorker.js", import.meta.url));
    const { argv } = wrapCommand([process.execPath, worker], { ...this.opts, roots: this.opts.roots() });
    return new Promise<{ result?: any; error?: { code: number; message: string } }>((resolve, reject) => {
      const child = spawn(argv[0], argv.slice(1), { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 30000 });
      let response = "";
      child.stdout.on("data", chunk => { response += chunk; });
      child.on("error", reject);
      child.stdin.on("error", reject);
      child.on("close", code => {
        try {
          if (code !== 0) throw new Error("write helper unavailable");
          resolve(JSON.parse(response));
        } catch (error) { reject(error); }
      });
      child.stdin.end(JSON.stringify(input));
    });
  }
}
