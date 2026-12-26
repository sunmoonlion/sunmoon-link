import { describe, expect, it } from "vitest";
import type { Call, Fields } from "../src/uiChannel.js";
import type { Form } from "../src/uiReadback.js";
import { type LocalGuard, lookup } from "../src/uiLookup.js";
import { prepareBrowser } from "../src/uiTarget.js";
import { inventory } from "../src/uiInventory.generated.js";

const window = { pid: 31, window_id: 3021, title: "订单进度" };
const form = {
  account: "测试员工 7",
  heading: "收货核对",
  textbox: "单号",
  button: "查收货",
  echo: "订单",
  label: "签收日期",
  format: "date",
} as const;
const key = "WEB92";
const url = "https://parcel.test/ticket";
const tab = {
  target_id: "bt-20dfe821-7b29-4938-8b9f-d2b1e347a4c4",
  tab_id: "tab-d58337c9-a3cf-404e-8276-04f1e8eff90e",
};
const launch = {
  status: "ok",
  action: "launched_isolated_browser",
  prepared_pid: 31,
  prepared: true,
  attachment: null,
  endpoint_ownership: { owner_pid: 31, method: "spawned_by_driver" },
  lifecycle: { owner: "session", process_ends_with_session: true, profile_persists_after_session: false },
  side_effects: { launched_browser: true, created_profile: true, copied_profile_data: false },
};
const fresh = { mode: "browser", preparedPid: 31, site: url } as const;
const app = { mode: "desktop" } as const;

const manifest = {
  ...form,
  label: "发货明细",
  format: { kind: "file_manifest", version_label: "文件版本", bytes_label: "字节数", sha256_label: "SHA-256" },
} as const;
const file = {
  name: "shipments.csv",
  version: "r13",
  bytes: 544,
  sha256: "c69056675267b8c936480a3123426540ce092daf463bb5a00f032a80c0359f60",
};
const metadata = ["发货明细 " + file.name, "文件版本 " + file.version, "字节数 544", "SHA-256 " + file.sha256];

