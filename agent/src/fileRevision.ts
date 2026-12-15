import fs from "node:fs";
import { createHash } from "node:crypto";

// An opaque continuation token, not a content digest or a grant to read.
// Recheck the opened descriptor and its name on both sides of each read.
export function fileRevision(fd: number, target: string): string {
  const file = fs.fstatSync(fd, { bigint: true });
  const named = fs.lstatSync(target, { bigint: true });
  if (!file.isFile() || file.nlink !== 1n || !named.isFile() || named.nlink !== 1n ||
      file.dev !== named.dev || file.ino !== named.ino || file.size !== named.size ||
      file.ctimeNs !== named.ctimeNs || file.mtimeNs !== named.mtimeNs) throw new FileChanged();
  return revisionOf(target, file);
}

export function revisionOf(target: string, file: fs.BigIntStats): string {
  return createHash("sha256").update(JSON.stringify([
    target, file.dev.toString(), file.ino.toString(), file.size.toString(),
    file.birthtimeNs.toString(), file.ctimeNs.toString(), file.mtimeNs.toString(),
  ])).digest("hex");
}

export class FileChanged extends Error {
  readonly rpcCode = -32015;
  readonly rpcMessage = "file_changed";
}

export function validVersion(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function readVersioned(fd: number, target: string, offset: number, length: number, expected?: string) {
  const version = fileRevision(fd, target);
  if ((offset > 0 || expected !== undefined) && expected !== version) throw new FileChanged();
  const { size, mtimeMs } = fs.fstatSync(fd);
  if (size > 64 * 1024 * 1024) throw Object.assign(new Error("too_large"), { rpcCode: -32011, rpcMessage: "too_large" });
  const content = Buffer.alloc(Math.min(length, Math.max(0, size - offset)));
  const count = fs.readSync(fd, content, 0, content.length, offset);
  if (count !== content.length || fileRevision(fd, target) !== version) throw new FileChanged();
  return { content, size, version, mtime: Math.trunc(mtimeMs), eof: offset + count >= size };
}
