import fs from "node:fs";
import { createHash } from "node:crypto";

// File identity and metadata. Overwrite checks also require a content digest.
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
  const initial = fileRevision(fd, target);
  const { size, mtimeMs } = fs.fstatSync(fd);
  if (size > 64 * 1024 * 1024) throw Object.assign(new Error("too_large"), { rpcCode: -32011, rpcMessage: "too_large" });

  // A same-length rewrite can preserve both timestamps. Bind the token to
  // every byte, including edits outside the page being returned. Copy the
  // page out of the hashed stream so it cannot be replaced between reads.
  const hash = createHash("sha256").update(initial);
  const content = Buffer.alloc(Math.min(length, Math.max(0, size - offset)));
  const chunk = Buffer.allocUnsafe(Math.min(size, 256 * 1024));
  for (let at = 0; at < size;) {
    const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - at), at);
    if (!count) throw new FileChanged();
    hash.update(chunk.subarray(0, count));
    const from = Math.max(at, offset), to = Math.min(at + count, offset + content.length);
    if (from < to) chunk.copy(content, from - offset, from - at, to - at);
    at += count;
  }
  const version = hash.digest("hex");
  if (fileRevision(fd, target) !== initial ||
      ((offset > 0 || expected !== undefined) && expected !== version)) throw new FileChanged();
  return { content, size, version, mtime: Math.trunc(mtimeMs), eof: offset + content.length >= size };
}