function harness(
  adapt: (result: any, count: number, op: string) => void = () => {},
  result: string[] = [form.label + " 2026-05-04"],
) {
  let snapshot = 0,
    typed = false,
    submitted = false,
    cancelled = false;
  const sent: string[] = [],
    events: string[] = [];
  const guard: LocalGuard = {
    async ready() {},
    async check() {
      if (cancelled) throw new Error("taken over");
    },
    async sending(step) {
      events.push("send " + step);
    },
    async verified(step, _, value) {
      events.push("verified " + step + (value ? " " + value : ""));
    },
  };
  function reply(name: string, args: Fields): Fields {
    if (name === "list_windows") return { windows: [{ ...window, is_on_screen: true, minimized: false }] };
    if (name === "get_browser_state" && "pid" in args)
      return {
        status: "ok",
        mode: "bind",
        binding_quality: "exact",
        mutation_allowed: true,
        binding_route: "native_cdp_window",
        endpoint_access_class: "driver_owned",
        endpoint_transport: "legacy_json_version",
        target_id: tab.target_id,
        tabs: [{ tab_id: tab.tab_id, url, active: true }],
      };
    const text: string[] = [form.heading, form.account];
    if (submitted) text.push(form.echo + " " + key, ...result);
    if (name === "get_browser_state") {
      expect(args).toEqual({ ...tab, ...inventory.views.get_browser_state });
      const id = "p" + ++snapshot;
      const row = (i: number, role: string, name: string, actions: string[] = []) => ({
        ref: id + ":" + i,
        role,
        name,
        actions,
        frame: "main",
        states: {},
        visibility: "in_viewport",
      });
      return {
        status: "ok",
        mode: "snapshot",
        ...tab,
        page: { url },
        snapshot: {
          id,
          format: "semantic_v2",
          complete: true,
          continuation: null,
          omitted: { budget: 0, unprovable_frame: 0 },
        },
        refs: [
          { ...row(1, "textbox", form.textbox, ["type"]), value: typed ? key : "" },
          row(2, "button", form.button, ["click"]),
          { ...row(90, "generic", "", ["type"]), visibility: "unknown" },
        ],
        content_refs: [
          ...text.map((t, i) => row(i + 3, "statictext", t)),
          { ...row(91, "generic", ""), visibility: "no_layout" },
        ],
      };
    }
    const win = { pid: window.pid, window_id: window.window_id };
    if (name === "get_window_state") {
      expect(args).toEqual({ ...win, ...inventory.views.get_window_state });
      const id = "s0000000" + ++snapshot;
      const row = (i: number, role: string, label: string, action: string) => ({
        element_token: id + ":" + i,
        element_index: i,
        role,
        label,
        actions: [action],
        enabled: true,
        frame: { w: 28, h: 20 },
      });
      return {
        ...win,
        snapshot_id: id,
        ui_tree_revision: 20 + snapshot,
        elements_complete: true,
        element_count: 2,
        total_element_count: 2,
        returned_element_count: 2,
        elements: [
          { ...row(1, "Edit", form.textbox, "set_value"), is_password: false, value: typed ? key : "" },
          row(2, "Button", form.button, "invoke"),
        ],
        observations: text.map((label) => ({ role: "Text", label })),
      };
    }
    sent.push(name);
    const isType = name === "browser_type" || name === "type_text";
    if (isType) {
      expect(typed).toBe(false);
      expect(args.text).toBe(key);
      typed = true;
    } else {
      expect(submitted).toBe(false);
      expect(typed).toBe(true);
      submitted = true;
    }
    const step = isType ? "1:1" : "3:2";
    if (name === "click" || name === "type_text") {
      expect(args.element_token).toBe("s0000000" + step);
      expect(args.ui_tree_revision).toBe(snapshot + 20);
      return isType ? { path: "ax", verified: true, characters: key.length } : { path: "ax" };
    }
    expect(args.ref).toBe("p" + step);
    return isType
      ? {
          effect: "confirmed",
          route: "trusted_input",
          delivery: { mode: "background", delivered_count: key.length },
          evidence: [{ kind: "value_readback", detail: "the field contains the typed text" }],
          summary: "typed " + key.length + " char(s)",
        }
      : {
          effect: "unverifiable",
          route: "trusted_input",
          delivery: { mode: "background" },
          evidence: [{ kind: "value_readback", detail: "bounded semantic target state remained unchanged" }],
          escalation: { reason: "effect_unconfirmed", target: "page" },
          hint: "Read the page again with get_browser_state",
          next_call: { tool: "get_browser_state", arguments: { ...tab } },
          summary: "clicked; application effect is unverifiable",
        };
  }
  const call: Call = async (name, args) => {
    const value = reply(name, args);
    adapt(value, snapshot, name);
    return value;
  };
  return {
    guard,
    sent,
    events,
    cancel: () => {
      cancelled = true;
    },
    run: (mode: typeof fresh | typeof app, spec: Form = form) => lookup(call, guard, window, mode, spec, key),
  };
}

