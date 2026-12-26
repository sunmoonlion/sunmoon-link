// Match a complete structured view. Handles never cross a snapshot or leave
// Link. Evidence sent to the original task contains no window or page text.
import { object, type Call, type Fields } from "./uiChannel.js";
import { isFileListing, type LookupForm } from "./uiTask.generated.js";
import { inventory } from "./uiInventory.generated.js";
import { type LocalWindow, type Tab, one, requireTarget, rows } from "./uiTarget.js";

export type Form = LookupForm & { account: string };

interface Control {
  label: string;
  args: Fields;
}
export interface View {
  text: string[];
  revision: string;
  input: Control & { value: string };
  submit: Control;
}

function distinct(rows: Fields[], key: string) {
  requireTarget(new Set(rows.map((row) => row[key])).size === rows.length);
}

function checkText(value: unknown): string {
  requireTarget(
    typeof value === "string" &&
      value.length <= 256 &&
      !/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/.test(value),
  );
  return value;
}

function screen(values: string[]) {
  requireTarget(
    !values.some((s) =>
      /验证码|登录|登陆|口令|付款|转账|支付|密码|确认提交|确认购买|captcha|password|sign-?in|log-?in|verifycode|verificationcode|payment|confirmsubmission|confirmpurchase/i.test(
        s.normalize("NFKC").replace(/\s+/g, ""),
      ),
    ),
  );
}

function description(row: Fields, field: "name" | "label") {
  const name = checkText(row[field] ?? "");
  const value = checkText(row.value ?? "");
  screen([name, value, checkText(row[field === "name" ? "label" : "name"] ?? "")]);
  return name || value;
}

function view(revision: string, text: string[], input: Control & { value: string }, submit: Control): View {
  return { revision, text, input, submit };
}

export async function browserView(call: Call, tab: Tab, site: string): Promise<View> {
  const state = await call("get_browser_state", { ...tab, ...inventory.views.get_browser_state });
  const { page, snapshot } = state;
  requireTarget(
    state.status === "ok" &&
      state.mode === "snapshot" &&
      state.target_id === tab.target_id &&
      state.tab_id === tab.tab_id &&
      object(page) &&
      page.url === site &&
      !("dialog" in state) &&
      object(snapshot) &&
      snapshot.format === "semantic_v2" &&
      snapshot.complete === true &&
      typeof snapshot.id === "string" &&
      /^p[0-9]+$/.test(snapshot.id) &&
      snapshot.continuation === null &&
      object(snapshot.omitted) &&
      snapshot.omitted.unprovable_frame === 0 &&
      snapshot.omitted.budget === 0,
  );
  screen([checkText(page.title ?? "")]);
  const controls = rows(state.refs),
    content = rows(state.content_refs);
  const all = [...controls, ...content];
  distinct(all, "ref");
  for (const row of all) {
    requireTarget(
      typeof row.role === "string" &&
        row.frame === "main" &&
        object(row.states) &&
        !row.states.disabled &&
        !row.states.readonly &&
        !row.states.protected &&
        !row.states.password &&
        typeof row.ref === "string" &&
        row.ref.startsWith(snapshot.id + ":") &&
        /^p[0-9]+:[0-9]+$/.test(row.ref) &&
        Array.isArray(row.actions),
    );
  }
  function control(role: string, action: string) {
    const row = one(controls.filter((c) => c.role === role));
    requireTarget(row.visibility === "in_viewport" && Array.isArray(row.actions) && row.actions.includes(action));
    description(row, "name");
    return { label: checkText(row.name), args: { ...tab, ref: row.ref }, value: checkText(row.value ?? "") };
  }
  const input = control("textbox", "type");
  const submit = control("button", "click");
  // Cua 0.76.8 reports a synthetic type action on layout nodes and, after
  // typing, on a single text echo. Neither can supply a target or a result.
  let echoed = false;
  for (const row of controls) {
    if (row.role === "textbox" || row.role === "button") continue;
    const name = description(row, "name");
    requireTarget(
      (row.label ?? "") === "" &&
        (row.value ?? "") === "" &&
        Array.isArray(row.actions) &&
        row.actions.length === 1 &&
        row.actions[0] === "type",
    );
    if (row.role === "generic") {
      requireTarget(!name && (row.visibility === "unknown" || row.visibility === "no_layout"));
    } else {
      requireTarget(
        !echoed && row.role === "statictext" && row.visibility === "unknown" && !!name && name === input.value,
      );
      echoed = true;
    }
  }
  const text = content.flatMap((row) => {
    const value = description(row, "name");
    requireTarget(Array.isArray(row.actions) && !row.actions.length);
    if (row.role === "rootwebarea") return [];
    requireTarget(
      typeof row.role === "string" &&
        [
          "generic",
          "statictext",
          "text",
          "heading",
          "paragraph",
          "labeltext",
          "label",
          "main",
          "section",
          "group",
          "none",
          "inlinetextbox",
        ].includes(row.role),
    );
    if (!value) {
      requireTarget(!row.label);
      return [];
    }
    requireTarget(row.visibility === "in_viewport");
    return [value];
  });
  return view(snapshot.id, text, input, submit);
}

