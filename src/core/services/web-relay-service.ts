import crypto from "node:crypto";
import { AppError } from "../../shared/errors/app-error";
import { WebRelayOutcomeError } from "./generation-errors";
import type { JobProof } from "./chat-reconcile";

export type WebRelayGenerationOperation = "send" | "regenerate";
export type WebRelayControlOperation =
  | "relay_refresh"
  | "settings_snapshot"
  | "settings_select_profile"
  | "settings_select_preset"
  | "settings_select_preset_profile"
  | "settings_select_model"
  | "settings_set_prompt_entries"
  | "settings_undo";
export type WebRelayOperation = WebRelayGenerationOperation | WebRelayControlOperation;

export interface GlobalPromptEntry {
  identifier: string;
  name: string;
  enabled: boolean;
  toggleable: boolean;
  empty: boolean;
}

export interface GlobalPresetProfile {
  id: string;
  label: string;
  active: boolean;
}

export interface GlobalPromptLayoutGroup {
  name: string;
  identifiers: string[];
}

export interface GlobalPromptLayoutSection {
  name: string;
  groups: GlobalPromptLayoutGroup[];
}

export interface GlobalSettingsSnapshot {
  currentProfile: string | null;
  profiles: string[];
  currentPreset: string | null;
  presets: string[];
  currentModel: string | null;
  prompts: GlobalPromptEntry[];
  presetProfiles: GlobalPresetProfile[];
  promptLayout: GlobalPromptLayoutSection[];
  undoAvailable: boolean;
  undoSavedAt: string | null;
}

export interface WebRelayJob {
  id: string;
  operation: WebRelayOperation;
  avatar: string;
  characterName: string;
  chatFile: string;
  text: string | null;
  modelOverride: string | null;
  controlPayload?: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
}

export type WebRelayCancelReason = "user" | "timeout";

export interface WebRelayCompletion {
  /** The relay job this completion settles (empty for a job that was cancelled before it was ever queued). */
  jobId: string;
  /** Job-bound ownership proof recorded by the page from its own memory; null when the page gave none. */
  proof: JobProof | null;
  messageIndex: number | null;
  chatId: string | null;
  characterAvatar: string | null;
  result?: unknown;
  /** FNV-1a hash / length of the assistant reply the page saw at `messageIndex` (save confirmation). */
  replyHash: string | null;
  replyLength: number | null;
  /** The job ended because it was cancelled (by the user or by a timeout) and the page settled it. */
  cancelled: boolean;
  cancelReason: WebRelayCancelReason | null;
  /** The page actually aborted an in-flight ST generation (as opposed to cancelling before it began). */
  stopApplied: boolean;
  /** The job was cancelled before any relay page claimed it, so the browser never touched ST. */
  neverStarted: boolean;
  /** A cancel was requested but the page had already finished; the normal completion won the race. */
  cancelRaceLost: boolean;
}

export type WebRelayCancelStatus = "accepted" | "unsupported" | "already" | "not_found";

export interface WebRelayStatus {
  online: boolean;
  workerCount: number;
  lastSeenAt: string | null;
  relayVersion: string | null;
  pageUrl: string | null;
  pageInstanceId: string | null;
  /** Settings fingerprint loaded in the most recently seen relay page, or null if not reported. */
  settingsRev: string | null;
  pendingJobs: number;
  activeJobs: number;
  /** At least one online page advertises the "cancel" capability (relay >= 1.4.0). */
  supportsCancel: boolean;
  /** At least one online page can record job-bound ownership proofs (capability "job-proof"). */
  supportsJobProof: boolean;
  cancellingJobs: number;
}

interface WebRelayServiceOptions {
  jobTimeoutMs: number;
  presenceTimeoutMs: number;
  leaseTimeoutMs: number;
  maxPollWaitMs: number;
  /** How long a cancel request may wait for the page to settle before the outcome becomes uncertain. */
  cancelGraceMs: number;
}

interface RelayPresence {
  workerId: string;
  lastSeenMs: number;
  relayVersion: string | null;
  pageUrl: string | null;
  pageInstanceId: string | null;
  settingsRev: string | null;
  capabilities: string[];
}

interface JobCancelState {
  reason: WebRelayCancelReason;
  requestedAtMs: number;
  graceTimer: ReturnType<typeof setTimeout>;
}

interface InternalJob {
  accountId: string;
  publicJob: WebRelayJob;
  isGeneration: boolean;
  state: "pending" | "claimed";
  claimedBy: string | null;
  leaseUntilMs: number;
  runTimeoutMs: number;
  timer: ReturnType<typeof setTimeout>;
  cancel: JobCancelState | null;
  abortCleanup: (() => void) | null;
  onStreamText: ((text: string) => void) | null;
  lastStreamText: string;
  resolve: (completion: WebRelayCompletion) => void;
  reject: (error: Error) => void;
}

