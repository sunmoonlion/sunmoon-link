import { object, type Call, type Fields } from "./uiChannel.js";
import { inventory } from "./uiInventory.generated.js";
import { browserView, desktopView, type Form, verifyView, type View } from "./uiReadback.js";
import { bindTab, checkWindow, type LocalWindow, requireTarget } from "./uiTarget.js";

export type Surface = { mode: "browser"; preparedPid: number; site: string } | { mode: "desktop" };

type Readback = NonNullable<ReturnType<typeof verifyView>>;

export type Input = "fill" | "query";
export interface LocalGuard {
  // Must fail on lost focus, session change, revocation, or a stale operation.
  check(): Promise<void>;
  ready(input: Input): Promise<void>;
  // The original action number and intended effect are durable before input.
  sending(input: Input, revision: string): Promise<void>;
  verified(input: Input, revision: string, value?: Readback): Promise<void>;
}

function browserDelivery(receipt: Fields, count: number, click: boolean) {
  const delivery = receipt.delivery;
  const fields = ["delivery", "route", "effect", "evidence", "summary"];
  if (click) fields.push("escalation", "hint", "next_call");
  requireTarget(
    Object.keys(receipt).every((name) => fields.includes(name)) &&
      object(delivery) &&
      Object.keys(delivery).every((name) => name === "mode" || name === "delivered_count") &&
      delivery.mode === "background" &&
      receipt.route === "trusted_input" &&
      ((click && !("delivered_count" in delivery)) || delivery.delivered_count === count) &&
      Array.isArray(receipt.evidence) &&
      receipt.evidence.length > 0 &&
      receipt.evidence.every(
        (item) =>
          object(item) &&
          Object.keys(item).every((key) => key === "kind" || key === "detail") &&
          item.kind === "value_readback" &&
          typeof item.detail === "string" &&
          !!item.detail.trim(),
      ),
  );
  return receipt.evidence;
}

function browserTyped(receipt: Fields, key: string) {
  const evidence = browserDelivery(receipt, key.length, false);
  requireTarget(
    receipt.effect === "confirmed" &&
      evidence.every(
        (item) => object(item) && item.kind === "value_readback" && item.detail === "the field contains the typed text",
      ),
  );
}

function browserClicked(receipt: Fields, target: Fields) {
  browserDelivery(receipt, 1, true);
  const next = receipt.next_call;
  if ("next_call" in receipt) {
    const expected: Fields = {
      tab_id: target.tab_id,
      target_id: target.target_id,
      ...inventory.views.get_browser_state,
    };
    requireTarget(
      object(next) &&
        Object.keys(next).every((key) => key === "tool" || key === "arguments") &&
        next.tool === "get_browser_state" &&
        object(next.arguments) &&
        Object.entries(next.arguments).every(
          ([key, value]) => key === "session" || (Object.hasOwn(expected, key) && expected[key] === value),
        ) &&
        next.arguments.tab_id === target.tab_id &&
        next.arguments.target_id === target.target_id,
    );
  }
  if ("escalation" in receipt) {
    const hint = receipt.escalation;
    requireTarget(
      receipt.effect === "unverifiable" &&
        object(hint) &&
        Object.keys(hint).every((key) => key === "reason" || key === "target") &&
        hint.reason === "effect_unconfirmed" &&
        hint.target === "page",
    );
  }
  // Cua 0.76.8 often leaves a click unverifiable even after the page updates.
  // Delivery is not a business result; the later snapshot still has to match.
  requireTarget(receipt.effect === "confirmed" || receipt.effect === "unverifiable");
}

// An accessibility action must refer to exactly the approved window and
// control whenever the driver echoes their identifiers.
function desktopDelivery(receipt: Fields, target: Fields, typed?: number) {
  const expected: Fields = { ...target, path: "ax", status: "ok", verified: true };
  if (typed !== undefined) expected.characters = typed;
  requireTarget(
    receipt.path === "ax" &&
      Object.entries(receipt).every(([key, value]) => Object.hasOwn(expected, key) && expected[key] === value) &&
      (typed === undefined || (receipt.characters === typed && receipt.verified === true)),
  );
}

async function fill(call: Call, browser: boolean, view: View, key: string) {
  const { args } = view.input;
  if (browser) {
    const result = await call("browser_type", { ...args, text: key, replace: false });
    browserTyped(result, key);
  } else {
    const result = await call("type_text", { ...args, text: key });
    desktopDelivery(result, args, key.length);
  }
}

async function submit(call: Call, browser: boolean, view: View) {
  if (browser) {
    const result = await call("browser_click", view.submit.args);
    browserClicked(result, view.submit.args);
  } else {
    const result = await call("click", view.submit.args);
    // An accepted UIA Invoke alone does not establish a business result.
    desktopDelivery(result, view.submit.args);
  }
}

export async function lookup(
  call: Call,
  guard: LocalGuard,
  window: LocalWindow,
  surface: Surface,
  form: Form,
  key: string,
): Promise<Readback> {
  requireTarget(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(key));
  const checked: Call = async (name, args) => {
    await guard.check();
    return call(name, args);
  };
  await checkWindow(checked, window);
  const tab = surface.mode === "browser" ? await bindTab(checked, window, surface.preparedPid, surface.site) : null;
  const seen = new Set<string>();
  async function observe() {
    const view =
      surface.mode === "browser" && tab
        ? await browserView(checked, tab, surface.site)
        : await desktopView(checked, window);
    requireTarget(!seen.has(view.revision));
    seen.add(view.revision);
    await guard.check();
    return view;
  }
  await guard.ready("fill");
  const first = await observe();
  verifyView(first, form, key, "empty");
  await guard.sending("fill", first.revision);
  await fill(checked, !!tab, first, key);
  await checkWindow(checked, window);
  const filled = await observe();
  verifyView(filled, form, key, "filled");
  await guard.verified("fill", filled.revision);
  // Reacquire the controls after the receipt write. Never cache one for a
  // future user decision, or proceed on the strength of an earlier read.
  await guard.ready("query");
  const before = await observe();
  verifyView(before, form, key, "filled");
  await guard.sending("query", before.revision);
  await submit(checked, !!tab, before);
  await checkWindow(checked, window);
  const after = await observe();
  const value = verifyView(after, form, key, "result");
  requireTarget(value !== undefined);
  await guard.verified("query", after.revision, value);
  return value;
}