describe("local form evidence", () => {
  it("requires a fresh driver-owned process and temporary profile", async () => {
    expect(
      await prepareBrowser(async (name, args) => {
        expect(name).toBe("browser_prepare");
        expect(args).toEqual(inventory.prepare);
        return launch;
      }),
    ).toBe(31);
    for (const change of [
      { attachment: {} },
      { action: "already_prepared" },
      { prepared_pid: 19 },
      { side_effects: { ...launch.side_effects, copied_profile_data: true } },
      { lifecycle: { ...launch.lifecycle, profile_persists_after_session: true } },
    ])
      await expect(prepareBrowser(async () => ({ ...launch, ...change }))).rejects.toThrow();
  });

  for (const mode of [fresh, app]) {
    it("verifies one " + mode.mode + " listing without an export or file read", async () => {
      const h = harness(undefined, metadata);
      expect(await h.run(mode, manifest)).toEqual(file);
      expect(h.sent).toEqual(mode === app ? ["type_text", "click"] : ["browser_type", "browser_click"]);
      await expect(harness(undefined, metadata).run(mode)).rejects.toThrow();
      await expect(harness().run(mode, manifest)).rejects.toThrow();
    });
    it("stops " + mode.mode + " on missing, ambiguous or unsafe source fields", async () => {
      for (const invalid of [
        metadata.slice(0, 3),
        [...metadata, metadata[0]],
        [...metadata, "路径 D:/orders"],
        [metadata[0], metadata[1], metadata[2], metadata[1]],
        ...["../file", "ORDERS..csv", "arguments.JSON", "LPT1.txt", "D:/orders"].map((name) => [
          "发货明细 " + name,
          ...metadata.slice(1),
        ]),
        metadata.with(1, "文件版本 "),
        metadata.with(3, "SHA-256 unknown"),
        ...["0", "0544", "5e3", "524289"].map((n) => metadata.with(2, "字节数 " + n)),
      ]) {
        const h = harness(undefined, invalid);
        await expect(h.run(mode, manifest)).rejects.toThrow();
        expect(h.sent).toHaveLength(2);
      }
    });

    it("matches fresh " + mode.mode + " controls for each input and verifies the actual result", async () => {
      const h = harness();
      expect(await h.run(mode)).toBe("2026-05-04");
      expect(h.sent).toEqual(mode === app ? ["type_text", "click"] : ["browser_type", "browser_click"]);
      expect(h.events).toEqual(["send fill", "verified fill", "send query", "verified query 2026-05-04"]);
    });

    if (mode === fresh) {
      it("refuses a browser receipt that still uses the pre-0.76.8 action fields", async () => {
        const typed = harness((data, _, op) => {
          if (op === "browser_type") {
            for (const name of Object.keys(data)) delete data[name];
            Object.assign(data, {
              status: "ok",
              ...tab,
              ref: "p1:1",
              frame: "main",
              mode: "insert_text",
              requested_chars: key.length,
              delivered_chars: key.length,
              replace: false,
              enter_pressed: false,
            });
          }
        });
        await expect(typed.run(fresh)).rejects.toThrow();
        expect(typed.sent).toEqual(["browser_type"]);
        expect(typed.events.join("|")).not.toContain("verified fill");
        const clicked = harness((data, _, op) => {
          if (op === "browser_click") {
            for (const name of Object.keys(data)) delete data[name];
            Object.assign(data, {
              status: "ok",
              ...tab,
              ref: "p3:2",
              frame: "main",
              route: "trusted",
              delivery_mode: "background",
            });
          }
        });
        await expect(clicked.run(fresh)).rejects.toThrow();
        expect(clicked.sent).toEqual(["browser_type", "browser_click"]);
        expect(clicked.events.join("|")).not.toContain("verified query");
      });

      it("refuses a browser type that did not confirm the field, and a click that was not delivered", async () => {
        for (const patch of [
          (data: Fields, op: string) => {
            if (op === "browser_type") data.effect = "unverifiable";
          },
          (data: Fields, op: string) => {
            if (op === "browser_type" && data.delivery && typeof data.delivery === "object")
              (data.delivery as Fields).delivered_count = 1;
          },
          (data: Fields, op: string) => {
            if (op === "browser_click") data.effect = "refused";
          },
          (data: Fields, op: string) => {
            if (op === "browser_click") data.route = "dom";
          },
          (data: Fields, op: string) => {
            if (op === "browser_click" && data.delivery && typeof data.delivery === "object")
              (data.delivery as Fields).mode = "foreground";
          },
        ]) {
          const h = harness((data, _, op) => patch(data, op));
          await expect(h.run(fresh)).rejects.toThrow();
          expect(h.events.join("|")).not.toContain("verified query");
        }
      });
    }

    it("stops before the next " + mode.mode + " input on local takeover", async () => {
      const h = harness();
      h.guard.sending = async (input) => {
        if (input === "query") h.cancel();
      };
      await expect(h.run(mode)).rejects.toThrow("taken over");
      expect(h.sent).toHaveLength(1);
    });

    it("never repeats a lost " + mode.mode + " input or attributes a stale result", async () => {
      for (const change of ["lost fill", "lost query", "wrong result", "changed account", "invalid date"]) {
        const h = harness((data, n, op) => {
          if (change === "lost fill" && ["type_text", "browser_type"].includes(op)) throw new Error("disconnect");
          if (change === "lost query" && ["click", "browser_click"].includes(op)) throw new Error("disconnect");
          const content = data.content_refs ?? data.observations;
          if (!content) return;
          const label = data.observations ? "label" : "name";
          if (n === 3 && change === "changed account") content[1][label] = "another person";
          if (n === 4 && change === "wrong result") content[2][label] = "订单 WEB93";
          if (n === 4 && change === "invalid date") content[3][label] = "签收日期 2026-02-29";
        });
        await expect(h.run(mode)).rejects.toThrow();
        expect(h.events.join("|")).not.toContain("verified query");
        expect(h.sent).toHaveLength(["lost fill", "changed account"].includes(change) ? 1 : 2);
      }
    });
  }

  it("refuses ambiguity, another profile, unrelated frames, and a replaced browser tab before input", async () => {
    for (const patch of [
      (x: any) => x.windows?.push(x.windows[0]),
      (x: any) => {
        if (x.windows) x.windows[0].minimized = true;
      },
      (x: any) => x.tabs?.push(x.tabs[0]),
      (x: any) => {
        x.endpoint_access_class = "existing_profile_approved";
      },
      (x: any) => {
        x.binding_quality = "heuristic";
      },
      (x: any) => {
        if (x.tabs) x.tabs[0].active = false;
      },
      (x: any) => {
        if (x.page) x.page.url = url + "?debug";
      },
      (x: any) => {
        if (x.refs) x.tab_id = "other";
      },
      (x: any) => {
        if (x.refs) x.refs[0].frame = "iframe";
      },
      (x: any) => {
        if (x.refs) x.refs[0].visibility = "page_occluded";
      },
      (x: any) => {
        if (x.refs) x.refs[0].states.disabled = true;
      },
      (x: any) => {
        if (x.snapshot) x.snapshot.complete = false;
      },
      (x: any) => {
        if (x.refs) x.refs[1].ref = "p00:88";
      },
      (x: any) => {
        if (x.content_refs) x.content_refs[1].name = "验证码";
      },
    ]) {
      const h = harness(patch);
      await expect(h.run(fresh)).rejects.toThrow();
      expect(h.sent).toHaveLength(0);
    }
  });

  it("refuses unknown, obscured, duplicate or protected application controls", async () => {
    for (const patch of [
      { is_password: true },
      { is_password: undefined },
      { in_web_content: true },
      { element_token: "s00000000:1" },
      { enabled: false },
      { frame: { w: 0, h: 10 } },
      { actions: [] },
      { role: "Button" },
      { value: "prefilled" },
    ]) {
      const h = harness((x) => {
        if (x.elements) Object.assign(x.elements[0], patch);
      });
      await expect(h.run(app)).rejects.toThrow();
      expect(h.sent).toHaveLength(0);
    }
  });
});

