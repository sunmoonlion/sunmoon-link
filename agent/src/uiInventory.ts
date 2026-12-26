// Inventory and execution share one verified process boundary. Inspection never opens a session.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  exchangeWithDriver,
  object as isObject,
  response,
  windowSession,
  type Call,
  type Exchange,
} from "./uiChannel.js";
import { inventory } from "./uiInventory.generated.js";

function verifyDriver(initialized: string) {
  const hello = response(initialized, 1);
  const server = hello.serverInfo;
  if (
    hello.protocolVersion !== inventory.mcp ||
    !isObject(server) ||
    server.name !== inventory.driver ||
    server.version !== inventory.version ||
    !isObject(hello.capabilities) ||
    !isObject(hello.capabilities.tools)
  ) {
    throw new Error("Driver mismatch");
  }
}

function readTools(listed: string): string[] {
  const result = response(listed, 2);
  if (!Array.isArray(result.tools) || result.tools.length > 256 || result.nextCursor != null) {
    throw new Error("Incomplete inventory");
  }
  const names = new Set<string>();
  const supported = new Set<string>();
  for (const tool of result.tools) {
    if (!isObject(tool) || typeof tool.name !== "string" || names.has(tool.name)) {
      throw new Error("Ambiguous inventory");
    }
    names.add(tool.name);
    if (!Object.hasOwn(inventory.tools, tool.name)) continue;
    const spec = inventory.tools[tool.name as keyof typeof inventory.tools];
    if (!isObject(tool.inputSchema) || tool.inputSchema.type !== "object") continue;
    const fields = tool.inputSchema.properties;
    const required = Object.hasOwn(tool.inputSchema, "required") ? tool.inputSchema.required : [];
    if (
      !isObject(fields) ||
      !Array.isArray(required) ||
      new Set(required).size !== required.length ||
      !required.every((k) => typeof k === "string" && Object.hasOwn(spec, k))
    )
      continue;
    if (tool.name === "browser_prepare") {
      const profile = fields.profile,
        launch = fields.allow_launch;
      if (
        !isObject(profile) ||
        !isObject(launch) ||
        ("const" in launch && launch.const !== inventory.prepare.allow_launch) ||
        ("enum" in launch && (!Array.isArray(launch.enum) || !launch.enum.includes(true))) ||
        profile.additionalProperties !== false ||
        !Array.isArray(profile.required) ||
        profile.required.length !== 1 ||
        profile.required[0] !== "mode" ||
        !isObject(profile.properties) ||
        !isObject(profile.properties.mode)
      )
        continue;
      const mode = profile.properties.mode;
      if (
        mode.type !== "string" ||
        !Array.isArray(mode.enum) ||
        !mode.enum.includes(inventory.prepare.profile.mode) ||
        ("const" in mode && mode.const !== inventory.prepare.profile.mode)
      )
        continue;
    }
    if (Object.hasOwn(inventory.views, tool.name)) {
      const view = inventory.views[tool.name as keyof typeof inventory.views];
      if (
        !Object.entries(view).every(([key, value]) => {
          const field = fields[key];
          if (!isObject(field) || ("const" in field && field.const !== value)) return false;
          if (typeof value === "string" && !Array.isArray(field.enum)) return false;
          return !("enum" in field) || (Array.isArray(field.enum) && field.enum.includes(value));
        })
      )
        continue;
    }
    if (
      Object.entries(spec).every(([key, type]) => {
        const field = fields[key];
        return isObject(field) && field.type === type;
      })
    )
      supported.add(tool.name);
  }
  return Object.keys(inventory.tools).filter((k) => supported.has(k));
}

export async function handshake(exchange: Exchange, version: string) {
  const first = await exchange({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: inventory.mcp,
      capabilities: {},
      clientInfo: { name: "sunmoon-link", version },
    },
  });
  verifyDriver(first);
  return readTools(
    await exchange({ method: "tools/list", params: {}, id: 2 }, { method: "notifications/initialized" }),
  );
}

// Edge publishes DevTools only when USERPROFILE is the real Windows profile.
// os.homedir() follows a remapped USERPROFILE, so read the OS profile instead.
function windowsUserProfile() {
  const profile = os.userInfo().homedir;
  if (!profile || !path.isAbsolute(profile)) throw new Error("Windows profile unavailable");
  return profile;
}

