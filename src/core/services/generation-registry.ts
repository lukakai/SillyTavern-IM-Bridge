import crypto from "node:crypto";
import { AppError } from "../../shared/errors/app-error";

export type GenerationRunKind = "send" | "redo" | "swipe" | "retry";
export type GenerationRunMode = "web" | "direct";
export type GenerationRunState = "queued" | "running" | "stopping" | "settled";

export interface GenerationRun {
  /** Unguessable-enough short id embedded in the Stop button's callback data. */
  readonly id: string;
  readonly accountId: string;
  /** Telegram chat the run was started from; /stop and the Stop button only act within it. */
  readonly telegramChatId: string;
  readonly sessionKey: string;
  readonly kind: GenerationRunKind;
  readonly mode: GenerationRunMode;
  readonly controller: AbortController;
  readonly startedAt: number;
  state: GenerationRunState;
  stopRequestedAt: number | null;
  stopRequestedBy: string | null;
  turnRecordId: number | null;
  /** The progress/placeholder message that carries the Stop button. */
  progressMessageId: number | null;
  readonly settled: Promise<void>;
}

export interface StopResult {
  /** Runs whose stop was requested by this call. */
  stopped: GenerationRun[];
  /** Runs that already had a stop in flight. */
  already: GenerationRun[];
}

/** One running + a few queued messages per chat session; further messages are refused, not buffered forever. */
export const MAX_RUNS_PER_SESSION = 4;

/**
 * Registry of in-flight Telegram generations. It exists so that a stop request can reach a run
 * *without* going through the per-session mutation lock (which the run itself holds) and without being
 * queued behind the update handler that started it.
 *
 * Everything here is synchronous and in-memory; settlement of the real work (browser relay job, ST request,
 * chat reconciliation) is the run owner's responsibility and is reported through `settle()`.
 */
export class GenerationRegistry {
  private readonly runs = new Map<string, GenerationRun>();
  private readonly resolvers = new Map<string, () => void>();
  private readonly closingAccounts = new Set<string>();

  public begin(init: {
    accountId: string;
    telegramChatId: string;
    sessionKey: string;
    kind: GenerationRunKind;
    mode: GenerationRunMode;
    turnRecordId?: number | null;
  }): GenerationRun {
    if (this.closingAccounts.has(init.accountId)) {
      throw new AppError("BOT_STOPPING", "机器人正在停止，暂不接受新的生成请求", 503);
    }
    if (this.listForSession(init.accountId, init.sessionKey).length >= MAX_RUNS_PER_SESSION) {
      throw new AppError("TOO_MANY_PENDING_RUNS", "当前会话排队的生成任务过多，请等待完成或先 /stop", 429);
    }
    let id = crypto.randomBytes(4).toString("hex");
    while (this.runs.has(id)) id = crypto.randomBytes(4).toString("hex");

    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
    const run: GenerationRun = {
      id,
      accountId: init.accountId,
      telegramChatId: init.telegramChatId,
      sessionKey: init.sessionKey,
      kind: init.kind,
      mode: init.mode,
      controller: new AbortController(),
      startedAt: Date.now(),
      state: "queued",
      stopRequestedAt: null,
      stopRequestedBy: null,
      turnRecordId: init.turnRecordId ?? null,
      progressMessageId: null,
      settled,
    };
    this.runs.set(id, run);
    this.resolvers.set(id, resolveSettled);
    return run;
  }

  public get(runId: string): GenerationRun | null {
    return this.runs.get(runId) ?? null;
  }

  public markRunning(run: GenerationRun): void {
    if (run.state === "queued") run.state = "running";
  }

  public settle(run: GenerationRun): void {
    if (run.state === "settled") return;
    run.state = "settled";
    this.runs.delete(run.id);
    const resolve = this.resolvers.get(run.id);
    this.resolvers.delete(run.id);
    resolve?.();
  }

  public listForAccount(accountId: string): GenerationRun[] {
    return [...this.runs.values()].filter((run) => run.accountId === accountId);
  }

  public listForChat(accountId: string, telegramChatId: string): GenerationRun[] {
    return this.listForAccount(accountId).filter((run) => run.telegramChatId === telegramChatId);
  }

  public listForSession(accountId: string, sessionKey: string): GenerationRun[] {
    return this.listForAccount(accountId).filter((run) => run.sessionKey === sessionKey);
  }

  /** True while any generation (running or queued) still owns this chat session. */
  public hasActive(accountId: string, sessionKey: string): boolean {
    return this.listForSession(accountId, sessionKey).length > 0;
  }

  /**
   * Request a stop. Scoped by account and Telegram chat (and optionally one run id): a run that belongs to
   * another account or another Telegram chat is never touched. Synchronous and lock-free.
   */
  public requestStop(params: {
    accountId: string;
    telegramChatId: string;
    runId?: string;
    requestedBy: string | null;
  }): StopResult {
    const candidates = params.runId
      ? [this.runs.get(params.runId)].filter((run): run is GenerationRun => Boolean(run))
      : this.listForChat(params.accountId, params.telegramChatId);
    const result: StopResult = { stopped: [], already: [] };
    for (const run of candidates) {
      if (run.accountId !== params.accountId || run.telegramChatId !== params.telegramChatId) continue;
      if (run.state === "settled") continue;
      if (run.state === "stopping") {
        result.already.push(run);
        continue;
      }
      run.state = "stopping";
      run.stopRequestedAt = Date.now();
      run.stopRequestedBy = params.requestedBy;
      run.controller.abort();
      result.stopped.push(run);
    }
    return result;
  }

  /** Refuse new work for the account, stop everything in flight and wait (bounded) for it to settle. */
  public async closeAccount(accountId: string, timeoutMs: number): Promise<number> {
    this.closingAccounts.add(accountId);
    const runs = this.listForAccount(accountId);
    for (const run of runs) {
      if (run.state === "settled") continue;
      if (run.state !== "stopping") {
        run.state = "stopping";
        run.stopRequestedAt = Date.now();
        run.stopRequestedBy = "shutdown";
      }
      run.controller.abort();
    }
    if (runs.length === 0) return 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(runs.map((run) => run.settled)),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, timeoutMs)); }),
    ]);
    if (timer) clearTimeout(timer);
    return runs.filter((run) => run.state !== "settled").length;
  }

  public reopen(accountId: string): void {
    this.closingAccounts.delete(accountId);
  }

  /** Resolves when no run is left (test and shutdown helper). */
  public async whenIdle(): Promise<void> {
    while (this.runs.size > 0) {
      await Promise.all([...this.runs.values()].map((run) => run.settled));
    }
  }
}
