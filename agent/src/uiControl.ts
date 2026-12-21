// A live service stream holds a single grant. Local and remote pauses are
// independent. A reconnect can only read the sealed history.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { check, identity, proof, type UiJournal, type Pair } from "./uiJournal.js";
import { type Begin, type Decision, type LocalEvent, type LocalReceipt } from "./uiTask.generated.js";

type Step = NonNullable<LocalReceipt["pending"]>;
type Reason = Exclude<LocalReceipt["reason"], "none">;
type LocalCommand = "pause" | "resume" | "takeover" | "revoke" | "cancel";
const MAX_GAP = 6000;
const terminal = new Set(["completed", "unknown", "stopped"]);

export class UiControl {
  private readonly cancel = new AbortController();
  readonly signal = this.cancel.signal;
  private readonly state: LocalReceipt;
  private readonly watchdog: NodeJS.Timeout;
  private readonly limit: number;
  private readonly pauses = new Set<"local" | "remote">();
  private heartbeat = performance.now();
  private permit?: { step: Step; until: number };
  private outcome?: Reason;

  constructor(
    readonly request: Begin,
    private readonly journal: UiJournal,
    private readonly pair: Pair,
  ) {
    const now = Date.now();
    const task = request.task;
    check(task.issued * 1000 <= now && now < task.expires * 1000 && pair.current());
    this.limit = performance.now() + (task.expires * 1000 - now);
    this.state = {
      ...journal.key,
      revision: 1,
      status: "active",
      reason: "none",
      pending: null,
      challenge: null,
      value: null,
      events: [{ stage: "claimed", proof: request.task_digest }],
    };
    this.journal.save(this.state);
    this.watchdog = setInterval(() => this.observe(), 200);
    this.watchdog.unref();
  }

  private observe() {
    if (this.finished || this.signal.aborted) return;
    if (Date.now() >= this.request.task.expires * 1000 || performance.now() >= this.limit) this.stop("expired");
    else if (!this.pair.current() || performance.now() - this.heartbeat > MAX_GAP) this.stop("disconnected");
  }

  get finished() {
    return terminal.has(this.state.status);
  }
  get receipt() {
    return structuredClone(this.state);
  }
  get step() {
    return this.state.events.at(-1)!.stage;
  }

  private change(status: LocalReceipt["status"]) {
    this.state.status = status;
    this.state.revision++;
    this.state.challenge = null;
    this.state.pending = null;
    this.permit = undefined;
  }

  stop(reason: Reason) {
    if (this.finished || this.signal.aborted) return;
    this.outcome = reason;
    this.change("active");
    this.cancel.abort();
  }

  private pause(side: "local" | "remote", paused: boolean) {
    if (this.signal.aborted || this.finished || this.pauses.has(side) === paused) return;
    if (paused) this.pauses.add(side);
    else this.pauses.delete(side);
    this.change(this.pauses.size ? "paused" : "active");
  }

  local(command: LocalCommand) {
    if (command === "pause" || command === "resume") this.pause("local", command === "pause");
    else this.stop(command === "takeover" ? "takeover" : command === "revoke" ? "revoked" : "cancelled");
  }

  decide(decision: Decision) {
    check(proof(identity(decision)) === proof(this.journal.key) && this.pair.current());
    this.observe();
    const { directive, challenge, revision } = decision;
    check((directive === "allow") === (challenge !== null));
    if (this.finished || this.signal.aborted) return this.receipt;
    check(revision === this.state.revision || (directive === "poll" && revision <= this.state.revision));
    if (directive === "allow") {
      const { pending, status } = this.state;
      check(status === "waiting" && pending && challenge === this.state.challenge);
      this.change("active");
      this.permit = { step: pending, until: performance.now() + MAX_GAP };
    } else if (directive === "stop" || directive === "revoke") {
      this.stop(directive === "stop" ? "cancelled" : "revoked");
    } else if (directive !== "poll") {
      this.pause("remote", directive === "pause");
    }
    this.heartbeat = performance.now();
    return this.receipt;
  }

  private valid() {
    this.observe();
    this.signal.throwIfAborted();
    check(!this.finished);
  }

  check() {
    this.valid();
    check(!this.pauses.size);
  }

  async ready(step: Step) {
    for (;;) {
      this.valid();
      if (!this.pauses.size) {
        if (this.permit?.step === step && this.permit.until > performance.now()) return;
        if (this.state.status !== "waiting") {
          this.change("waiting");
          this.state.challenge = randomUUID();
          this.state.pending = step;
        }
      }
      await delay(40, undefined, { signal: this.signal });
    }
  }

  record(stage: LocalEvent["stage"], evidence: unknown) {
    this.check();
    const prior = this.step;
    const required: Record<LocalEvent["stage"], readonly string[]> = {
      launch_sent: ["claimed"],
      launched: ["launch_sent"],
      approved: [this.request.task.target.mode === "browser" ? "launched" : "claimed"],
      fill_sent: ["approved"],
      filled: ["fill_sent"],
      query_sent: ["filled"],
      verified: ["query_sent"],
      claimed: [],
    };
    check(required[stage].includes(prior));
    if (stage.endsWith("_sent")) {
      check(this.permit && stage === this.permit.step + "_sent" && this.permit.until > performance.now());
    }
    this.change("active");
    const last = this.state.events.at(-1)!;
    this.state.events.push({ stage, proof: proof([last.proof, stage, evidence]) });
    this.journal.save(this.state);
  }

  finish(result?: NonNullable<LocalReceipt["value"]>) {
    clearInterval(this.watchdog);
    this.observe();
    check(!this.finished);
    const complete = this.step === "verified" && result !== undefined && !this.signal.aborted;
    const uncertain = this.step.endsWith("_sent") || this.step === "verified" || this.step === "launched";
    const next: LocalReceipt = {
      ...this.state,
      revision: this.state.revision + 1,
      status: complete ? "completed" : uncertain ? "unknown" : "stopped",
      reason: complete ? "none" : (this.outcome ?? "changed"),
      pending: null,
      challenge: null,
      value: complete ? result : null,
    };
    this.journal.save(next);
    Object.assign(this.state, next);
    this.cancel.abort();
  }
}