type Purpose = "inspect" | "browser" | "desktop";

// Only an approved browser launch needs the OS profile for Edge discovery.
// Browser data, driver state and temporary files must stay in this run.
export function driverProfile(directory: string, purpose: Purpose) {
  return {
    USERPROFILE: purpose === "browser" ? windowsUserProfile() : directory,
    HOME: directory,
    LOCALAPPDATA: directory,
    APPDATA: directory,
    TEMP: directory,
    TMP: directory,
  };
}

async function localProcess<T>(
  directory: string,
  purpose: Purpose,
  version: string,
  signal: AbortSignal,
  use: (tools: string[], exchange: Exchange) => Promise<T>,
) {
  const system = process.env.SystemRoot!;
  const child = spawn(path.join(directory, "cua-driver.exe"), ["mcp"], {
    cwd: directory,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      SystemRoot: system,
      PATH: path.join(system, "System32"),
      ...driverProfile(directory, purpose),
      DO_NOT_TRACK: "1",
      CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
    },
  });
  return exchangeWithDriver(child, signal, async (exchange) => use(await handshake(exchange, version), exchange));
}

// Use only bytes of the reviewed release. Never resolve a command from PATH,
// accept an endpoint from the caller, or load adjacent, unreviewed DLLs.
async function stage(directory: string, signal: AbortSignal) {
  const packages = path.join(os.homedir(), ".cua-driver", "packages");
  const target = path.join(packages, "releases", inventory.version + "-x86_64-pc-windows-msvc");
  const current = await fs.realpath(path.join(packages, "current"));
  if (path.relative(target, current) !== "") return false;
  for (const [file, hash] of Object.entries(inventory.files)) {
    signal.throwIfAborted();
    const source = path.join(current, file);
    const meta = await fs.lstat(source);
    if (!meta.isFile() || meta.size > 48 * 1024 * 1024) return false;
    const data = await fs.readFile(source, { signal });
    if (createHash("sha256").update(data).digest("hex") !== hash) return false;
    await fs.writeFile(path.join(directory, file), data, { flag: "wx", mode: 0o700, signal });
  }
  return true;
}

// Shared by all short-lived service streams in the paired resident process.
let occupied = false;
type DriverFailure = { status: "unsupported" | "busy" | "unverified" | "missing" | "unavailable" };
async function verifiedDriver<T>(
  config: string,
  purpose: Purpose,
  version: string,
  signal: AbortSignal,
  use: (tools: string[], exchange: Exchange) => Promise<T>,
): Promise<T | DriverFailure> {
  if (process.platform !== "win32" || process.arch !== "x64" || !process.env.SystemRoot) {
    return { status: "unsupported" };
  }
  if (occupied) return { status: "busy" };
  occupied = true;
  let directory: string | undefined;
  try {
    directory = await fs.mkdtemp(path.join(config, "ui-run-"));
    if (!(await stage(directory, signal))) return { status: "unverified" };
    return await localProcess(directory, purpose, version, signal, use);
  } catch (err) {
    return { status: (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable" };
  } finally {
    try {
      if (directory) await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
    } finally {
      occupied = false;
    }
  }
}

export function inspectDriver(config: string, version: string, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  return verifiedDriver(config, "inspect", version, deadline, async (tools) => ({
    status: "inspected",
    readback: inventory.readback,
    transfer: inventory.transfer,
    driver: inventory.driver,
    version: inventory.version,
    binary: inventory.files["cua-driver.exe"],
    mcp: inventory.mcp,
    tools,
  }));
}

export function useDriver<T>(
  config: string,
  version: string,
  signal: AbortSignal,
  mode: "browser" | "desktop",
  use: (call: Call) => Promise<T>,
) {
  return verifiedDriver(config, mode, version, signal, async (tools, exchange) => {
    const selected = inventory.required[mode];
    if (!selected.every((name) => tools.includes(name))) throw new Error("Missing local operation");
    return { status: "completed" as const, value: await windowSession(exchange, selected, use) };
  });
}
