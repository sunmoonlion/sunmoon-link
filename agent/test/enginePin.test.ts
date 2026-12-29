import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { CODEX_VERSION, NATIVE_FILES } from "../src/enginePin.js";
import { locateCodex, verifyExecutor } from "../src/paths.js";

it.runIf(process.arch === "x64" && ["linux", "win32"].includes(process.platform))("verifies the resolved native executables before pairing", () => {
  const { codexBin, version } = locateCodex();
  expect(version).toBe(CODEX_VERSION);
  expect(execFileSync(codexBin, ["--version"], { encoding: "utf8", timeout: 5000 }).trim()).toBe("codex-cli " + version);
});

for (const target of ["linux-x64", "win32-x64"] as const) {
  it("rejects partial upgrades and executable drift on " + target, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "link-engine-"));
    try {
      for (const relative of Object.keys(NATIVE_FILES[target])) {
        const filename = path.join(dir, relative);
        fs.mkdirSync(path.dirname(filename), { recursive: true });
        fs.writeFileSync(filename, "different native build");
      }
      const native = CODEX_VERSION + "-" + target;
      expect(() => verifyExecutor(dir, target, "0.0.0", native)).toThrow(/version/);
      expect(() => verifyExecutor(dir, target, CODEX_VERSION, native + "-patch")).toThrow(/version/);
      expect(() => verifyExecutor(dir, target, CODEX_VERSION, native)).toThrow(/digest/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
