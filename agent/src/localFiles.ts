// Local HTTP file projection. Keeps the already-reviewed service RPC unchanged.
import { FileChanged, readVersioned, validVersion } from "./fileRevision.js";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalPath, isUnderAny } from "./pathuri.js";
import { log } from "./log.js";
import type { ServiceFiles } from "./service.js";

export const LOCAL_MAX_READ = 1024 * 1024;
export class LocalError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
export interface LocalFilesOptions {
  roots: () => readonly string[];
  configDir: string;
  codexHome: string;
  platform?: NodeJS.Platform;
  files?: ServiceFiles;
}
const meta = (s: fs.Stats) => ({ type: s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : s.isFile() ? "file" : "other", size: s.size, mtime: Math.trunc(s.mtimeMs) });

export class LocalFiles {
  private readonly platform: NodeJS.Platform;
  constructor(private readonly opts: LocalFilesOptions) { this.platform = opts.platform ?? process.platform; }
  async close(): Promise<void> { await this.opts.files?.close(); }
  hasRoots(): boolean {
    return this.opts.roots().some(root => canonicalPath(root, this.platform) !== null);
  }
  permittedPath(target: string): string | null {
    const normalized = canonicalPath(target, this.platform);
    return normalized && isUnderAny(target, this.opts.roots(), this.platform)
      && !isUnderAny(target, [this.opts.configDir, this.opts.codexHome], this.platform)
      && !normalized.split(this.platform === "win32" ? "\\" : "/").some(bit => bit === "auth.json" || bit === ".sandbox-secrets") ? normalized : null;
  }
  async read(kind: "dir" | "meta" | "file", target: string, offset = 0, length = LOCAL_MAX_READ, version?: string): Promise<any> {
    const normalized = this.permittedPath(target);
    if (!normalized) throw new LocalError(403, "outside_whitelist");
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > LOCAL_MAX_READ) throw new LocalError(400, "invalid_params");
    if ((offset > 0 || version !== undefined) && !validVersion(version)) throw new LocalError(400, "invalid_params");
    try {
      if (this.platform === "win32") {
        if (!this.opts.files) throw new Error("Windows file helper missing");
        const methods = { dir: "service/readDirectory", meta: "service/getMetadata", file: "local/readFile" };
        const response = await this.opts.files.call(methods[kind], { path: pathToFileURL(target).href, ...(kind === "file" ? { offset, length, version } : {}) });
        if (response.error) {
          if (response.error.code === -32004) throw new LocalError(404, "not_found");
          if (response.error.code === -32015) throw new LocalError(409, "file_changed");
          if (response.error.code === -32011) throw new LocalError(413, "too_large");
          if (response.error.code === -32602) throw new LocalError(400, "invalid_params");
          throw new LocalError(403, "outside_whitelist");
        }
        if (kind === "file" && (!validVersion(response.result?.version) || (version && version !== response.result.version))) throw new FileChanged();
        if (kind === "file") return { ...response.result, content: Buffer.from(response.result.content, "base64") };
        return kind === "dir" ? { path: target, ...response.result } : response.result;
      }
      this.inspect(normalized);
      const stat = fs.lstatSync(normalized);
      if (kind === "meta") return meta(stat);
      if (kind === "dir") {
        if (!stat.isDirectory()) throw new LocalError(400, "invalid_params");
        const entries: object[] = [], dir = fs.opendirSync(normalized); let truncated = false;
        try {
          let entry: fs.Dirent | null;
          while ((entry = dir.readSync())) {
            if (entries.length === 2000) { truncated = true; break; }
            entries.push({ name: entry.name, ...meta(fs.lstatSync(path.join(normalized, entry.name))) });
          }
        } finally { dir.closeSync(); }
        return { path: target, entries, truncated };
      }
      if (!stat.isFile()) throw new LocalError(400, "invalid_params");
      const fd = fs.openSync(normalized, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const opened = fs.fstatSync(fd); this.inspect(normalized); const named = fs.lstatSync(normalized);
        if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== named.dev || opened.ino !== named.ino) throw new LocalError(403, "outside_whitelist");
        if (opened.size > 64 * 1024 * 1024) throw new LocalError(413, "too_large");
        return readVersioned(fd, normalized, offset, length, version);
      } finally { fs.closeSync(fd); }
    } catch (error) {
      if (error instanceof FileChanged) throw new LocalError(409, "file_changed");
      if (error instanceof LocalError) throw error;
      // The helper did not return a file decision. Never expose its stderr or
      // suggest expanding the user's roots on a launch or transport failure.
      if (this.platform === "win32") {
        log("warn", "Windows file helper unavailable", { operation: kind });
        throw new LocalError(503, "local_failed");
      }
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new LocalError(404, "not_found");
      throw new LocalError(403, "outside_whitelist");
    }
  }
  private inspect(target: string): void {
    let current = target;
    for (;;) {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) || fs.realpathSync.native(current) !== current) throw new LocalError(403, "outside_whitelist");
      const parent = path.dirname(current); if (parent === current) return; current = parent;
    }
  }
}
