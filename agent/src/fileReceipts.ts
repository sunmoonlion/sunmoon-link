import fs from "node:fs";
import { createHmac } from "node:crypto";
import path from "node:path";
import { digest, isSnapshot, type FileSnapshot } from "./fileWrite.js";

export type FileWriteScope = { config: string; owner: string; device: string; connection: string; recoveryScope?: () => string | undefined };
export type WorkerReply = { result?: { snapshot?: FileSnapshot }; error?: { code: number; message: string } };
const error = (code: number, message: string) => ({ error: { code, message } });
// A second Link stream may have observed the same version. Exclude other
// in-process writers during verification, modification and read-back.
const writing = new Set<string>();
const pending = () => error(-32016, "file_write_pending");

function persist(file: string, record: object) {
  fs.writeFileSync(file, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
}

function load(file: string) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// Only the loopback bridge knows the original random write id. A recovery
// stream receives its digest, never the signing key, path or file content.
const bridgeId = (value: unknown): value is string =>
  typeof value === "string" && /^smw1-[a-f0-9]{64}$/.test(value);
const hex = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
type Outcome = "written" | "refused" | "conflict";
const signature = (id: string, state: Outcome) =>
  createHmac("sha256", id).update("file-receipt-v1:" + state).digest("hex");

// Numeric and other ordinary executor ids are unique only within a stream.
// No executor id, bridge id or file path serves as a workbench turn id.
export class FileReceipts {
  private readonly dir: string;
  constructor(private scope: FileWriteScope) {
    const { config, owner, device } = scope;
    this.dir = path.join(config, "file-receipts", digest(JSON.stringify([owner, device])));
  }

  lookup(key: unknown) {
    if (!hex(key) || !this.scope.owner || !this.scope.device || !this.scope.connection) return null;
    try {
      const access = this.scope.recoveryScope?.();
      if (!access) return null;
      const file = path.join(this.dir, "bridge-" + key);
      const request = load(file);
      if (request.access !== access || !hex(request.target) || !hex(request.content)) return null;
      const { state, after, mac } = load(file + ".result");
      if (!hex(mac) || !["written", "refused", "conflict"].includes(state)) return null;
      if (state === "written" && (!isSnapshot(after) || after.digest !== request.content)) return null;
      return { state, mac };
    } catch {
      return null;
    }
  }

  async write(id: string | number, target: string, content: Buffer, before: FileSnapshot | undefined,
              execute: () => Promise<WorkerReply>, recoverable = true): Promise<WorkerReply> {
    if (!this.scope.owner || !this.scope.device || !this.scope.connection) return pending();
    const proof = bridgeId(id) ? id : undefined;
    const key = proof ? "bridge-" + digest(proof) : digest(JSON.stringify([this.scope.connection, id]));
    const file = path.join(this.dir, key);
    try {
      const access = proof && recoverable ? this.scope.recoveryScope?.() : undefined;
      const request = { target: digest(target), content: digest(content), access };
      const finish = (state: Outcome, after?: FileSnapshot) => {
        const mac = proof && access ? signature(proof, state) : undefined;
        persist(file + ".result", { state, after, mac });
      };
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try { persist(file, { ...request, before: before ?? null }); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const saved = load(file);
        if (proof && (!access || saved.access !== access)) return pending();
        if (saved.target !== request.target || saved.content !== request.content) return error(-32017, "file_request_conflict");
        const receipt = load(file + ".result");
        if (proof && (!this.lookup(digest(proof)) || receipt.mac !== signature(proof, receipt.state))) return pending();
        if (receipt.state === "written" && isSnapshot(receipt.after) && receipt.after.digest === request.content) {
          // A historical reply must not install an old version as a new basis.
          return { result: {} };
        }
        if (receipt.state === "conflict") return error(-32015, "file_changed");
        if (receipt.state === "refused") return error(-32001, "file_write_refused");
        return pending();
      }

      if (writing.has(request.target) || writing.size >= 8) {
        finish("refused");
        return error(-32001, "file_write_refused");
      }
      writing.add(request.target);
      let reply;
      try { reply = await execute(); }
      finally { writing.delete(request.target); }
      // Only the initial live request can ask Codex to create parents.
      // A lost reply stays a non-write. Never recreate a file read earlier.
      if (reply.error?.code === -32004) {
        finish(before ? "conflict" : "refused");
        return before ? error(-32015, "file_changed") : reply;
      }
      if (reply.error?.code === -32015 || reply.error?.code === -32001) {
        finish(reply.error.code === -32015 ? "conflict" : "refused");
        return reply;
      }
      const after = reply.result?.snapshot;
      if (!isSnapshot(after) || after.digest !== request.content) return pending();
      finish("written", after);
      return reply;
    } catch {
      // Timed out after hand-off, corrupt result, or journal unavailable.
      // In all cases retain the reservation and never re-run the writer.
      return pending();
    }
  }
}
