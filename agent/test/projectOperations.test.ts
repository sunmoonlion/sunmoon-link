import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalProjects } from "../src/localProjects.js";
import { ProjectOperations } from "../src/projectOperations.js";

let base: string, root: string, store: string;
let writable: boolean;
const input = () => ({ request_id: randomUUID(), project_id: randomUUID(), device_id: "d02-test", path: path.join(root, "example") });
const files = () => new LocalProjects({
  roots: () => [root], denied: () => [store],
  ceiling: () => ({ sandbox: writable ? "workspace-write" : "read-only", network: false }),
});
const open = (executor = files(), actor = "first") => new ProjectOperations(executor, store, actor, "d02-test");

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sunmoon-receipt-")));
  root = path.join(base, "root");
  store = path.join(base, "config");
  fs.mkdirSync(root);
  writable = true;
});
afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

it.skipIf(process.platform === "win32")("reads a durable folder acknowledgement without recreating a removed directory", async () => {
  const body = input(), query = { ...body, operation: "folder" };
  const first = await open().run("folder", body);
  expect(first).toEqual({ ...query, created: true });
  fs.rmdirSync(body.path);
  expect(await open().run("receipt", query)).toEqual(first);
  expect(await open().run("folder", body)).toEqual(first);
  expect(fs.existsSync(body.path)).toBe(false);
  await expect(open().run("receipt", { ...query, device_id: "other" })).rejects.toThrow("machine_not_connected");
  await expect(open().run("receipt", { ...query, project_id: randomUUID() })).rejects.toThrow("project_request_conflict");
  await expect(open(files(), "other").run("receipt", query)).rejects.toThrow("project_receipt_pending");
  writable = false;
  await expect(open().run("receipt", query)).rejects.toThrow("local_read_only");
  await expect(open().run("folder", body)).rejects.toThrow("local_read_only");
});

it("ties one clone to its request without recording its URL or credentials", async () => {
  const driver = files(), body = input(), query = { ...body, operation: "clone" };
  const clone = vi.spyOn(driver, "clone").mockResolvedValue({ path: body.path, branch: "main" });
  const request = { ...body, url: "https://repo.example.test/a/b", auth: { token: "test-secret-only" } };
  await open(driver).run("clone", request);
  expect(await open().run("receipt", query)).toEqual({ ...query, branch: "main" });
  expect(await open(driver).run("clone", request)).toEqual({ ...query, branch: "main" });
  await expect(open(driver).run("clone", { ...request, url: request.url + "-changed" })).rejects.toThrow("project_request_conflict");
  expect(clone).toHaveBeenCalledTimes(1);
  for (const f of fs.readdirSync(store, { recursive: true, encoding: "utf8" })) {
    const file = path.join(store, f);
    if (fs.statSync(file).isFile()) expect(fs.readFileSync(file, "utf8")).not.toMatch(/test-secret-only|repo\.example|example\/|first/);
  }
});

it("keeps an interrupted call pending across instances and does not dispatch a competing write", async () => {
  const driver = files(), body = input();
  const folder = vi.spyOn(driver, "folder").mockRejectedValue(new Error("interrupted"));
  await expect(open(driver).run("folder", body)).rejects.toThrow("project_receipt_pending");
  await expect(open(driver).run("folder", body)).rejects.toThrow("project_receipt_pending");
  await expect(open(driver).run("receipt", { ...body, operation: "folder" })).rejects.toThrow("project_receipt_pending");
  await expect(open(driver).run("folder", { ...body, request_id: randomUUID() })).rejects.toThrow("project_target_busy");
  expect(folder).toHaveBeenCalledTimes(1);
});

it("finds a unique receipt in a fresh browser, with no guessing on multiple matches", async () => {
  const driver = files(), body = input();
  const query = { project_id: body.project_id, device_id: body.device_id, path: body.path, operation: "folder" };
  const folder = vi.spyOn(driver, "folder").mockResolvedValue({ path: body.path, created: false });
  await expect(open(driver).run("receipt", query)).rejects.toThrow("project_receipt_missing");
  await expect(open(driver).run("folder", query)).rejects.toThrow("invalid_params");
  const one = await open(driver).run("folder", body);
  expect(await open().run("receipt", query)).toEqual(one);
  await expect(open().run("receipt", { ...query, project_id: randomUUID() })).rejects.toThrow("project_receipt_missing");
  await expect(open().run("receipt", { ...query, operation: "clone" })).rejects.toThrow("project_receipt_missing");
  await open(driver).run("folder", { ...body, request_id: randomUUID() });
  await expect(open(driver).run("receipt", query)).rejects.toThrow("project_request_conflict");
  expect(await open().run("receipt", { ...query, request_id:body.request_id })).toEqual(one);
  expect(folder).toHaveBeenCalledTimes(2);
});
