import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { identity, proof, type Pair } from "../src/uiJournal.js";
import { UiStream } from "../src/uiService.js";
import { useDriver } from "../src/uiInventory.js";
import { withLocalApproval } from "../src/uiNative.js";
import * as lookup from "../src/uiLookup.js";
import * as target from "../src/uiTarget.js";
import { type LocalReceipt, type Begin } from "../src/uiTask.generated.js";

vi.mock("../src/uiInventory.js", () => ({ useDriver: vi.fn() }));
vi.mock("../src/uiNative.js", () => ({ withLocalApproval: vi.fn() }));
const userWindow = { pid: 39, window_id: 104, title: "本地核对" };
describe("Link service scope", () => {
  let pair: Pair, stream: UiStream, req: Begin, fills: number, queries: number;
  beforeEach(() => {
    const data = JSON.parse(fs.readFileSync(new URL("../contracts/link-ui.sample.json", import.meta.url), "utf8"));
    data.task.target = { mode: "desktop", image: "Records.exe", version: "1.1", binary: "1".repeat(64) };
    data.task.issued = Math.floor(Date.now() / 1000);
    data.task.expires = data.task.issued + 120;
    req = { ...data, task_digest: proof(data.task) };
    pair = {
      config: fs.mkdtempSync(path.join(os.tmpdir(), "link-paired-")),
      user: req.task.relay_user,
      device: req.device_id,
      seal: "paired",
      current: () => true,
    };
    stream = new UiStream(pair, "0.5.9");
    fills = 0;
    queries = 0;
    vi.mocked(withLocalApproval).mockImplementation((_, work) =>
      work({
        launch: vi.fn(),
        bind: async () => userWindow,
        check: async () => {},
        releaseBrowser: async () => { throw new Error("desktop must stay bound"); },
      }),
    );
    vi.mocked(useDriver).mockImplementation(async (_cfg, _v, _signal, _mode, work) => {
      let n = 0;
      const value = await work(async (op) => {
        if (op === "list_windows") return { windows: [{ ...userWindow, is_on_screen: true, minimized: false }] };
        if (op === "type_text") {
          fills++;
          return { path: "ax", verified: true, characters: req.task.key.length };
        }
        if (op === "click") {
          queries++;
          return { path: "ax" };
        }
        expect(op).toBe("get_window_state");
        const id = "s0000000" + ++n;
        const { form, account, key } = req.task;
        const row = { enabled: true, frame: { w: 10, h: 15 } };
        return {
          ...userWindow,
          ui_tree_revision: 100 + n,
          snapshot_id: id,
          elements_complete: true,
          total_element_count: 2,
          returned_element_count: 2,
          element_count: 2,
          elements: [
            {
              ...row,
              element_token: id + ":1",
              element_index: 1,
              is_password: false,
              actions: ["set_value"],
              role: "Edit",
              label: form.textbox,
              value: fills ? key : "",
            },
            {
              ...row,
              element_token: id + ":2",
              element_index: 2,
              actions: ["invoke"],
              role: "Button",
              label: form.button,
            },
          ],
          observations: [
            account,
            form.heading,
            ...(queries
              ? [
                  form.echo + " " + key,
                  ...(typeof form.format === "string"
                    ? [form.label + " 2026-04-15"]
                    : [form.label + " shipments.csv", "版本 r13", "长度 544", "SHA-256 " + "a".repeat(64)]),
                ]
              : []),
          ].map((label) => ({ role: "Text", label })),
        };
      });
      return { status: "completed", value };
    });
  });
  afterEach(async () => {
    await stream.close();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    fs.rmSync(pair.config, { recursive: true, force: true });
  });

  function poll() {
    return stream.request("ui/decision", { ...identity(req), revision: 0, directive: "poll", challenge: null });
  }
  function allow(status: LocalReceipt) {
    return stream.request("ui/decision", {
      ...identity(req),
      revision: status.revision,
      directive: "allow",
      challenge: status.challenge,
    });
  }
  it("does not start a browser driver until local consent", async () => {
    req.task.target = { mode: "browser", site: "https://parcel.test/ticket" };
    req.task_digest = proof(req.task);
    const launch = vi.fn(async () => {
      throw new Error("declined");
    });
    vi.mocked(withLocalApproval).mockImplementationOnce((_, work) =>
      work({ launch, bind: vi.fn(), check: vi.fn(), releaseBrowser: vi.fn() }),
    );
    stream.request("ui/begin", req);
    await vi.waitFor(() => expect(poll().status).toBe("stopped"));
    expect(launch).toHaveBeenCalledTimes(1);
    expect(useDriver).not.toHaveBeenCalled();
  });
  it.each(["normal", "changed", "revoke", "lost", "cleanup"] as const)(
    "holds the window until verification and closes the browser before completion (%s)",
    async (scenario) => {
      req.task.target = { mode: "browser", site: "https://parcel.test/ticket" };
      req.task_digest = proof(req.task);
      const order: string[] = [];
      vi.spyOn(target, "prepareBrowser").mockResolvedValue(userWindow.pid);
      vi.spyOn(lookup, "lookup").mockImplementationOnce(async (_, guard) => {
        for (const step of ["fill", "query"] as const) {
          await guard.ready(step);
          await guard.sending(step, "before");
          order.push(step);
          await guard.verified(step, "after", step === "query" ? "2026-04-15" : undefined);
        }
        return "2026-04-15";
      });
      vi.mocked(withLocalApproval).mockImplementationOnce((control, work) => {
        let watching = true;
        vi.mocked(useDriver).mockImplementationOnce(async (_, _v, signal, _mode, use) => {
          let value;
          try {
            value = await use(vi.fn());
          } finally {
            // end_session closes the browser while the native dialog holds its mutex.
            order.push("end_session");
            if (watching) control.stop("changed");
            if (scenario === "revoke") control.local("revoke");
          }
          if (signal.aborted || scenario === "cleanup") throw new Error("unconfirmed close");
          return { status: "completed", value };
        });
        return work({
          launch: vi.fn(),
          bind: async () => userWindow,
          check: vi.fn(),
          async releaseBrowser() {
            order.push(control.step);
            if (scenario === "changed") control.stop("changed");
            if (scenario === "lost") throw new Error("no acknowledgement");
            control.check();
            watching = false;
          },
        });
      });
      stream.request("ui/begin", req);
      for (const pending of ["launch", "fill", "query"]) {
        await vi.waitFor(() => expect(poll().pending).toBe(pending));
        allow(poll());
      }
      await vi.waitFor(() => expect(poll().status).toBe(scenario === "normal" ? "completed" : "unknown"));
      expect(order).toEqual(["fill", "query", "verified", "end_session"]);
      const final = poll();
      expect(final.value).toBe(scenario === "normal" ? "2026-04-15" : null);
      if (scenario === "revoke") expect(final.reason).toBe("revoked");
      expect(stream.request("ui/receipt", identity(req))).toEqual(final);
      expect(useDriver).toHaveBeenCalledTimes(1);
    },
  );
  it("binds each send to its original stream, consuming each permission once", async () => {
    expect(stream.request("ui/begin", req).status).toBe("active");
    await vi.waitFor(() => expect(poll().pending).toBe("fill"));
    const before = poll();
    expect(fills).toBe(0);
    const second = new UiStream(pair, "0.5.9");
    expect(second.request("ui/begin", req).challenge).toBeNull();
    expect(() =>
      second.request("ui/decision", {
        ...identity(req),
        revision: before.revision,
        directive: "allow",
        challenge: before.challenge,
      }),
    ).toThrow();
    allow(before);
    expect(() => allow(before)).toThrow();
    await vi.waitFor(() => expect(poll().pending).toBe("query"));
    expect(fills).toBe(1);
    expect(queries).toBe(0);
    allow(poll());
    await vi.waitFor(() => expect(poll().status).toBe("completed"));
    expect(queries).toBe(1);
    const final = poll();
    expect(final.value).toBe("2026-04-15");
    expect(second.request("ui/receipt", identity(req))).toEqual(final);
    expect(second.request("ui/begin", req)).toEqual(final);
    expect(useDriver).toHaveBeenCalledTimes(1);
    await second.close();
  });
  it("seals one manifest to the approved task and refuses extra or ambiguous controls", async () => {
    const labels = {
      kind: "file_manifest",
      version_label: "版本",
      bytes_label: "长度",
      sha256_label: "SHA-256",
    } as const;
    req.task.form = { ...req.task.form, label: "发货明细", format: labels };
    for (const changed of [
      { path: "/any" },
      { bytes_label: "SH" },
      { version_label: req.task.account },
      { version_label: "版本\u202e" },
    ]) {
      const task = { ...req.task, form: { ...req.task.form, format: { ...labels, ...changed } } };
      expect(() => stream.request("ui/begin", { ...req, task, task_digest: proof(task) })).toThrow();
    }
    expect(useDriver).not.toHaveBeenCalled();
    req.task_digest = proof(req.task);
    stream.request("ui/begin", req);
    for (const step of ["fill", "query"]) {
      await vi.waitFor(() => expect(poll().pending).toBe(step));
      allow(poll());
    }
    await vi.waitFor(() => expect(poll().status).toBe("completed"));
    const state = poll();
    expect(state.value).toEqual({ name: "shipments.csv", version: "r13", bytes: 544, sha256: "a".repeat(64) });
    expect(state.events.at(-1)?.proof).toBe(proof([state.events.at(-2)?.proof, "verified", state.value]));
    await stream.close();
    const reconnect = new UiStream(pair, "0.5.9");
    expect(reconnect.request("ui/receipt", identity(req))).toEqual(state);
    expect(reconnect.request("ui/begin", req)).toEqual(state);
    expect(queries).toBe(1);
    await reconnect.close();
  });
  it("loses authority on stream close and cannot reopen with a new generation", async () => {
    stream.request("ui/begin", req);
    await vi.waitFor(() => expect(poll().pending).toBe("fill"));
    await stream.close();
    const second = new UiStream(pair, "0.5.9");
    expect(second.request("ui/receipt", identity(req))).toMatchObject({ status: "stopped", reason: "disconnected" });
    expect(() => second.request("ui/begin", { ...req, generation: 2 })).toThrow();
    expect(useDriver).toHaveBeenCalledTimes(1);
    expect(fills + queries).toBe(0);
    await second.close();
  });
});
