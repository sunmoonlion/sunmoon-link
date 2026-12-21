import { type Call, type Fields } from "./uiChannel.js";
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

function browserReceipt(receipt: Fields, args: Fields) {
  requireTarget(
    receipt.status === "ok" &&
      !("dialog" in receipt) &&
      receipt.tab_id === args.tab_id &&
      receipt.target_id === args.target_id &&
      receipt.frame === "main" &&
      receipt.ref === args.ref,
  );
}

async function fill(call: Call, browser: boolean, view: View, key: string) {
  const { args } = view.input;
  if (browser) {
    const result = await call("browser_type", { ...args, text: key, replace: false });
    browserReceipt(result, args);
    requireTarget(
      result.replace === false &&
        result.enter_pressed === false &&
        result.mode === "insert_text" &&
        result.requested_chars === key.length &&
        result.delivered_chars === key.length,
    );
  } else {
    const result = await call("type_text", { ...args, text: key });
    requireTarget(result.path === "ax" && result.characters === key.length && result.verified === true);
  }
}

async function submit(call: Call, browser: boolean, view: View) {
  if (browser) {
    const result = await call("browser_click", view.submit.args);
    browserReceipt(result, view.submit.args);
    requireTarget(result.route === "trusted" && result.delivery_mode === "background");
  } else {
    const result = await call("click", view.submit.args);
    // An accepted UIA Invoke alone does not establish a business result.
    requireTarget(result.path === "ax");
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