describe("Cua 0.76.8 browser input readback", () => {
  // Windows adds this reference alongside the original unnamed layout node
  // after typing. It has no value or label and is never an input target.
  function echo(data: any, change: Fields = {}) {
    data.refs.push({
      ...data.refs[2],
      ref: data.snapshot.id + ":92",
      role: "statictext",
      name: key,
      ...change,
    });
  }

  it("reads the typed value and clicks only the freshly observed button", async () => {
    for (const last of [2, 3, 4]) {
      const h = harness((data, n) => {
        if (data.refs && n >= 2 && n <= last) echo(data);
      });
      expect(await h.run(fresh)).toBe("2026-05-04");
      expect(h.sent).toEqual(["browser_type", "browser_click"]);
      expect(h.events).toEqual(["send fill", "verified fill", "send query", "verified query 2026-05-04"]);
    }
  });

  it("requires the same independent result fields for a file listing", async () => {
    const h = harness((data, n) => {
      if (data.refs && n >= 2) echo(data);
    }, metadata);
    expect(await h.run(fresh, manifest)).toEqual(file);
    expect(h.sent).toEqual(["browser_type", "browser_click"]);
  });

  it("rejects a premature, mismatched, visible, duplicated or actionable echo", async () => {
    for (const phase of [1, 2, 3, 4]) {
      for (const change of [
        { name: "" },
        { name: key + "X" },
        { name: "密码" },
        { label: key },
        { value: key },
        { visibility: "in_viewport" },
        { visibility: "no_layout" },
        { role: "link" },
        { actions: [] },
        { actions: ["click"] },
        { actions: ["type", "click"] },
        { frame: "other" },
        { states: { protected: true } },
        { states: { disabled: true } },
        { duplicate: true },
        { wrongInput: true },
      ]) {
        const h = harness((data, n) => {
          if (!data.refs || n !== phase) return;
          if ("duplicate" in change) {
            echo(data);
            echo(data, { ref: data.snapshot.id + ":93" });
          } else if ("wrongInput" in change) {
            data.refs[0].value = phase === 1 ? "" : "OTHER";
            echo(data);
          } else echo(data, change);
        });
        await expect(h.run(fresh)).rejects.toThrow();
        expect(h.sent).toEqual(phase === 1 ? [] : phase === 4 ? ["browser_type", "browser_click"] : ["browser_type"]);
      }
    }
  });
});

