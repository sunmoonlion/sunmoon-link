// 找到随包带的 Codex 原生二进制与 bundled bwrap。不用 PATH 上的 codex（npm 垫片在 Windows 上起不了，版本也不受控），不用系统 /usr/bin/bwrap（Ubuntu 的 AppArmor 配置禁止其子进程再建命名空间）。
import fs from "node:fs";
import { createHash } from "node:crypto";
import { CODEX_VERSION, NATIVE_FILES } from "./enginePin.js";
import { createRequire } from "node:module";
import path from "node:path";

const TRIPLES = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "win32-x64": "x86_64-pc-windows-msvc",
} satisfies Record<keyof typeof NATIVE_FILES, string>;

function fileDigest(filename: string): string {
  const handle = fs.openSync(filename, "r");
  try {
    if (!fs.fstatSync(handle).isFile()) throw new Error("Invalid executor file");
    const hash = createHash("sha256");
    const block = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = fs.readSync(handle, block, 0, block.length, null);
      if (!n) return hash.digest("hex");
      hash.update(block.subarray(0, n));
    }
  } finally { fs.closeSync(handle); }
}

export function verifyExecutor(vendor: string, target: keyof typeof NATIVE_FILES, cli: string, native: string) {
  if (cli !== CODEX_VERSION || native !== CODEX_VERSION + "-" + target) throw new Error("Bundled Codex version mismatch");
  for (const [rel, expected] of Object.entries(NATIVE_FILES[target])) {
    if (fileDigest(path.join(vendor, rel)) !== expected) throw new Error("Bundled executor digest mismatch");
  }
}

export interface CodexPaths {
  /** 原生 codex 可执行文件 */
  codexBin: string;
  /** bundled bubblewrap（仅 Linux） */
  bwrap: string | null;
  /** @openai/codex 包声明的版本 */
  version: string;
  triple: string;
}

export function locateCodex(): CodexPaths {
  const require = createRequire(import.meta.url);
  const pkgJson = require.resolve("@openai/codex/package.json");
  const version: string = JSON.parse(fs.readFileSync(pkgJson, "utf8")).version;
  const key = `${process.platform}-${process.arch}`;
  if (key !== "win32-x64" && key !== "linux-x64") throw new Error(`不支持的平台：${key}`);
  const triple = TRIPLES[key];
  const platformPkg = `@openai/codex-${process.platform}-${process.arch}`;
  // 平台包是 @openai/codex 的可选依赖：从 codex 包目录出发解析，pnpm 与 npm 布局都能找到
  const fromCodex = createRequire(pkgJson);
  const platformPkgJson = fromCodex.resolve(`${platformPkg}/package.json`);
  const vendor = path.join(path.dirname(platformPkgJson), "vendor", triple);
  verifyExecutor(vendor, key, version, JSON.parse(fs.readFileSync(platformPkgJson, "utf8")).version);
  const codexBin = path.join(vendor, "bin", process.platform === "win32" ? "codex.exe" : "codex");
  const bwrap = process.platform === "linux" ? path.join(vendor, "codex-resources", "bwrap") : null;
  return { codexBin, bwrap, version, triple };
}
