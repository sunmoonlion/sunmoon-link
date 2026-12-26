import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { nativeDirectory, powershell } from "./windowsDesktop.js";
import { object, type Fields } from "./uiChannel.js";
import { check } from "./uiJournal.js";
import type { UiControl } from "./uiControl.js";
import type { LocalWindow } from "./uiTarget.js";

export function prompt(control: UiControl) {
  const { task, action_id, generation } = control.request;
  const { target, form } = task;
  const browser = target.mode === "browser";
  const destination = browser ? target.site : target.image + "  " + target.version;
  return {
    ...target,
    lines: [
      "原问题  " + task.session_id,
      "本次操作  " + action_id + "  执行代次 " + generation,
      browser ? "新建临时浏览器，关闭后清退资料。请自行打开下方页面并完成登录。" : "仅核对下方指定版本的应用窗口。",
      destination,
      "页面  " + form.heading,
      "账号标识  " + task.account,
      "向「" + form.textbox + "」填入 " + task.key + " 并点击一次「" + form.button + "」",
      typeof form.format === "string"
        ? "仅回传「" + form.label + "」和核验回执到原问题，零费用。"
        : "仅回传「" + form.label + "」的文件名、版本、字节数、SHA-256 和核验回执。零费用，不传文件。",
      "不允许发送图片。有效至 " + new Date(task.expires * 1000).toLocaleTimeString("zh-CN"),
    ],
  };
}

export interface LocalApproval {
  launch(): Promise<void>;
  bind(pid?: number): Promise<LocalWindow>;
  check(): Promise<void>;
  releaseBrowser(): Promise<void>;
}

// The child sees only display fields, never a token, remote command or
// application path. Close/cancel, stale answers and a dead dialog fail closed.
export function openDialog(control: Pick<UiControl, "check" | "signal" | "stop" | "local">) {
  control.check();
  const child = spawn(
    powershell(),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", path.join(nativeDirectory, "ui-control.ps1")],
    {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let ending = false;
  let pending: { event: string; resolve: (row: Fields) => void; reject: (reason: Error) => void } | undefined;
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => {
      failed();
      resolve();
    });
    child.once("error", () => {
      failed();
      resolve();
    });
  });
  function interrupt() {
    const request = pending;
    pending = undefined;
    request?.reject(new Error("Window confirmation interrupted"));
    if (!child.stdin.writableEnded) child.stdin.end();
  }
  function failed() {
    if (!ending) control.stop("unavailable");
  }
  child.stdin.on("error", failed);
  child.stdout.on("error", failed);
  child.stderr.on("error", failed);
  child.stderr.resume();
  let bytes = 0;
  child.stdout.on("data", (buffer: Buffer) => {
    if ((bytes += buffer.length) > 65536) failed();
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    try {
      const row: unknown = JSON.parse(line);
      check(object(row));
      const { event } = row;
      if (event === "pause" || event === "resume" || event === "takeover" || event === "cancel" || event === "revoke")
        return control.local(event);
      if (event === "changed") return control.stop("changed");
      check(pending && event === pending.event);
      const request = pending;
      pending = undefined;
      request.resolve(row);
    } catch {
      failed();
    }
  });
  const send = (value: object) => child.stdin.write(JSON.stringify(value) + "\n");
  async function ask(event: string, data?: object): Promise<Fields> {
    control.check();
    check(!pending && !ending && child.exitCode === null);
    const timer = event === "checked" || event === "released" ? setTimeout(failed, 1800) : undefined;
    try {
      return await new Promise<Fields>((resolve, reject) => {
        pending = { event, resolve, reject };
        if (data) send(data);
      });
    } finally {
      clearTimeout(timer);
    }
  }
  control.signal.addEventListener("abort", interrupt, { once: true });
  async function close() {
    ending = true;
    control.signal.removeEventListener("abort", interrupt);
    interrupt();
    const timer = setTimeout(() => child.kill(), 1500);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
      lines.close();
    }
  }
  return { ask, close };
}

export async function withLocalApproval<T>(control: UiControl, work: (host: LocalApproval) => Promise<T>) {
  const browser = control.request.task.target.mode === "browser";
  let sequence = 0;
  const { ask, close } = openDialog(control);
  try {
    return await work({
      async launch() {
        check(browser);
        await ask("launch", prompt(control));
      },
      async bind(pid) {
        check(browser === (pid !== undefined));
        const { target } = await ask("bound", browser ? { op: "select", pid } : prompt(control));
        check(
          object(target) &&
            typeof target.pid === "number" &&
            Number.isSafeInteger(target.pid) &&
            target.pid > 0 &&
            (!browser || target.pid === pid) &&
            typeof target.window_id === "number" &&
            Number.isSafeInteger(target.window_id) &&
            target.window_id > 0 &&
            typeof target.title === "string" &&
            target.title.length > 0 &&
            target.title.length <= 255 &&
            typeof target.start === "string" &&
            typeof target.name === "string" &&
            typeof target.version === "string",
        );
        return {
          pid: target.pid,
          window_id: target.window_id,
          title: target.title,
          start: target.start,
          name: target.name,
          version: target.version,
        };
      },
      async check() {
        const result = await ask("checked", { op: "check", sequence: ++sequence });
        check(result.sequence === sequence);
        control.check();
      },
      async releaseBrowser() {
        check(browser && control.step === "verified");
        const result = await ask("released", { op: "releaseBrowser", sequence: ++sequence });
        check(result.sequence === sequence);
        control.check();
      },
    });
  } finally {
    await close();
  }
}
