import { describe, expect, it } from "vitest";
import { inventory } from "../src/uiInventory.generated.js";
import { type Call, type Fields, windowSession } from "../src/uiChannel.js";

function fixture(patch: Fields = {}, result: Fields = { windows: [] }) {
  const calls: string[] = [];
  let current = "";
  async function exchange(raw: object) {
    const frame = raw as { id: number; method: string; params: { name: string; arguments: Fields } };
    const { name, arguments: args } = frame.params;
    expect(frame.method).toBe("tools/call");
    expect(frame.id).toBe(calls.length + 3);
    calls.push(name);
    const session = args.session;
    if (name === "start_session") current = String(session);
    expect(session).toBe(current);
    const structuredContent =
      name === "start_session"
        ? {
            active: true,
            revived: false,
            session,
            desktop_capture_authorized: false,
            desktop_unlocked: false,
            effective_scope: "window",
            ...patch,
          }
        : name === "end_session"
          ? { active: false, session }
          : result;
    return JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { content: [], structuredContent } });
  }
  return { calls, exchange };
}
const tools = Object.keys(inventory.tools);
const win = { pid: 19, window_id: 21 };

describe("window session", () => {
  it("rejects a changed session in either the result or a suggested read", async () => {
    for (const result of [{ session: "different" }, { next_call: { arguments: { session: "different" } } }]) {
      const { exchange, calls } = fixture({}, result);
      await expect(windowSession(exchange, tools, (call) => call("list_windows", { pid: win.pid }))).rejects.toThrow();
      expect(calls).toEqual(["start_session", "list_windows", "end_session"]);
    }
  });
  it("shares a fresh private handle only for this reviewed transaction", async () => {
    const { exchange, calls } = fixture();
    let stale!: Call;
    await windowSession(exchange, tools, async (call) => {
      stale = call;
      await call("list_windows", { pid: win.pid });
      await call("get_window_state", { ...win, ...inventory.views.get_window_state });
      await call("get_browser_state", win);
      await call("get_browser_state", { target_id: "t.1", tab_id: "t.2", ...inventory.views.get_browser_state });
    });
    await expect(stale("list_windows", { pid: win.pid })).rejects.toThrow();
    expect(calls).toEqual([
      "start_session",
      "list_windows",
      "get_window_state",
      "get_browser_state",
      "get_browser_state",
      "end_session",
    ]);
  });

  it("permits one isolated launch only, never attachment or profile reuse", async () => {
    const { exchange, calls } = fixture();
    await windowSession(exchange, tools, async (call) => {
      for (const extra of [
        { pid: 21 },
        { window_id: 32 },
        { strategy: { kind: "existing_profile" } },
        { profile: { mode: "isolated_named" } },
        { profile: { mode: "isolated_new", name: "mine" } },
        { allow_launch: false },
        { url: "https://example.org" },
      ])
        await expect(call("browser_prepare", { ...inventory.prepare, ...extra })).rejects.toThrow();
      await call("browser_prepare", inventory.prepare);
      await expect(call("browser_prepare", inventory.prepare)).rejects.toThrow();
    });
    expect(calls).toEqual(["start_session", "browser_prepare", "end_session"]);
  });

  it("rejects revival and desktop-wide state", async () => {
    for (const patch of [
      { revived: true },
      { active: false },
      { desktop_capture_authorized: true },
      { desktop_unlocked: true },
      { session: "another" },
      { effective_scope: "desktop" },
    ]) {
      const { exchange, calls } = fixture(patch);
      await expect(windowSession(exchange, tools, async () => true)).rejects.toThrow();
      expect(calls).toEqual(["start_session", "end_session"]);
    }
  });

  it("blocks screenshots, unscoped enumeration, coordinate input, text submit and tool injection before send", async () => {
    const { exchange, calls } = fixture();
    await windowSession(exchange, tools, async (call) => {
      for (const [name, args] of [
        ["list_windows", {}],
        ["list_windows", { pid: -1 }],
        ["list_windows", { pid: 2, session: "foreign" }],
        ["get_window_state", { ...win, ...inventory.views.get_window_state, include_screenshot: true }],
        ["get_window_state", { ...win, ...inventory.views.get_window_state, tree_format: "markdown" }],
        ["click", { ...win, x: 2, y: 4 }],
        ["click", { ...win, element_token: "s00000001:1" }],
        [
          "get_browser_state",
          { target_id: "a", tab_id: "b", ...inventory.views.get_browser_state, include_screenshot: true },
        ],
        ["browser_click", { target_id: "a", tab_id: "b", ref: "r", url: "example.org" }],
        ["browser_type", { target_id: "a", tab_id: "b", ref: "r", text: "X\n", replace: false }],
        ["type_text", { ...win, element_token: "s00000001:1", ui_tree_revision: 9, text: "s\u001b" }],
        ["start_session", {}],
        ["end_session", {}],
        ["hotkey", {}],
        ["run_script", {}],
      ] as [Parameters<Call>[0], Fields][])
        await expect(call(name, args)).rejects.toThrow();
    });
    expect(calls).toEqual(["start_session", "end_session"]);
  });

  it("does not accept an ambiguous error flag, screen content or non-text evidence", async () => {
    for (const extra of [
      { isError: null },
      { isError: true },
      { content: [{ type: "image" }] },
      { content: [{ type: "text" }] },
      { structuredContent: { screenshot: {} } },
    ]) {
      const { exchange, calls } = fixture();
      await expect(
        windowSession(
          async (request) => {
            const message = JSON.parse(await exchange(request));
            if (calls.at(-1) === "list_windows") Object.assign(message.result, extra);
            return JSON.stringify(message);
          },
          tools,
          (call) => call("list_windows", { pid: win.pid }),
        ),
      ).rejects.toThrow("Unverified local response");
      expect(calls).toEqual(["start_session", "list_windows", "end_session"]);
    }
  });

  it("never repeats an interrupted input or returns its private data", async () => {
    const { exchange, calls } = fixture();
    await expect(
      windowSession(
        async (request) => {
          const result = await exchange(request);
          if (calls.at(-1) === "click") throw new Error("lost");
          return result;
        },
        tools,
        async (call) => call("click", { ...win, element_token: "s00000001:1", ui_tree_revision: 12 }),
      ),
    ).rejects.toThrow("lost");
    expect(calls).toEqual(["start_session", "click", "end_session"]);
  });
});
