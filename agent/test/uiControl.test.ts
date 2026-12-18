import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiControl } from "../src/uiControl.js";
import { identity, proof, UiJournal, validateBegin, type Pair } from "../src/uiJournal.js";
import type { Begin, Decision, LocalReceipt } from "../src/uiTask.generated.js";

describe("original private Link stream", () => {
  let pair: Pair, task: Begin, session: UiControl, journal: UiJournal;
  beforeEach(() => {
    vi.useFakeTimers();
    task = JSON.parse(fs.readFileSync(new URL("../contracts/link-ui.sample.json", import.meta.url), "utf8"));
    vi.setSystemTime(task.task.issued * 1000 + 5000);
    pair = {
      config: fs.mkdtempSync(path.join(os.tmpdir(), "link-ui-")),
      device: task.device_id,
      user: task.task.relay_user,
      seal: "paired",
      current: () => true,
    };
    journal = new UiJournal(pair, task);
    expect(journal.claim()).toBe(true);
    session = new UiControl(validateBegin(task, pair), journal, pair);
  });
  afterEach(() => {
    if (!session.finished) session.finish();
    vi.useRealTimers();
    fs.rmSync(pair.config, { recursive: true, force: true });
  });
  function command(directive: Decision["directive"], state = session.receipt): Decision {
    return {
      ...identity(task),
      directive,
      revision: state.revision,
      challenge: directive === "allow" ? state.challenge : null,
    };
  }
  async function permit(input: NonNullable<LocalReceipt["pending"]>) {
    const ready = session.ready(input);
    const allow = command("allow");
    expect(session.receipt.pending).toBe(input);
    session.decide(allow);
    await ready;
    expect(() => session.decide(allow)).toThrow();
  }
  it("requires both pauses to clear, retires old challenges and needs a new local decision for the page", async () => {
    const ready = session.ready("launch");
    const first = command("allow");
    session.local("pause");
    session.decide(command("pause"));
    session.decide(command("resume"));
    expect(session.receipt.status).toBe("paused");
    expect(() => session.decide(first)).toThrow();
    expect(() => session.check()).toThrow();
    session.local("resume");
    await vi.waitFor(() => expect(session.receipt.status).toBe("waiting"));
    expect(session.receipt.challenge).not.toEqual(first.challenge);
    expect(() => session.decide({ ...command("allow"), challenge: first.challenge })).toThrow();
    session.decide(command("allow"));
    await ready;
    session.record("launch_sent", "new profile");
    session.record("launched", "new process");
    expect(() => session.record("fill_sent", "no approval")).toThrow();
    session.record("approved", "local decision");
    expect(() => session.record("fill_sent", "no server")).toThrow();
    await permit("fill");
    session.record("fill_sent", "view 1");
    session.record("filled", "view 2");
    await permit("query");
    session.record("query_sent", "view 3");
    session.record("verified", "view 4");
    session.finish("2026-04-18");
    expect(journal.recover()).toEqual(session.receipt);
    expect(session.receipt.events).toHaveLength(8);
    expect(session.receipt.status).toBe("completed");
  });
  it("does not consume another device or generation's decision", async () => {
    const ready = session.ready("launch");
    const valid = command("allow");
    for (const patch of [
      { generation: 2 },
      { task_digest: proof("no") },
      { device_id: task.action_id },
      { revision: 0 },
    ]) {
      expect(() => session.decide({ ...valid, ...patch })).toThrow();
    }
    session.local("takeover");
    await expect(ready).rejects.toThrow();
    session.finish();
    expect(session.receipt).toMatchObject({ status: "stopped", reason: "takeover", value: null });
  });
  it("reserves the original number after interruption following send", async () => {
    await permit("launch");
    session.record("launch_sent", "new profile");
    session.decide(command("stop"));
    expect(() => session.record("launched", "late response")).toThrow();
    session.finish();
    expect(journal.recover()).toMatchObject({ status: "unknown", reason: "cancelled" });
    expect(journal.claim()).toBe(false);
  });
  it("expires a silent stream before any window operation", () => {
    vi.advanceTimersByTime(6400);
    expect(session.signal.aborted).toBe(true);
    session.finish();
    expect(journal.recover()).toMatchObject({ status: "stopped", reason: "disconnected" });
  });
});
