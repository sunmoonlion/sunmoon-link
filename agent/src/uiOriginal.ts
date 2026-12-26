// Never accept a path from the relay. A verified listing, a local choice
// and a fresh grant on the same stream are all necessary for a single read.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { digest } from "./fileWrite.js";
import type { LocalFiles } from "./localFiles.js";
import { check, proof, type Pair, UiJournal, validateBegin } from "./uiJournal.js";
import { openDialog } from "./uiNative.js";
import {
  isPickOriginal,
  isReleaseOriginal,
  type PickOriginal,
  type ReleaseOriginal,
  type OriginalBytes,
} from "./uiTask.generated.js";

function prompt({ request, file, workspace, workspace_revision, retention_minutes, expires }: PickOriginal) {
  const { target, session_id, account, key } = request.task;
  return {
    mode: "file",
    name: file.name,
    lines: [
      "仅交给本人工作区，供程序试跑一次。零费用。",
      "文件  " + file.name + "   版本 " + file.version + "   " + file.bytes + " 字节",
      "SHA-256  " + file.sha256,
      "来自  " + (target.mode === "browser" ? target.site : target.image + " " + target.version),
      "账号  " + account + "   查询值  " + key,
      "原问题  " + session_id,
      "操作  " + request.action_id,
      "工作区  " + workspace,
      "环境版本  " + workspace_revision,
      "自工作台确认起加密暂存 " + retention_minutes + " 分钟。本机路径不会外发。",
      "本次放行截止  " + new Date(expires * 1000).toLocaleTimeString("zh-CN"),
    ],
  };
}

export class UiOriginal {
  private readonly cancel = new AbortController();
  readonly signal = this.cancel.signal;
  private timer?: NodeJS.Timeout;
  private dialog?: ReturnType<typeof openDialog>;
  private closing?: Promise<void>;
  private limit = 0;
  private selection?: { file: string; ticket: ReleaseOriginal; pick: PickOriginal };

  constructor(
    private readonly pair: Pair,
    private readonly files: LocalFiles,
  ) {}

  check() {
    check(!this.signal.aborted && this.pair.current() && performance.now() < this.limit);
  }
  local() {
    this.stop();
  }
  stop() {
    if (this.signal.aborted) return;
    clearInterval(this.timer);
    this.selection = undefined;
    this.cancel.abort();
    this.closing = this.dialog?.close();
    this.dialog = undefined;
  }
  async close() {
    this.stop();
    await this.closing;
  }

  async select(raw: unknown): Promise<ReleaseOriginal> {
    check(!this.timer && !this.signal.aborted && isPickOriginal(raw));
    const { issued, expires, file } = raw;
    const now = Date.now();
    check(issued * 1000 <= now && now < expires * 1000 && expires - issued <= 45);
    const request = validateBegin(raw.request, this.pair);
    const journal = new UiJournal(this.pair, request);
    const state = journal.recover();
    check(
      typeof request.task.form.format === "object" &&
        state.status === "completed" &&
        state.events.at(-1)?.stage === "verified" &&
        proof(state) === raw.receipt_digest &&
        proof(state.value) === proof(file),
    );
    // A known empty scope must not spend the one-time local claim.
    check(this.files.hasRoots());
    const transfer_digest = proof(raw);
    journal.original("requested", transfer_digest);
    this.limit = performance.now() + (expires * 1000 - now);
    this.timer = setInterval(() => {
      if (!this.pair.current() || performance.now() >= this.limit || Date.now() >= expires * 1000) this.stop();
    }, 150);
    try {
      this.dialog = openDialog(this);
      // Check the locally chosen path before displaying the final consent.
      // Only the path policy runs here. No metadata or content read yet.
      let message: object = prompt(raw);
      let selected: string;
      for (;;) {
        const { file: choice } = await this.dialog.ask("selected", message);
        this.check();
        check(
          typeof choice === "string" &&
            path.isAbsolute(choice) &&
            path.normalize(choice) === choice &&
            path.basename(choice) === file.name,
        );
        if (this.files.permittedPath(choice)) {
          selected = choice;
          break;
        }
        check(this.files.hasRoots());
        message = { op: "outside" };
      }
      const confirmation = await this.dialog.ask("picked", { op: "confirm" });
      this.check();
      check(confirmation.file === selected && this.files.permittedPath(selected));
      journal.original("approved", transfer_digest);
      const ticket = { transfer_digest, challenge: randomUUID() };
      this.selection = { file: selected, ticket, pick: raw };
      this.limit = Math.min(this.limit, performance.now() + 5000);
      return { ...ticket };
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  async release(raw: unknown): Promise<OriginalBytes> {
    const selected = this.selection;
    this.selection = undefined;
    try {
      this.check();
      check(selected && this.dialog && isReleaseOriginal(raw) && proof(raw) === proof(selected.ticket));
      const { file, expires } = selected.pick;
      const dialog = this.dialog;
      const checkLocal = async (step: number) => {
        const { sequence } = await dialog.ask("checked", { op: "check", sequence: step });
        this.check();
        check(sequence === step && Date.now() < expires * 1000);
      };
      await checkLocal(1);
      const info = await this.files.read("meta", selected.file);
      this.check();
      check(info.type === "file" && info.size === file.bytes);
      const block = await this.files.read("file", selected.file, 0, file.bytes);
      check(
        block.eof === true &&
          block.size === file.bytes &&
          Buffer.isBuffer(block.content) &&
          block.content.length === file.bytes &&
          digest(block.content) === file.sha256,
      );
      await checkLocal(2);
      return { ...selected.ticket, content: block.content.toString("base64") };
    } finally {
      this.stop();
    }
  }
}
