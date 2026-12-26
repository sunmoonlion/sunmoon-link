// Local MCP only. One response per request, no remote RPC forwarding.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { inventory } from "./uiInventory.generated.js";

export type Fields = Record<string, unknown>;
export const object = (v: unknown): v is Fields => v !== null && typeof v === "object" && !Array.isArray(v);

export function response(line: string, id: number) {
  const message: unknown = JSON.parse(line);
  if (
    !object(message) ||
    message.jsonrpc !== "2.0" ||
    message.id !== id ||
    "error" in message ||
    "method" in message ||
    !object(message.result)
  ) {
    throw new Error("Invalid driver receipt");
  }
  return message.result;
}

type Tool = keyof typeof inventory.tools;
export type Call = (tool: Tool, args: Fields) => Promise<Fields>;
export type Exchange = (request: object, before?: { method: "notifications/initialized" }) => Promise<string>;

function allowedFields(name: Tool, args: Fields) {
  const spec: Readonly<Record<string, string>> = inventory.tools[name];
  const keys = Object.keys(args);
  if (name === "browser_prepare") {
    return (
      keys.length === 2 &&
      Object.hasOwn(args, "allow_launch") &&
      Object.hasOwn(args, "profile") &&
      args.allow_launch === inventory.prepare.allow_launch &&
      object(args.profile) &&
      Object.keys(args.profile).length === 1 &&
      Object.hasOwn(args.profile, "mode") &&
      args.profile.mode === inventory.prepare.profile.mode
    );
  }
  if (
    !keys.every((key) => {
      if (key === "session" || !Object.hasOwn(spec, key)) return false;
      const value = args[key];
      if (spec[key] === "integer") return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
      if (spec[key] === "boolean") return typeof value === "boolean";
      return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
    })
  )
    return false;
  if (name === "get_browser_state") {
    if (keys.length === 2 && "pid" in args && "window_id" in args) return true;
    if (keys.length !== 4 || !("target_id" in args) || !("tab_id" in args)) return false;
  } else if (keys.length !== Object.keys(spec).length - 1) return false;
  if (name === "get_window_state" || name === "get_browser_state")
    return Object.entries(inventory.views[name]).every(([key, value]) => args[key] === value);
  if (name === "browser_type" && args.replace !== false) return false;
  if (name === "type_text" || name === "browser_type")
    return typeof args.text === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(args.text);
  return true;
}

// No tool name, session ID, control handle or process parameter comes from the relay.
export async function windowSession<T>(
  exchange: Exchange,
  tools: readonly string[],
  use: (call: Call) => Promise<T>,
): Promise<T> {
  const session = "link-" + randomUUID().replaceAll("-", "").slice(0, 20);
  let id = 2,
    ended = false,
    busy = false;
  const invoke: Call = async (name, args) => {
    if (busy || ended || !Object.hasOwn(inventory.tools, name) || !tools.includes(name)) {
      throw new Error("Unverified local operation");
    }
    if (!allowedFields(name, args)) {
      throw new Error("Unreviewed local field");
    }
    if (name === "browser_prepare" && id !== 3) throw new Error("Browser already bound");
    busy = true;
    const request = { id: ++id, method: "tools/call", params: { name, arguments: { ...args, session } } };
    try {
      const result = response(await exchange(request), request.id);
      if (
        ("isError" in result && result.isError !== false) ||
        !object(result.structuredContent) ||
        "screenshot" in result.structuredContent ||
        !Array.isArray(result.content) ||
        !result.content.every((c) => object(c) && c.type === "text" && typeof c.text === "string")
      ) {
        throw new Error("Unverified local response");
      }
      return result.structuredContent;
    } finally {
      busy = false;
    }
  };
  if (!tools.includes("end_session")) throw new Error("Session cannot be closed");
  const start = await invoke("start_session", {});
  try {
    if (
      start.active !== true ||
      start.revived !== false ||
      start.session !== session ||
      start.effective_scope !== "window" ||
      start.desktop_capture_authorized !== false ||
      start.desktop_unlocked !== false
    )
      throw new Error("Window isolation unavailable");
    return await use(async (tool, args) => {
      if (tool === "start_session" || tool === "end_session") throw new Error("Lifecycle reserved");
      const content = await invoke(tool, args);
      const next = object(content.next_call) ? content.next_call.arguments : undefined;
      if (
        ("session" in content && content.session !== session) ||
        (object(next) && "session" in next && next.session !== session)
      ) {
        throw new Error("Unverified local session");
      }
      return content;
    });
  } finally {
    try {
      const result = await invoke("end_session", {});
      if (result.session !== session || result.active !== false) throw new Error("Session close failed");
    } finally {
      ended = true;
    }
  }
}

export async function exchangeWithDriver<T>(
  child: ChildProcessWithoutNullStreams,
  signal: AbortSignal,
  run: (exchange: Exchange) => Promise<T>,
) {
  const stopped = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let pending: { accept: (line: string) => void; fail: () => void } | undefined;
  let bytes = 0,
    failed = false,
    terminating = false;
  let deadline: NodeJS.Timeout | undefined;
  function abort() {
    // Do not start another action. Give the isolated session one opportunity
    // to close its browser and discard the profile on the original channel.
    if (pending) stop();
    else deadline = setTimeout(stop, 3000);
  }
  function stop() {
    failed = true;
    pending?.fail();
    pending = undefined;
    if (!terminating && child.exitCode === null && child.signalCode === null) {
      terminating = true;
      if (process.platform === "win32") {
        void import("./windowsRuntime.js").then((m) => m.killWindowsTree(child)).catch(() => child.kill());
      } else child.kill();
    }
  }
  signal.addEventListener("abort", abort, { once: true });
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.stderr.on("error", stop);
  child.stderr.resume();
  child.stdout.on("data", (chunk: Buffer) => {
    if ((bytes += chunk.length) > 4 * 1024 * 1024) stop();
  });
  lines.on("line", (line) => {
    if (!pending || Buffer.byteLength(line) > 1024 * 1024) return stop();
    const active = pending;
    pending = undefined;
    active.accept(line);
  });
  lines.once("close", () => {
    if (pending) stop();
  });
  void stopped.then(() => {
    if (pending) stop();
  });
  const exchange: Exchange = async (request, before) => {
    const ending = "params" in request && object(request.params) && request.params.name === "end_session";
    if (!ending) signal.throwIfAborted();
    if (pending || failed || child.exitCode !== null) throw new Error("Driver channel not ready");
    const preparing = "params" in request && object(request.params) && request.params.name === "browser_prepare";
    const timer = setTimeout(stop, preparing ? 30_000 : 10_000);
    try {
      const line = await new Promise<string>((resolve, reject) => {
        pending = { accept: resolve, fail: () => reject(new Error("Interrupted driver channel")) };
        const send = (frame: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
        if (before) send(before);
        send(request);
      });
      if (failed) throw new Error("Invalid driver stream");
      return line;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    signal.throwIfAborted();
    const result = await run(exchange);
    child.stdin.end();
    const timer = setTimeout(stop, 2_500);
    try {
      if (!(await stopped) || failed || signal.aborted) throw new Error("Driver disconnected");
      return result;
    } finally {
      clearTimeout(timer);
    }
  } finally {
    signal.removeEventListener("abort", abort);
    clearTimeout(deadline);
    lines.close();
    stop();
    await stopped;
  }
}
