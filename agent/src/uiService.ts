// One authenticated relay stream owns a live interaction. The separate
// receipt method has no way to continue a task, open a window or send input.
import { inventory } from "./uiInventory.generated.js";
import { isDecision, isLocalKey, type LocalReceipt } from "./uiTask.generated.js";
import { UiControl } from "./uiControl.js";
import { check, identity, proof, UiJournal, validateBegin, type Pair } from "./uiJournal.js";
import { useDriver } from "./uiInventory.js";
import { prepareBrowser } from "./uiTarget.js";
import { lookup, type Surface } from "./uiLookup.js";
import { withLocalApproval } from "./uiNative.js";

export const uiMethods: readonly string[] = Object.values(inventory.actions);

async function execute(control: UiControl, pair: Pair, version: string) {
  const task = control.request.task;
  const { target, key, form, account } = task;
  const outcome = await withLocalApproval(control, async (host) => {
    if (target.mode === "browser") await host.launch();
    control.check();
    return useDriver(pair.config, version, control.signal, target.mode, async (call) => {
      let surface: Surface;
      if (target.mode === "browser") {
        await control.ready("launch");
        control.record("launch_sent", inventory.prepare);
        const preparedPid = await prepareBrowser(call);
        control.record("launched", preparedPid);
        surface = { mode: "browser", site: target.site, preparedPid };
      } else {
        surface = { mode: "desktop" };
      }
      const window = await host.bind(surface.mode === "browser" ? surface.preparedPid : undefined);
      await host.check();
      control.record("approved", window);
      const value = await lookup(
        call,
        {
          check: () => host.check(),
          ready: (input) => control.ready(input),
          async sending(input, revision) {
            await host.check();
            control.record(input === "fill" ? "fill_sent" : "query_sent", revision);
          },
          async verified(input, revision, value) {
            control.record(input === "fill" ? "filled" : "verified", input === "fill" ? revision : value);
          },
        },
        window,
        surface,
        { ...form, account },
        key,
      );
      // end_session closes the owned window. End its focus watch while it
      // still exists, keeping the dialog and its mutex until driver cleanup.
      if (surface.mode === "browser") await host.releaseBrowser();
      return value;
    });
  });
  if (outcome.status !== "completed") {
    control.stop(
      outcome.status === "missing" || outcome.status === "unsupported" || outcome.status === "busy"
        ? "unavailable"
        : "changed",
    );
    return;
  }
  return outcome.value;
}

let resident: UiControl | undefined;

export class UiStream {
  private control?: UiControl;
  private done?: Promise<void>;
  private closed = false;
  private failed = false;
  constructor(
    private readonly pair: Pair,
    private readonly version: string,
  ) {}

  async close() {
    this.closed = true;
    this.control?.stop("disconnected");
    await this.done;
  }

  request(method: string, raw: unknown): LocalReceipt {
    check(!this.closed && this.pair.current() && !this.failed);
    if (method === inventory.actions.decide) {
      check(this.control && isDecision(raw));
      return this.control.decide(raw);
    }
    if (method === inventory.actions.receipt) {
      check(isLocalKey(raw));
      const journal = new UiJournal(this.pair, raw);
      if (resident && proof(identity(resident.request)) === proof(raw)) {
        // Verify the same pairing seal before disclosing a live receipt.
        journal.recover();
        const state = resident.receipt;
        return {
          ...state,
          status: state.status === "waiting" ? "active" : state.status,
          pending: null,
          challenge: null,
        };
      }
      return journal.recover();
    }
    check(method === inventory.actions.begin);
    const request = validateBegin(raw, this.pair);
    const journal = new UiJournal(this.pair, request);
    if (this.control) {
      check(proof(this.control.request) === proof(request));
      return this.control.receipt;
    }
    if (resident) return this.request(inventory.actions.receipt, journal.key);
    if (Date.now() < request.task.issued * 1000 || Date.now() >= request.task.expires * 1000 || !journal.claim())
      return journal.recover();
    const control = new UiControl(request, journal, this.pair);
    this.control = resident = control;
    this.done = execute(control, this.pair, this.version)
      .then(
        (result) => control.finish(result),
        () => control.finish(),
      )
      .catch(() => {
        this.failed = true;
      })
      .finally(() => {
        if (resident === control) resident = undefined;
      });
    return control.receipt;
  }
}