interface RelayIdentity {
  workerId: string;
  relayVersion?: string | null;
  pageUrl?: string | null;
  pageInstanceId?: string | null;
  settingsRev?: string | null;
  capabilities?: string[] | null;
}

export interface WebRelayHeartbeatResult extends WebRelayStatus {
  /** Jobs claimed by the calling worker that must be stopped now. */
  cancelJobIds: string[];
}

export type WebRelayReportOutcome = "accepted" | "late";

interface JobTombstone {
  accountId: string;
  outcome: string;
  atMs: number;
}

const TOMBSTONE_TTL_MS = 30 * 60_000;
const TOMBSTONE_LIMIT = 200;

const DEFAULT_OPTIONS: WebRelayServiceOptions = {
  jobTimeoutMs: 900_000,
  presenceTimeoutMs: 120_000,
  leaseTimeoutMs: 120_000,
  maxPollWaitMs: 25_000,
  cancelGraceMs: 45_000,
};

function requiredText(value: string, label: string): string {
  const text = String(value ?? "").trim();
  if (!text) throw new AppError("WEB_RELAY_INVALID_JOB", `${label}不能为空`, 400);
  return text;
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function invalidSettingsResult(): AppError {
  return new AppError("WEB_RELAY_SETTINGS_INVALID", "网页中继返回了无效的全局设置状态", 502);
}

function nullableSettingsText(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw invalidSettingsResult();
  const text = optionalText(value);
  if (text && text.length > 500) throw invalidSettingsResult();
  return text;
}

function settingsStringList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value) || value.length > limit) throw invalidSettingsResult();
  return value.map((item) => {
    if (typeof item !== "string") throw invalidSettingsResult();
    const text = optionalText(item);
    if (!text || text.length > 500) throw invalidSettingsResult();
    return text;
  });
}

function decodePresetProfiles(value: unknown): GlobalPresetProfile[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) throw invalidSettingsResult();
  return value.map((item): GlobalPresetProfile => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw invalidSettingsResult();
    const profile = item as Record<string, unknown>;
    const id = optionalText(profile.id);
    const label = optionalText(profile.label);
    if (!id || !label || id.length > 200 || label.length > 200 || typeof profile.active !== "boolean") {
      throw invalidSettingsResult();
    }
    return { id, label, active: profile.active };
  });
}

function decodePromptLayout(value: unknown): GlobalPromptLayoutSection[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) throw invalidSettingsResult();
  let groupCount = 0;
  let identifierCount = 0;
  return value.map((item): GlobalPromptLayoutSection => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw invalidSettingsResult();
    const section = item as Record<string, unknown>;
    const name = optionalText(section.name);
    if (!name || name.length > 200 || !Array.isArray(section.groups)) throw invalidSettingsResult();
    groupCount += section.groups.length;
    if (groupCount > 250) throw invalidSettingsResult();
    const groups = section.groups.map((groupItem): GlobalPromptLayoutGroup => {
      if (!groupItem || typeof groupItem !== "object" || Array.isArray(groupItem)) throw invalidSettingsResult();
      const group = groupItem as Record<string, unknown>;
      const groupName = optionalText(group.name);
      if (!groupName || groupName.length > 200 || !Array.isArray(group.identifiers)) throw invalidSettingsResult();
      const identifiers = settingsStringList(group.identifiers, 2_000);
      identifierCount += identifiers.length;
      if (identifierCount > 2_000 || identifiers.some(identifier => identifier.length > 200)) {
        throw invalidSettingsResult();
      }
      return { name: groupName, identifiers };
    });
    return { name, groups };
  });
}

function normalizeControlPayload(
  operation: WebRelayControlOperation,
  value: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const payload = value ?? {};
  if (operation === "relay_refresh" || operation === "settings_snapshot" || operation === "settings_undo") return {};
  if (operation === "settings_set_prompt_entries") {
    if (!Array.isArray(payload.identifiers) || payload.identifiers.length < 1 || payload.identifiers.length > 500) {
      throw new AppError("WEB_RELAY_SETTINGS_INVALID_PAYLOAD", "预设选项列表无效", 400);
    }
    const identifiers = [...new Set(payload.identifiers.map((item) => {
      if (typeof item !== "string") {
        throw new AppError("WEB_RELAY_SETTINGS_INVALID_PAYLOAD", "预设选项标识无效", 400);
      }
      const identifier = requiredText(item, "预设选项标识");
      if (identifier.length > 200) {
        throw new AppError("WEB_RELAY_SETTINGS_INVALID_PAYLOAD", "预设选项标识过长", 400);
      }
      return identifier;
    }))];
    if (typeof payload.enabled !== "boolean") {
      throw new AppError("WEB_RELAY_SETTINGS_INVALID_PAYLOAD", "预设选项开关状态无效", 400);
    }
    return { identifiers, enabled: payload.enabled };
  }
  const name = requiredText(typeof payload.name === "string" ? payload.name : "", "设置名称");
  if (name.length > 500) throw new AppError("WEB_RELAY_SETTINGS_INVALID_PAYLOAD", "设置名称过长", 400);
  return { name };
}

