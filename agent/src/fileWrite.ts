import fs from "node:fs";
import { createHash } from "node:crypto";
import { FileChanged, fileRevision, validVersion } from "./fileRevision.js";

export type FileSnapshot = { version: string; digest: string };
export const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

export function isSnapshot(value: any): value is FileSnapshot {
  return validVersion(value?.version) && validVersion(value?.digest);
}

// Keep the native readBlock EOF convention. Only bytes actually returned, in
// order starting at zero, can establish the basis for a subsequent overwrite.
export class FileReader {
  private readonly version: string;
  private next = 0;
  private hash = createHash("sha256");
  constructor(readonly fd: number, private target: string) {
    this.version = fileRevision(fd, target);
  }

  read(offset: number, length: number) {
    if (fileRevision(this.fd, this.target) !== this.version) throw new FileChanged();
    const size = fs.fstatSync(this.fd).size;
    const content = Buffer.alloc(Math.min(length, Math.max(0, size - offset)));
    if (fs.readSync(this.fd, content, 0, content.length, offset) !== content.length ||
        fileRevision(this.fd, this.target) !== this.version) throw new FileChanged();
    if (offset === 0) { this.hash = createHash("sha256"); this.next = 0; }
    let snapshot: FileSnapshot | undefined;
    if (offset === this.next) {
      this.hash.update(content);
      this.next += content.length;
      if (this.next === size) snapshot = { version: this.version, digest: this.hash.copy().digest("hex") };
    } else this.next = -1;
    return { content, snapshot };
  }
}

function verify(fd: number, target: string, version: string, expected: string) {
  if (fileRevision(fd, target) !== version) throw new FileChanged();
  const hash = createHash("sha256");
  const size = fs.fstatSync(fd).size;
  const buf = Buffer.alloc(Math.min(size, 128 * 1024));
  for (let at = 0; at < size;) {
    const n = fs.readSync(fd, buf, 0, Math.min(size - at, buf.length), at);
    if (!n) throw new FileChanged();
    hash.update(buf.subarray(0, n));
    at += n;
  }
  if (hash.digest("hex") !== expected || fileRevision(fd, target) !== version) throw new FileChanged();
}

// Only raised before the first side effect. A failure during flush or
// read-back has an unresolved outcome, never a safe-to-repeat conflict.
export class WriteConflict extends FileChanged {}

// Caller holds the directory pin and has checked local write permission.
// Never open with O_TRUNC. The checked descriptor is the one we modify.
// This is optimistic concurrency, not a lock against external writers.
export function checkedWrite(target: string, data: Buffer, before?: FileSnapshot, pinned = target): FileSnapshot {
  const { O_RDWR, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  const flags = O_RDWR | (O_NOFOLLOW ?? 0) | (before ? 0 : O_CREAT | O_EXCL);
  let fd: number;
  try { fd = fs.openSync(pinned, flags | (fs.constants.O_NONBLOCK ?? 0)); }
  catch (error) {
    if (["EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new WriteConflict();
    throw error;
  }
  const expected = digest(data);
  let opened: fs.BigIntStats;
  try {
    opened = fs.fstatSync(fd, { bigint: true });
    if (before) {
      try { verify(fd, target, before.version, before.digest); }
      catch (error) {
        if (error instanceof FileChanged) throw new WriteConflict();
        throw error;
      }
    } else {
      fileRevision(fd, target);
      if (opened.size !== 0n) throw new FileChanged();
    }
    for (let at = 0; at < data.length;) {
      const n = fs.writeSync(fd, data, at, data.length - at, at);
      if (!n) throw new Error("incomplete write");
      at += n;
    }
    fs.ftruncateSync(fd, data.length);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  // Windows may finalize write times only when the last writer closes.
  const check = fs.openSync(pinned, fs.constants.O_RDONLY | (O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const actual = fs.fstatSync(check, { bigint: true });
    if (actual.dev !== opened.dev || actual.ino !== opened.ino || actual.size !== BigInt(data.length)) throw new FileChanged();
    const version = fileRevision(check, target);
    verify(check, target, version, expected);
    return { version, digest: expected };
  } finally { fs.closeSync(check); }
}
