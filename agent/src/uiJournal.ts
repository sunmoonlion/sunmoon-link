import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { digest } from "./fileWrite.js";
import { object } from "./uiChannel.js";
import { inventory } from "./uiInventory.generated.js";
import {
  isBegin,
  isLocalKey,
  isLocalReceipt,
  type Begin,
  type LocalKey,
  type LocalReceipt,
} from "./uiTask.generated.js";

export interface Pair {
  config: string;
  device: string;
  user: string;
  // Derived from the current pairing. A new pairing cannot read old results.
  seal: string;
  current(): boolean;
}

export function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Unverified local operation");
}

// KnowBench digest() uses sorted keys, UTF-8, integers and no whitespace.
export function proof(value: unknown) {
  return digest(
    JSON.stringify(value, (_, v) =>
      object(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    ),
  );
}

export function validateBegin(raw: unknown, pair: Pair): Begin {
  check(isBegin(raw));
  const { task, task_digest } = raw;
  const { target, form } = task;
  check(
    task_digest === proof(task) &&
      task.relay_user === pair.user &&
      task.driver_version === inventory.version &&
      task.driver_digest === inventory.files["cua-driver.exe"] &&
      task.expires > task.issued &&
      task.expires - task.issued <= 300,
  );
  const fields = [form.echo, form.label];
  if (typeof form.format === "object") {
    fields.push(form.format.version_label, form.format.bytes_label, form.format.sha256_label);
  }
  const labels = [form.heading, form.textbox, form.button, task.account, ...fields];
  check(
    new Set(labels).size === labels.length &&
      fields.every(
        (name, i) =>
          name === name.trim() &&
          !/[\u0080-\u009f\u2028-\u202e\u2066-\u2069]/u.test(name) &&
          fields.every((other, j) => i === j || !other.startsWith(name)),
      ),
  );
  if (target.mode === "browser") {
    const site = new URL(target.site);
    check(
      site.href === target.site &&
        !site.pathname.includes("//") &&
        !/\.(?:internal|localhost|local)$/.test(site.hostname),
    );
  }
  return raw;
}

export function identity({ protocol, action_id, device_id, generation, task_digest }: LocalKey): LocalKey {
  return { protocol, action_id, device_id, generation, task_digest };
}

// An exclusive, immutable claim survives process loss. A missing/corrupt
// checkpoint never creates a second opportunity to dispatch the same call.
export class UiJournal {
  private readonly dir: string;
  readonly key: LocalKey;
  constructor(
    private readonly pair: Pair,
    request: LocalKey,
  ) {
    this.key = identity(request);
    check(
      isLocalKey(this.key) &&
        request.device_id === pair.device &&
        pair.current() &&
        pair.seal &&
        pair.user &&
        pair.config,
    );
    this.dir = path.join(pair.config, "ui-receipts", proof([pair.device, pair.user, request.action_id]));
  }

  private mac(value: unknown) {
    return createHmac("sha256", this.pair.seal)
      .update("link-ui-v1:" + proof(value))
      .digest("hex");
  }

  private write(file: string, payload: object) {
    const encoded = JSON.stringify({ payload, mac: this.mac(payload) });
    const dest = path.join(this.dir, file);
    const tmp = dest + "." + randomUUID();
    try {
      fs.writeFileSync(tmp, encoded, { flag: "wx", mode: 0o600, flush: true });
      fs.renameSync(tmp, dest);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  // Retain only the binding digests and confirmed scalar or listing. A window
  // handle, account, title, form, input, challenge or token never goes to disk.
  save(receipt: LocalReceipt) {
    check(isLocalReceipt(receipt) && proof(identity(receipt)) === proof(this.key));
    this.write("state", { ...receipt, challenge: null, pending: null });
  }

  claim(): boolean {
    fs.mkdirSync(path.dirname(this.dir), { recursive: true, mode: 0o700 });
    try {
      fs.mkdirSync(this.dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    this.write("claim", this.key);
    return true;
  }

  private read(file: string): unknown {
    const source = path.join(this.dir, file);
    const stat = fs.lstatSync(source);
    check(stat.isFile() && stat.size <= 8192);
    const record: unknown = JSON.parse(fs.readFileSync(source, "utf8"));
    check(object(record) && record.mac === this.mac(record.payload));
    return record.payload;
  }

  // The Windows selection never leaves this process. Persist only sealed
  // digests, with separate evidence for an attempt and a local grant.
  original(stage: "requested" | "approved", binding: string) {
    check(this.pair.current());
    fs.writeFileSync(path.join(this.dir, "original-" + stage), this.mac([this.key, stage, binding]), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  }

  // Recovery can report an outcome. It cannot renew or continue an input.
  recover(): LocalReceipt {
    check(this.pair.current() && fs.lstatSync(this.dir).isDirectory() && proof(this.read("claim")) === proof(this.key));
    const state = this.read("state");
    check(isLocalReceipt(state) && proof(identity(state)) === proof(this.key));
    if (state.status === "completed" || state.status === "stopped" || state.status === "unknown") return state;
    return { ...state, status: "unknown", reason: "disconnected", challenge: null, pending: null, value: null };
  }
}
