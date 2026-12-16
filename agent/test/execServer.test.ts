import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ExecServer, execServerCommand } from "../src/execServer.js";

describe("execServerCommand", () => {
  it("turns on concurrent request dispatch so batched metadata probes do not queue on the user's computer", () => {
    expect(execServerCommand("/x/codex", "ws://127.0.0.1:1")).toEqual(["/x/codex", "exec-server", "--concurrent-requests", "8", "--listen", "ws://127.0.0.1:1"]);
  });
});

describe.runIf(process.platform === "linux")("Linux start", () => {
  it("stops before spawning when the required wrapper is absent", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "link-start-"));
    const es = new ExecServer({ codexBin: "/bin/false", bwrap: null, outerSandbox: true, roots: [], codexHome: home, port: 0 });
    try {
      await expect(es.start()).rejects.toThrow(/bwrap/);
      expect(es.generation).toBe(0);
      expect(es.alive).toBe(false);
    } finally { await es.stop(); fs.rmSync(home, { recursive: true, force: true }); }
  });
  it("reports a failed wrapped startup without retrying outside the sandbox", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "link-start-"));
    const es = new ExecServer({ codexBin: "/bin/false", bwrap: "/bin/false", outerSandbox: true, roots: [], codexHome: home, port: 0 });
    try {
      await expect(es.start()).rejects.toThrow(/Linux.*bwrap/);
      expect(es.generation).toBe(1);
      expect(es.alive).toBe(false);
    } finally { await es.stop(); fs.rmSync(home, { recursive: true, force: true }); }
  });
  it("reports the failed restart once so the relay can disconnect", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "link-restart-"));
    const wrapper = path.join(home, "fixture");
    // Only the first generation owns a listener. It exits once Link has seen it.
    fs.writeFileSync(wrapper, `#!/usr/bin/env node
const fs = require("node:fs");
const flag = __filename + ".started";
if (fs.existsSync(flag)) process.exit(1);
fs.writeFileSync(flag, "");
const port = Number(new URL(process.argv.at(-1)).port);
require("node:net").createServer(s => {
  s.end();
  setTimeout(() => process.exit(1), 150);
}).listen(port, "127.0.0.1");
`, { mode: 0o700 });
    let failed = 0;
    const es = new ExecServer({
      codexBin: "/bin/false", bwrap: wrapper, outerSandbox: true, roots: [], codexHome: home, port: 0,
      onRestartFailed: () => { failed++; },
    });
    try {
      await es.start();
      expect(es.alive).toBe(true);
      for (let i = 0; i < 75 && !failed; i++) await new Promise(r => setTimeout(r, 50));
      expect(failed).toBe(1);
      expect(es.generation).toBe(2);
      expect(es.alive).toBe(false);
    } finally { await es.stop(); fs.rmSync(home, { recursive: true, force: true }); }
  }, 10000);
});
