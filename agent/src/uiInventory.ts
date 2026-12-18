// Inspect the local driver only. No session, window enumeration or tools/call.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { inventory } from "./uiInventory.generated.js";

const maxBytes = 1_048_576;
const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function response(line: string, id: number) {
  const message: unknown = JSON.parse(line);
  if (!isObject(message) || message.jsonrpc !== "2.0" || message.id !== id ||
      "error" in message || "method" in message || !isObject(message.result)) {
    throw new Error("Invalid driver receipt");
  }
  return message.result;
}

export function reviewedTools(initialized: string, listed: string): string[] {
  const hello = response(initialized, 1);
  const server = hello.serverInfo;
  if (hello.protocolVersion !== inventory.mcp || !isObject(server) ||
      server.name !== inventory.driver || server.version !== inventory.version ||
      !isObject(hello.capabilities) || !isObject(hello.capabilities.tools)) {
    throw new Error("Driver mismatch");
  }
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
    if (!isObject(fields) || !Array.isArray(required) || new Set(required).size !== required.length ||
        !required.every(k => typeof k === "string" && Object.hasOwn(spec, k))) continue;
    if (Object.hasOwn(inventory.views, tool.name)) {
      const view = inventory.views[tool.name as keyof typeof inventory.views];
      if (!Object.entries(view).every(([key, value]) => {
        const field = fields[key];
        if (!isObject(field) || ("const" in field && field.const !== value)) return false;
        if (typeof value === "string" && !Array.isArray(field.enum)) return false;
        return !("enum" in field) || (Array.isArray(field.enum) && field.enum.includes(value));
      })) continue;
    }
    if (Object.entries(spec).every(([key, type]) => {
      const field = fields[key];
      return isObject(field) && field.type === type;
    })) supported.add(tool.name);
  }
  return Object.keys(inventory.tools).filter(k => supported.has(k));
}

async function probe(directory: string, version: string, signal: AbortSignal): Promise<string[]> {
  const send = (value: object) => JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n";
  const system = process.env.SystemRoot!;
  const child = spawn(path.join(directory, "cua-driver.exe"), ["mcp"], {
    cwd: directory, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    env: {
      SystemRoot: system, PATH: path.join(system, "System32"),
      TEMP: directory, TMP: directory, USERPROFILE: directory,
      LOCALAPPDATA: directory, APPDATA: directory,
      DO_NOT_TRACK: "1", CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
    },
  });
  const stopped = new Promise<boolean>(resolve => {
    child.once("error", () => resolve(false));
    child.once("close", code => resolve(code === 0));
  });
  const stop = () => { if (child.exitCode === null) child.kill(); };
  signal.addEventListener("abort", stop, { once: true });
  child.stdin.on("error", stop);
  let bytes = 0;
  child.stdout.on("data", (chunk: Buffer) => { if ((bytes += chunk.length) > maxBytes) stop(); });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    signal.throwIfAborted();
    child.stdin.write(send({ id: 1, method: "initialize", params: {
      protocolVersion: inventory.mcp, capabilities: {}, clientInfo: { name: "sunmoon-link", version },
    } }));
    const replies: string[] = [];
    for await (const line of lines) {
      if (bytes > maxBytes || replies.length >= 2) throw new Error("Unexpected driver output");
      replies.push(line);
      if (replies.length === 1) {
        response(line, 1);
        child.stdin.write(send({ method: "notifications/initialized" }));
        child.stdin.write(send({ method: "tools/list", params: {}, id: 2 }));
      } else child.stdin.end();
    }
    if (!(await stopped) || replies.length !== 2) throw new Error("Inspection interrupted");
    signal.throwIfAborted();
    return reviewedTools(replies[0], replies[1]);
  } finally {
    lines.close();
    signal.removeEventListener("abort", stop);
    stop();
    await stopped;
  }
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

// One budget across short-lived service streams for the same Link.
let inspecting = false;
export async function inspectDriver(config: string, version: string, signal: AbortSignal) {
  if (process.platform !== "win32" || process.arch !== "x64" || !process.env.SystemRoot) {
    return { status: "unsupported" };
  }
  if (inspecting) return { status: "busy" };
  inspecting = true;
  let directory: string | undefined;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  try {
    directory = await fs.mkdtemp(path.join(config, "ui-check-"));
    if (!await stage(directory, deadline)) return { status: "unverified" };
    const tools = await probe(directory, version, deadline);
    return {
      status: "inspected", driver: inventory.driver, version: inventory.version,
      binary: inventory.files["cua-driver.exe"], mcp: inventory.mcp, tools,
    };
  } catch (err) {
    return { status: (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable" };
  } finally {
    try {
      if (directory) await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
    } finally { inspecting = false; }
  }
}