function decodeGlobalSettingsSnapshot(value: unknown): GlobalSettingsSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalidSettingsResult();
  }
  const input = value as Record<string, unknown>;
  if (!Array.isArray(input.prompts) || input.prompts.length > 2_000 || typeof input.undoAvailable !== "boolean") {
    throw invalidSettingsResult();
  }
  const prompts = input.prompts.map((item): GlobalPromptEntry => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw invalidSettingsResult();
    const prompt = item as Record<string, unknown>;
    const identifier = optionalText(prompt.identifier);
    const name = optionalText(prompt.name);
    if (
      !identifier
      || !name
      || typeof prompt.enabled !== "boolean"
      || typeof prompt.toggleable !== "boolean"
      || typeof prompt.empty !== "boolean"
      || identifier.length > 200
      || name.length > 500
    ) throw invalidSettingsResult();
    return {
      identifier,
      name,
      enabled: prompt.enabled,
      toggleable: prompt.toggleable,
      empty: prompt.empty,
    };
  });
  return {
    currentProfile: nullableSettingsText(input.currentProfile),
    profiles: settingsStringList(input.profiles, 500),
    currentPreset: nullableSettingsText(input.currentPreset),
    presets: settingsStringList(input.presets, 500),
    currentModel: nullableSettingsText(input.currentModel),
    prompts,
    presetProfiles: decodePresetProfiles(input.presetProfiles),
    promptLayout: decodePromptLayout(input.promptLayout),
    undoAvailable: input.undoAvailable,
    undoSavedAt: nullableSettingsText(input.undoSavedAt),
  };
}

/**
 * In-memory rendezvous between Telegram generations and an authenticated ST page.
 *
 * Job life cycle (generation jobs):
 *   pending --claim--> claimed --complete--------------------> resolved (completed)
 *      |                  |----cancelled (page settled)------> resolved (cancelled)
 *      |                  |----fail (page settled)-----------> rejected, settled
 *      |                  |----lease lost / grace expired----> rejected, UNSETTLED (uncertain)
 *      |--cancel before claim-------------------------------> resolved (cancelled, neverStarted)
 *
 * Jobs intentionally do not survive an ST restart. A claimed job whose page stops answering is
 * reported as UNSETTLED: the browser may still be generating, so callers must not restore a backup
 * or retry. Late reports for already-finished jobs are acknowledged (idempotent) and ignored.
 */
export class WebRelayService {
  private readonly options: WebRelayServiceOptions;
  private readonly jobs = new Map<string, InternalJob>();
  private readonly jobOrderByAccount = new Map<string, string[]>();
  private readonly presenceByAccount = new Map<string, Map<string, RelayPresence>>();
  private readonly waitersByAccount = new Map<string, Set<() => void>>();
  private readonly tombstones = new Map<string, JobTombstone>();
  private readonly leaseSweeper: ReturnType<typeof setInterval>;
  private closed = false;

  public constructor(options: Partial<WebRelayServiceOptions> = {}) {
    this.options = {
      ...DEFAULT_OPTIONS,
      ...options,
      jobTimeoutMs: Math.max(1_000, options.jobTimeoutMs ?? DEFAULT_OPTIONS.jobTimeoutMs),
      presenceTimeoutMs: Math.max(1_000, options.presenceTimeoutMs ?? DEFAULT_OPTIONS.presenceTimeoutMs),
      leaseTimeoutMs: Math.max(1_000, options.leaseTimeoutMs ?? DEFAULT_OPTIONS.leaseTimeoutMs),
      maxPollWaitMs: Math.max(0, options.maxPollWaitMs ?? DEFAULT_OPTIONS.maxPollWaitMs),
      cancelGraceMs: Math.max(50, options.cancelGraceMs ?? DEFAULT_OPTIONS.cancelGraceMs),
    };
    // Lease expiry must not depend on someone happening to call getStatus(): a browser that dies mid-generation
    // would otherwise leave the Telegram run hanging until the (long) job timeout.
    this.leaseSweeper = setInterval(() => this.sweepLeases(), 1_000);
    this.leaseSweeper.unref?.();
  }