describe("unexpected controls and inconsistent action receipts", () => {
  it.each([
    ["dialog", "登录"],
    ["alertdialog", "确认提交"],
    ["generic", "验证码"],
    ["link", "确认付款"],
    ["iframe", ""],
    ["checkbox", "普通确认"],
  ])("stops before typing or clicking when %s appears", async (role, name) => {
    for (const phase of [1, 3]) {
      const h = harness((data, n) => {
        if (n === phase && data.refs)
          data.refs.push({
            ...data.refs[2],
            ref: data.snapshot.id + ":95",
            name,
            role,
            visibility: "in_viewport",
          });
      });
      await expect(h.run(fresh)).rejects.toThrow();
      expect(h.sent).toEqual(phase === 1 ? [] : ["browser_type"]);
    }
  });

  it("rejects an interactive or malformed content reference and sensitive page title", async () => {
    for (const patch of [
      (row: Fields) => Object.assign(row, { role: "rootwebarea", actions: ["click"] }),
      (row: Fields) => Object.assign(row, { role: ["generic"] }),
      (row: Fields) => Object.assign(row, { value: "确 认 提 交" }),
    ]) {
      const h = harness((data) => {
        if (data.content_refs) patch(data.content_refs.at(-1));
      });
      await expect(h.run(fresh)).rejects.toThrow();
      expect(h.sent).toHaveLength(0);
    }
    const h = harness((data) => {
      if (data.page) data.page.title = "Sign in";
    });
    await expect(h.run(fresh)).rejects.toThrow();
    expect(h.sent).toHaveLength(0);
  });
  it("does not drop a value behind an empty accessible name", async () => {
    const h = harness((data, n) => {
      if (n === 3 && data.content_refs) data.content_refs.at(-1).value = "请输入密码";
    });
    await expect(h.run(fresh)).rejects.toThrow();
    expect(h.sent).toEqual(["browser_type"]);
  });

  it.each([
    ["Pane", "请先登录"],
    ["CheckBox", "确认付款"],
    ["Dialog", "确认提交"],
  ])("stops at extra desktop %s", async (role, label) => {
    const h = harness((data, n) => {
      if (n !== 3 || !data.elements) return;
      data.elements.push({
        ...data.elements[1],
        role,
        label,
        element_index: 3,
        element_token: data.snapshot_id + ":3",
      });
      data.element_count = data.total_element_count = data.returned_element_count = 3;
    });
    await expect(h.run(app)).rejects.toThrow();
    expect(h.sent).toEqual(["type_text"]);
  });

  it("stops at a failed or misdirected desktop receipt without repeating input", async () => {
    for (const step of ["type_text", "click"]) {
      for (const patch of [{ status: "failed" }, { window_id: 999 }, { verified: false }, { element_token: "other" }]) {
        const h = harness((data, _, op) => {
          if (op === step) Object.assign(data, patch);
        });
        await expect(h.run(app)).rejects.toThrow();
        expect(h.sent).toEqual(step === "click" ? ["type_text", "click"] : ["type_text"]);
        expect(h.events.join("|")).not.toContain("verified query");
      }
    }
  });

  it("never follows a contradictory receipt even if the next view would match", async () => {
    for (const [step, patch] of [
      ["browser_type", { tab_id: "changed", target_id: "changed" }],
      ["browser_type", { enter_pressed: true }],
      ["browser_type", { status: "failed" }],
      [
        "browser_type",
        { evidence: [{ kind: "value_readback", detail: "the field contains the typed text", status: "failed" }] },
      ],
      ["browser_click", { evidence: [{ kind: "failed", detail: "blocked" }] }],
      ["browser_click", { status: "failed" }],
      ["browser_click", { next_call: { tool: "get_browser_state", arguments: { ...tab, include_screenshot: true } } }],
      ["browser_click", { next_call: { tool: "get_browser_state", arguments: { ...tab, window_id: 999 } } }],
      ["browser_click", { delivery: { mode: "background", delivered_count: 0 } }],
      ["browser_click", { next_call: { tool: "get_browser_state", arguments: { ...tab, tab_id: "other" } } }],
      ["browser_click", { escalation: { reason: "permission_denied", target: "page" } }],
    ] as const) {
      const h = harness((data, _, op) => {
        if (op === step) Object.assign(data, patch);
      });
      await expect(h.run(fresh)).rejects.toThrow();
      expect(h.sent).toEqual(step === "browser_type" ? ["browser_type"] : ["browser_type", "browser_click"]);
      expect(h.events.join("|")).not.toContain("verified query");
    }
  });
});
