import { describe, expect, it } from "vitest";
import { buildBwrapArgv, wrapCommand } from "../src/outerSandbox.js";

describe("buildBwrapArgv", () => {
  it("matches the probe-verified shape: ro /, private /tmp, rw only for roots and CODEX_HOME", () => {
    const argv = buildBwrapArgv({ bwrap: "/x/bwrap", roots: ["/home/u/proj"], codexHome: "/home/u/.sunmoon-agent/codex-home" }, ["/x/codex", "exec-server", "--listen", "ws://127.0.0.1:1"]);
    expect(argv.slice(0, 9)).toEqual(["/x/bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs"]);
    expect(argv).toContain("--unshare-pid");
    expect(argv).toContain("--die-with-parent");
    expect(argv).not.toContain("--unshare-net");
    const binds = argv.map((a, i) => (a === "--bind" ? argv[i + 1] : null)).filter(Boolean);
    expect(binds).toEqual(["/home/u/.sunmoon-agent/codex-home", "/home/u/proj"]);
    expect(argv.slice(argv.indexOf("--") + 1)).toEqual(["/x/codex", "exec-server", "--listen", "ws://127.0.0.1:1"]);
  });
  it("dedupes and normalizes roots", () => {
    const argv = buildBwrapArgv({ bwrap: "/x/bwrap", roots: ["/home/u/proj/", "/home/u/proj"], codexHome: "/h" }, ["c"]);
    expect(argv.filter((a) => a === "--bind").length).toBe(2);
  });
});

describe("wrapCommand", () => {
  it("honors an explicitly disabled wrapper for the isolated platform computer", () => {
    expect(wrapCommand(["c"], { enabled: false, bwrap: "/x/bwrap", roots: [], codexHome: "/h" }, "linux")).toEqual({ argv: ["c"], sandboxed: false });
  });
  it.each([null, ""])("refuses a missing Linux sandbox instead of launching the raw command (%s)", bwrap => {
    expect(() => wrapCommand(["c"], { enabled: true, bwrap, roots: [], codexHome: "/h" }, "linux")).toThrow(/bwrap/);
  });
  it("still wraps the executor with the supplied Linux binary", () => {
    const result = wrapCommand(["c"], { enabled: true, bwrap: "/x/bwrap", roots: [], codexHome: "/h" }, "linux");
    expect(result.sandboxed).toBe(true);
    expect(result.argv[0]).toBe("/x/bwrap");
  });
  it.each([true, false])("Windows always uses the admitted inner sandbox path; outerSandbox=%s is ignored", enabled => {
    expect(wrapCommand(["codex.exe", "exec-server"], { enabled, bwrap: null, roots: ["C:\\work"], codexHome: "C:\\agent-home" }, "win32")).toEqual({ argv: ["codex.exe", "exec-server"], sandboxed: false });
  });
});