  private sweepLeases(): void {
    if (this.closed) return;
    const now = Date.now();
    for (const accountId of [...this.jobOrderByAccount.keys()]) this.expireStaleClaims(accountId, now);
  }

  public heartbeat(
    accountId: string,
    identity: RelayIdentity,
    activeJobId?: string | null,
    streamText?: string | null,
  ): WebRelayHeartbeatResult {
    if (this.closed) throw new AppError("WEB_RELAY_CLOSED", "网页中继服务正在关闭", 503);
    const workerId = requiredText(identity.workerId, "workerId");
    const now = Date.now();
    this.prunePresence(accountId, now);
    const workers = this.presenceByAccount.get(accountId) ?? new Map<string, RelayPresence>();
    const previous = workers.get(workerId);
    const nextSettingsRev = identity.settingsRev !== undefined
      ? optionalText(identity.settingsRev)
      : (previous?.settingsRev ?? null);
    workers.set(workerId, {
      workerId,
      lastSeenMs: now,
      relayVersion: optionalText(identity.relayVersion),
      pageUrl: optionalText(identity.pageUrl),
      pageInstanceId: optionalText(identity.pageInstanceId),
      settingsRev: nextSettingsRev,
      // A request that does not mention capabilities keeps what the worker advertised before; only an explicit
      // list (including an empty one) replaces it. An old relay never advertises "cancel", so it stays unsupported.
      capabilities: Array.isArray(identity.capabilities)
        ? identity.capabilities.filter((item): item is string => typeof item === "string").slice(0, 20)
        : (previous?.capabilities ?? []),
    });
    this.presenceByAccount.set(accountId, workers);

    if (activeJobId) {
      const job = this.jobs.get(activeJobId);
      if (job?.accountId === accountId && job.claimedBy === workerId && job.state === "claimed") {
        job.leaseUntilMs = now + this.options.leaseTimeoutMs;
        if (!job.cancel && typeof streamText === "string" && streamText && streamText !== job.lastStreamText) {
          job.lastStreamText = streamText;
          try {
            job.onStreamText?.(streamText);
          } catch {
            // Best-effort streaming preview must never break heartbeat lease renewal.
          }
        }
      }
    }

    const status = this.getStatus(accountId);
    const cancelJobIds = this.accountJobs(accountId)
      .filter((job) => job.state === "claimed" && job.claimedBy === workerId && job.cancel !== null)
      .map((job) => job.publicJob.id);
    return { ...status, cancelJobIds };
  }

  public getStatus(accountId: string): WebRelayStatus {
    const now = Date.now();
    this.prunePresence(accountId, now);
    this.expireStaleClaims(accountId, now);
    const workers = [...(this.presenceByAccount.get(accountId)?.values() ?? [])]
      .sort((left, right) => right.lastSeenMs - left.lastSeenMs);
    const accountJobs = this.accountJobs(accountId);
    return {
      online: workers.length > 0,
      workerCount: workers.length,
      lastSeenAt: workers[0] ? new Date(workers[0].lastSeenMs).toISOString() : null,
      relayVersion: workers[0]?.relayVersion ?? null,
      pageUrl: workers[0]?.pageUrl ?? null,
      pageInstanceId: workers[0]?.pageInstanceId ?? null,
      settingsRev: workers[0]?.settingsRev ?? null,
      pendingJobs: accountJobs.filter((job) => job.state === "pending").length,
      activeJobs: accountJobs.filter((job) => job.state === "claimed").length,
      supportsCancel: workers.some((worker) => worker.capabilities.includes("cancel")),
      supportsJobProof: workers.some((worker) => worker.capabilities.includes("job-proof")),
      cancellingJobs: accountJobs.filter((job) => job.cancel !== null).length,
    };
  }

  public async execute(params: {
    accountId: string;
    operation: WebRelayGenerationOperation;
    avatar: string;
    characterName: string;
    chatFile: string;
    text?: string | null;
    modelOverride?: string | null;
    /** Aborting cancels the job: pending jobs are dropped, claimed jobs are stopped in the browser. */
    signal?: AbortSignal;
    /** Optional live streaming preview pushed by the browser via active heartbeats. */
    onStreamText?: (text: string) => void;
  }): Promise<WebRelayCompletion> {
    const accountId = requiredText(params.accountId, "accountId");
    const publicJob: WebRelayJob = {
      id: crypto.randomUUID(),
      operation: params.operation,
      avatar: requiredText(params.avatar, "avatar"),
      characterName: requiredText(params.characterName, "characterName"),
      chatFile: requiredText(params.chatFile, "chatFile"),
      text: params.operation === "send" ? String(params.text ?? "") : null,
      modelOverride: optionalText(params.modelOverride),
      createdAt: "",
      expiresAt: "",
    };
    if (params.signal?.aborted) {
      return emptyCancelledCompletion("user");
    }
    const promise = this.enqueue(accountId, publicJob, this.options.jobTimeoutMs, true, params.onStreamText ?? null);
    const signal = params.signal;
    if (signal) {
      const onAbort = (): void => { this.requestCancel(accountId, publicJob.id, "user"); };
      signal.addEventListener("abort", onAbort, { once: true });
      const job = this.jobs.get(publicJob.id);
      if (job) job.abortCleanup = () => signal.removeEventListener("abort", onAbort);
    }
    return promise;
  }

