// Only local window identity and driver capabilities live here. Nothing in a
// service request can supply a pid, a window handle, or a DevTools endpoint.
import { type Call, type Fields, object } from "./uiChannel.js";
import { inventory } from "./uiInventory.generated.js";

export function requireTarget(value: unknown): asserts value {
  if (!value) throw new Error("Local target not verified");
}

export function rows(value: unknown): Fields[] {
  requireTarget(Array.isArray(value) && value.length <= 1500 && value.every(object));
  return value;
}

export function one<T>(items: T[]): T {
  requireTarget(items.length === 1);
  return items[0];
}

export interface LocalWindow {
  readonly pid: number;
  readonly window_id: number;
  readonly title: string;
}

export async function checkWindow(call: Call, target: LocalWindow) {
  const result = await call("list_windows", { pid: target.pid });
  const row = one(rows(result.windows));
  requireTarget(
    row.pid === target.pid &&
      row.window_id === target.window_id &&
      row.title === target.title &&
      row.is_on_screen === true &&
      row.minimized === false,
  );
}

// Called only after consent to launch. The actual page still needs its own
// confirmation once the user has opened it in this new process.
export async function prepareBrowser(call: Call): Promise<number> {
  const result = await call("browser_prepare", inventory.prepare);
  const { prepared_pid: pid, endpoint_ownership: proof, lifecycle, side_effects: effects } = result;
  requireTarget(
    result.status === "ok" &&
      result.action === "launched_isolated_browser" &&
      result.prepared === true &&
      typeof pid === "number" &&
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      result.attachment === null &&
      object(proof) &&
      proof.owner_pid === pid &&
      proof.method === "spawned_by_driver" &&
      object(lifecycle) &&
      lifecycle.owner === "session" &&
      lifecycle.process_ends_with_session === true &&
      lifecycle.profile_persists_after_session === false &&
      object(effects) &&
      effects.launched_browser === true &&
      effects.created_profile === true &&
      Object.entries(effects).every(
        ([key, value]) => key === "launched_browser" || key === "created_profile" || value === false,
      ),
  );
  return pid;
}

export async function bindTab(call: Call, target: LocalWindow, preparedPid: number, site: string) {
  requireTarget(target.pid === preparedPid);
  const state = await call("get_browser_state", { pid: target.pid, window_id: target.window_id });
  // Windows discovery after launch checks the unique loopback listener of
  // this same PID. The launch proof and the bind discovery route differ.
  const tab = one(rows(state.tabs));
  requireTarget(
    state.status === "ok" &&
      state.mode === "bind" &&
      state.binding_quality === "exact" &&
      state.binding_route === "native_cdp_window" &&
      state.mutation_allowed === true &&
      state.endpoint_access_class === "driver_owned" &&
      state.endpoint_transport === "legacy_json_version" &&
      typeof state.target_id === "string" &&
      /^bt-[a-f0-9-]{36}$/.test(state.target_id) &&
      typeof tab.tab_id === "string" &&
      /^tab-[a-f0-9-]{36}$/.test(tab.tab_id) &&
      tab.active === true &&
      tab.url === site,
  );
  return { target_id: state.target_id, tab_id: tab.tab_id };
}

export type Tab = Awaited<ReturnType<typeof bindTab>>;
