import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { digest } from "../src/fileWrite.js";
import { LocalFiles } from "../src/localFiles.js";
import { identity, proof, UiJournal, type Pair } from "../src/uiJournal.js";
import { openDialog } from "../src/uiNative.js";
import { UiOriginal } from "../src/uiOriginal.js";
import type { Begin, LocalReceipt, PickOriginal } from "../src/uiTask.generated.js";

vi.mock("../src/uiNative.js", () => ({ openDialog: vi.fn() }));
const contents = Buffer.from("order,origin,destination\nDEMO-12,A,B\n");
let base: string,
  root: string,
  selected: string,
  pair: Pair,
  pick: PickOriginal,
  files: LocalFiles,
  transfer: UiOriginal;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "link-original-"));
  root = path.join(base, "authorized");
  fs.mkdirSync(root);
  selected = path.join(root, "shipments.csv");
  fs.writeFileSync(selected, contents);
  const request: Begin = JSON.parse(
    fs.readFileSync(new URL("../contracts/link-ui.sample.json", import.meta.url), "utf8"),
  );
  const now = Math.floor(Date.now() / 1000);
  const task = request.task;
  task.issued = now - 400;
  task.expires = now - 200;
  task.form.format = { kind: "file_manifest", version_label: "版本", bytes_label: "字节", sha256_label: "SHA-256" };
  request.task_digest = proof(task);
  pair = {
    device: request.device_id,
    config: path.join(base, "config"),
    seal: "isolate",
    user: task.relay_user,
    current: () => true,
  };
  const file = { name: "shipments.csv", sha256: digest(contents), bytes: contents.length, version: "r13" };
  const receipt: LocalReceipt = {
    ...identity(request),
    status: "completed",
    reason: "none",
    challenge: null,
    pending: null,
    revision: 9,
    value: file,
    events: ["claimed", "launch_sent", "launched", "approved", "fill_sent", "filled", "query_sent", "verified"].map(
      (stage) => ({ stage, proof: proof(stage) }),
    ) as LocalReceipt["events"],
  };
  const journal = new UiJournal(pair, request);
  expect(journal.claim()).toBe(true);
  journal.save(receipt);
  pick = {
    request,
    file,
    basis: proof("approval"),
    receipt_digest: proof(receipt),
    workspace: randomUUID(),
    workspace_revision: randomUUID(),
    purpose: "personal_program_trial",
    retention_minutes: 30,
    issued: now,
    expires: now + 45,
  };
  files = new LocalFiles({
    roots: () => [root],
    configDir: pair.config,
    codexHome: path.join(base, "home"),
    platform: "linux",
  });
  vi.mocked(openDialog).mockImplementation(() => ({
    ask: async (event, data: any) => {
      if (event === "selected") {
        expect(JSON.stringify(data)).toContain(pick.workspace);
        expect(JSON.stringify(data)).not.toContain(pair.user);
        return { event, file: selected };
      }
      if (event === "picked") {
        expect(data).toEqual({ op: "confirm" });
        return { event, file: selected };
      }
      return { event, sequence: data.sequence };
    },
    close: async () => {},
  }));
  transfer = new UiOriginal(pair, files);
});
afterEach(async () => {
  await transfer.close();
  vi.clearAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

it("permits a single locally picked original after a fresh release on the same stream", async () => {
  const read = vi.spyOn(files, "read");
  const selected = await transfer.select(pick);
  expect(read).not.toHaveBeenCalled();
  expect(selected.transfer_digest).toBe(proof(pick));
  const other = new UiOriginal(pair, files);
  await expect(other.select({ ...pick, basis: proof("different") })).rejects.toThrow();
  await expect(other.release(selected)).rejects.toThrow();
  const reply = await transfer.release(selected);
  expect(reply).toEqual({ ...selected, content: contents.toString("base64") });
  await expect(transfer.release(selected)).rejects.toThrow();
  expect(read.mock.calls.map(([kind]) => kind)).toEqual(["meta", "file"]);
  const restart = new UiOriginal(pair, files);
  await expect(restart.select(pick)).rejects.toThrow();
  expect(openDialog).toHaveBeenCalledTimes(1);
  const [dir] = fs.readdirSync(path.join(pair.config, "ui-receipts"));
  for (const stage of ["requested", "approved"]) {
    expect(fs.readFileSync(path.join(pair.config, "ui-receipts", dir, "original-" + stage), "utf8")).toMatch(
      /^[a-f0-9]{64}$/,
    );
  }
});

it("refuses mismatched lookups and caller-supplied paths without a local prompt", async () => {
  for (const extra of [
    { path: selected },
    { file: { ...pick.file, version: "r14" } },
    { receipt_digest: proof("another") },
    { expires: pick.issued + 46 },
    { issued: 1, expires: 46 },
    { purpose: "publish" },
    { retention_minutes: 31 },
    { request: { ...pick.request, device_id: randomUUID() } },
  ]) {
    await expect(transfer.select({ ...pick, ...extra })).rejects.toThrow();
  }
  pair.seal = "repaired";
  await expect(transfer.select(pick)).rejects.toThrow();
  expect(openDialog).not.toHaveBeenCalled();
});

it.each([
  "revoked",
  "challenge",
  "lost",
  "denied",
  "hardlink",
  "symlink",
  "truncated",
  "replace",
  "overlong",
  "changed while reading",
])("stops with no second pick on %s", async (mode) => {
  if (mode === "denied") {
    vi.mocked(openDialog).mockImplementationOnce(() => {
      throw Error("denied");
    });
    await expect(transfer.select(pick)).rejects.toThrow();
  } else {
    const ticket = await transfer.select(pick);
    if (mode === "revoked") pair.current = () => false;
    if (mode === "lost") await transfer.close();
    if (mode === "challenge") ticket.challenge = randomUUID();
    if (mode === "hardlink") fs.linkSync(selected, path.join(root, "alias"));
    if (mode === "symlink") {
      const outside = path.join(base, pick.file.name);
      fs.writeFileSync(outside, contents);
      fs.unlinkSync(selected);
      fs.symlinkSync(outside, selected);
    }
    if (mode === "truncated") fs.truncateSync(selected, 2);
    if (mode === "replace") fs.writeFileSync(selected, Buffer.alloc(contents.length));
    if (mode === "overlong") fs.appendFileSync(selected, "x");
    if (mode === "changed while reading") {
      const read = files.read.bind(files);
      vi.spyOn(files, "read").mockImplementation(async (...args) => {
        const result = await read(...args);
        if (args[0] === "file") transfer.stop();
        return result;
      });
    }
    await expect(transfer.release({ ...ticket })).rejects.toThrow();
  }
  pair.current = () => true;
  await expect(new UiOriginal(pair, files).select(pick)).rejects.toThrow();
  expect(openDialog).toHaveBeenCalledTimes(1);
});

it("does not consume a pick or open a dialog without local roots", async () => {
  const denied = new LocalFiles({
    roots: () => [],
    configDir: pair.config,
    codexHome: path.join(base, "home"),
    platform: "linux",
  });
  const empty = new UiOriginal(pair, denied);
  await expect(empty.select(pick)).rejects.toThrow();
  await empty.close();
  expect(openDialog).not.toHaveBeenCalled();
  await expect(transfer.select(pick)).resolves.toHaveProperty("challenge");
});

it("refuses an outside path before consent and checks again on release", async () => {
  const read = vi.spyOn(files, "read");
  let steps = 0;
  vi.mocked(openDialog).mockImplementationOnce(() => ({
    ask: async (event, data: any) => {
      if (event === "selected") {
        if (!steps++) return { event, file: path.join(base, pick.file.name) };
        expect(data).toEqual({ op: "outside" });
        return { event, file: selected };
      }
      if (event === "picked") {
        expect(steps).toBe(2);
        return { event, file: selected };
      }
      return { event, sequence: data.sequence };
    },
    close: async () => {},
  }));
  const ticket = await transfer.select(pick);
  expect(read).not.toHaveBeenCalled();
  root = path.join(base, "other");
  await expect(transfer.release(ticket)).rejects.toMatchObject({ code: "outside_whitelist" });
  expect(read.mock.calls.map(([kind]) => kind)).toEqual(["meta"]);
});