  /**
   * Ask for a generation job to be stopped. Never waits on the job: the page is told through its next
   * heartbeat response and settles the job with `cancelled`.
   */
  public requestCancel(accountId: string, jobId: string, reason: WebRelayCancelReason): WebRelayCancelStatus {
    const job = this.jobs.get(jobId);
    if (!job || job.accountId !== accountId) return "not_found";
    if (!job.isGeneration) return "unsupported";
    if (job.cancel) return "already";

    if (job.state === "pending") {
      this.removeJob(jobId, "cancelled_pending");
      job.resolve(emptyCancelledCompletion(reason));
      return "accepted";
    }
    if (!this.workerSupportsCancel(job)) return "unsupported";

    const graceTimer = setTimeout(() => this.onCancelGraceExpired(jobId), this.options.cancelGraceMs);
    graceTimer.unref?.();
    job.cancel = { reason, requestedAtMs: Date.now(), graceTimer };
    return "accepted";
  }

  /** Cancel whichever generation job of this account is currently pending/claimed for the given id set. */
  public getJobStatus(accountId: string, jobId: string): "pending" | "claimed" | "cancelling" | "gone" {
    const job = this.jobs.get(jobId);
    if (!job || job.accountId !== accountId) return "gone";
    if (job.cancel) return "cancelling";
    return job.state;
  }

  public async executeControl(params: {
    accountId: string;
    operation: WebRelayControlOperation;
    payload?: Record<string, unknown>;
  }): Promise<GlobalSettingsSnapshot> {
    const accountId = requiredText(params.accountId, "accountId");
    const status = this.requireOnline(accountId);
    if (status.pendingJobs > 0 || status.activeJobs > 0) {
      throw new AppError("WEB_RELAY_SETTINGS_BUSY", "酒馆网页正在处理其他任务，请完成后再打开或修改全局设置", 409);
    }
    const publicJob: WebRelayJob = {
      id: crypto.randomUUID(),
      operation: params.operation,
      avatar: "",
      characterName: "",
      chatFile: "",
      text: null,
      modelOverride: null,
      controlPayload: normalizeControlPayload(params.operation, params.payload),
      createdAt: "",
      expiresAt: "",
    };
    const completion = await this.enqueue(accountId, publicJob, Math.min(this.options.jobTimeoutMs, 120_000), false);
    return decodeGlobalSettingsSnapshot(completion.result);
  }

  /** Reload the authenticated ST page and wait until its new document reconnects. */
  public async refreshPage(accountId: string): Promise<void> {
    const account = requiredText(accountId, "accountId");
    const previous = this.requireOnline(account).pageInstanceId;
    const completion = await this.enqueue(account, {
      id: crypto.randomUUID(),
      operation: "relay_refresh",
      avatar: "",
      characterName: "",
      chatFile: "",
      text: null,
      modelOverride: null,
      controlPayload: {},
      createdAt: "",
      expiresAt: "",
    }, 30_000, false);
    void completion;

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const current = this.getStatus(account);
      if (current.online && current.pageInstanceId && current.pageInstanceId !== previous) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
    throw new AppError("WEB_RELAY_REFRESH_TIMEOUT", "酒馆网页刷新后未能重新上线", 504);
  }

