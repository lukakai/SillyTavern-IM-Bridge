import { Bot } from "grammy";
import type { AccountConfigRecord, AccountConfigRepository } from "../ports/repositories";
import { AppError } from "../../shared/errors/app-error";
import { nowIso } from "../../shared/utils/time";
import {
  BOT_COMMANDS,
  BOT_DESCRIPTION,
  BOT_SHORT_DESCRIPTION,
} from "../../delivery/telegram/commands";
import {
  registerHandlers,
  type BotInstanceContext,
  type BotRuntimeConfig,
} from "../../delivery/telegram/handlers";
import {
  TelegramSender,
} from "../../delivery/telegram/telegram-sender";
import {
  TelegramChatQueue,
  type TelegramChatQueueOptions,
} from "../../delivery/telegram/telegram-chat-queue";

export type BotStatus = "starting" | "running" | "stopping" | "stopped" | "error";

export interface BotEntry {
  accountId: string;
  handle: string | null;
  bot: Bot;
  sender: TelegramSender;
  queue: TelegramChatQueue;
  startedAt: string;
  username: string | null;
  lastError: string | null;
  status: BotStatus;
}

interface InternalBotEntry extends BotEntry {
  stopping: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryAttempt: number;
  stableTimer: ReturnType<typeof setTimeout> | null;
}

export interface BotManagerOptions {
  retryDelaysMs?: number[];
  maxPollingRetries?: number;
  stableResetMs?: number;
}

export interface BotManagerDependencies {
  /** Called before a bot starts accepting work (re-opens the account in the generation registry). */
  beforeStartBot?: (accountId: string) => void;
  /** Called before a bot is stopped: stop and settle in-flight generations. */
  beforeStopBot?: (accountId: string) => Promise<void>;
  configRepo: AccountConfigRepository;
  resolveHandle: (accountId: string) => string | null;
  buildRuntimeConfig: (cfg: AccountConfigRecord) => BotRuntimeConfig;
  buildQueueOptions: (cfg: AccountConfigRecord) => TelegramChatQueueOptions;
  registerBot: (
    bot: Bot,
    botCtx: BotInstanceContext,
    sender: TelegramSender,
    queue: TelegramChatQueue,
  ) => void;
  createBot?: (token: string) => Bot;
}

const DEFAULT_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
const DEFAULT_MAX_POLLING_RETRIES = 6;
const DEFAULT_STABLE_RESET_MS = 30_000;

function isUnauthorizedBotError(error: unknown): boolean {
  const status = (error as { error_code?: unknown; status?: unknown } | null)?.error_code
    ?? (error as { status?: unknown } | null)?.status;
  if (Number(status) === 401) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\b401\b.*unauthorized|unauthorized.*\b401\b|bot token is invalid/i.test(message);
}

export class BotManager {
  private readonly entries = new Map<string, InternalBotEntry>();
  private readonly syncedMetadataByAccount = new Map<string, string>();
  private readonly deps: BotManagerDependencies;
  private readonly retryDelaysMs: number[];
  private readonly maxPollingRetries: number;
  private readonly stableResetMs: number;
  private shuttingDown = false;

  public constructor(deps: BotManagerDependencies, options: BotManagerOptions = {}) {
    this.deps = deps;
    this.retryDelaysMs = options.retryDelaysMs && options.retryDelaysMs.length > 0
      ? options.retryDelaysMs
      : DEFAULT_RETRY_DELAYS_MS;
    this.maxPollingRetries = Math.max(0, options.maxPollingRetries ?? DEFAULT_MAX_POLLING_RETRIES);
    this.stableResetMs = Math.max(50, options.stableResetMs ?? DEFAULT_STABLE_RESET_MS);
  }

  public list(): BotEntry[] {
    return [...this.entries.values()];
  }

  public get(accountId: string): BotEntry | null {
    return this.entries.get(accountId) ?? null;
  }

