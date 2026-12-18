import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { identity, proof, UiJournal, validateBegin, type Pair } from "../src/uiJournal.js";
import { isBegin, type Begin, type LocalReceipt } from "../src/uiTask.generated.js";

const source = fs.readFileSync(new URL("../contracts/link-ui.sample.json", import.meta.url), "utf8");
const expected = JSON.parse(fs.readFileSync(new URL("../contracts/link-ui.lock.json", import.meta.url), "utf8"));

describe("device and pairing bound UI receipts", () => {
  let pair: Pair;
  let req: Begin;
  beforeEach(() => {
    req = JSON.parse(source);
    pair = {
      config: fs.mkdtempSync(path.join(os.tmpdir(), "ui-record-")),
      user: req.task.relay_user,
      device: req.device_id,
      seal: "first",
      current: () => true,
    };
  });
  afterEach(() => fs.rmSync(pair.config, { recursive: true, force: true }));

  it("uses the provider sample without relaxing the scope", async () => {
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(source).digest("hex")).toBe(expected["begin.sample.json"]);
    expect(validateBegin(req, pair)).toEqual(req);
    expect(isBegin({ ...req, pid: 1 })).toBe(false);
    expect(isBegin({ ...req, task: { ...req.task, target: { ...req.task.target, window_id: 1 } } })).toBe(false);
    expect(() => validateBegin({ ...req, task: { ...req.task, key: "changed" } }, pair)).toThrow();
    for (const patch of [
      { relay_user: "another" },
      { expires: req.task.issued + 301 },
      { driver_version: "1" },
      { account: req.task.form.button },
      { account: "\nclick me" },
      { target: { mode: "browser", site: "https://example.test/../file" } },
      { target: { mode: "browser", site: "https://a.internal/" } },
      { target: { mode: "desktop", image: "/path.exe", binary: "1".repeat(64), version: "1.0" } },
    ]) {
      const task = { ...req.task, ...patch };
      expect(() => validateBegin({ ...req, task, task_digest: proof(task) }, pair)).toThrow();
    }
  });

  function saved() {
    const data: LocalReceipt = {
      ...identity(req),
      revision: 3,
      reason: "none",
      status: "active",
      value: null,
      events: [
        { stage: "claimed", proof: req.task_digest },
        { stage: "approved", proof: proof("approval") },
        { stage: "fill_sent", proof: proof("fill") },
      ],
      challenge: null,
      pending: null,
    };
    const journal = new UiJournal(pair, req);
    expect(journal.claim()).toBe(true);
    journal.save(data);
    return { data, journal };
  }

  it("never repeats the first input after loss, even after restart or a changed request", () => {
    const { data } = saved();
    const another = new UiJournal(pair, req);
    expect(another.claim()).toBe(false);
    expect(another.recover()).toEqual({ ...data, status: "unknown", reason: "disconnected" });
    for (const patch of [{ generation: 2 }, { task_digest: "a".repeat(64) }]) {
      const other = new UiJournal(pair, { ...req, ...patch });
      expect(other.claim()).toBe(false);
      expect(() => other.recover()).toThrow();
    }
    expect(() => new UiJournal({ ...pair, device: "invalid" }, req)).toThrow();
    expect(() => new UiJournal({ ...pair, current: () => false }, req)).toThrow();
    expect(() => new UiJournal({ ...pair, seal: "rotated" }, req).recover()).toThrow();
  });

  it("recovers only an authenticated receipt, with no input, challenge or page contents", () => {
    const { data, journal } = saved();
    data.events.push(
      { stage: "filled", proof: proof(4) },
      { stage: "query_sent", proof: proof(5) },
      { stage: "verified", proof: proof(6) },
    );
    const final: LocalReceipt = { ...data, status: "completed", value: "2026-05-04", revision: 6 };
    journal.save(final);
    expect(new UiJournal(pair, req).recover()).toEqual(final);
    const folder = path.join(pair.config, "ui-receipts");
    const state = path.join(folder, fs.readdirSync(folder)[0], "state");
    const contents = fs.readFileSync(state, "utf8");
    for (const field of [req.task.account, req.task.key, req.task.form.heading, req.task.relay_user, pair.seal])
      expect(contents).not.toContain(field);
    fs.writeFileSync(state, contents.replace("2026-05-04", "2026-05-05"));
    expect(() => journal.recover()).toThrow();
    expect(new UiJournal(pair, req).claim()).toBe(false);
  });
});