  private enqueue(
    accountId: string,
    publicJob: WebRelayJob,
    timeoutMs: number,
    isGeneration: boolean,
    onStreamText: ((text: string) => void) | null = null,
  ): Promise<WebRelayCompletion> {
    this.requireOnline(accountId);
    const now = Date.now();
    publicJob.createdAt = new Date(now).toISOString();
    publicJob.expiresAt = new Date(now + timeoutMs).toISOString();
    const id = publicJob.id;
    return new Promise<WebRelayCompletion>((resolve, reject) => {
      // While pending the timer bounds the queue wait; it restarts from the claim (see claimNext), so a
      // job that queued behind a long one is not charged for time the browser never spent on it.
      const timer = setTimeout(() => this.onJobTimeout(id), timeoutMs);
      timer.unref?.();

      this.jobs.set(id, {
        accountId,
        publicJob,
        isGeneration,
        state: "pending",
        claimedBy: null,
        leaseUntilMs: 0,
        runTimeoutMs: timeoutMs,
        timer,
        cancel: null,
        abortCleanup: null,
        onStreamText,
        lastStreamText: "",
        resolve,
        reject,
      });
      const order = this.jobOrderByAccount.get(accountId) ?? [];
      order.push(id);
      this.jobOrderByAccount.set(accountId, order);
      this.notifyPollers(accountId);
    });
  }

  public async poll(accountId: string, identity: RelayIdentity, requestedWaitMs?: number): Promise<WebRelayJob | null> {
    this.heartbeat(accountId, identity);
    const waitMs = Math.min(
      this.options.maxPollWaitMs,
      Math.max(0, Number.isFinite(requestedWaitMs) ? Number(requestedWaitMs) : this.options.maxPollWaitMs),
    );
    const immediate = this.claimNext(accountId, identity.workerId);
    if (immediate || waitMs <= 0) return immediate;

    await new Promise<void>((resolve) => {
      const waiters = this.waitersByAccount.get(accountId) ?? new Set<() => void>();
      let timer: ReturnType<typeof setTimeout>;
      const finish = () => {
        clearTimeout(timer);
        waiters.delete(finish);
        if (waiters.size === 0) this.waitersByAccount.delete(accountId);
        resolve();
      };
      waiters.add(finish);
      this.waitersByAccount.set(accountId, waiters);
      timer = setTimeout(finish, waitMs);
      timer.unref?.();
    });

    this.heartbeat(accountId, identity);
    return this.claimNext(accountId, identity.workerId);
  }

  public updateWorkerSettingsRev(accountId: string, workerId: string, settingsRev: string | null | undefined): void {
    const rev = optionalText(settingsRev);
    if (!rev) return;
    const worker = this.presenceByAccount.get(accountId)?.get(workerId);
    if (worker) worker.settingsRev = rev;
  }

  public complete(
    accountId: string,
    workerId: string,
    jobId: string,
    completion: Partial<WebRelayCompletion>,
  ): WebRelayReportOutcome {
    if (this.isLateReport(accountId, jobId, "complete")) return "late";
    const job = this.requireClaimedJob(accountId, workerId, jobId);
    const cancelRaceLost = job.cancel !== null;
    this.removeJob(jobId, "completed");
    job.resolve({
      ...baseCompletion(completion, jobId),
      cancelled: false,
      cancelReason: null,
      stopApplied: false,
      neverStarted: false,
      cancelRaceLost,
    });
    return "accepted";
  }

  /** The page stopped (or never began) the job after a cancel request and now reports a settled state. */
  public cancelled(
    accountId: string,
    workerId: string,
    jobId: string,
    completion: Partial<WebRelayCompletion>,
  ): WebRelayReportOutcome {
    if (this.isLateReport(accountId, jobId, "cancelled")) return "late";
    const job = this.requireClaimedJob(accountId, workerId, jobId);
    if (!job.cancel) {
      throw new AppError("WEB_RELAY_JOB_NOT_CANCELLING", "该任务没有收到停止请求", 409);
    }
    const reason = job.cancel.reason;
    this.removeJob(jobId, "cancelled");
    job.resolve({
      ...baseCompletion(completion, jobId),
      cancelled: true,
      cancelReason: reason,
      stopApplied: completion.stopApplied === true,
      neverStarted: completion.neverStarted === true,
      cancelRaceLost: false,
    });
    return "accepted";
  }

