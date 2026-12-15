// Only the Link that performs the filesystem work can attest to its completion.
// Keep the journal in Link's private config, never in the user's workspace.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LocalError } from "./localFiles.js";
import { cloneUrl, type LocalProjects } from "./localProjects.js";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const pending = () => new LocalError(409, "project_receipt_pending");

function reserve(file: string, value: object): boolean {
  try {
    fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw pending();
  }
}

function read(file: string) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw pending(); }
}

type Executor = Pick<LocalProjects, "folder" | "clone" | "target" | "close">;
export class ProjectOperations {
  private readonly dir: string;
  constructor(private readonly executor: Executor, config: string, owner: string, private readonly device: string) {
    this.dir = path.join(config, "project-receipts", digest([owner, device]));
  }

  close() { return this.executor.close(); }

  // A new browser may have lost the tab-local request ID. Only a unique,
  // successful operation in this account's device journal can be recovered.
  private async findReceipt(scope: string): Promise<string> {
    let found: string | undefined;
    if (!fs.existsSync(this.dir)) throw new LocalError(404, "project_receipt_missing");
    const entries = await fs.promises.opendir(this.dir);
    for await (const entry of entries) {
      if (!entry.isFile() || !uuid.test(entry.name)) continue;
      const file = path.join(this.dir, entry.name);
      let record;
      try { record = JSON.parse(await fs.promises.readFile(file, "utf8")); }
      catch { throw pending(); }
      if (record.scope !== scope) continue;
      const result = read(file + ".result");
      if (result.failure) continue;
      if (result.done !== true) throw pending();
      if (found) throw new LocalError(409, "project_request_conflict");
      found = entry.name;
    }
    if (!found) throw new LocalError(404, "project_receipt_missing");
    return found;
  }

  async run(action: string, input: Record<string, unknown>, signal?: AbortSignal) {
    const { project_id, device_id, incubation_id } = input;
    // Incubation may precede creation of a project. Only the authenticated
    // service stream exposes this branch, and only for its fixed folder.
    const incubation = action === "incubations/folder" || action === "incubations/receipt";
    if (incubation) {
      if (typeof incubation_id !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(incubation_id)
          || typeof input.request_id !== "string" || typeof input.path !== "string"
          || path.basename(input.path) !== "孵化") throw new LocalError(400, "invalid_params");
      action = action.slice("incubations/".length);
    }
    const lookup = action === "receipt";
    const operation = lookup ? input.operation : action;
    const keys = ["request_id", incubation ? "incubation_id" : "project_id", "device_id", "path",
      ...(lookup ? ["operation"] : operation === "clone" ? ["url", "auth"] : [])];
    if (!this.device || device_id !== this.device) throw new LocalError(409, "machine_not_connected");
    if ((!incubation && (typeof project_id !== "string" || !uuid.test(project_id))) || (incubation && operation !== "folder") ||
        (operation !== "folder" && operation !== "clone") || Object.keys(input).some(k => !keys.includes(k))) {
      throw new LocalError(400, "invalid_params");
    }
    // Recheck roots and local permissions even on lookup or a duplicate submission.
    const target = this.executor.target(input.path, operation === "folder");
    const scope = digest([incubation ? ["incubation", incubation_id] : project_id, operation, target]);
    const fingerprint = digest([scope, !lookup && operation === "clone" ? cloneUrl(input.url).url : null]);
    const discover = lookup && input.request_id === undefined;
    const request_id = discover ? await this.findReceipt(scope) : input.request_id;
    if (typeof request_id !== "string" || !uuid.test(request_id)) throw new LocalError(400, "invalid_params");
    if (discover) this.executor.target(target, operation === "folder");
    const file = path.join(this.dir, request_id);
    const reply = { request_id, ...(incubation ? { incubation_id } : { project_id }), device_id, operation, path: target };
    if (incubation && lookup && !fs.existsSync(file)) throw new LocalError(404, "project_receipt_missing");
    if (!lookup) fs.mkdirSync(this.dir, { mode: 0o700, recursive: true });
    if (lookup || !reserve(file, { scope, fingerprint })) {
      const original = read(file);
      if (original.scope !== scope || (!lookup && original.fingerprint !== fingerprint)) {
        throw new LocalError(409, "project_request_conflict");
      }
      const result = read(file + ".result");
      if (result.failure) throw new LocalError(result.failure.status, result.failure.code);
      if (result.done !== true) throw pending();
      return { ...reply, ...result.output };
    }

    // A competing request must never clean up a directory the other one is populating.
    const key = process.platform === "win32" ? target.toLowerCase() : target;
    const lock = path.join(this.dir, digest(key) + ".busy");
    if (!reserve(lock, { request_id })) {
      reserve(file + ".result", { failure: { status: 409, code: "project_target_busy" } });
      throw new LocalError(409, "project_target_busy");
    }
    try {
      const output = operation === "folder"
        ? { created: (await this.executor.folder(target)).created }
        : { branch: (await this.executor.clone({ url: input.url, path: target, auth: input.auth }, signal)).branch };
      if (!reserve(file + ".result", { done: true, output })) throw pending();
      return { ...reply, ...output };
    } catch (error) {
      // Unknown outcomes, including a failed receipt write, stay unresolved.
      if (!(error instanceof LocalError) || error.code === "project_receipt_pending") throw pending();
      reserve(file + ".result", { failure: { status: error.status, code: error.code } });
      throw error;
    } finally {
      if (fs.existsSync(file + ".result") && read(lock).request_id === request_id) fs.unlinkSync(lock);
    }
  }
}
