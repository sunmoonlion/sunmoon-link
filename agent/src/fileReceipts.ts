import fs from "node:fs";
import path from "node:path";
import { digest, isSnapshot, type FileSnapshot } from "./fileWrite.js";

export type FileWriteScope = { config: string; owner: string; device: string; connection: string };
type WorkerReply = { result?: any; error?: { code: number; message: string } };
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

// An executor RPC id is unique only on its own relay connection. Never use it
// as a turn id or look up a result on another connection by path or content.
export class FileReceipts {
  private readonly dir: string;
  constructor(private scope: FileWriteScope) {
    const { config, owner, device } = scope;
    this.dir = path.join(config, "file-receipts", digest(JSON.stringify([owner, device])));
  }

  async write(id: string | number, target: string, content: Buffer, before: FileSnapshot | undefined,
              execute: () => Promise<WorkerReply>): Promise<WorkerReply> {
    if (!this.scope.owner || !this.scope.device || !this.scope.connection) return pending();
    const key = digest(JSON.stringify([this.scope.connection, id]));
    const file = path.join(this.dir, key);
    const request = { target: digest(target), content: digest(content) };
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try { persist(file, { ...request, before: before ?? null }); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const saved = load(file);
        if (saved.target !== request.target || saved.content !== request.content) return error(-32017, "file_request_conflict");
        const receipt = load(file + ".result");
        if (receipt.state === "written" && isSnapshot(receipt.after) && receipt.after.digest === request.content) {
          // A historical reply must not install an old version as a new basis.
          return { result: {} };
        }
        if (receipt.state === "conflict") return error(-32015, "file_changed");
        if (receipt.state === "refused") return error(-32001, "file_write_refused");
        return pending();
      }

      if (writing.has(request.target) || writing.size >= 8) {
        persist(file + ".result", { state: "refused" });
        return error(-32001, "file_write_refused");
      }
      writing.add(request.target);
      let reply;
      try { reply = await execute(); }
      finally { writing.delete(request.target); }
      if (reply.error?.code === -32015 || reply.error?.code === -32001) {
        persist(file + ".result", { state: reply.error.code === -32015 ? "conflict" : "refused" });
        return reply;
      }
      const after = reply.result?.snapshot;
      if (!isSnapshot(after) || after.digest !== request.content) return pending();
      persist(file + ".result", { state: "written", after });
      return reply;
    } catch {
      // Timed out after hand-off, corrupt result, or journal unavailable.
      // In all cases retain the reservation and never re-run the writer.
      return pending();
    }
  }
}