  public fail(
    accountId: string,
    workerId: string,
    jobId: string,
    message: string,
    options: { settled?: boolean; proof?: JobProof | null } = {},
  ): WebRelayReportOutcome {
    if (this.isLateReport(accountId, jobId, "fail")) return "late";
    const job = this.requireClaimedJob(accountId, workerId, jobId);
    const cancel = job.cancel;
    this.removeJob(jobId, "failed");
    const isGeneration = job.isGeneration;
    const text = String(message || "未知错误").slice(0, 1000);

    const reject = (error: WebRelayOutcomeError): void => {
      error.jobId = jobId;
      error.proof = options.proof ?? null;
      job.reject(error);
    };
    if (options.settled === false) {
      reject(new WebRelayOutcomeError(
        "WEB_RELAY_UNSETTLED",
        `网页无法确认生成状态：${text}`,
        504,
        false,
        "lost",
      ));
      return "accepted";
    }
    if (cancel?.reason === "timeout") {
      reject(new WebRelayOutcomeError(
        "WEB_RELAY_TIMEOUT",
        `网页完整模式生成超时（${Math.round(job.runTimeoutMs / 1000)} 秒），已停止`,
        504,
        true,
        "timeout",
      ));
      return "accepted";
    }
    if (cancel?.reason === "user") {
      job.resolve({
        ...baseCompletion({ proof: options.proof ?? null }, jobId),
        cancelled: true,
        cancelReason: "user",
        stopApplied: false,
        neverStarted: false,
        cancelRaceLost: false,
      });
      return "accepted";
    }
    reject(new WebRelayOutcomeError(
      isGeneration ? "WEB_RELAY_GENERATE_FAILED" : "WEB_RELAY_SETTINGS_FAILED",
      `${isGeneration ? "酒馆网页生成" : "酒馆全局设置操作"}失败：${text}`,
      502,
      true,
      "failed",
    ));
    return "accepted";
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.leaseSweeper);
    for (const [id, job] of [...this.jobs]) {
      const settled = job.state === "pending";
      this.removeJob(id, "closed");
      job.reject(new WebRelayOutcomeError(
        "WEB_RELAY_CLOSED",
        settled
          ? "网页中继服务已停止，请重新发送消息"
          : "网页中继服务已停止，酒馆网页可能仍在生成，结果未确认",
        503,
        settled,
        "closed",
      ));
    }
    for (const waiters of this.waitersByAccount.values()) {
      for (const finish of waiters) finish();
    }
    this.jobOrderByAccount.clear();
    this.presenceByAccount.clear();
    this.waitersByAccount.clear();
  }

  private accountJobs(accountId: string): InternalJob[] {
    return (this.jobOrderByAccount.get(accountId) ?? [])
      .map((id) => this.jobs.get(id))
      .filter((job): job is InternalJob => Boolean(job));
  }

  private requireOnline(accountId: string): WebRelayStatus {
    if (this.closed) throw new AppError("WEB_RELAY_CLOSED", "网页中继服务正在关闭", 503);
    const status = this.getStatus(accountId);
    if (!status.online) {
      throw new AppError(
        "WEB_RELAY_OFFLINE",
        "网页完整模式中继未在线。请发送 /relay status 检查状态，或发送 /relay restart 重启专用网页中继。",
        503,
      );
    }
    return status;
  }

  private workerSupportsCancel(job: InternalJob): boolean {
    if (!job.claimedBy) return false;
    return this.presenceByAccount.get(job.accountId)?.get(job.claimedBy)?.capabilities.includes("cancel") === true;
  }

  private claimNext(accountId: string, workerId: string): WebRelayJob | null {
    const now = Date.now();
    this.expireStaleClaims(accountId, now);
    const job = this.accountJobs(accountId).find((candidate) => candidate.state === "pending");
    if (!job) return null;
    job.state = "claimed";
    job.claimedBy = requiredText(workerId, "workerId");
    job.leaseUntilMs = now + this.options.leaseTimeoutMs;
    clearTimeout(job.timer);
    job.timer = setTimeout(() => this.onJobTimeout(job.publicJob.id), job.runTimeoutMs);
    job.timer.unref?.();
    return { ...job.publicJob };
  }

  private onJobTimeout(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    const seconds = Math.round(job.runTimeoutMs / 1000);
    if (job.state === "pending") {
      this.removeJob(jobId, "timeout_pending");
      job.reject(new WebRelayOutcomeError(
        "WEB_RELAY_TIMEOUT",
        `${job.isGeneration ? "网页完整模式生成" : "酒馆全局设置操作"}在队列中等待超时（${seconds} 秒），任务未开始`,
        504,
        true,
        "timeout",
      ));
      return;
    }
    if (job.isGeneration && !job.cancel && this.workerSupportsCancel(job)) {
      // Ask the page to stop and let it settle the job; only then is the chat safe to reconcile.
      this.requestCancel(job.accountId, jobId, "timeout");
      return;
    }
    this.removeJob(jobId, "timeout_unsettled");
    job.reject(new WebRelayOutcomeError(
      "WEB_RELAY_TIMEOUT",
      `${job.isGeneration ? "网页完整模式生成" : "酒馆全局设置操作"}超时（${seconds} 秒），酒馆网页可能仍在运行，结果未确认`,
      504,
      false,
      "timeout",
    ));
  }

  private onCancelGraceExpired(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job?.cancel) return;
    this.removeJob(jobId, "cancel_unsettled");
    job.reject(new WebRelayOutcomeError(
      "WEB_RELAY_UNSETTLED",
      "已请求停止，但酒馆网页没有在限定时间内确认，结果未确认",
      504,
      false,
      "lost",
    ));
  }

  private expireStaleClaims(accountId: string, now: number): void {
    for (const job of this.accountJobs(accountId)) {
      if (job.state === "claimed" && job.leaseUntilMs <= now) {
        this.removeJob(job.publicJob.id, "lease_lost");
        job.reject(new WebRelayOutcomeError(
          "WEB_RELAY_DISCONNECTED",
          "网页中继在生成过程中失去连接，酒馆网页可能仍在生成，结果未确认。为避免重复生成，任务不会自动转交或重试。",
          503,
          false,
          "lost",
        ));
      }
    }
  }

  private prunePresence(accountId: string, now: number): void {
    const workers = this.presenceByAccount.get(accountId);
    if (!workers) return;
    for (const [workerId, presence] of workers) {
      if (now - presence.lastSeenMs > this.options.presenceTimeoutMs) workers.delete(workerId);
    }
    if (workers.size === 0) this.presenceByAccount.delete(accountId);
  }

  private requireClaimedJob(accountId: string, workerId: string, jobId: string): InternalJob {
    const job = this.jobs.get(jobId);
    if (!job || job.accountId !== accountId) {
      throw new AppError("WEB_RELAY_JOB_NOT_FOUND", "网页中继任务不存在或已经结束", 404);
    }
    if (job.state !== "claimed" || job.claimedBy !== workerId) {
      throw new AppError("WEB_RELAY_JOB_NOT_CLAIMED", "该任务不属于当前网页中继", 409);
    }
    return job;
  }

  /** A report for a job that was already settled (timeout, lease loss, cancel grace) is acknowledged, not an error. */
  private isLateReport(accountId: string, jobId: string, kind: string): boolean {
    if (this.jobs.has(jobId)) return false;
    const tombstone = this.tombstones.get(jobId);
    if (!tombstone || tombstone.accountId !== accountId) return false;
    console.warn(JSON.stringify({
      scope: "web_relay",
      event: "late_report",
      jobId,
      kind,
      previousOutcome: tombstone.outcome,
      ageMs: Date.now() - tombstone.atMs,
    }));
    return true;
  }

  private removeJob(jobId: string, outcome: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    clearTimeout(job.timer);
    if (job.cancel) clearTimeout(job.cancel.graceTimer);
    job.abortCleanup?.();
    job.abortCleanup = null;
    job.onStreamText = null;
    this.jobs.delete(jobId);
    this.recordTombstone(jobId, job.accountId, outcome);
    const order = this.jobOrderByAccount.get(job.accountId)?.filter((id) => id !== jobId) ?? [];
    if (order.length > 0) this.jobOrderByAccount.set(job.accountId, order);
    else this.jobOrderByAccount.delete(job.accountId);
  }

  private recordTombstone(jobId: string, accountId: string, outcome: string): void {
    const now = Date.now();
    this.tombstones.set(jobId, { accountId, outcome, atMs: now });
    if (this.tombstones.size <= TOMBSTONE_LIMIT) return;
    for (const [id, entry] of this.tombstones) {
      if (now - entry.atMs > TOMBSTONE_TTL_MS || this.tombstones.size > TOMBSTONE_LIMIT) this.tombstones.delete(id);
      else break;
    }
  }

  private notifyPollers(accountId: string): void {
    const waiters = this.waitersByAccount.get(accountId);
    if (!waiters) return;
    for (const finish of [...waiters]) finish();
  }
}

function baseCompletion(completion: Partial<WebRelayCompletion>, jobId: string): Pick<
  WebRelayCompletion,
  "jobId" | "proof" | "messageIndex" | "chatId" | "characterAvatar" | "replyHash" | "replyLength" | "result"
> {
  return {
    jobId,
    proof: completion.proof ?? null,
    messageIndex: Number.isInteger(completion.messageIndex) ? Number(completion.messageIndex) : null,
    chatId: optionalText(completion.chatId),
    characterAvatar: optionalText(completion.characterAvatar),
    replyHash: optionalText(completion.replyHash),
    replyLength: Number.isInteger(completion.replyLength) ? Number(completion.replyLength) : null,
    ...(completion.result !== undefined ? { result: completion.result } : {}),
  };
}

function emptyCancelledCompletion(reason: WebRelayCancelReason): WebRelayCompletion {
  return {
    jobId: "",
    proof: null,
    messageIndex: null,
    chatId: null,
    characterAvatar: null,
    replyHash: null,
    replyLength: null,
    cancelled: true,
    cancelReason: reason,
    stopApplied: false,
    neverStarted: true,
    cancelRaceLost: false,
  };
}