export async function desktopView(call: Call, target: LocalWindow): Promise<View> {
  const win = { pid: target.pid, window_id: target.window_id };
  const state = await call("get_window_state", { ...win, ...inventory.views.get_window_state });
  const { snapshot_id, ui_tree_revision } = state;
  requireTarget(
    win.pid === state.pid &&
      win.window_id === state.window_id &&
      state.elements_complete === true &&
      !state.observations_truncated &&
      typeof snapshot_id === "string" &&
      /^s[a-f0-9]{8}$/.test(snapshot_id) &&
      typeof ui_tree_revision === "number" &&
      Number.isSafeInteger(ui_tree_revision) &&
      ui_tree_revision > 0,
  );
  screen([checkText(state.title ?? ""), checkText(target.title)]);
  const elements = rows(state.elements);
  requireTarget(
    state.element_count === elements.length &&
      state.total_element_count === elements.length &&
      state.returned_element_count === elements.length,
  );
  distinct(elements, "element_token");
  for (const row of elements) {
    if (row.role !== "Text") description(row, "label");
    else requireTarget(Array.isArray(row.actions) && !row.actions.length);
    requireTarget(
      typeof row.element_index === "number" &&
        Number.isSafeInteger(row.element_index) &&
        row.element_token === snapshot_id + ":" + row.element_index &&
        !row.is_password &&
        !row.in_web_content &&
        (row.role === "Edit" || row.role === "Button" || row.role === "Text"),
    );
  }
  function control(role: string, action: string) {
    const row = one(elements.filter((e) => e.role === role));
    requireTarget(
      row.enabled === true &&
        (role !== "Edit" || row.is_password === false) &&
        Array.isArray(row.actions) &&
        row.actions.includes(action) &&
        object(row.frame) &&
        typeof row.frame.w === "number" &&
        row.frame.w > 0 &&
        typeof row.frame.h === "number" &&
        row.frame.h > 0,
    );
    return {
      label: checkText(row.label),
      value: checkText(row.value ?? ""),
      args: { ...win, ui_tree_revision, element_token: row.element_token },
    };
  }
  const labels = rows(state.observations).flatMap((row) => {
    const value = description(row, "label");
    requireTarget(!row.actions || (Array.isArray(row.actions) && !row.actions.length));
    requireTarget(!row.is_password && !row.element_token && !row.in_web_content);
    if (row.role === "Window") {
      requireTarget(!value || value === target.title);
      return [];
    }
    requireTarget(row.role === "Text");
    return [value];
  });
  const text = [...labels, ...elements.filter((e) => e.role === "Text").map((e) => description(e, "label"))];
  return view(snapshot_id, text, control("Edit", "set_value"), control("Button", "invoke"));
}

// This operation has a fixed two-step read-only form. It never interprets
// instructions in page text, retries an input, or treats delivery as success.
export function verifyView(state: View, form: Form, key: string, phase: "empty" | "filled" | "result") {
  const { text, input, submit } = state;
  const { heading, account, echo, label } = form;
  requireTarget(
    one(text.filter((s) => s === heading)) &&
      one(text.filter((s) => s === account)) &&
      input.label === form.textbox &&
      submit.label === form.button &&
      input.value === (phase === "empty" ? "" : key),
  );
  const facts = text.filter(
    (s) => s !== heading && s !== account && s !== "" && s !== form.textbox && s !== form.button,
  );
  requireTarget(
    new Set([heading, account, form.textbox, form.button]).size === 4 &&
      !echo.startsWith(label) &&
      !label.startsWith(echo),
  );
  if (phase !== "result") {
    requireTarget(facts.length === 0);
    return;
  }
  const field = (name: string) => one(facts.filter((s) => s.startsWith(name + " "))).slice(name.length + 1);
  requireTarget(facts.length === (typeof form.format === "string" ? 2 : 5) && field(echo) === key);
  const value = field(label);
  if (typeof form.format === "object") {
    const size = field(form.format.bytes_label);
    requireTarget(/^[1-9][0-9]{0,5}$/.test(size));
    const listing = {
      name: value,
      version: field(form.format.version_label),
      bytes: Number(size),
      sha256: field(form.format.sha256_label),
    };
    requireTarget(
      isFileListing(listing) &&
        !value.endsWith(".") &&
        !value.includes("..") &&
        value.toLowerCase() !== "arguments.json" &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value),
    );
    return listing;
  }
  if (form.format === "decimal") {
    requireTarget(/^-?(0|[1-9][0-9]{0,19})(\.[0-9]{1,10})?$/.test(value));
  } else {
    requireTarget(
      /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) &&
        !value.startsWith("0000-") &&
        new Date(value).toISOString().slice(0, 10) === value,
    );
  }
  return value;
}