  private clearTimers(entry: InternalBotEntry): void {
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    if (entry.stableTimer) {
      clearTimeout(entry.stableTimer);
      entry.stableTimer = null;
    }
  }

  public async startBot(accountId: string, opts: { fromAutostart?: boolean; retryAttempt?: number } = {}): Promise<BotEntry> {
    this.shuttingDown = false;
    const existing = this.entries.get(accountId);
    if (existing) {
      if (existing.status === "error") {
        this.clearTimers(existing);
        this.entries.delete(accountId);
      } else {
        throw new AppError("BOT_ALREADY_RUNNING", "Bot 已在运行", 409);
      }
    }
    const cfg = this.deps.configRepo.get(accountId);
    if (!cfg) {
      throw new AppError("ACCOUNT_CONFIG_MISSING", "账号配置缺失", 404);
    }
    this.deps.beforeStartBot?.(accountId);
    if (!cfg.telegramBotToken) {
      throw new AppError("BOT_TOKEN_MISSING", "请先配置 bot token", 400);
    }
    const queue = new TelegramChatQueue(this.deps.buildQueueOptions(cfg));
    const sender = new TelegramSender(queue, { enableOutboundLogs: true });
    const bot = this.deps.createBot ? this.deps.createBot(cfg.telegramBotToken) : new Bot(cfg.telegramBotToken);
    const handle = this.deps.resolveHandle(accountId);
    const entry: InternalBotEntry = {
      accountId,
      handle,
      bot,
      sender,
      queue,
      startedAt: nowIso(),
      username: null,
      lastError: null,
      status: "starting",
      stopping: false,
      retryTimer: null,
      retryAttempt: opts.retryAttempt ?? 0,
      stableTimer: null,
    };
    this.entries.set(accountId, entry);

    bot.catch((err) => {
      entry.lastError = err instanceof Error ? err.message : String(err);
      console.error(JSON.stringify({ scope: "bot_manager", accountId, event: "bot_error", message: entry.lastError }));
    });

    try {
      if (typeof bot.api.getMe === "function") {
        const me = await bot.api.getMe();
        if (typeof me?.username === "string" && me.username) {
          entry.username = me.username;
        }
      }
    } catch (error) {
      entry.lastError = error instanceof Error ? error.message : String(error);
      entry.status = "error";
      if (isUnauthorizedBotError(error)) {
        this.entries.delete(accountId);
        this.deps.configRepo.upsert(accountId, { botEnabled: false });
        throw new AppError("BOT_INIT_FAILED", `Bot Token 无效或已失效: ${entry.lastError}`, 502);
      }
      if (opts.fromAutostart) {
        this.scheduleReconnect(entry, cfg.telegramAllowedUserIds, "init_retry");
        throw new AppError("BOT_INIT_FAILED", `Bot 初始化暂未连上 Telegram（已安排自动重连）: ${entry.lastError}`, 502);
      }
      this.entries.delete(accountId);
      throw new AppError("BOT_INIT_FAILED", `Bot 初始化失败: ${entry.lastError}`, 502);
    }

    await this.syncBotMetadataBestEffort(accountId, cfg.telegramBotToken, bot);

    const botCtx: BotInstanceContext = {
      accountId,
      config: this.deps.buildRuntimeConfig(cfg),
      sender,
    };

    this.deps.registerBot(bot, botCtx, sender, queue);

    void bot
      .start({
        onStart: ({ username }) => {
          if (entry.stopping || this.entries.get(accountId) !== entry) return;
          entry.username = username || entry.username;
          entry.status = "running";
          entry.lastError = null;
          if (entry.stableTimer) clearTimeout(entry.stableTimer);
          entry.stableTimer = setTimeout(() => {
            if (this.entries.get(accountId) === entry && entry.status === "running") {
              entry.retryAttempt = 0;
            }
          }, this.stableResetMs);
          entry.stableTimer.unref?.();
        },
      })
      .catch((error) => {
        if (entry.stopping || this.shuttingDown || this.entries.get(accountId) !== entry) return;
        this.clearTimers(entry);
        entry.lastError = error instanceof Error ? error.message : String(error);
        entry.status = "error";
        console.error(JSON.stringify({ scope: "bot_manager", accountId, event: "bot_start_failed", message: entry.lastError }));
        if (isUnauthorizedBotError(error)) {
          this.deps.configRepo.upsert(accountId, { botEnabled: false });
          void this.notifyTerminalFailure(entry, cfg.telegramAllowedUserIds);
          return;
        }
        this.scheduleReconnect(entry, cfg.telegramAllowedUserIds, "polling_retry");
      });

    this.deps.configRepo.upsert(accountId, { botEnabled: true });
    return entry;
  }

  private async syncBotMetadataBestEffort(accountId: string, token: string, bot: Bot): Promise<void> {
    const signature = `${token.slice(-8)}:${JSON.stringify(BOT_COMMANDS)}:${BOT_DESCRIPTION}:${BOT_SHORT_DESCRIPTION}`;
    if (this.syncedMetadataByAccount.get(accountId) === signature) {
      return;
    }
    try {
      await bot.api.setMyCommands(BOT_COMMANDS);
      await bot.api.setMyDescription(BOT_DESCRIPTION);
      await bot.api.setMyShortDescription(BOT_SHORT_DESCRIPTION);
      this.syncedMetadataByAccount.set(accountId, signature);
    } catch (error) {
      if (isUnauthorizedBotError(error)) {
        this.entries.delete(accountId);
        this.deps.configRepo.upsert(accountId, { botEnabled: false });
        const message = error instanceof Error ? error.message : String(error);
        throw new AppError("BOT_INIT_FAILED", `Bot Token 无效或已失效: ${message}`, 502);
      }
      console.warn(JSON.stringify({
        scope: "bot_manager",
        accountId,
        event: "metadata_sync_skipped",
        message: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  private scheduleReconnect(entry: InternalBotEntry, telegramUserIds: string[], reason: "init_retry" | "polling_retry"): void {
    if (entry.stopping || this.shuttingDown) return;
    const nextAttempt = entry.retryAttempt + 1;
    if (nextAttempt > this.maxPollingRetries) {
      console.error(JSON.stringify({
        scope: "bot_manager",
        accountId: entry.accountId,
        event: "reconnect_exhausted",
        attempts: entry.retryAttempt,
        lastError: entry.lastError,
      }));
      void this.notifyTerminalFailure(entry, telegramUserIds);
      return;
    }
    entry.retryAttempt = nextAttempt;
    const delayMs = this.retryDelaysMs[Math.min(nextAttempt - 1, this.retryDelaysMs.length - 1)] ?? 15_000;
    console.warn(JSON.stringify({
      scope: "bot_manager",
      accountId: entry.accountId,
      event: reason,
      attempt: nextAttempt,
      delayMs,
      lastError: entry.lastError,
    }));
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      if (entry.stopping || this.shuttingDown || this.entries.get(entry.accountId) !== entry) return;
      const latestCfg = this.deps.configRepo.get(entry.accountId);
      if (!latestCfg?.botEnabled || !latestCfg.telegramBotToken) {
        this.entries.delete(entry.accountId);
        return;
      }
      void this.startBot(entry.accountId, { fromAutostart: true, retryAttempt: nextAttempt }).catch(() => {
        // Already logged and re-scheduled inside startBot when appropriate.
      });
    }, delayMs);
    entry.retryTimer.unref?.();
  }

  /**
   * 停止单个 bot。
   * @param opts.disable 是否把 account_configs.bot_enabled 写成 false。
   *   - true（默认）：用户主动停止 / 路由 stop，下次不应自动拉起
   *   - false：进程退出时的 stopAll，只停 polling，保留 enabled，便于下次 autostart
   */
  public async stopBot(accountId: string, opts: { disable?: boolean } = {}): Promise<void> {
    const disable = opts.disable !== false;
    const entry = this.entries.get(accountId);
    if (!entry) {
      // 进程里没在跑，但用户点了停止：仍要持久化 disabled。
      if (disable) {
        try { this.deps.configRepo.upsert(accountId, { botEnabled: false }); }
        catch (e) { console.error(JSON.stringify({ scope: "bot_manager", accountId, event: "config_disable_failed", message: e instanceof Error ? e.message : String(e) })); }
      }
      return;
    }
    entry.stopping = true;
    this.clearTimers(entry);
    const wasRunningOrStarting = entry.status === "running" || entry.status === "starting";
    entry.status = "stopping";
    try {
      await this.deps.beforeStopBot?.(accountId);
    } catch (error) {
      console.error(JSON.stringify({
        scope: "bot_manager",
        accountId,
        event: "before_stop_failed",
        message: error instanceof Error ? error.message : String(error),
      }));
    }
    try {
      if (wasRunningOrStarting) {
        await entry.bot.stop();
      }
    } catch (error) {
      entry.lastError = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ scope: "bot_manager", accountId, event: "bot_stop_failed", message: entry.lastError }));
    } finally {
      if (this.entries.get(accountId) === entry) {
        this.entries.delete(accountId);
      }
      if (disable) {
        try { this.deps.configRepo.upsert(accountId, { botEnabled: false }); }
        catch (e) { console.error(JSON.stringify({ scope: "bot_manager", accountId, event: "config_disable_failed", message: e instanceof Error ? e.message : String(e) })); }
      }
    }
  }

  public async restartBot(accountId: string): Promise<BotEntry> {
    // 重启是运维动作，不要把 enabled 清掉；startBot 成功后会再写成 true。
    await this.stopBot(accountId, { disable: false });
    return this.startBot(accountId);
  }

  public async autostartAll(): Promise<void> {
    const cfgs = this.deps.configRepo.listEnabledWithToken();
    console.log(JSON.stringify({
      scope: "bot_manager",
      event: "autostart_begin",
      count: cfgs.length,
      accountIds: cfgs.map((c) => c.accountId),
    }));
    const results = await Promise.allSettled(cfgs.map((cfg) => this.startBot(cfg.accountId, { fromAutostart: true })));
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
        console.error(JSON.stringify({
          scope: "bot_manager",
          event: "autostart_one_failed",
          accountId: cfgs[index]?.accountId,
          message: reason,
        }));
      }
    }
  }

  public async stopAll(): Promise<void> {
    this.shuttingDown = true;
    const ids = [...this.entries.keys()];
    // 进程退出只停 polling，绝不能把 bot_enabled 打成 0，否则下次 autostartAll 会空跑。
    await Promise.allSettled(ids.map((id) => this.stopBot(id, { disable: false })));
  }

  private async notifyTerminalFailure(entry: BotEntry, telegramUserIds: string[]): Promise<void> {
    if (telegramUserIds.length === 0) return;
    const reason = (entry.lastError ?? "未知错误").replace(/\s+/g, " ").slice(0, 300);
    const text = [
      "⚠️ Telegram Bot 轮询已停止",
      `原因：${reason}`,
      "请到 SillyTavern 的 IM Bridge 管理页查看状态并重启 Bot。",
    ].join("\n");
    const results = await Promise.allSettled(
      telegramUserIds.map((telegramUserId) => entry.bot.api.sendMessage(telegramUserId, text)),
    );
    const failed = results.filter((result) => result.status === "rejected").length;
    if (failed > 0) {
      console.error(JSON.stringify({
        scope: "bot_manager",
        accountId: entry.accountId,
        event: "terminal_failure_alert_failed",
        failed,
        total: results.length,
      }));
    }
  }
}
