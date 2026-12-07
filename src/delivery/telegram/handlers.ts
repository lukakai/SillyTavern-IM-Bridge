import { Bot, Context } from "grammy";
import { Buffer } from "node:buffer";
import type { AppServices } from "../../plugin/build-services";
import type {
  CharacterSummary,
  ChatSearchResult,
  ModelSummary,
  RecentSessionPreview,
  StreamEvent,
  WorldBookEntryView,
  WorldBookSummary,
  WorldBookView,
} from "../../core/models/index";
import type { GlobalSettingsSnapshot, WebRelayStatus } from "../../core/services/web-relay-service";
import type { RelaySupervisorAction, RelaySupervisorStatus } from "../../core/services/relay-supervisor-client";
import { AppError } from "../../shared/errors/app-error";
import { buildSessionKey, createRequestId } from "../../shared/utils/ids";
import {
  COMPRESSION_MODEL_CALLBACK_PREFIX,
  groupModelsByProvider,
  renderCharactersPage,
  renderCharacterModeSelection,
  renderGreetingSelection,
  renderCompressProgress,
  renderCompressResult,
  renderCurrentStateRich,
  renderHelp,
  renderHistoryPage,
  renderLastTurnRich,
  renderLatestDialogueRich,
  renderModelPage,
  renderProviderModelPage,
  renderProviderPage,
  renderRecentSessionsPage,
  renderTelegramResponse,
  renderUndoResults,
  splitTelegramResponse,
  splitTelegramText,
  type TelegramResponseRender,
} from "./render";
import { StreamRenderer } from "./stream-renderer";
import {
  combineInlineKeyboards,
  decodeSwipeCallback,
  renderSwipeKeyboard,
  type TelegramSwipeAction,
} from "./swipe";
import { decodeRetryCallback, renderRetryKeyboard } from "./retry";
import { decodeStopCallback, renderStopKeyboard } from "./stop";
import { TurnTailMismatchError } from "../../core/services/chat-edit-service";
import {
  GenerationCancelledError,
  GenerationEmptyReplyError,
  GenerationUncertainError,
} from "../../core/services/generation-errors";
import type { GenerationRun, GenerationRunMode } from "../../core/services/generation-registry";
import {
  applyXuanxiangAction,
  createStoredXuanxiang,
  decodeStoredXuanxiang,
  decodeXuanxiangCallback,
  formatXuanxiangSelection,
  renderXuanxiangPanel,
  type StoredXuanxiang,
} from "./xuanxiang";
import {
  createStoredCatOptions,
  decodeCatOptionCallback,
  decodeCatOptionCopyCallback,
  decodeCatOptionForkCallback,
  decodeForkControlCallback,
  decodeStoredCatOptions,
  extractCatOptions,
  formatOptionBadge,
  renderCatOptionsCopyMessage,
  renderCatOptionsKeyboard,
  renderForkCheckpointCard,
} from "./cat-options";
import {
  renderWorldBookChangePreview,
  renderWorldBookEntriesPage,
  renderWorldBookEntry,
  renderWorldBookPage,
} from "./world-book";
import { WorldBookMessageCleanup } from "./world-book-cleanup";
import { buildHealthSnapshot, renderHealthSnapshot } from "../../plugin/health";
import {
  groupGlobalPrompts,
  renderGlobalPresetPage,
  renderGlobalProfilePage,
  renderPromptBulkPreview,
  renderPromptChangePreview,
  renderPromptGroups,
  renderPromptOptions,
  renderPromptSections,
} from "./global-settings";

type BotContext = Context;

interface GreetingMenuState {
  accountId: string;
  chatId: string;
  avatar: string;
  characterName: string;
  greetings: string[];
  index: number;
  messageIds: number[];
  expiresAt: number;
}

const greetingMenus = new Map<string, GreetingMenuState>();
const GREETING_MENU_TTL_MS = 30 * 60 * 1000;

interface RecentMenuState {
  items: RecentSessionPreview[];
  expiresAt: number;
}

const recentMenus = new Map<string, RecentMenuState>();
const RECENT_MENU_TTL_MS = 30 * 60 * 1000;

function getRecentMenu(key: string): RecentMenuState | undefined {
  const now = Date.now();
  for (const [entryKey, entry] of recentMenus) {
    if (entry.expiresAt <= now) recentMenus.delete(entryKey);
  }
  return recentMenus.get(key);
}

function getGreetingMenu(key: string): GreetingMenuState | undefined {
  const now = Date.now();
  for (const [entryKey, entry] of greetingMenus) {
    if (entry.expiresAt <= now) greetingMenus.delete(entryKey);
  }
  return greetingMenus.get(key);
}

interface WorldBookPendingChange {
  entryRef: string;
  expectedRevision: string;
  content?: string;
  enabled?: boolean;
  constant?: boolean;
}

interface WorldBookMenuState {
  accountId: string;
  chatId: number;
  userId: string;
  books: WorldBookSummary[];
  bookScope: "all" | "current";
  scopeLabel: string | null;
  bookSearch: string;
  currentBook: WorldBookView | null;
  entrySearch: string;
  selectedEntryRef: string | null;
  messageId: number | null;
  editPromptMessageId: number | null;
  pending: WorldBookPendingChange | null;
  saving: boolean;
  cleanup: WorldBookMessageCleanup;
  expiresAt: number;
}

const worldBookMenus = new Map<string, WorldBookMenuState>();
const WORLD_BOOK_MENU_TTL_MS = 30 * 60 * 1000;
const WORLD_BOOK_EDIT_TTL_MS = 24 * 60 * 60 * 1000;
const WORLD_BOOK_MESSAGE_IDLE_MS = 15 * 60 * 1000;

export interface BotRuntimeConfig {
  pageSize: number;
  tgStreamMinRenderIntervalMs: number;
  tgStreamMinDeltaChars: number;
  tgStreamFirstRenderMinChars: number;
  tgStreamHardChunkSize: number;
  tgStreamProgressSingleMessageOnly: boolean;
  tgDisableProgressWhenDegraded: boolean;
}

export interface BotInstanceContext {
  accountId: string;
  config: BotRuntimeConfig;
  sender: import("./telegram-sender").TelegramSender;
}

function getTelegramUserId(ctx: BotContext): string | null {
  return ctx.from?.id ? String(ctx.from.id) : null;
}

async function requireAuthorized(ctx: BotContext, deps: AppServices, botCtx: BotInstanceContext): Promise<string | null> {
  const userId = getTelegramUserId(ctx);
  if (!userId) {
    return null;
  }
  if (!deps.accountConfigService.isTelegramUserAllowed(botCtx.accountId, userId)) {
    await replyText(ctx, botCtx, "未授权：当前 Telegram 用户不在白名单中。");
    return null;
  }
  deps.accountConfigService.linkTelegramIdentity(botCtx.accountId, userId);
  return userId;
}

function getAccountId(_userId: string, _deps: AppServices, botCtx: BotInstanceContext): string {
  return botCtx.accountId;
}

async function requireWorldBookAdmin(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  accountId: string,
): Promise<boolean> {
  if (deps.repositories.accountRepository.getSTUserAccount(accountId)?.role === "admin") return true;
  await replyText(ctx, botCtx, "只有 SillyTavern 管理员账号绑定的 Bot 可以管理世界书。", { priority: "critical" });
  return false;
}

async function requireGlobalSettingsAdmin(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  accountId: string,
): Promise<boolean> {
  if (deps.repositories.accountRepository.getSTUserAccount(accountId)?.role === "admin") return true;
  await replyText(ctx, botCtx, "只有 SillyTavern 管理员账号绑定的 Bot 可以修改全局 API、模型和预设。", { priority: "critical" });
  return false;
}

function describeRelayHostTitle(supervisor: RelaySupervisorStatus | null): string {
  const label = supervisor?.label?.trim() ?? "";
  if (!label) return "专用网页中继";
  if (/^com\.|mac|darwin/i.test(label)) return `Mac mini 网页中继 (${label})`;
  if (/sillytavern-relay|docker|unraid/i.test(label)) return `Unraid 容器网页中继 (${label})`;
  return `专用网页中继 (${label})`;
}

function formatRelayMemory(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  }
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MiB`;
}

function formatRelayUptime(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(safe / 86_400);
  const hours = Math.floor((safe % 86_400) / 3_600);
  const minutes = Math.floor((safe % 3_600) / 60);
  const seconds = safe % 60;
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  if (minutes > 0) return `${minutes} 分 ${seconds} 秒`;
  return `${seconds} 秒`;
}

export function renderRelayStatus(relay: WebRelayStatus, supervisor: RelaySupervisorStatus | null): string {
  const lines = [
    `${describeRelayHostTitle(supervisor)}：`,
    `酒馆页面：${relay.online ? `🟢 在线（${relay.workerCount} 个页面）` : "⚪ 离线"}`,
    `中继版本：${relay.relayVersion ?? "未知"}`,
    `待处理任务：${relay.pendingJobs}，执行中：${relay.activeJobs}`,
  ];
  if (!supervisor) {
    lines.push("中继控制器：未配置（仅可使用 /relay refresh，且页面必须在线）");
  } else if (!supervisor.configured) {
    lines.push("中继控制器：未配置");
  } else if (!supervisor.reachable) {
    lines.push(`中继控制器：🔴 不可达${supervisor.message ? `（${supervisor.message}）` : ""}`);
  } else {
    lines.push(`无头浏览器服务：${supervisor.state === "running" ? "🟢 运行中" : supervisor.state === "stopped" ? "⚪ 已停止" : "🟡 状态未知"}${supervisor.pid ? `（PID ${supervisor.pid}）` : ""}`);
    const metrics: string[] = [];
    if (typeof supervisor.memoryBytes === "number" && Number.isFinite(supervisor.memoryBytes) && supervisor.memoryBytes > 0) {
      metrics.push(`内存 ${formatRelayMemory(supervisor.memoryBytes)}`);
    }
    if (typeof supervisor.uptimeSeconds === "number" && Number.isFinite(supervisor.uptimeSeconds) && supervisor.uptimeSeconds >= 0) {
      metrics.push(`已运行 ${formatRelayUptime(supervisor.uptimeSeconds)}`);
    }
    if (metrics.length > 0) {
      lines.push(`运行指标：${metrics.join(" · ")}`);
    }
    if (supervisor.message && supervisor.state !== "running") {
      lines.push(`备注：${supervisor.message}`);
    }
  }
  lines.push("", "/relay refresh - 刷新酒馆页面", "/relay start|stop|restart - 控制无头浏览器服务");
  return lines.join("\n");
}

async function getCharacters(deps: AppServices): Promise<CharacterSummary[]> {
  return deps.characterService.listCharacters();
}

async function getModels(accountId: string, deps: AppServices): Promise<{ models: ModelSummary[]; currentModel: string }> {
  const [result, snapshot] = await Promise.all([
    deps.modelService.listAvailableModels(accountId),
    getGlobalSettings(accountId, deps),
  ]);
  return {
    models: result.items,
    currentModel: snapshot.currentModel ?? result.currentModel,
  };
}

async function getCompressionModels(accountId: string, deps: AppServices): Promise<{ models: ModelSummary[]; currentModel: string }> {
  const result = await deps.modelService.listCompressionModels(accountId);
  return {
    models: result.items,
    currentModel: result.overrideModel ?? result.currentModel,
  };
}

async function getCurrentCharacterChats(accountId: string, deps: AppServices): Promise<{ characterName: string; avatar: string; chats: ChatSearchResult[] } | null> {
  const state = deps.sessionService.getActiveSession(accountId);
  if (!state?.activeCharacterAvatar || !state.activeCharacterName) {
    return null;
  }

  const chats = await deps.characterService.listCharacterChats(state.activeCharacterAvatar);
  return {
    characterName: state.activeCharacterName,
    avatar: state.activeCharacterAvatar,
    chats,
  };
}

function encodeCallbackToken(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function decodeCallbackToken(value: string): string | null {
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    return decoded.trim() || null;
  } catch {
    return null;
  }
}

async function replyCharacters(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  page = 0,
  search = "",
): Promise<void> {
  const allCharacters = await getCharacters(deps);
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const characters = normalizedSearch
    ? allCharacters.filter((character) => `${character.name} ${character.avatar}`.toLocaleLowerCase().includes(normalizedSearch))
    : allCharacters;
  const searchToken = normalizedSearch ? encodeCallbackToken(search.trim()) : "";
  const rendered = renderCharactersPage(characters, page, botCtx.config.pageSize, searchToken, search.trim());
  await replyText(ctx, botCtx, rendered.text, { reply_markup: rendered.keyboard });
}

async function replyCharacterMode(ctx: BotContext, botCtx: BotInstanceContext, characterName: string): Promise<void> {
  const rendered = renderCharacterModeSelection(characterName);
  await replyText(ctx, botCtx, rendered.text, { reply_markup: rendered.keyboard });
}

async function replyGreetingSelection(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  accountId: string,
  index = 0,
): Promise<void> {
  const state = deps.sessionService.getActiveSession(accountId);
  if (!state?.activeCharacterAvatar || !state.activeCharacterName) {
    await replyText(ctx, botCtx, "当前还没有选择角色，请先使用 /chars。");
    return;
  }
  const greetings = await deps.characterService.listCharacterOpenings(state.activeCharacterAvatar);
  if (greetings.length <= 1) {
    const chatId = ctx.chat?.id;
    if (chatId) greetingMenus.delete(`${accountId}:${chatId}`);
    await createNewChat(ctx, deps, botCtx, accountId, 0);
    return;
  }
  const rendered = renderGreetingSelection(state.activeCharacterName, greetings, index);
  const chatId = ctx.chat?.id;
  if (!chatId) {
    await replyText(ctx, botCtx, "无法确定 Telegram 会话，请重新使用 /new。", { priority: "critical" });
    return;
  }
  const key = `${accountId}:${chatId}`;
  const previous = getGreetingMenu(key);
  const messageIds = await renderGreetingMenu(ctx, botCtx, chatId, rendered.text, rendered.keyboard, previous?.messageIds ?? []);
  greetingMenus.set(key, {
    accountId,
    chatId: String(chatId),
    avatar: state.activeCharacterAvatar,
    characterName: state.activeCharacterName,
    greetings,
    index: Math.min(Math.max(Math.floor(index), 0), greetings.length - 1),
    messageIds,
    expiresAt: Date.now() + GREETING_MENU_TTL_MS,
  });
}

async function createNewChat(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  accountId: string,
  openingIndex: number,
): Promise<void> {
  const state = deps.sessionService.getActiveSession(accountId);
  if (!state?.activeCharacterAvatar || !state.activeCharacterName) {
    await replyText(ctx, botCtx, "当前还没有选择角色，请先使用 /chars。");
    return;
  }
  const created = await deps.characterService.createChatFromCharacter(state.activeCharacterAvatar, openingIndex);
  deps.sessionService.setActiveSession(accountId, created.avatar, created.characterName, created.fileId);
  const latestRecord = await deps.stClient.getLatestDialogueRecord(created.avatar, created.fileId);
  await replyRenderedResponse(ctx, botCtx, renderLatestDialogueRich(created.characterName, created.fileId, latestRecord));
}

async function replyHistory(ctx: BotContext, deps: AppServices, accountId: string, botCtx: BotInstanceContext, page = 0): Promise<void> {
  const result = await getCurrentCharacterChats(accountId, deps);
  if (!result) {
    await replyText(ctx, botCtx, "当前还没有选择角色。请先使用 /characters。");
    return;
  }

  if (result.chats.length === 0) {
    await replyText(ctx, botCtx, `角色 ${result.characterName} 当前没有可选的历史会话。`);
    return;
  }

  const rendered = renderHistoryPage(result.characterName, result.chats, page, botCtx.config.pageSize);
  await replyText(ctx, botCtx, rendered.text, { reply_markup: rendered.keyboard });
}

async function replyModels(ctx: BotContext, deps: AppServices, accountId: string, botCtx: BotInstanceContext, page = 0): Promise<void> {
  const { models, currentModel } = await getModels(accountId, deps);
  if (models.length === 0) {
    await replyText(ctx, botCtx, "ST 当前没有返回可用模型列表。");
    return;
  }

  const groups = groupModelsByProvider(models);
  const rendered = renderProviderPage(groups, currentModel, page, botCtx.config.pageSize);
  await replyText(ctx, botCtx, rendered.text, { reply_markup: rendered.keyboard });
}

async function replyProviderModels(
  ctx: BotContext,
  deps: AppServices,
  accountId: string,
  botCtx: BotInstanceContext,
  providerIdx: number,
  page = 0,
): Promise<void> {
  const { models, currentModel } = await getModels(accountId, deps);
  if (models.length === 0) {
    await replyText(ctx, botCtx, "ST 当前没有返回可用模型列表。");
    return;
  }

  const groups = groupModelsByProvider(models);
  const group = groups[providerIdx];
  if (!group) {
    await replyText(ctx, botCtx, "供应商选择已失效，请重新执行 /model。");
    return;
  }

  const rendered = renderProviderModelPage(group, providerIdx, currentModel, page, botCtx.config.pageSize);
  await replyText(ctx, botCtx, rendered.text, { reply_markup: rendered.keyboard });
}

async function replyCompressionModels(ctx: BotContext, deps: AppServices, accountId: string, botCtx: BotInstanceContext, page = 0): Promise<void> {
  const { models, currentModel } = await getCompressionModels(accountId, deps);
  if (models.length === 0) {
    await replyText(ctx, botCtx, "ST 当前没有返回可用模型列表。");
    return;
  }

  const groups = groupModelsByProvider(models);
  const rendered = renderProviderPage(groups, currentModel, page, botCtx.config.pageSize, COMPRESSION_MODEL_CALLBACK_PREFIX);
  await replyText(ctx, botCtx, rendered.text, { reply_markup: rendered.keyboard });
}

async function replyCompressionProviderModels(
  ctx: BotContext,
  deps: AppServices,
  accountId: string,
  botCtx: BotInstanceContext,
  providerIdx: number,
  page = 0,
): Promise<void> {
  const { models, currentModel } = await getCompressionModels(accountId, deps);
  if (models.length === 0) {
    await replyText(ctx, botCtx, "ST 当前没有返回可用模型列表。");
    return;
  }

  const groups = groupModelsByProvider(models);
  const group = groups[providerIdx];
  if (!group) {
    await replyText(ctx, botCtx, "供应商选择已失效，请重新执行 /cmodel。");
    return;
  }

  const rendered = renderProviderModelPage(group, providerIdx, currentModel, page, botCtx.config.pageSize, COMPRESSION_MODEL_CALLBACK_PREFIX);
  await replyText(ctx, botCtx, rendered.text, { reply_markup: rendered.keyboard });
}

async function getGlobalSettings(accountId: string, deps: AppServices): Promise<GlobalSettingsSnapshot> {
  const relayStatus = typeof deps.webRelayService.getStatus === "function"
    ? deps.webRelayService.getStatus(accountId)
    : null;
  if (
    relayStatus?.online
    && relayStatus.pendingJobs === 0
    && relayStatus.activeJobs === 0
    && relayStatus.settingsRev
    && typeof deps.stClient.getWorkspaceStatus === "function"
    && typeof deps.webRelayService.refreshPage === "function"
  ) {
    const workspace = await deps.stClient.getWorkspaceStatus().catch(() => null);
    if (workspace?.settingsRev && workspace.settingsRev !== relayStatus.settingsRev) {
      await deps.webRelayService.refreshPage(accountId);
    }
  }
  return deps.webRelayService.executeControl({ accountId, operation: "settings_snapshot" });
}

async function buildCurrentRuntimeDisplay(accountId: string, deps: AppServices) {
  const promptMode = (deps.accountConfigService as { getPromptMode?: (id: string) => import("../../core/models/index").PromptMode } | undefined)
    ?.getPromptMode?.(accountId) ?? "compact";
  let relayOnline: boolean | null = null;
  try {
    relayOnline = typeof deps.webRelayService?.getStatus === "function"
      ? deps.webRelayService.getStatus(accountId).online
      : null;
  } catch {
    relayOnline = null;
  }
  const workspace = typeof deps.stClient?.getWorkspaceStatus === "function"
    ? await deps.stClient.getWorkspaceStatus().catch(() => null)
    : null;
  return {
    promptMode,
    relayOnline,
    connectionProfile: workspace?.connectionProfile ?? null,
    presetName: workspace?.presetName ?? null,
    model: workspace?.model ?? null,
  };
}

async function executeSyncToLatestStSession(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  accountId: string,
): Promise<void> {
  const telegramChatId = ctx.chat?.id ? String(ctx.chat.id) : "";
  if (telegramChatId && deps.generationRegistry.listForChat(accountId, telegramChatId).length > 0) {
    await replyText(ctx, botCtx, "当前会话正在生成或排队中，请先等待完成或使用 /stop 停止后再执行 /sync。", { priority: "critical" });
    return;
  }

  let relayRefreshed = false;
  try {
    const relayStatus = typeof deps.webRelayService?.getStatus === "function"
      ? deps.webRelayService.getStatus(accountId)
      : null;
    if (
      relayStatus?.online
      && relayStatus.pendingJobs === 0
      && relayStatus.activeJobs === 0
      && typeof deps.webRelayService.refreshPage === "function"
    ) {
      await deps.webRelayService.refreshPage(accountId);
      relayRefreshed = true;
    }
  } catch (error) {
    console.warn(JSON.stringify({
      scope: "telegram_sync",
      event: "relay_refresh_skipped",
      accountId,
      message: error instanceof Error ? error.message : String(error),
    }));
  }

  deps.sessionService.clearModelOverride(accountId);
  const target = await deps.characterService.resolveLatestStSession();
  deps.sessionService.setActiveSession(accountId, target.avatar, target.characterName, target.chatFile);

  const [latestRecord, runtime] = await Promise.all([
    deps.stClient.getLatestDialogueRecord(target.avatar, target.chatFile),
    buildCurrentRuntimeDisplay(accountId, deps),
  ]);
  const state = deps.sessionService.getActiveSession(accountId);
  const header = relayRefreshed
    ? "✅ 已刷新网页中继配置，并同步到酒馆当前会话"
    : "✅ 已同步到酒馆当前会话";
  await replyRenderedResponse(ctx, botCtx, renderCurrentStateRich(state, latestRecord, runtime, header));
}

async function replyGlobalProfiles(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  accountId: string,
  page = 0,
): Promise<void> {
  const snapshot = await getGlobalSettings(accountId, deps);
  const rendered = renderGlobalProfilePage(snapshot, page, botCtx.config.pageSize);
  await replyText(ctx, botCtx, rendered.text, { reply_markup: rendered.keyboard });
}

async function replyGlobalPresets(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  accountId: string,
  page = 0,
): Promise<void> {
  const snapshot = await getGlobalSettings(accountId, deps);
  const rendered = renderGlobalPresetPage(snapshot, page, botCtx.config.pageSize);
  await replyText(ctx, botCtx, rendered.text, { reply_markup: rendered.keyboard });
}

async function editGlobalSettingsMessage(
  ctx: BotContext,
  botCtx: BotInstanceContext,
  rendered: { text: string; keyboard: unknown },
): Promise<void> {
  const chatId = ctx.chat?.id;
  const messageId = ctx.callbackQuery?.message?.message_id;
  if (chatId && messageId) {
    try {
      await botCtx.sender.editText(ctx, chatId, messageId, rendered.text, {
        priority: "critical",
        replyMarkup: rendered.keyboard,
      });
      return;
    } catch {
      // Telegram can reject edits for expired messages; send a fresh menu instead.
    }
  }
  await replyText(ctx, botCtx, rendered.text, { reply_markup: rendered.keyboard });
}

async function reportGlobalSettingsError(ctx: BotContext, botCtx: BotInstanceContext, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await replyText(ctx, botCtx, `全局设置操作失败：${message}`, { priority: "critical" });
}

type ReplyTextOptions = { reply_markup?: unknown; priority?: "critical" | "normal" | "ephemeral" };

async function replyText(ctx: BotContext, botCtx: BotInstanceContext, text: string, options?: ReplyTextOptions): Promise<{ message_id: number }> {
  return botCtx.sender.reply(ctx, text, {
    replyMarkup: options?.reply_markup,
    priority: options?.priority ?? "normal",
  });
}

async function replyLongText(ctx: BotContext, botCtx: BotInstanceContext, text: string, options?: ReplyTextOptions): Promise<void> {
  const parts = splitTelegramText(text);
  for (const part of parts) {
    await replyText(ctx, botCtx, part, options);
  }
}

async function replyRenderedResponse(
  ctx: BotContext,
  botCtx: BotInstanceContext,
  rendered: TelegramResponseRender,
): Promise<void> {
  const chunkSize = botCtx.config.tgStreamHardChunkSize ?? 3500;
  const parts = splitTelegramResponse(rendered, chunkSize);
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    const isLast = index === parts.length - 1;
    await botCtx.sender.reply(ctx, part.text, {
      entities: part.entities,
      replyMarkup: isLast && rendered.keyboard ? rendered.keyboard : undefined,
      priority: "normal",
    });
  }
  if (rendered.xuanxiang) {
    await botCtx.sender.reply(ctx, rendered.xuanxiang.text, {
      replyMarkup: rendered.xuanxiang.keyboard ?? undefined,
      priority: "normal",
    });
  }
}

function worldBookMenuKey(accountId: string, chatId: number, userId: string): string {
  return `${accountId}:${chatId}:${userId}`;
}

function newWorldBookCleanup(ctx: BotContext, botCtx: BotInstanceContext, chatId: number): WorldBookMessageCleanup {
  return new WorldBookMessageCleanup(
    (messageId) => botCtx.sender.deleteMessage(ctx, chatId, messageId, "normal"),
    WORLD_BOOK_MESSAGE_IDLE_MS,
  );
}

async function replyWorldBookText(
  ctx: BotContext,
  botCtx: BotInstanceContext,
  state: WorldBookMenuState,
  text: string,
  options?: ReplyTextOptions,
): Promise<{ message_id: number }> {
  const message = await replyText(ctx, botCtx, text, options);
  state.cleanup.track(message.message_id);
  return message;
}

function getWorldBookMenu(accountId: string, chatId: number | undefined, userId: string): WorldBookMenuState | null {
  if (!chatId) return null;
  const key = worldBookMenuKey(accountId, chatId, userId);
  const state = worldBookMenus.get(key);
  if (!state) return null;
  if (state.expiresAt <= Date.now()) {
    worldBookMenus.delete(key);
    state.cleanup.resume();
    return null;
  }
  state.expiresAt = Date.now() + (state.editPromptMessageId || state.pending || state.saving
    ? WORLD_BOOK_EDIT_TTL_MS : WORLD_BOOK_MENU_TTL_MS);
  state.cleanup.touch();
  return state;
}

async function replyLongTextWithFinalKeyboard(
  ctx: BotContext,
  botCtx: BotInstanceContext,
  input: string,
  keyboard: unknown,
  cleanup?: WorldBookMessageCleanup,
): Promise<number> {
  const parts = splitTelegramText(input);
  let lastMessageId = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const message = await replyText(ctx, botCtx, parts[index], {
      reply_markup: index === parts.length - 1 ? keyboard : { inline_keyboard: [] },
    });
    cleanup?.track(message.message_id);
    lastMessageId = message.message_id;
  }
  return lastMessageId;
}

async function showWorldBookList(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  state: WorldBookMenuState,
  page = 0,
  refresh = false,
): Promise<void> {
  if (refresh && state.bookScope === "all") {
    state.books = await deps.worldBookAdminService.listWorldBooks(state.bookSearch);
  }
  state.currentBook = null;
  state.entrySearch = "";
  state.selectedEntryRef = null;
  state.editPromptMessageId = null;
  state.pending = null;
  state.expiresAt = Date.now() + WORLD_BOOK_MENU_TTL_MS;
  const rendered = renderWorldBookPage(state.books, page, botCtx.config.pageSize, state.bookSearch);
  const text = state.scopeLabel ? `${state.scopeLabel}\n\n${rendered.text}` : rendered.text;
  const message = await replyWorldBookText(ctx, botCtx, state, text, { reply_markup: rendered.keyboard });
  state.messageId = message.message_id;
  state.cleanup.resume();
}

async function showWorldBookEntries(
  ctx: BotContext,
  botCtx: BotInstanceContext,
  state: WorldBookMenuState,
  page = 0,
): Promise<void> {
  if (!state.currentBook) throw new AppError("WORLD_BOOK_MENU_STALE", "请重新选择世界书。", 400);
  state.selectedEntryRef = null;
  state.editPromptMessageId = null;
  state.pending = null;
  state.expiresAt = Date.now() + WORLD_BOOK_MENU_TTL_MS;
  const rendered = renderWorldBookEntriesPage(
    state.currentBook,
    page,
    botCtx.config.pageSize,
    state.entrySearch,
  );
  const text = state.scopeLabel ? `${state.scopeLabel}\n\n${rendered.text}` : rendered.text;
  const message = await replyWorldBookText(ctx, botCtx, state, text, { reply_markup: rendered.keyboard });
  state.messageId = message.message_id;
  state.cleanup.resume();
}

function selectedWorldBookEntry(state: WorldBookMenuState): WorldBookEntryView | null {
  if (!state.currentBook || !state.selectedEntryRef) return null;
  return state.currentBook.entries.find((entry) => entry.ref === state.selectedEntryRef) ?? null;
}

async function showWorldBookEntry(
  ctx: BotContext,
  botCtx: BotInstanceContext,
  state: WorldBookMenuState,
): Promise<void> {
  if (!state.currentBook) throw new AppError("WORLD_BOOK_MENU_STALE", "请重新选择世界书。", 400);
  const entry = selectedWorldBookEntry(state);
  if (!entry) throw new AppError("WORLD_BOOK_ENTRY_STALE", "请重新选择世界书条目。", 400);
  state.editPromptMessageId = null;
  state.pending = null;
  state.expiresAt = Date.now() + WORLD_BOOK_MENU_TTL_MS;
  const rendered = renderWorldBookEntry(state.currentBook, entry);
  state.messageId = await replyLongTextWithFinalKeyboard(ctx, botCtx, rendered.text, rendered.keyboard, state.cleanup);
  state.cleanup.resume();
}

async function openWorldBookMenu(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  accountId: string,
  userId: string,
  search = "",
): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const books = await deps.worldBookAdminService.listWorldBooks(search);
  const state: WorldBookMenuState = {
    accountId,
    chatId,
    userId,
    books,
    bookScope: "all",
    scopeLabel: null,
    bookSearch: search.trim(),
    currentBook: null,
    entrySearch: "",
    selectedEntryRef: null,
    messageId: null,
    editPromptMessageId: null,
    pending: null,
    saving: false,
    cleanup: newWorldBookCleanup(ctx, botCtx, chatId),
    expiresAt: Date.now() + WORLD_BOOK_MENU_TTL_MS,
  };
  const key = worldBookMenuKey(accountId, chatId, userId);
  worldBookMenus.get(key)?.cleanup.resume();
  worldBookMenus.set(key, state);
  await showWorldBookList(ctx, deps, botCtx, state, 0);
}

async function openCurrentCharacterWorldBookMenu(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  accountId: string,
  userId: string,
): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const active = deps.sessionService.requireActiveSession(accountId);
  const card = await deps.characterService.getCharacterCard(active.activeCharacterAvatar!);
  const reference = card.linkedWorldBook?.trim();
  if (!reference) {
    if (card.embeddedWorldBookName) {
      throw new AppError(
        "CURRENT_WORLD_BOOK_EMBEDDED_ONLY",
        `当前角色没有关联可独立编辑的世界书。检测到角色卡内嵌世界书「${card.embeddedWorldBookName}」，当前版本不会修改角色卡原文件。`,
        400,
      );
    }
    throw new AppError(
      "CURRENT_WORLD_BOOK_MISSING",
      "当前会话角色没有关联独立世界书。请先在 SillyTavern 网页端为该角色选择世界书。",
      400,
    );
  }

  const book = await deps.worldBookAdminService.resolveWorldBook(reference);
  if (!book) {
    throw new AppError(
      "CURRENT_WORLD_BOOK_NOT_FOUND",
      `当前角色关联了世界书「${reference}」，但独立世界书列表中没有找到它。请先在 SillyTavern 网页端检查或重新选择。`,
      404,
    );
  }

  const state: WorldBookMenuState = {
    accountId,
    chatId,
    userId,
    books: [book],
    bookScope: "current",
    scopeLabel: `当前会话角色：${active.activeCharacterName}\n关联独立世界书：${book.name}`,
    bookSearch: "",
    currentBook: await deps.worldBookAdminService.getWorldBook(book.id),
    entrySearch: "",
    selectedEntryRef: null,
    messageId: null,
    editPromptMessageId: null,
    pending: null,
    saving: false,
    cleanup: newWorldBookCleanup(ctx, botCtx, chatId),
    expiresAt: Date.now() + WORLD_BOOK_MENU_TTL_MS,
  };
  const key = worldBookMenuKey(accountId, chatId, userId);
  worldBookMenus.get(key)?.cleanup.resume();
  worldBookMenus.set(key, state);
  await showWorldBookEntries(ctx, botCtx, state, 0);
}

async function handleWorldBookCallback(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  accountId: string,
  userId: string,
  data: string,
): Promise<void> {
  const state = getWorldBookMenu(accountId, ctx.chat?.id, userId);
  const callbackMessageId = Number(ctx.callbackQuery?.message?.message_id ?? 0);
  if (!state || !state.messageId || callbackMessageId !== state.messageId) {
    await ctx.answerCallbackQuery({ text: "这个世界书菜单已失效" });
    await replyText(ctx, botCtx, "世界书菜单已失效，请重新使用 /worldbook。", { priority: "critical" });
    return;
  }

  if (data === "wb:confirm" && state.saving) {
    await ctx.answerCallbackQuery({ text: "正在保存，请稍候" });
    return;
  }

  await ctx.answerCallbackQuery(data === "wb:confirm" ? { text: "正在保存" } : undefined);
  try {
    if (data.startsWith("wb:bp:")) {
      await showWorldBookList(ctx, deps, botCtx, state, Number(data.split(":")[2] ?? 0));
      return;
    }
    if (data.startsWith("wb:b:")) {
      const book = state.books[Number(data.split(":")[2] ?? -1)];
      if (!book) throw new AppError("WORLD_BOOK_MENU_STALE", "世界书选择已失效。", 400);
      state.currentBook = await deps.worldBookAdminService.getWorldBook(book.id);
      state.entrySearch = "";
      await showWorldBookEntries(ctx, botCtx, state, 0);
      return;
    }
    if (data === "wb:books") {
      await showWorldBookList(ctx, deps, botCtx, state, 0, true);
      return;
    }
    if (data.startsWith("wb:ep:")) {
      await showWorldBookEntries(ctx, botCtx, state, Number(data.split(":")[2] ?? 0));
      return;
    }
    if (data === "wb:entries") {
      await showWorldBookEntries(ctx, botCtx, state, 0);
      return;
    }
    if (data.startsWith("wb:e:")) {
      const entry = state.currentBook?.entries[Number(data.split(":")[2] ?? -1)];
      if (!entry) throw new AppError("WORLD_BOOK_ENTRY_STALE", "世界书条目选择已失效。", 400);
      state.selectedEntryRef = entry.ref;
      await showWorldBookEntry(ctx, botCtx, state);
      return;
    }
    if (data === "wb:edit") {
      const entry = selectedWorldBookEntry(state);
      if (!state.currentBook || !entry) throw new AppError("WORLD_BOOK_ENTRY_STALE", "请重新选择世界书条目。", 400);
      state.cleanup.pause();
      const prompt = await replyWorldBookText(ctx, botCtx, state, [
        `请回复这条消息，发送 [${entry.uid}] ${entry.comment || "未命名条目"} 的完整新正文。`,
        "",
        "只会修改正文，不会修改关键词或其他参数。Telegram 单条文本上限约 4096 字符。",
        "如果不想修改，请使用 /wbcancel。",
      ].join("\n"));
      state.editPromptMessageId = prompt.message_id;
      state.messageId = prompt.message_id;
      state.pending = null;
      state.expiresAt = Date.now() + WORLD_BOOK_EDIT_TTL_MS;
      return;
    }
    if (data === "wb:toggle") {
      const entry = selectedWorldBookEntry(state);
      if (!state.currentBook || !entry) throw new AppError("WORLD_BOOK_ENTRY_STALE", "请重新选择世界书条目。", 400);
      state.pending = {
        entryRef: entry.ref,
        expectedRevision: state.currentBook.revision,
        enabled: !entry.enabled,
      };
      state.expiresAt = Date.now() + WORLD_BOOK_EDIT_TTL_MS;
      state.cleanup.pause();
      const rendered = renderWorldBookChangePreview({
        bookName: state.currentBook.name,
        entry,
        nextEnabled: !entry.enabled,
      });
      const message = await replyWorldBookText(ctx, botCtx, state, rendered.text, { reply_markup: rendered.keyboard });
      state.messageId = message.message_id;
      return;
    }
    if (data === "wb:mode") {
      const entry = selectedWorldBookEntry(state);
      if (!state.currentBook || !entry) throw new AppError("WORLD_BOOK_ENTRY_STALE", "请重新选择世界书条目。", 400);
      state.pending = {
        entryRef: entry.ref,
        expectedRevision: state.currentBook.revision,
        constant: !entry.constant,
      };
      state.expiresAt = Date.now() + WORLD_BOOK_EDIT_TTL_MS;
      state.cleanup.pause();
      const rendered = renderWorldBookChangePreview({
        bookName: state.currentBook.name,
        entry,
        nextConstant: !entry.constant,
      });
      const message = await replyWorldBookText(ctx, botCtx, state, rendered.text, { reply_markup: rendered.keyboard });
      state.messageId = message.message_id;
      return;
    }
    if (data === "wb:cancel") {
      state.pending = null;
      await replyWorldBookText(ctx, botCtx, state, "已取消，本次没有修改世界书。");
      await showWorldBookEntry(ctx, botCtx, state);
      return;
    }
    if (data === "wb:confirm") {
      if (!state.currentBook || !state.pending) {
        throw new AppError("WORLD_BOOK_CHANGE_STALE", "待确认的修改已经失效。", 400);
      }
      const entryRef = state.pending.entryRef;
      state.saving = true;
      let result;
      try {
        result = await deps.worldBookAdminService.updateEntry({
          bookId: state.currentBook.id,
          entryRef,
          expectedRevision: state.pending.expectedRevision,
          patch: {
            ...(typeof state.pending.content === "string" ? { content: state.pending.content } : {}),
            ...(typeof state.pending.enabled === "boolean" ? { enabled: state.pending.enabled } : {}),
            ...(typeof state.pending.constant === "boolean" ? { constant: state.pending.constant } : {}),
          },
        });
      } finally {
        state.saving = false;
      }
      state.pending = null;
      state.currentBook = state.entrySearch
        ? await deps.worldBookAdminService.getWorldBook(result.book.id, state.entrySearch)
        : result.book;
      state.selectedEntryRef = entryRef;
      await replyWorldBookText(ctx, botCtx, state, [
        "✅ 世界书已保存。",
        `备份文件：${result.backupFileName}`,
        "下一次网页完整模式生成会自动重新读取世界书缓存。",
      ].join("\n"), { priority: "critical" });
      await showWorldBookEntry(ctx, botCtx, state);
      return;
    }
    throw new AppError("WORLD_BOOK_ACTION_INVALID", "不支持的世界书操作。", 400);
  } catch (error) {
    state.pending = null;
    if (!state.editPromptMessageId) state.expiresAt = Date.now() + WORLD_BOOK_MENU_TTL_MS;
    const message = error instanceof Error ? error.message : String(error);
    await replyWorldBookText(ctx, botCtx, state, `世界书操作失败：${message}`, { priority: "critical" });
    if (!state.editPromptMessageId) state.cleanup.resume();
  }
}

function createStreamRenderer(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  initialMessageId: number,
  xuanxiangCallbackId: number | null = null,
  swipeIndex = 0,
  swipeCount = 1,
  progressReplyMarkup: unknown = undefined,
): StreamRenderer {
  const chatId = ctx.chat?.id;
  if (!chatId) {
    throw new Error("Telegram chat id missing");
  }

  const degraded = botCtx.sender.isDegraded(chatId);
  return new StreamRenderer(ctx, botCtx.sender, chatId, initialMessageId, {
    minRenderIntervalMs: botCtx.config.tgStreamMinRenderIntervalMs,
    minDeltaChars: botCtx.config.tgStreamMinDeltaChars,
    firstRenderMinChars: botCtx.config.tgStreamFirstRenderMinChars,
    hardChunkSize: botCtx.config.tgStreamHardChunkSize,
    degraded,
    progressSingleMessageOnly: botCtx.config.tgStreamProgressSingleMessageOnly,
    disableProgressWhenDegraded: botCtx.config.tgDisableProgressWhenDegraded,
    xuanxiangCallbackId: xuanxiangCallbackId ? String(xuanxiangCallbackId) : null,
    swipeIndex,
    swipeCount,
    progressReplyMarkup,
  });
}

function getActiveSessionMessage(chatId: number | undefined, accountId: string, deps: AppServices) {
  const state = deps.sessionService.getActiveSession(accountId);
  if (!state?.activeCharacterAvatar || !state.activeCharacterName || !state.activeChatFile) {
    return null;
  }

  return {
    ...state,
    chatId: chatId ? String(chatId) : null,
  };
}

async function createAndBindSessionFork(params: {
  ctx: BotContext;
  deps: AppServices;
  botCtx: BotInstanceContext;
  accountId: string;
  telegramChatId: string;
  avatar: string;
  characterName: string;
  sourceChatFile: string;
  upToMessageId?: string | null;
  sourceTurnId?: string | null;
  branchLabel?: string | null;
  fallbackCatOptions?: string[] | null;
}): Promise<void> {
  const forkResult = await params.deps.characterService.forkChatSession({
    avatar: params.avatar,
    characterName: params.characterName,
    sourceChatFile: params.sourceChatFile,
    upToMessageId: params.upToMessageId ?? null,
    branchLabel: params.branchLabel ?? null,
  });

  params.deps.sessionService.setActiveSession(
    params.accountId,
    forkResult.avatar,
    forkResult.characterName,
    forkResult.branchChatFile,
  );

  const liveCatOptions = forkResult.latestRecord && !forkResult.latestRecord.isUser
    ? extractCatOptions(forkResult.latestRecord.text).options
    : null;
  const catOptions = liveCatOptions ?? params.fallbackCatOptions ?? null;
  const effectiveTurnId = params.sourceTurnId ?? forkResult.latestRecord?.turnId ?? null;

  const requestId = createRequestId();
  const forkRecordId = params.deps.repositories.turnRepository.createTurnRecord({
    accountId: params.accountId,
    channel: "telegram",
    sessionKey: buildSessionKey(forkResult.avatar, forkResult.branchChatFile),
    requestId,
    traceId: requestId,
    operation: "telegram_fork",
    status: "completed",
    externalRefs: {
      chatId: params.telegramChatId,
      characterAvatar: forkResult.avatar,
      characterName: forkResult.characterName,
      sourceChatFile: forkResult.sourceChatFile,
      sourceMessageId: params.upToMessageId ?? forkResult.latestRecord?.messageId ?? null,
      sourceTurnId: effectiveTurnId,
      branchChatFile: forkResult.branchChatFile,
      sliced: forkResult.sliced,
      catOptions,
    },
  });

  const card = renderForkCheckpointCard({
    forkRecordId,
    characterName: forkResult.characterName,
    sourceChatFile: forkResult.sourceChatFile,
    branchChatFile: forkResult.branchChatFile,
    sourceTurnId: effectiveTurnId,
    sliced: forkResult.sliced,
    catOptions,
    branchLatestMessageId: forkResult.latestRecord?.messageId ?? null,
  });

  await params.botCtx.sender.reply(params.ctx, card.text, {
    entities: card.entities,
    replyMarkup: card.keyboard,
    priority: "normal",
  });
}

async function switchToSavedForkSession(params: {
  ctx: BotContext;
  deps: AppServices;
  botCtx: BotInstanceContext;
  accountId: string;
  avatar: string;
  characterName: string;
  targetChatFile: string;
  headerLabel: string;
}): Promise<boolean> {
  let latestRecord: Awaited<ReturnType<typeof params.deps.stClient.getLatestDialogueRecord>> = null;
  try {
    latestRecord = await params.deps.stClient.getLatestDialogueRecord(params.avatar, params.targetChatFile);
  } catch {
    return false;
  }

  params.deps.sessionService.setActiveSession(
    params.accountId,
    params.avatar,
    params.characterName,
    params.targetChatFile,
  );
  const updatedState = params.deps.sessionService.getActiveSession(params.accountId);
  if (updatedState) {
    const runtime = await buildCurrentRuntimeDisplay(params.accountId, params.deps);
    await replyRenderedResponse(
      params.ctx,
      params.botCtx,
      renderCurrentStateRich(updatedState, latestRecord, runtime, params.headerLabel),
    );
  } else {
    await replyText(params.ctx, params.botCtx, `${params.headerLabel}\n当前会话：${params.targetChatFile}`);
  }
  return true;
}
function getLatestTelegramTurn(deps: AppServices, accountId: string, chatId: string, avatar: string, chatFile: string) {
  return getLatestTelegramTurns(deps, accountId, chatId, avatar, chatFile, 1)[0] ?? null;
}

function getLatestTelegramTurns(
  deps: AppServices,
  accountId: string,
  chatId: string,
  avatar: string,
  chatFile: string,
  limit: number,
) {
  return deps.repositories.turnRepository.listLatestActiveTurnRecords({
    accountId,
    channel: "telegram",
    sessionKey: buildSessionKey(avatar, chatFile),
    externalRefMatches: {
      chatId,
    },
    limit: 500,
  }).filter((record) => record.operation === "telegram_send_stream"
    || record.operation === "telegram_redo_stream"
    || (record.operation === null && Boolean(record.clientTurnId)))
    .slice(0, limit);
}

function numericMessageIds(value: unknown): number[] {
  return Array.isArray(value)
    ? value.map(Number).filter((item) => Number.isInteger(item) && item > 0)
    : [];
}

async function deleteMessagesBestEffort(
  ctx: BotContext,
  botCtx: BotInstanceContext,
  chatId: string | number,
  messageIds: number[],
): Promise<void> {
  for (const messageId of [...messageIds].reverse()) {
    try {
      await botCtx.sender.deleteMessage(ctx, chatId, messageId, "normal");
    } catch {
      // A stale progress message is preferable to losing the completed ST mutation.
    }
  }
}

async function renderGreetingMenu(
  ctx: BotContext,
  botCtx: BotInstanceContext,
  chatId: string | number,
  text: string,
  keyboard: unknown,
  existingMessageIds: number[],
): Promise<number[]> {
  const parts = splitTelegramText(text);
  const messageIds: number[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const messageId = existingMessageIds[index];
    const replyMarkup = index === parts.length - 1 ? keyboard : { inline_keyboard: [] };
    if (messageId) {
      await botCtx.sender.editText(ctx, chatId, messageId, parts[index], {
        priority: "critical",
        replyMarkup,
      });
      messageIds.push(messageId);
    } else {
      const sent = await botCtx.sender.sendText(ctx, chatId, parts[index], {
        priority: "critical",
        replyMarkup,
      });
      messageIds.push(sent.message_id);
    }
  }
  await deleteMessagesBestEffort(ctx, botCtx, chatId, existingMessageIds.slice(parts.length));
  return messageIds;
}

function storedXuanxiangBySwipe(
  externalRefs: Record<string, unknown>,
  swipeIndex: number,
  swipeCount: number,
): Array<StoredXuanxiang | null> {
  const source = Array.isArray(externalRefs.xuanxiangBySwipe) ? externalRefs.xuanxiangBySwipe : [];
  const result = Array.from({ length: swipeCount }, (_, index) => decodeStoredXuanxiang(source[index]));
  if (!result[swipeIndex]) result[swipeIndex] = decodeStoredXuanxiang(externalRefs.xuanxiang);
  return result;
}

function storedCatOptionsBySwipe(
  externalRefs: Record<string, unknown>,
  swipeIndex: number,
  swipeCount: number,
): Array<string[] | null> {
  const source = Array.isArray(externalRefs.catOptionsBySwipe) ? externalRefs.catOptionsBySwipe : [];
  const result = Array.from({ length: swipeCount }, (_, index) => decodeStoredCatOptions(source[index]));
  if (!result[swipeIndex]) result[swipeIndex] = decodeStoredCatOptions(externalRefs.catOptions);
  return result;
}

async function renderSelectedSwipe(params: {
  ctx: BotContext;
  botCtx: BotInstanceContext;
  chatId: number;
  recordId: number;
  existingMessageIds: number[];
  replyText: string;
  mvuStatus: import("../../core/models/index").MvuStatusSnapshot | null;
  swipeIndex: number;
  swipeCount: number;
  xuanxiang: StoredXuanxiang | null;
}): Promise<{
  messageIds: number[];
  swipeControlMessageId: number;
  xuanxiangMessageId: number | null;
}> {
  const rendered = renderTelegramResponse(params.replyText, params.mvuStatus, {
    xuanxiangCallbackId: String(params.recordId),
    xuanxiangState: params.xuanxiang?.state,
  });
  const bodyParts = splitTelegramResponse(rendered, params.botCtx.config.tgStreamHardChunkSize);
  if (bodyParts.length === 0) bodyParts.push({ text: "角色回复包含可交互选项，请在下方选择。" });
  const swipeKeyboard = renderSwipeKeyboard(params.recordId, params.swipeIndex, params.swipeCount);
  const desired = bodyParts.map((part, index) => ({
    text: part.text,
    entities: part.entities,
    replyMarkup: index === bodyParts.length - 1
      ? combineInlineKeyboards(rendered.keyboard, swipeKeyboard)
      : undefined,
    xuanxiang: false,
  }));
  if (rendered.xuanxiang) {
    desired.push({
      text: rendered.xuanxiang.text,
      entities: undefined,
      replyMarkup: rendered.xuanxiang.keyboard ?? undefined,
      xuanxiang: true,
    });
  }

  const messageIds: number[] = [];
  for (let index = 0; index < desired.length; index += 1) {
    const part = desired[index];
    const existingId = params.existingMessageIds[index];
    if (existingId) {
      await params.botCtx.sender.editText(params.ctx, params.chatId, existingId, part.text, {
        priority: "critical",
        replyMarkup: part.replyMarkup ?? { inline_keyboard: [] },
        entities: part.entities,
      });
      messageIds.push(existingId);
    } else {
      const sent = await params.botCtx.sender.sendText(params.ctx, params.chatId, part.text, {
        priority: "critical",
        replyMarkup: part.replyMarkup,
        entities: part.entities,
      });
      messageIds.push(sent.message_id);
    }
  }
  await deleteMessagesBestEffort(
    params.ctx,
    params.botCtx,
    params.chatId,
    params.existingMessageIds.slice(desired.length),
  );

  return {
    messageIds,
    swipeControlMessageId: messageIds[bodyParts.length - 1],
    xuanxiangMessageId: rendered.xuanxiang ? messageIds.at(-1) ?? null : null,
  };
}

interface StopOutcome {
  stopped: GenerationRun[];
  already: GenerationRun[];
  /** Web-mode runs the connected relay page cannot stop (relay older than 1.4.0). */
  unsupported: GenerationRun[];
}

/**
 * Synchronous, lock-free stop request. Scoped to the account and the Telegram chat it came from; a run id
 * (Stop button) additionally pins one specific run. Never waits for the generation it stops.
 */
function requestStopForChat(
  deps: AppServices,
  accountId: string,
  telegramChatId: string,
  requestedBy: string,
  runId?: string,
): StopOutcome {
  const registry = deps.generationRegistry;
  const candidates = runId
    ? [registry.get(runId)].filter((run): run is GenerationRun => Boolean(run))
    : registry.listForChat(accountId, telegramChatId);
  let relaySupportsCancel = true;
  try {
    relaySupportsCancel = deps.webRelayService.getStatus(accountId).supportsCancel;
  } catch {
    relaySupportsCancel = true;
  }
  const outcome: StopOutcome = { stopped: [], already: [], unsupported: [] };
  for (const run of candidates) {
    if (run.accountId !== accountId || run.telegramChatId !== telegramChatId) continue;
    if (run.mode === "web" && run.state === "running" && !relaySupportsCancel) {
      outcome.unsupported.push(run);
      continue;
    }
    const result = registry.requestStop({ accountId, telegramChatId, runId: run.id, requestedBy });
    outcome.stopped.push(...result.stopped);
    outcome.already.push(...result.already);
  }
  return outcome;
}

function renderStopOutcome(outcome: StopOutcome): string {
  if (outcome.stopped.length + outcome.already.length + outcome.unsupported.length === 0) {
    return "当前没有正在生成的回复。";
  }
  const lines: string[] = [];
  if (outcome.stopped.length > 0) {
    lines.push(`⏹ 已请求停止 ${outcome.stopped.length} 个生成任务，结果会显示在对应的进度消息里。`);
  }
  if (outcome.already.length > 0) lines.push("已有停止请求正在处理，请稍候。");
  if (outcome.unsupported.length > 0) {
    lines.push("⚠️ 当前酒馆网页中继版本较旧，不支持停止正在进行的网页生成；该次生成会继续。请更新网页中继扩展后再试。");
  }
  return lines.join("\n");
}

/**
 * Run a long task detached from grammY's (strictly sequential) update loop so that /stop, buttons, /health
 * and every other command stay responsive while a generation is in flight. Failures are logged, never thrown
 * into the loop.
 */
function detach(label: string, task: () => Promise<void>): void {
  void task().catch((error) => {
    console.error(JSON.stringify({
      scope: "telegram_run",
      event: "detached_task_failed",
      label,
      message: error instanceof Error ? error.message : String(error),
    }));
  });
}

function runMode(deps: AppServices, accountId: string): GenerationRunMode {
  const mode = (deps.accountConfigService as { getPromptMode?: (id: string) => string } | undefined)
    ?.getPromptMode?.(accountId);
  return mode === "web" ? "web" : "direct";
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function errorText(error: unknown): string {
  return error instanceof AppError || error instanceof Error ? error.message : String(error);
}

function describeStop(error: GenerationCancelledError, run: GenerationRun): string {
  const head = run.stopRequestedBy === "shutdown"
    ? "⏹ 机器人正在停止，本次生成已取消。"
    : error.reason === "timeout"
      ? "⏱ 生成超时，已停止。"
      : "⏹ 已停止生成。";
  if (error.kept === "partial_reply") return `${head}酒馆已保留停止前生成的部分回复（见上）。`;
  return run.kind === "redo" || run.kind === "swipe"
    ? `${head}原有回复保持不变。`
    : `${head}本次没有保存任何内容，可以直接重新发送消息。`;
}

function describeUncertain(error: GenerationUncertainError): string {
  return [
    `⚠️ ${error.message}`,
    "",
    "为避免重复生成或覆盖你在酒馆里的修改，桥接不会自动回滚、采用或重试这一轮。",
    "请先用 /last 或在酒馆页面确认这一轮是否已经保存；确认没有后再重新发送。",
  ].join("\n");
}

/** Edit the run's progress message into a terminal state (this also removes the Stop button). */
async function settleProgressMessage(
  ctx: BotContext,
  botCtx: BotInstanceContext,
  chatId: number | undefined,
  messageId: number | null,
  text: string,
): Promise<void> {
  if (chatId && messageId) {
    try {
      await botCtx.sender.editText(ctx, chatId, messageId, text, { priority: "critical" });
      return;
    } catch {
      // fall through to a fresh message
    }
  }
  await replyText(ctx, botCtx, text, { priority: "critical" });
}

async function sendConversationText(
  ctx: BotContext,
  deps: AppServices,
  botCtx: BotInstanceContext,
  userId: string,
  text: string,
  clientTurnId: string,
  userMessageId: number | null,
  kind: "send" | "retry" = "send",
): Promise<void> {
  const accountId = getAccountId(userId, deps, botCtx);
  const telegramChatId = ctx.chat?.id ? String(ctx.chat.id) : null;
  const turns = deps.repositories.turnRepository;

  let state: ReturnType<typeof deps.sessionService.requireActiveSession>;
  try {
    state = deps.sessionService.requireActiveSession(accountId);
  } catch (error) {
    await replyText(ctx, botCtx, `生成失败：${errorText(error)}`, { priority: "critical" });
    return;
  }
  const sessionKey = buildSessionKey(state.activeCharacterAvatar!, state.activeChatFile!);

  // Telegram redelivers an update that was not acknowledged (e.g. the process died mid-turn). A message that
  // already has a turn record for this exact account + chat + message id is never run a second time; a
  // deliberate retry or regeneration uses its own id and is unaffected.
  if (kind === "send" && telegramChatId && userMessageId) {
    const existing = turns.findTelegramSendByMessage({
      accountId,
      chatId: telegramChatId,
      messageId: String(userMessageId),
    });
    if (existing) {
      console.warn(JSON.stringify({
        scope: "telegram_run",
        event: "duplicate_update_ignored",
        accountId,
        turnRecordId: existing.id,
        status: existing.status,
      }));
      if (existing.status === "interrupted") {
        await replyText(
          ctx,
          botCtx,
          "这条消息在机器人上次重启时被中断，酒馆里是否已保存结果无法确认，因此不会自动重新生成。请先用 /last 检查；确认没有后再重新发送。",
          { priority: "critical" },
        );
      }
      return;
    }
  }

  let run: GenerationRun;
  try {
    run = deps.generationRegistry.begin({
      accountId,
      telegramChatId: telegramChatId ?? "",
      sessionKey,
      kind: kind === "retry" ? "retry" : "send",
      mode: runMode(deps, accountId),
    });
  } catch (error) {
    await replyText(ctx, botCtx, errorText(error), { priority: "critical" });
    return;
  }

  let turnRecordId: number | null = null;
  try {
    if (telegramChatId) {
      const requestId = createRequestId();
      turnRecordId = turns.createTurnRecord({
        accountId,
        channel: "telegram",
        sessionKey,
        clientTurnId,
        requestId,
        traceId: requestId,
        operation: "telegram_send_stream",
        status: "started",
        externalRefs: {
          chatId: telegramChatId,
          ...(userMessageId ? { userMessageId } : {}),
          retryText: text,
          botMessageIds: [],
          characterAvatar: state.activeCharacterAvatar,
          characterName: state.activeCharacterName,
          chatFile: state.activeChatFile,
        },
      });
      run.turnRecordId = turnRecordId;
    }
  } catch (error) {
    deps.generationRegistry.settle(run);
    await replyText(ctx, botCtx, `生成失败：${errorText(error)}`, { priority: "critical" });
    return;
  }

  detach("send", () => executeSendRun({ ctx, deps, botCtx, run, accountId, state, text, turnRecordId, userMessageId }));
}

async function executeSendRun(params: {
  ctx: BotContext;
  deps: AppServices;
  botCtx: BotInstanceContext;
  run: GenerationRun;
  accountId: string;
  state: { activeCharacterAvatar: string | null; activeCharacterName: string | null; activeChatFile: string | null; activeModelOverride: string | null };
  text: string;
  turnRecordId: number | null;
  userMessageId: number | null;
}): Promise<void> {
  const { ctx, deps, botCtx, run, accountId, state, text, turnRecordId, userMessageId } = params;
  const turns = deps.repositories.turnRepository;
  const chatId = ctx.chat?.id;
  let generationCompleted = false;
  let placeholderId: number | null = null;
  let streamRenderer: StreamRenderer | null = null;

  try {
    const ahead = deps.generationRegistry
      .listForSession(accountId, run.sessionKey)
      .filter((other) => other.id !== run.id && other.startedAt <= run.startedAt).length;
    const placeholder = await replyText(
      ctx,
      botCtx,
      ahead > 0 ? `已收到，已排队（前面还有 ${ahead} 个任务）。` : "已收到，正在继续当前会话。",
      { reply_markup: renderStopKeyboard(run.id) },
    );
    placeholderId = placeholder.message_id;
    run.progressMessageId = placeholderId;
    streamRenderer = createStreamRenderer(
      ctx, deps, botCtx, placeholderId, turnRecordId, 0, 1, renderStopKeyboard(run.id),
    );
    const renderer = streamRenderer;

    const result = await deps.conversationService.sendMessageStream({
      accountId,
      avatar: state.activeCharacterAvatar!,
      characterName: state.activeCharacterName!,
      chatFile: state.activeChatFile!,
      text,
      modelOverride: state.activeModelOverride,
      signal: run.controller.signal,
      onProgress: async (event) => {
        if (event.type === "started") deps.generationRegistry.markRunning(run);
        if (event.type === "delta") {
          await renderer.onProgress(event.fullText);
        }
      },
    });
    generationCompleted = true;

    const xuanxiang = createStoredXuanxiang(result.replyText);
    const catOptions = createStoredCatOptions(result.replyText);
    if (turnRecordId) {
      const pendingTurn = turns.getTurnRecordById(turnRecordId);
      if (pendingTurn) {
        turns.updateTurnExternalRefs(turnRecordId, {
          ...pendingTurn.externalRefs,
          xuanxiang,
          catOptions,
        });
      }
    }
    await renderer.onDone(result.replyText, result.mvuStatus);

    if (turnRecordId && chatId) {
      turns.updateTurnRecord(turnRecordId, {
        status: "completed",
        errorMessage: null,
        externalRefs: {
          chatId: String(chatId),
          ...(userMessageId ? { userMessageId } : {}),
          botMessageIds: renderer.getMessageIds(),
          characterAvatar: state.activeCharacterAvatar,
          characterName: state.activeCharacterName,
          chatFile: state.activeChatFile,
          latestMessageId: result.latestRecord?.messageId ?? null,
          latestTurnId: result.latestRecord?.turnId ?? null,
          xuanxiang,
          xuanxiangBySwipe: [xuanxiang],
          xuanxiangMessageId: renderer.getXuanxiangMessageId(),
          catOptions,
          catOptionsBySwipe: [catOptions],
          swipeIndex: 0,
          swipeCount: 1,
          swipeControlMessageId: renderer.getSwipeControlMessageId(),
        },
      });
    }
    if (run.stopRequestedAt && run.stopRequestedBy !== "shutdown") {
      await replyText(ctx, botCtx, "停止请求到达时回复已经生成并保存完毕，已照常保留。", { priority: "critical" });
    }
  } catch (error) {
    await finishSendRunWithError({
      ctx, deps, botCtx, run, error, placeholderId, streamRenderer, turnRecordId, state, generationCompleted,
    });
  } finally {
    deps.generationRegistry.settle(run);
  }
}

async function finishSendRunWithError(params: {
  ctx: BotContext;
  deps: AppServices;
  botCtx: BotInstanceContext;
  run: GenerationRun;
  error: unknown;
  placeholderId: number | null;
  streamRenderer: StreamRenderer | null;
  turnRecordId: number | null;
  state: { activeCharacterAvatar: string | null; activeChatFile: string | null };
  generationCompleted: boolean;
}): Promise<void> {
  const { ctx, deps, botCtx, run, error, placeholderId, streamRenderer, turnRecordId, state, generationCompleted } = params;
  const turns = deps.repositories.turnRepository;
  const chatId = ctx.chat?.id;
  const message = errorText(error);

  if (error instanceof GenerationCancelledError) {
    if (error.kept === "partial_reply" && error.partialText) {
      // ST kept the partial reply, so it is a real turn. Record its fingerprint so revoke/edit can verify it.
      let latest: { messageId: string; turnId: string | null } | null = null;
      try {
        const last = await deps.chatEditService.getLastTurn({
          avatar: state.activeCharacterAvatar!,
          chatFile: state.activeChatFile!,
        });
        latest = last.assistantMessage ? { messageId: last.assistantMessage.messageId, turnId: last.assistantMessage.turnId } : null;
      } catch {
        latest = null;
      }
      const xuanxiang = createStoredXuanxiang(error.partialText);
      const catOptions = createStoredCatOptions(error.partialText);
      if (streamRenderer) {
        await streamRenderer.onDone(error.partialText, null);
      } else {
        await replyRenderedResponse(ctx, botCtx, renderTelegramResponse(error.partialText));
      }
      if (turnRecordId) {
        const pending = turns.getTurnRecordById(turnRecordId);
        turns.updateTurnRecord(turnRecordId, {
          status: "completed",
          errorMessage: null,
          externalRefs: {
            ...(pending?.externalRefs ?? {}),
            ...(chatId ? { chatId: String(chatId) } : {}),
            botMessageIds: streamRenderer?.getMessageIds() ?? [],
            latestMessageId: latest?.messageId ?? null,
            latestTurnId: latest?.turnId ?? null,
            stoppedPartial: true,
            xuanxiang,
            xuanxiangBySwipe: [xuanxiang],
            xuanxiangMessageId: streamRenderer?.getXuanxiangMessageId() ?? null,
            catOptions,
            catOptionsBySwipe: [catOptions],
            swipeIndex: 0,
            swipeCount: 1,
            swipeControlMessageId: streamRenderer?.getSwipeControlMessageId() ?? null,
          },
        });
      }
      await replyText(ctx, botCtx, describeStop(error, run), { priority: "critical" });
      return;
    }
    if (turnRecordId) turns.updateTurnRecord(turnRecordId, { status: "cancelled", errorMessage: message });
    await settleProgressMessage(ctx, botCtx, chatId, placeholderId, describeStop(error, run));
    return;
  }

  if (error instanceof GenerationUncertainError) {
    if (turnRecordId) turns.updateTurnRecord(turnRecordId, { status: "uncertain", errorMessage: message });
    await settleProgressMessage(ctx, botCtx, chatId, placeholderId, describeUncertain(error));
    return;
  }

  if (error instanceof GenerationEmptyReplyError && error.savedTail) {
    // ST saved a reply with nothing displayable. It was NOT removed, so the turn is recorded against that NEW message
    // (never against an earlier reply) and the user is told plainly that there is nothing to show.
    if (turnRecordId) {
      const pending = turns.getTurnRecordById(turnRecordId);
      turns.updateTurnRecord(turnRecordId, {
        status: "completed",
        errorMessage: null,
        externalRefs: {
          ...(pending?.externalRefs ?? {}),
          ...(chatId ? { chatId: String(chatId) } : {}),
          botMessageIds: [],
          latestMessageId: error.savedTail.messageId,
          latestTurnId: error.savedTail.turnId,
          emptyReply: true,
        },
      });
    }
    await settleProgressMessage(ctx, botCtx, chatId, placeholderId, `⚠️ ${error.message}`);
    return;
  }

  // A cleaned-up empty result is a settled failure: the chat is back to its pre-turn state, so a retry is safe.
  const failureText = error instanceof GenerationEmptyReplyError ? `⚠️ ${message}` : `生成失败：${message}`;
  if (turnRecordId) turns.updateTurnRecord(turnRecordId, { status: "failed", errorMessage: message });
  const retryableFailure = Boolean(turnRecordId && !generationCompleted);
  const failed = await replyText(ctx, botCtx, failureText, {
    priority: "critical",
    reply_markup: retryableFailure && turnRecordId ? renderRetryKeyboard(turnRecordId) : undefined,
  });
  if (placeholderId && chatId) {
    // The progress message still shows a Stop button; replace it so it cannot be pressed on a dead run.
    try {
      await botCtx.sender.editText(ctx, chatId, placeholderId, "生成未完成。", { priority: "critical" });
    } catch {
      // best effort
    }
  }
  if (retryableFailure && turnRecordId) {
    const turn = turns.getTurnRecordById(turnRecordId);
    if (turn) {
      turns.updateTurnExternalRefs(turnRecordId, { ...turn.externalRefs, retryMessageId: failed.message_id });
    }
  }
}

export function registerHandlers(bot: Bot<BotContext>, deps: AppServices, botCtx: BotInstanceContext): void {
  const activeSwipeOperations = new Set<string>();
  const swipeOperationKey = (accountId: string, avatar: string, chatFile: string): string =>
    `${accountId}:${buildSessionKey(avatar, chatFile)}`;

  bot.command("bind", async (ctx) => {
    const userId = getTelegramUserId(ctx);
    if (!userId) return;
    const text = ctx.message?.text ?? "";
    const code = text.split(/\s+/)[1]?.trim() ?? "";
    if (!code) {
      await replyText(ctx, botCtx, "用法：/bind <验证码>\n请在 SillyTavern 网页端的 IM Bridge 抽屉里点「生成绑定码」获取。");
      return;
    }
    const outcome = deps.bindCodeService.redeem(botCtx.accountId, code, userId);
    switch (outcome) {
      case "ok":
        await replyText(ctx, botCtx, "✅ 绑定成功，现在可以使用 /help 查看命令了。");
        return;
      case "invalid":
        await replyText(ctx, botCtx, "❌ 验证码无效或已被使用。");
        return;
      case "expired":
        await replyText(ctx, botCtx, "⌛ 验证码已过期，请在网页端重新生成。");
        return;
      case "rate_limited":
        await replyText(ctx, botCtx, "⛔ 尝试次数过多，请稍后再试（至多 1 小时）。");
        return;
    }
  });

  bot.command("start", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    await replyText(ctx, botCtx, renderHelp());
    await replyCharacters(ctx, deps, botCtx, 0);
  });

  bot.command("help", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    await replyText(ctx, botCtx, renderHelp());
  });

  bot.command(["chars", "characters"], async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    const search = (ctx.message?.text ?? "").split(/\s+/).slice(1).join(" ").trim();
    await replyCharacters(ctx, deps, botCtx, 0, search);
  });

  bot.command(["hist", "history"], async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    await replyHistory(ctx, deps, getAccountId(userId, deps, botCtx), botCtx, 0);
  });

  bot.command("sync", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) return;
    const accountId = getAccountId(userId, deps, botCtx);
    try {
      await executeSyncToLatestStSession(ctx, deps, botCtx, accountId);
    } catch (error) {
      await replyText(ctx, botCtx, `同步失败：${errorText(error)}`, { priority: "critical" });
    }
  });

  bot.command("recent", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    const accountId = getAccountId(userId, deps, botCtx);
    const tgRecent = deps.sessionService.listRecentSessions(accountId, botCtx.config.pageSize);
    const previews = typeof deps.characterService.listGlobalRecentSessions === "function"
      ? await deps.characterService.listGlobalRecentSessions(accountId, tgRecent, botCtx.config.pageSize)
      : await deps.characterService.addRecentSessionPreviews(tgRecent);
    if (previews.length === 0) {
      await replyText(ctx, botCtx, "当前还没有最近会话记录。");
      return;
    }

    if (ctx.chat?.id) {
      recentMenus.set(`${accountId}:${ctx.chat.id}`, {
        items: previews,
        expiresAt: Date.now() + RECENT_MENU_TTL_MS,
      });
    }
    const rendered = renderRecentSessionsPage(previews);
    await replyText(ctx, botCtx, rendered.text, { reply_markup: rendered.keyboard });
  });

  bot.command("health", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) return;
    await replyText(ctx, botCtx, renderHealthSnapshot(buildHealthSnapshot(deps)));
  });

  bot.command("relay", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) return;
    const accountId = getAccountId(userId, deps, botCtx);
    if (!await requireGlobalSettingsAdmin(ctx, deps, botCtx, accountId)) return;
    const action = (ctx.message?.text ?? "").split(/\s+/)[1]?.trim().toLocaleLowerCase() ?? "status";
    const allowed = new Set(["status", "refresh", "start", "stop", "restart"]);
    if (!allowed.has(action)) {
      await replyText(ctx, botCtx, "用法：/relay [status|refresh|start|stop|restart]");
      return;
    }

    if (action === "status") {
      let supervisor: RelaySupervisorStatus | null = null;
      try { supervisor = await deps.relaySupervisorClient.getStatus(); } catch (error) {
        supervisor = {
          configured: true,
          reachable: false,
          state: "unknown",
          label: null,
          pid: null,
          message: error instanceof Error ? error.message : String(error),
        };
      }
      await replyText(ctx, botCtx, renderRelayStatus(deps.webRelayService.getStatus(accountId), supervisor));
      return;
    }

    try {
      if (action === "refresh" && !deps.relaySupervisorClient.isConfigured()) {
        await deps.webRelayService.refreshPage(accountId);
        await replyText(ctx, botCtx, "✅ 酒馆网页已刷新并重新上线。");
        return;
      }
      const supervisor = await deps.relaySupervisorClient.execute(action as RelaySupervisorAction);
      const label = action === "refresh" ? "已刷新酒馆网页" : action === "restart" ? "已重启无头浏览器" : action === "start" ? "已启动无头浏览器" : "已停止无头浏览器";
      await replyText(ctx, botCtx, `✅ ${label}。\n${renderRelayStatus(deps.webRelayService.getStatus(accountId), supervisor)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await replyText(ctx, botCtx, `中继控制失败：${message}`, { priority: "critical" });
    }
  });

  bot.command(["worldbook", "wb"], async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) return;
    const accountId = getAccountId(userId, deps, botCtx);
    if (!await requireWorldBookAdmin(ctx, deps, botCtx, accountId)) return;
    const argument = (ctx.message?.text ?? "").split(/\s+/).slice(1).join(" ").trim();
    try {
      if (argument.toLocaleLowerCase() === "now") {
        await openCurrentCharacterWorldBookMenu(ctx, deps, botCtx, accountId, userId);
      } else {
        await openWorldBookMenu(ctx, deps, botCtx, accountId, userId, argument);
      }
    } catch (error) {
      await replyText(ctx, botCtx, `读取世界书失败：${error instanceof Error ? error.message : String(error)}`, { priority: "critical" });
    }
  });

  bot.command("wbfind", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) return;
    const accountId = getAccountId(userId, deps, botCtx);
    if (!await requireWorldBookAdmin(ctx, deps, botCtx, accountId)) return;
    const state = getWorldBookMenu(accountId, ctx.chat?.id, userId);
    if (!state?.currentBook) {
      await replyText(ctx, botCtx, "请先使用 /worldbook 选择一个世界书。", { priority: "critical" });
      return;
    }
    const search = (ctx.message?.text ?? "").split(/\s+/).slice(1).join(" ").trim();
    if (!search) {
      await replyText(ctx, botCtx, "用法：/wbfind 关键词\n会搜索当前世界书的条目名称、关键词和正文。");
      return;
    }
    try {
      state.currentBook = await deps.worldBookAdminService.getWorldBook(state.currentBook.id, search);
      state.entrySearch = search;
      await showWorldBookEntries(ctx, botCtx, state, 0);
    } catch (error) {
      await replyText(ctx, botCtx, `搜索世界书失败：${error instanceof Error ? error.message : String(error)}`, { priority: "critical" });
    }
  });

  bot.command("wbcancel", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId || !ctx.chat?.id) return;
    const accountId = getAccountId(userId, deps, botCtx);
    if (!await requireWorldBookAdmin(ctx, deps, botCtx, accountId)) return;
    const key = worldBookMenuKey(accountId, ctx.chat.id, userId);
    const state = worldBookMenus.get(key);
    worldBookMenus.delete(key);
    if (state) {
      await replyWorldBookText(ctx, botCtx, state, "已退出世界书编辑，本次没有保存任何待确认修改。");
      state.cleanup.resume();
    } else {
      await replyText(ctx, botCtx, "已退出世界书编辑，本次没有保存任何待确认修改。");
    }
  });

  bot.command("model", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }
    const accountId = getAccountId(userId, deps, botCtx);
    if (!await requireGlobalSettingsAdmin(ctx, deps, botCtx, accountId)) return;
    deps.modelService.clearModelSelection(accountId);
    try {
      await replyModels(ctx, deps, accountId, botCtx, 0);
    } catch (error) {
      await reportGlobalSettingsError(ctx, botCtx, error);
    }
  });

  bot.command(["api", "profile"], async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) return;
    const accountId = getAccountId(userId, deps, botCtx);
    if (!await requireGlobalSettingsAdmin(ctx, deps, botCtx, accountId)) return;
    try {
      await replyGlobalProfiles(ctx, deps, botCtx, accountId, 0);
    } catch (error) {
      await reportGlobalSettingsError(ctx, botCtx, error);
    }
  });

  bot.command("preset", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) return;
    const accountId = getAccountId(userId, deps, botCtx);
    if (!await requireGlobalSettingsAdmin(ctx, deps, botCtx, accountId)) return;
    try {
      await replyGlobalPresets(ctx, deps, botCtx, accountId, 0);
    } catch (error) {
      await reportGlobalSettingsError(ctx, botCtx, error);
    }
  });

  bot.command("settingsundo", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) return;
    const accountId = getAccountId(userId, deps, botCtx);
    if (!await requireGlobalSettingsAdmin(ctx, deps, botCtx, accountId)) return;
    try {
      const snapshot = await deps.webRelayService.executeControl({ accountId, operation: "settings_undo" });
      deps.modelService.clearModelSelection(accountId);
      const rendered = renderGlobalPresetPage(snapshot, 0, botCtx.config.pageSize);
      await replyText(ctx, botCtx, `已撤销上次全局设置修改。\n\n${rendered.text}`, { reply_markup: rendered.keyboard });
    } catch (error) {
      await reportGlobalSettingsError(ctx, botCtx, error);
    }
  });

  bot.command("cmodel", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    await replyCompressionModels(ctx, deps, getAccountId(userId, deps, botCtx), botCtx, 0);
  });

  bot.command(["prompt", "promptmode"], async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) return;
    const accountId = getAccountId(userId, deps, botCtx);
    const value = (ctx.message?.text ?? "").split(/\s+/)[1]?.trim().toLocaleLowerCase() ?? "";
    const compactAliases = new Set(["compact", "simple", "简化", "精简"]);
    const enhancedAliases = new Set(["enhanced", "完整", "增强"]);
    const webAliases = new Set(["web", "网页", "原生"]);
    if (!value) {
      const current = deps.accountConfigService.getPromptMode(accountId);
      const relay = deps.webRelayService.getStatus(accountId);
      const modeLabel = current === "web" ? "网页完整" : current === "enhanced" ? "增强" : "简化";
      await replyText(ctx, botCtx, [
        `当前提示词模式：${modeLabel}`,
        `网页中继：${relay.online ? `🟢 在线（${relay.workerCount} 个页面）` : "⚪ 离线"}`,
        "",
        "/prompt compact - 简化模式（兼容原有行为）",
        "/prompt enhanced - 增强模式（读取角色卡完整文本、Persona 和文本世界书）",
        "/prompt web - 由已登录的酒馆网页执行原生 Generate 流程",
        "增强模式不会执行角色卡内的 JavaScript/EJS。",
      ].join("\n"));
      return;
    }
    const mode = compactAliases.has(value)
      ? "compact"
      : enhancedAliases.has(value)
        ? "enhanced"
        : webAliases.has(value)
          ? "web"
          : null;
    if (!mode) {
      await replyText(ctx, botCtx, "无法识别该模式。请使用 /prompt compact、/prompt enhanced 或 /prompt web。");
      return;
    }
    if (mode === "web" && !deps.webRelayService.getStatus(accountId).online) {
      await replyText(ctx, botCtx, [
        "网页中继当前离线，尚未切换模式。",
        "请发送 /relay status 查看状态或发送 /relay restart 重启无头中继，待中继上线后再重试 /prompt web。",
      ].join("\n"));
      return;
    }
    deps.accountConfigService.setPromptMode(accountId, mode);
    await replyText(ctx, botCtx, mode === "web"
      ? "✅ 已切换到网页完整模式。后续生成将由在线的 SillyTavern 页面执行，会使用该页面当前的预设、世界书、Persona 与前端扩展。中继离线时会明确报错，不会静默降级。"
      : mode === "enhanced"
        ? "✅ 已切换到增强提示词模式。后续生成会读取角色卡额外提示词、Persona 与文本世界书；不会执行 JavaScript/EJS。"
        : "✅ 已切换到简化提示词模式。后续生成恢复原有的精简提示词与最近 24 条对话。");
  });

  bot.command("compress", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    const accountId = getAccountId(userId, deps, botCtx);
    const state = getActiveSessionMessage(ctx.chat?.id, accountId, deps);
    if (!state) {
      await replyText(ctx, botCtx, "当前没有绑定角色和会话。请先使用 /chars 选择角色和历史聊天。");
      return;
    }

    const placeholder = await replyText(ctx, botCtx, "正在压缩当前会话…", { priority: "critical" });
    const placeholderMessageId = placeholder.message_id;
    const chatId = ctx.chat?.id;

    const requestId = createRequestId();
    const traceId = requestId;
    const turnRecordId = deps.repositories.turnRepository.createTurnRecord({
      accountId,
      channel: "telegram",
      sessionKey: buildSessionKey(state.activeCharacterAvatar!, state.activeChatFile!),
      requestId,
      traceId,
      operation: "telegram_compress",
      status: "started",
      externalRefs: state.chatId ? { chatId: state.chatId, placeholderMessageId } : { placeholderMessageId },
    });

    let lastEditedAt = 0;
    const editProgress = async (text: string, force: boolean): Promise<void> => {
      if (!chatId) {
        return;
      }
      const now = Date.now();
      if (!force && now - lastEditedAt < 4000) {
        return;
      }
      lastEditedAt = now;
      try {
        await botCtx.sender.editText(ctx, chatId, placeholderMessageId, text, { priority: "normal" });
      } catch {
        // ignore intermediate edit failures
      }
    };

    try {
      const compressionModelOverride = state.compressionModelOverride
        ?? state.activeModelOverride
        ?? null;

      const result = await deps.compressionService.compressChat({
        accountId,
        avatar: state.activeCharacterAvatar!,
        characterName: state.activeCharacterName!,
        chatFile: state.activeChatFile!,
        modelOverride: compressionModelOverride,
        onProgress: async (event) => {
          if (event.type === "started") {
            await editProgress(`正在压缩当前会话…\n准备处理 ${event.totalMessages} 条 AI 回复。`, true);
            return;
          }
          if (event.type === "batch_done") {
            await editProgress(renderCompressProgress(event.completedMessages, event.totalMessages), false);
            return;
          }
          if (event.type === "error") {
            await editProgress(`压缩失败：${event.message}`, true);
          }
        },
      });

      const finalText = renderCompressResult(result);
      if (chatId) {
        try {
          await botCtx.sender.editText(ctx, chatId, placeholderMessageId, finalText, { priority: "critical" });
        } catch {
          await replyText(ctx, botCtx, finalText, { priority: "critical" });
        }
      } else {
        await replyText(ctx, botCtx, finalText, { priority: "critical" });
      }

      deps.repositories.turnRepository.updateTurnRecord(turnRecordId, {
        status: "completed",
        errorMessage: null,
        externalRefs: {
          ...(state.chatId ? { chatId: state.chatId } : {}),
          placeholderMessageId,
          compressedCount: result.compressedCount,
          skippedCount: result.skippedCount,
          backupFile: result.backupFile,
          originalBytes: result.originalBytes,
          compressedBytes: result.compressedBytes,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.repositories.turnRepository.updateTurnRecord(turnRecordId, {
        status: "failed",
        errorMessage: message,
      });
      if (chatId) {
        try {
          await botCtx.sender.editText(ctx, chatId, placeholderMessageId, `压缩失败：${message}`, { priority: "critical" });
        } catch {
          await replyText(ctx, botCtx, `压缩失败：${message}`, { priority: "critical" });
        }
      } else {
        await replyText(ctx, botCtx, `压缩失败：${message}`, { priority: "critical" });
      }
    }
  });

  bot.command(["now", "current"], async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    const accountId = getAccountId(userId, deps, botCtx);
    const state = deps.sessionService.getActiveSession(accountId);
    const [latestRecord, runtime] = await Promise.all([
      state?.activeCharacterAvatar && state.activeChatFile
        ? deps.stClient.getLatestDialogueRecord(state.activeCharacterAvatar, state.activeChatFile)
        : Promise.resolve(null),
      buildCurrentRuntimeDisplay(accountId, deps),
    ]);

    await replyRenderedResponse(ctx, botCtx, renderCurrentStateRich(state, latestRecord, runtime));
  });

  bot.command("last", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    const accountId = getAccountId(userId, deps, botCtx);
    const state = getActiveSessionMessage(ctx.chat?.id, accountId, deps);
    if (!state) {
      await replyText(ctx, botCtx, "当前没有绑定角色和会话。请先使用 /chars 选择角色和历史聊天。");
      return;
    }

    // Read-only tail description: shows a blank/unanswered tail as such instead of an older reply as "the last turn".
    const details = await deps.chatEditService.getLastTurnView({
      avatar: state.activeCharacterAvatar!,
      chatFile: state.activeChatFile!,
    });
    await replyRenderedResponse(ctx, botCtx, renderLastTurnRich(details));
  });

  bot.command("undo", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    const args = (ctx.message?.text ?? "").trim().split(/\s+/).slice(1);
    const count = args.length === 0 || (args.length === 1 && args[0] === "")
      ? 1
      : args.length === 1 && /^\d+$/.test(args[0])
        ? Number(args[0])
        : Number.NaN;
    if (!Number.isInteger(count) || count < 1 || count > 10) {
      await replyText(ctx, botCtx, "用法：/undo 或 /undo 2（一次最多删除 10 轮）。");
      return;
    }

    const accountId = getAccountId(userId, deps, botCtx);
    const state = getActiveSessionMessage(ctx.chat?.id, accountId, deps);
    if (!state) {
      await replyText(ctx, botCtx, "当前没有绑定角色和会话。请先使用 /chars 选择角色和历史聊天。");
      return;
    }

    if (deps.generationRegistry.hasActive(accountId, buildSessionKey(state.activeCharacterAvatar!, state.activeChatFile!))) {
      await replyText(ctx, botCtx, "当前有生成任务正在进行，请先 /stop 或等待完成后再删除。", { priority: "critical" });
      return;
    }

    const targetTurns = state.chatId
      ? getLatestTelegramTurns(
        deps,
        accountId,
        state.chatId,
        state.activeCharacterAvatar!,
        state.activeChatFile!,
        count,
      )
      : [];

    const requestId = createRequestId();
    const traceId = requestId;
    const turnRecordId = deps.repositories.turnRepository.createTurnRecord({
      accountId,
      channel: "telegram",
      sessionKey: buildSessionKey(state.activeCharacterAvatar!, state.activeChatFile!),
      requestId,
      traceId,
      operation: "telegram_undo",
      status: "started",
      externalRefs: state.chatId ? { chatId: state.chatId, requestedCount: count } : { requestedCount: count },
    });

    try {
      const result = await deps.chatEditService.deleteLastTurns({
        accountId,
        avatar: state.activeCharacterAvatar!,
        characterName: state.activeCharacterName!,
        chatFile: state.activeChatFile!,
        count,
      });

      // /undo deletes whatever the last N ST turns are. Only bridge records whose recorded tail was actually
      // among the deleted messages are marked revoked, so a record is never marked for content it did not own.
      const removedAssistantIds = new Set(
        result.removed
          .map((details) => details.assistantMessage?.messageId)
          .filter((id): id is string => Boolean(id)),
      );
      const revokedTargets = targetTurns.filter((turn) => removedAssistantIds.has(String(turn.externalRefs.latestMessageId ?? "")));
      for (const targetTurn of revokedTargets) {
        deps.repositories.turnRepository.markTurnRevoked(targetTurn.id);
      }
      deps.repositories.turnRepository.updateTurnRecord(turnRecordId, {
        status: "completed",
        errorMessage: null,
        externalRefs: {
          ...(state.chatId ? { chatId: state.chatId } : {}),
          removedCount: result.removed.length,
          revokedTurnRecordIds: revokedTargets.map((turn) => turn.id),
          removedTurns: result.removed.map((details) => ({
            userMessageId: details.userMessage?.messageId ?? null,
            assistantMessageId: details.assistantMessage?.messageId ?? null,
          })),
          latestMessageId: result.latestRecord?.messageId ?? null,
          latestTurnId: result.latestRecord?.turnId ?? null,
        },
      });

      await replyLongText(ctx, botCtx, renderUndoResults(result.removed));
      if (targetTurns.length > revokedTargets.length) {
        await replyText(
          ctx,
          botCtx,
          "提示：被删除的内容里有与桥接记录不对应的轮次（可能来自酒馆网页或其他设备），对应的 Telegram 消息和记录没有被标记为已撤回。",
        );
      }
    } catch (error) {
      deps.repositories.turnRepository.updateTurnRecord(turnRecordId, {
        status: "failed",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      const message = error instanceof Error ? error.message : String(error);
      await replyText(ctx, botCtx, `删除失败：${message}`, { priority: "critical" });
    }
  });

  bot.command("stop", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) return;
    const accountId = getAccountId(userId, deps, botCtx);
    const telegramChatId = ctx.chat?.id ? String(ctx.chat.id) : null;
    if (!telegramChatId) return;
    const outcome = requestStopForChat(deps, accountId, telegramChatId, userId);
    await replyText(ctx, botCtx, renderStopOutcome(outcome), { priority: "critical" });
  });

  bot.command("redo", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    const accountId = getAccountId(userId, deps, botCtx);
    const state = getActiveSessionMessage(ctx.chat?.id, accountId, deps);
    if (!state) {
      await replyText(ctx, botCtx, "当前没有绑定角色和会话。请先使用 /chars 选择角色和历史聊天。");
      return;
    }

    const latestTurn = state.chatId
      ? getLatestTelegramTurn(deps, accountId, state.chatId, state.activeCharacterAvatar!, state.activeChatFile!)
      : null;
    const operationKey = swipeOperationKey(accountId, state.activeCharacterAvatar!, state.activeChatFile!);
    if (
      activeSwipeOperations.has(operationKey)
      || deps.generationRegistry.hasActive(accountId, buildSessionKey(state.activeCharacterAvatar!, state.activeChatFile!))
    ) {
      await replyText(ctx, botCtx, "当前回复正在处理，请完成后再试，或先 /stop。", { priority: "critical" });
      return;
    }
    activeSwipeOperations.add(operationKey);

    let run: GenerationRun;
    try {
      run = deps.generationRegistry.begin({
        accountId,
        telegramChatId: String(ctx.chat?.id ?? ""),
        sessionKey: buildSessionKey(state.activeCharacterAvatar!, state.activeChatFile!),
        kind: "redo",
        mode: runMode(deps, accountId),
        turnRecordId: latestTurn?.id ?? null,
      });
    } catch (error) {
      activeSwipeOperations.delete(operationKey);
      await replyText(ctx, botCtx, errorText(error), { priority: "critical" });
      return;
    }

    detach("redo", async () => {
      const requestId = createRequestId();
      const traceId = requestId;
      const progressChatId = ctx.chat?.id ?? null;
      let progress: StreamRenderer | null = null;
      const stopKeyboard = renderStopKeyboard(run.id);
      const forward = async (event: StreamEvent): Promise<void> => {
        if (event.type === "started") deps.generationRegistry.markRunning(run);
        if (event.type === "delta" && progress) await progress.onProgress(event.fullText);
      };

      try {
        if (!latestTurn || !ctx.chat?.id) {
          const placeholder = await replyText(ctx, botCtx, "正在重新生成回复…", { reply_markup: stopKeyboard });
          run.progressMessageId = placeholder.message_id;
          progress = createStreamRenderer(ctx, deps, botCtx, placeholder.message_id, null, 0, 1, stopKeyboard);
          const result = await deps.chatEditService.regenerateLastReply({
            accountId,
            avatar: state.activeCharacterAvatar!,
            characterName: state.activeCharacterName!,
            chatFile: state.activeChatFile!,
            modelOverride: state.activeModelOverride,
            signal: run.controller.signal,
            onProgress: forward,
          });
          await progress.onDone(result.replyText, result.mvuStatus);
          return;
        }

        deps.repositories.turnRepository.updateTurnRecord(latestTurn.id, {
          requestId,
          traceId,
          operation: "telegram_redo_stream",
          status: "started",
          errorMessage: null,
        });
        const placeholder = await replyText(ctx, botCtx, "正在重新生成当前回复…", {
          priority: "critical",
          reply_markup: stopKeyboard,
        });
        run.progressMessageId = placeholder.message_id;
        progress = createStreamRenderer(ctx, deps, botCtx, placeholder.message_id, null, 0, 1, stopKeyboard);
        const result = await deps.chatEditService.replaceLastReplySwipe({
          accountId,
          avatar: state.activeCharacterAvatar!,
          characterName: state.activeCharacterName!,
          chatFile: state.activeChatFile!,
          modelOverride: state.activeModelOverride,
          signal: run.controller.signal,
          onProgress: forward,
        });
        await deleteMessagesBestEffort(ctx, botCtx, ctx.chat.id, progress.getMessageIds());
        const oldIndex = Number(latestTurn.externalRefs.swipeIndex ?? 0);
        const bySwipe = storedXuanxiangBySwipe(latestTurn.externalRefs, oldIndex, result.swipeCount);
        const xuanxiang = createStoredXuanxiang(result.replyText);
        bySwipe[result.swipeIndex] = xuanxiang;
        const catBySwipe = storedCatOptionsBySwipe(latestTurn.externalRefs, oldIndex, result.swipeCount);
        const catOptions = createStoredCatOptions(result.replyText);
        catBySwipe[result.swipeIndex] = catOptions;
        const display = await renderSelectedSwipe({
          ctx,
          botCtx,
          chatId: ctx.chat.id,
          recordId: latestTurn.id,
          existingMessageIds: numericMessageIds(latestTurn.externalRefs.botMessageIds),
          replyText: result.replyText,
          mvuStatus: result.mvuStatus,
          swipeIndex: result.swipeIndex,
          swipeCount: result.swipeCount,
          xuanxiang,
        });
        deps.repositories.turnRepository.updateTurnRecord(latestTurn.id, {
          requestId,
          traceId,
          operation: "telegram_redo_stream",
          status: "completed",
          errorMessage: null,
          externalRefs: {
            ...latestTurn.externalRefs,
            botMessageIds: display.messageIds,
            latestMessageId: result.latestRecord?.messageId ?? null,
            latestTurnId: result.latestRecord?.turnId ?? null,
            swipeIndex: result.swipeIndex,
            swipeCount: result.swipeCount,
            swipeControlMessageId: display.swipeControlMessageId,
            xuanxiang,
            xuanxiangBySwipe: bySwipe,
            xuanxiangMessageId: display.xuanxiangMessageId,
            catOptions,
            catOptionsBySwipe: catBySwipe,
          },
        });
      } catch (error) {
        if (progress && progressChatId) {
          await deleteMessagesBestEffort(ctx, botCtx, progressChatId, progress.getMessageIds());
        }
        const message = errorText(error);
        const uncertain = error instanceof GenerationUncertainError;
        if (latestTurn) {
          // The earlier reply of this turn is still what the record describes unless the outcome is uncertain.
          deps.repositories.turnRepository.updateTurnRecord(latestTurn.id, {
            requestId,
            traceId,
            operation: "telegram_redo_stream",
            status: uncertain ? "uncertain" : "completed",
            errorMessage: message,
          });
        }
        if (error instanceof GenerationCancelledError) {
          if (error.kept === "partial_reply" && error.partialText) await replyLongText(ctx, botCtx, error.partialText);
          await replyText(ctx, botCtx, describeStop(error, run), { priority: "critical" });
        } else if (error instanceof GenerationUncertainError) {
          await replyText(ctx, botCtx, describeUncertain(error), { priority: "critical" });
        } else if (error instanceof GenerationEmptyReplyError) {
          // the earlier reply is untouched; it is neither re-sent nor re-recorded as a new result
          await replyText(ctx, botCtx, `⚠️ ${error.message}`, { priority: "critical" });
        } else {
          await replyText(ctx, botCtx, `重生成失败：${message}`, { priority: "critical" });
        }
      } finally {
        activeSwipeOperations.delete(operationKey);
        deps.generationRegistry.settle(run);
      }
    });
  });

  bot.command("revoke", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    const accountId = getAccountId(userId, deps, botCtx);
    const state = getActiveSessionMessage(ctx.chat?.id, accountId, deps);
    if (!state || !state.chatId) {
      await replyText(ctx, botCtx, "当前聊天上下文不可用，无法执行撤回。");
      return;
    }

    const turn = getLatestTelegramTurn(deps, accountId, state.chatId, state.activeCharacterAvatar!, state.activeChatFile!);
    if (!turn) {
      await replyText(ctx, botCtx, "当前没有可撤回的最近一轮。只有通过桥接发送的最近一轮才能撤回。");
      return;
    }
    if (deps.generationRegistry.hasActive(accountId, buildSessionKey(state.activeCharacterAvatar!, state.activeChatFile!))) {
      await replyText(ctx, botCtx, "当前有生成任务正在进行，请先 /stop 或等待完成后再撤回。", { priority: "critical" });
      return;
    }

    const requestId = createRequestId();
    const traceId = requestId;
    const turnRecordId = deps.repositories.turnRepository.createTurnRecord({
      accountId,
      channel: "telegram",
      sessionKey: buildSessionKey(state.activeCharacterAvatar!, state.activeChatFile!),
      requestId,
      traceId,
      operation: "telegram_revoke",
      status: "started",
      externalRefs: {
        chatId: state.chatId,
        targetTurnRecordId: turn.id,
      },
    });

    try {
      // Verified inside the session lock: the ST chat tail must still be exactly the recorded turn, otherwise
      // nothing is deleted and neither the record nor the Telegram message is touched.
      await deps.chatEditService.deleteLastTurn({
        accountId,
        avatar: state.activeCharacterAvatar!,
        characterName: state.activeCharacterName!,
        chatFile: state.activeChatFile!,
        expect: { latestMessageId: stringOrNull(turn.externalRefs.latestMessageId) },
      });
      deps.repositories.turnRepository.markTurnRevoked(turn.id);

      const botMessageIds = Array.isArray(turn.externalRefs.botMessageIds)
        ? (turn.externalRefs.botMessageIds as unknown[]).map((item) => Number(item)).filter((item) => Number.isInteger(item))
        : [];

      const editErrors: string[] = [];
      if (botMessageIds.length > 0) {
        try {
          await botCtx.sender.editText(ctx, ctx.chat!.id, botMessageIds[0], "已撤回", { priority: "critical" });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          editErrors.push(`edit:${botMessageIds[0]}:${message}`);
        }

        for (const extraId of botMessageIds.slice(1).reverse()) {
          try {
            await botCtx.sender.deleteMessage(ctx, ctx.chat!.id, extraId, "normal");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            editErrors.push(`delete:${extraId}:${message}`);
          }
        }
      }

      if (editErrors.length > 0) {
        deps.repositories.turnRepository.updateTurnRecord(turnRecordId, {
          status: "completed",
          errorMessage: null,
          externalRefs: {
            chatId: state.chatId,
            targetTurnRecordId: turn.id,
            botMessageIds,
            editErrors,
          },
        });
        await replyText(ctx, botCtx, `已回退 ST 最后一轮；Telegram 消息更新部分失败：${editErrors.join(" | ")}`);
      } else {
        deps.repositories.turnRepository.updateTurnRecord(turnRecordId, {
          status: "completed",
          errorMessage: null,
          externalRefs: {
            chatId: state.chatId,
            targetTurnRecordId: turn.id,
            botMessageIds,
          },
        });
      }
    } catch (error) {
      deps.repositories.turnRepository.updateTurnRecord(turnRecordId, {
        status: "failed",
        errorMessage: error instanceof Error ? error.message : String(error),
        externalRefs: {
          chatId: state.chatId,
          targetTurnRecordId: turn.id,
        },
      });
      const message = error instanceof Error ? error.message : String(error);
      await replyText(
        ctx,
        botCtx,
        error instanceof TurnTailMismatchError ? `⚠️ 没有撤回：${message}` : `撤回失败：${message}`,
        { priority: "critical" },
      );
    }
  });

  bot.command("new", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    const accountId = getAccountId(userId, deps, botCtx);
    const state = deps.sessionService.getActiveSession(accountId);
    if (!state?.activeCharacterAvatar || !state.activeCharacterName) {
      await replyText(ctx, botCtx, "当前还没有选择角色。请先使用 /chars 选择角色，再使用 /new 新建会话。");
      return;
    }

    await replyGreetingSelection(ctx, deps, botCtx, accountId, 0);
  });

  bot.command(["fork", "branch"], async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId || !ctx.chat?.id) return;

    const accountId = getAccountId(userId, deps, botCtx);
    const state = deps.sessionService.getActiveSession(accountId);
    if (!state?.activeCharacterAvatar || !state.activeCharacterName || !state.activeChatFile) {
      await replyText(ctx, botCtx, "当前没有绑定角色和会话，请先使用 /sync 或 /chars 选择会话后再创建分支。");
      return;
    }
    const activeSessionKey = buildSessionKey(state.activeCharacterAvatar, state.activeChatFile);
    const opKey = swipeOperationKey(accountId, state.activeCharacterAvatar, state.activeChatFile);
    if (activeSwipeOperations.has(opKey) || deps.generationRegistry.hasActive(accountId, activeSessionKey)) {
      await replyText(ctx, botCtx, "当前有生成任务正在进行，请等待完成或发送 /stop 后再创建分支。", { priority: "critical" });
      return;
    }

    const rawLabel = (ctx.message?.text ?? "").split(/\s+/).slice(1).join(" ").trim() || null;
    try {
      await createAndBindSessionFork({
        ctx,
        deps,
        botCtx,
        accountId,
        telegramChatId: String(ctx.chat.id),
        avatar: state.activeCharacterAvatar,
        characterName: state.activeCharacterName,
        sourceChatFile: state.activeChatFile,
        branchLabel: rawLabel,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await replyText(ctx, botCtx, `创建平行分支失败：${message}`, { priority: "critical" });
    }
  });

  bot.on("callback_query:data", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      await ctx.answerCallbackQuery();
      return;
    }

    const accountId = getAccountId(userId, deps, botCtx);
    const data = ctx.callbackQuery.data;

    if (data.startsWith("gs:")) {
      const callback = decodeStopCallback(data);
      const telegramChatId = ctx.chat?.id ? String(ctx.chat.id) : null;
      if (!callback || !telegramChatId) {
        await ctx.answerCallbackQuery({ text: "这个停止按钮已经失效" });
        return;
      }
      const run = deps.generationRegistry.get(callback.runId);
      const callbackMessageId = ctx.callbackQuery.message?.message_id;
      if (
        !run
        || run.accountId !== accountId
        || run.telegramChatId !== telegramChatId
        || (run.progressMessageId !== null && callbackMessageId !== run.progressMessageId)
      ) {
        await ctx.answerCallbackQuery({ text: "这次生成已经结束，或不属于当前对话" });
        return;
      }
      const outcome = requestStopForChat(deps, accountId, telegramChatId, userId, callback.runId);
      await ctx.answerCallbackQuery({
        text: outcome.unsupported.length > 0
          ? "网页中继版本过旧，无法停止这次生成"
          : outcome.already.length > 0 ? "已在停止中" : "正在停止…",
      });
      return;
    }

    if (data.startsWith("retry:")) {
      const callback = decodeRetryCallback(data);
      const callbackMessageId = ctx.callbackQuery.message?.message_id;
      const chatId = ctx.chat?.id;
      if (!callback || !callbackMessageId || !chatId) {
        await ctx.answerCallbackQuery({ text: "这个重试操作已经失效" });
        return;
      }

      const turn = deps.repositories.turnRepository.getTurnRecordById(callback.recordId);
      const active = deps.sessionService.getActiveSession(accountId);
      const activeSessionKey = active?.activeCharacterAvatar && active.activeChatFile
        ? buildSessionKey(active.activeCharacterAvatar, active.activeChatFile)
        : null;
      const latestTurn = activeSessionKey
        ? getLatestTelegramTurn(deps, accountId, String(chatId), active!.activeCharacterAvatar!, active!.activeChatFile!)
        : null;
      const retryText = typeof turn?.externalRefs.retryText === "string" ? turn.externalRefs.retryText : "";
      const retryMessageId = Number(turn?.externalRefs.retryMessageId ?? 0);

      if (
        !turn
        || turn.accountId !== accountId
        || turn.channel !== "telegram"
        || turn.status !== "failed"
        || turn.revokedAt
        || turn.sessionKey !== activeSessionKey
        || String(turn.externalRefs.chatId ?? "") !== String(chatId)
        || latestTurn?.id !== turn.id
        || retryMessageId !== callbackMessageId
        || !retryText.trim()
        || Boolean(turn.externalRefs.retryConsumedAt)
      ) {
        await ctx.answerCallbackQuery({ text: "这个重试操作已失效，请使用当前会话最新的失败消息" });
        return;
      }

      const operationKey = swipeOperationKey(accountId, active!.activeCharacterAvatar!, active!.activeChatFile!);
      if (activeSwipeOperations.has(operationKey) || deps.generationRegistry.hasActive(accountId, activeSessionKey!)) {
        await ctx.answerCallbackQuery({ text: "当前回复正在处理，请稍后再点" });
        return;
      }
      activeSwipeOperations.add(operationKey);

      try {
        const consumedAt = new Date().toISOString();
        deps.repositories.turnRepository.updateTurnExternalRefs(turn.id, {
          ...turn.externalRefs,
          retryConsumedAt: consumedAt,
        });
        await ctx.answerCallbackQuery({ text: "正在重试生成" });
        try {
          await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
        } catch {
          // The persisted consumed marker is authoritative even if Telegram
          // refuses to edit an old failure message.
        }

        const originalUserMessageId = Number(turn.externalRefs.userMessageId ?? 0);
        await sendConversationText(
          ctx,
          deps,
          botCtx,
          userId,
          retryText,
          `retry:${turn.id}:${ctx.callbackQuery.id}`,
          Number.isInteger(originalUserMessageId) && originalUserMessageId > 0
            ? originalUserMessageId
            : null,
          "retry",
        );
      } finally {
        activeSwipeOperations.delete(operationKey);
      }
      return;
    }

    if (data.startsWith("wb:")) {
      if (!await requireWorldBookAdmin(ctx, deps, botCtx, accountId)) {
        await ctx.answerCallbackQuery({ text: "需要 SillyTavern 管理员权限" });
        return;
      }
      await handleWorldBookCallback(ctx, deps, botCtx, accountId, userId, data);
      return;
    }

    if (data.startsWith("sw:")) {
      const callback = decodeSwipeCallback(data);
      const callbackMessageId = ctx.callbackQuery.message?.message_id;
      const chatId = ctx.chat?.id;
      if (!callback || !callbackMessageId || !chatId) {
        await ctx.answerCallbackQuery({ text: "这个备选操作已经失效" });
        return;
      }

      const turn = deps.repositories.turnRepository.getTurnRecordById(callback.recordId);
      const active = deps.sessionService.getActiveSession(accountId);
      const activeSessionKey = active?.activeCharacterAvatar && active.activeChatFile
        ? buildSessionKey(active.activeCharacterAvatar, active.activeChatFile)
        : null;
      const latestTurn = activeSessionKey
        ? getLatestTelegramTurn(deps, accountId, String(chatId), active!.activeCharacterAvatar!, active!.activeChatFile!)
        : null;
      const controlMessageId = Number(turn?.externalRefs.swipeControlMessageId ?? 0);
      const currentIndex = Number(turn?.externalRefs.swipeIndex ?? 0);
      const currentCount = Math.max(1, Number(turn?.externalRefs.swipeCount ?? 1));

      if (
        !turn
        || turn.accountId !== accountId
        || turn.channel !== "telegram"
        || turn.status !== "completed"
        || turn.revokedAt
        || turn.sessionKey !== activeSessionKey
        || String(turn.externalRefs.chatId ?? "") !== String(chatId)
        || latestTurn?.id !== turn.id
        || controlMessageId !== callbackMessageId
        || !Number.isInteger(currentIndex)
        || currentIndex < 0
        || currentIndex >= currentCount
      ) {
        await ctx.answerCallbackQuery({ text: "这个备选操作已失效，请使用当前会话的最新回复" });
        return;
      }

      if (callback.action === "info") {
        await ctx.answerCallbackQuery({ text: `当前是第 ${currentIndex + 1} / ${currentCount} 条回复` });
        return;
      }

      const operationKey = swipeOperationKey(accountId, active!.activeCharacterAvatar!, active!.activeChatFile!);
      if (activeSwipeOperations.has(operationKey) || deps.generationRegistry.hasActive(accountId, activeSessionKey!)) {
        await ctx.answerCallbackQuery({ text: "当前回复正在处理，请稍后再点" });
        return;
      }
      activeSwipeOperations.add(operationKey);

      if (callback.action === "previous" || callback.action === "next") {
        const targetIndex = callback.action === "previous" ? currentIndex - 1 : currentIndex + 1;
        if (targetIndex < 0 || targetIndex >= currentCount) {
          activeSwipeOperations.delete(operationKey);
          await ctx.answerCallbackQuery({ text: "已经没有更多备选了" });
          return;
        }
        try {
          await ctx.answerCallbackQuery({ text: `正在切换到第 ${targetIndex + 1} 条回复` });
          const result = await deps.chatEditService.selectLastReplySwipe({
            accountId,
            avatar: active!.activeCharacterAvatar!,
            characterName: active!.activeCharacterName!,
            chatFile: active!.activeChatFile!,
            swipeIndex: targetIndex,
          });
          const bySwipe = storedXuanxiangBySwipe(turn.externalRefs, currentIndex, result.swipeCount);
          const selectedXuanxiang = bySwipe[result.swipeIndex] ?? createStoredXuanxiang(result.replyText);
          bySwipe[result.swipeIndex] = selectedXuanxiang;
          const catBySwipe = storedCatOptionsBySwipe(turn.externalRefs, currentIndex, result.swipeCount);
          const selectedCatOptions = catBySwipe[result.swipeIndex] ?? createStoredCatOptions(result.replyText);
          catBySwipe[result.swipeIndex] = selectedCatOptions;
          const display = await renderSelectedSwipe({
            ctx,
            botCtx,
            chatId,
            recordId: turn.id,
            existingMessageIds: numericMessageIds(turn.externalRefs.botMessageIds),
            replyText: result.replyText,
            mvuStatus: result.mvuStatus,
            swipeIndex: result.swipeIndex,
            swipeCount: result.swipeCount,
            xuanxiang: selectedXuanxiang,
          });
          deps.repositories.turnRepository.updateTurnExternalRefs(turn.id, {
            ...turn.externalRefs,
            botMessageIds: display.messageIds,
            latestMessageId: result.latestRecord?.messageId ?? null,
            latestTurnId: result.latestRecord?.turnId ?? null,
            swipeIndex: result.swipeIndex,
            swipeCount: result.swipeCount,
            swipeControlMessageId: display.swipeControlMessageId,
            xuanxiang: selectedXuanxiang,
            xuanxiangBySwipe: bySwipe,
            xuanxiangMessageId: display.xuanxiangMessageId,
            catOptions: selectedCatOptions,
            catOptionsBySwipe: catBySwipe,
          });
        } catch (error) {
          await replyText(ctx, botCtx, `切换备选失败：${error instanceof Error ? error.message : String(error)}`, { priority: "critical" });
        } finally {
          activeSwipeOperations.delete(operationKey);
        }
        return;
      }

      const action: Extract<TelegramSwipeAction, "add" | "replace"> = callback.action;
      let run: GenerationRun;
      try {
        if (deps.generationRegistry.hasActive(accountId, activeSessionKey!)) {
          throw new AppError("RUN_ACTIVE", "当前回复正在处理，请稍后再点", 409);
        }
        run = deps.generationRegistry.begin({
          accountId,
          telegramChatId: String(chatId),
          sessionKey: activeSessionKey!,
          kind: "swipe",
          mode: runMode(deps, accountId),
          turnRecordId: turn.id,
        });
      } catch (error) {
        activeSwipeOperations.delete(operationKey);
        await ctx.answerCallbackQuery({ text: errorText(error).slice(0, 180) });
        return;
      }
      // Telegram rejects stale callback queries routinely; that must never leave the registered run unsettled.
      await ctx.answerCallbackQuery({ text: action === "add" ? "正在生成新的备选回复" : "正在重新生成当前回复" })
        .catch(() => undefined);

      detach("swipe", async () => {
        const requestId = createRequestId();
        let progress: StreamRenderer | null = null;
        const stopKeyboard = renderStopKeyboard(run.id);
        const forward = async (event: StreamEvent): Promise<void> => {
          if (event.type === "started") deps.generationRegistry.markRunning(run);
          if (event.type === "delta" && progress) await progress.onProgress(event.fullText);
        };
        try {
          deps.repositories.turnRepository.updateTurnRecord(turn.id, {
            requestId,
            traceId: requestId,
            operation: "telegram_redo_stream",
            status: "started",
            errorMessage: null,
          });
          const placeholder = await replyText(
            ctx,
            botCtx,
            action === "add" ? "正在生成新的备选回复…" : "正在重新生成当前回复…",
            { priority: "critical", reply_markup: stopKeyboard },
          );
          run.progressMessageId = placeholder.message_id;
          progress = createStreamRenderer(ctx, deps, botCtx, placeholder.message_id, null, 0, 1, stopKeyboard);
          const generate = action === "add"
            ? deps.chatEditService.appendLastReplySwipe.bind(deps.chatEditService)
            : deps.chatEditService.replaceLastReplySwipe.bind(deps.chatEditService);
          const result = await generate({
            accountId,
            avatar: active!.activeCharacterAvatar!,
            characterName: active!.activeCharacterName!,
            chatFile: active!.activeChatFile!,
            modelOverride: active!.activeModelOverride,
            signal: run.controller.signal,
            onProgress: forward,
          });
          await deleteMessagesBestEffort(ctx, botCtx, chatId, progress.getMessageIds());

          const bySwipe = storedXuanxiangBySwipe(turn.externalRefs, currentIndex, result.swipeCount);
          const selectedXuanxiang = createStoredXuanxiang(result.replyText);
          bySwipe[result.swipeIndex] = selectedXuanxiang;
          const catBySwipe = storedCatOptionsBySwipe(turn.externalRefs, currentIndex, result.swipeCount);
          const selectedCatOptions = createStoredCatOptions(result.replyText);
          catBySwipe[result.swipeIndex] = selectedCatOptions;
          const display = await renderSelectedSwipe({
            ctx,
            botCtx,
            chatId,
            recordId: turn.id,
            existingMessageIds: numericMessageIds(turn.externalRefs.botMessageIds),
            replyText: result.replyText,
            mvuStatus: result.mvuStatus,
            swipeIndex: result.swipeIndex,
            swipeCount: result.swipeCount,
            xuanxiang: selectedXuanxiang,
          });
          deps.repositories.turnRepository.updateTurnRecord(turn.id, {
            requestId,
            traceId: requestId,
            operation: "telegram_redo_stream",
            status: "completed",
            errorMessage: null,
            externalRefs: {
              ...turn.externalRefs,
              botMessageIds: display.messageIds,
              latestMessageId: result.latestRecord?.messageId ?? null,
              latestTurnId: result.latestRecord?.turnId ?? null,
              swipeIndex: result.swipeIndex,
              swipeCount: result.swipeCount,
              swipeControlMessageId: display.swipeControlMessageId,
              xuanxiang: selectedXuanxiang,
              xuanxiangBySwipe: bySwipe,
              xuanxiangMessageId: display.xuanxiangMessageId,
              catOptions: selectedCatOptions,
              catOptionsBySwipe: catBySwipe,
            },
          });
        } catch (error) {
          if (progress) {
            await deleteMessagesBestEffort(ctx, botCtx, chatId, progress.getMessageIds());
          }
          const message = errorText(error);
          const uncertain = error instanceof GenerationUncertainError;
          deps.repositories.turnRepository.updateTurnRecord(turn.id, {
            requestId,
            traceId: requestId,
            operation: "telegram_redo_stream",
            status: uncertain ? "uncertain" : "completed",
            errorMessage: message,
          });
          if (error instanceof GenerationCancelledError) {
            await replyText(ctx, botCtx, describeStop(error, run), { priority: "critical" });
          } else if (error instanceof GenerationUncertainError) {
            await replyText(ctx, botCtx, describeUncertain(error), { priority: "critical" });
          } else if (error instanceof GenerationEmptyReplyError) {
            await replyText(ctx, botCtx, `⚠️ ${error.message}`, { priority: "critical" });
          } else {
            await replyText(
              ctx,
              botCtx,
              `${action === "add" ? "生成备选" : "重新生成"}失败：${message}`,
              { priority: "critical" },
            );
          }
        } finally {
          activeSwipeOperations.delete(operationKey);
          deps.generationRegistry.settle(run);
        }
      });
      return;
    }

    if (data.startsWith("xq:")) {
      const callback = decodeXuanxiangCallback(data);
      const callbackMessageId = ctx.callbackQuery.message?.message_id;
      const chatId = ctx.chat?.id;
      if (!callback || !callbackMessageId || !chatId) {
        await ctx.answerCallbackQuery({ text: "这个选项已经失效" });
        return;
      }

      const turn = deps.repositories.turnRepository.getTurnRecordById(callback.recordId);
      const active = deps.sessionService.getActiveSession(accountId);
      const activeSessionKey = active?.activeCharacterAvatar && active.activeChatFile
        ? buildSessionKey(active.activeCharacterAvatar, active.activeChatFile)
        : null;
      const latestTurn = activeSessionKey
        ? getLatestTelegramTurn(deps, accountId, String(chatId), active!.activeCharacterAvatar!, active!.activeChatFile!)
        : null;
      const stored = decodeStoredXuanxiang(turn?.externalRefs.xuanxiang);
      const expectedMessageId = Number(turn?.externalRefs.xuanxiangMessageId ?? 0);

      if (
        !turn
        || turn.accountId !== accountId
        || turn.channel !== "telegram"
        || turn.status !== "completed"
        || turn.revokedAt
        || turn.sessionKey !== activeSessionKey
        || String(turn.externalRefs.chatId ?? "") !== String(chatId)
        || latestTurn?.id !== turn.id
        || expectedMessageId !== callbackMessageId
        || !stored
      ) {
        await ctx.answerCallbackQuery({ text: "这个选项已失效，请使用当前会话的最新选项" });
        return;
      }

      const operationKey = swipeOperationKey(accountId, active!.activeCharacterAvatar!, active!.activeChatFile!);
      if (activeSwipeOperations.has(operationKey)) {
        await ctx.answerCallbackQuery({ text: "当前回复正在处理，请稍后再点" });
        return;
      }
      activeSwipeOperations.add(operationKey);

      try {
        let actionResult;
        try {
          actionResult = applyXuanxiangAction(stored.options, stored.state, callback.letter, callback.action);
        } catch (error) {
          await ctx.answerCallbackQuery({ text: error instanceof Error ? error.message : "无法处理这个选项" });
          return;
        }

        const updated: StoredXuanxiang = {
          ...stored,
          state: actionResult.state,
        };
        const swipeIndex = Number(turn.externalRefs.swipeIndex ?? 0);
        const swipeCount = Math.max(1, Number(turn.externalRefs.swipeCount ?? 1));
        const bySwipe = storedXuanxiangBySwipe(turn.externalRefs, swipeIndex, swipeCount);
        if (Number.isInteger(swipeIndex) && swipeIndex >= 0 && swipeIndex < bySwipe.length) {
          bySwipe[swipeIndex] = updated;
        }
        deps.repositories.turnRepository.updateTurnExternalRefs(turn.id, {
          ...turn.externalRefs,
          xuanxiang: updated,
          xuanxiangBySwipe: bySwipe,
        });
        const panel = renderXuanxiangPanel(updated.options, updated.state, String(turn.id));
        await ctx.answerCallbackQuery({ text: actionResult.notice });
        try {
          await botCtx.sender.editText(ctx, chatId, callbackMessageId, panel.text, {
            priority: "critical",
            replyMarkup: panel.keyboard ?? { inline_keyboard: [] },
          });
        } catch {
          // Persisted state remains authoritative even if Telegram cannot update an old message.
        }

        if (actionResult.selected) {
          const marker = formatXuanxiangSelection(actionResult.selected);
          const selectionMessage = await replyText(
            ctx,
            botCtx,
            `你选择了：${actionResult.selected.letter} - ${actionResult.selected.selectionText}`,
          );
          await sendConversationText(
            ctx,
            deps,
            botCtx,
            userId,
            marker,
            `xuanxiang:${turn.id}:${actionResult.selected.letter}`,
            selectionMessage.message_id,
          );
        }
      } finally {
        activeSwipeOperations.delete(operationKey);
      }
      return;
    }

    if (data.startsWith("fork:")) {
      const forkControl = decodeForkControlCallback(data);
      const chatId = ctx.chat?.id;
      if (!forkControl || !chatId) {
        await ctx.answerCallbackQuery({ text: "这个分支操作已失效" });
        return;
      }

      const forkRecord = deps.repositories.turnRepository.getTurnRecordById(forkControl.forkRecordId);
      if (
        !forkRecord
        || forkRecord.accountId !== accountId
        || forkRecord.channel !== "telegram"
        || forkRecord.operation !== "telegram_fork"
        || String(forkRecord.externalRefs.chatId ?? "") !== String(chatId)
      ) {
        await ctx.answerCallbackQuery({ text: "未找到对应的分支存档记录" });
        return;
      }

      const active = deps.sessionService.getActiveSession(accountId);
      if (active?.activeCharacterAvatar && active.activeChatFile) {
        const activeKey = buildSessionKey(active.activeCharacterAvatar, active.activeChatFile);
        const opKey = swipeOperationKey(accountId, active.activeCharacterAvatar, active.activeChatFile);
        if (activeSwipeOperations.has(opKey) || deps.generationRegistry.hasActive(accountId, activeKey)) {
          await ctx.answerCallbackQuery({ text: "当前有生成正在进行，请等待完成或 /stop 后再切换分支" });
          return;
        }
      }

      const avatar = stringOrNull(forkRecord.externalRefs.characterAvatar);
      const characterName = stringOrNull(forkRecord.externalRefs.characterName);
      const sourceChatFile = stringOrNull(forkRecord.externalRefs.sourceChatFile);
      const branchChatFile = stringOrNull(forkRecord.externalRefs.branchChatFile);
      if (!avatar || !characterName || !sourceChatFile || !branchChatFile) {
        await ctx.answerCallbackQuery({ text: "分支记录数据不完整" });
        return;
      }

      try {
        if (forkControl.action === "new") {
          await ctx.answerCallbackQuery({ text: "正在从原分叉点另开新线…" });
          await createAndBindSessionFork({
            ctx,
            deps,
            botCtx,
            accountId,
            telegramChatId: String(chatId),
            avatar,
            characterName,
            sourceChatFile,
            upToMessageId: stringOrNull(forkRecord.externalRefs.sourceMessageId),
            sourceTurnId: stringOrNull(forkRecord.externalRefs.sourceTurnId),
            fallbackCatOptions: decodeStoredCatOptions(forkRecord.externalRefs.catOptions),
          });
          return;
        }

        const targetChatFile = forkControl.action === "br" ? branchChatFile : sourceChatFile;
        const headerLabel = forkControl.action === "br"
          ? "🌿 已切换到平行分支存档"
          : "🔖 已切回原分叉存档";
        await ctx.answerCallbackQuery({ text: headerLabel });
        const switched = await switchToSavedForkSession({
          ctx,
          deps,
          botCtx,
          accountId,
          avatar,
          characterName,
          targetChatFile,
          headerLabel,
        });
        if (!switched) {
          await replyText(ctx, botCtx, `切换失败：存档「${targetChatFile}」不存在或已被删除。`, { priority: "critical" });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await replyText(ctx, botCtx, `分支操作失败：${message}`, { priority: "critical" });
      }
      return;
    }

    if (data.startsWith("opt:f:")) {
      const forkTarget = decodeCatOptionForkCallback(data);
      const chatId = ctx.chat?.id;
      if (!forkTarget || !chatId) {
        await ctx.answerCallbackQuery({ text: "这个分支按钮已经失效" });
        return;
      }

      const active = deps.sessionService.getActiveSession(accountId);
      if (active?.activeCharacterAvatar && active.activeChatFile) {
        const activeKey = buildSessionKey(active.activeCharacterAvatar, active.activeChatFile);
        const opKey = swipeOperationKey(accountId, active.activeCharacterAvatar, active.activeChatFile);
        if (activeSwipeOperations.has(opKey) || deps.generationRegistry.hasActive(accountId, activeKey)) {
          await ctx.answerCallbackQuery({ text: "当前有生成正在进行，请等待完成或 /stop 后再开分支" });
          return;
        }
      }

      let avatar: string | null = null;
      let characterName: string | null = null;
      let sourceChatFile: string | null = null;
      let upToMessageId: string | null = null;
      let sourceTurnId: string | null = null;
      let fallbackCatOptions: string[] | null = null;

      if (forkTarget.kind === "turn") {
        const turn = deps.repositories.turnRepository.getTurnRecordById(forkTarget.recordId);
        if (
          !turn
          || turn.accountId !== accountId
          || turn.channel !== "telegram"
          || turn.revokedAt
          || String(turn.externalRefs.chatId ?? "") !== String(chatId)
        ) {
          await ctx.answerCallbackQuery({ text: "这个分叉节点已经失效" });
          return;
        }
        avatar = stringOrNull(turn.externalRefs.characterAvatar) ?? active?.activeCharacterAvatar ?? null;
        characterName = stringOrNull(turn.externalRefs.characterName) ?? active?.activeCharacterName ?? null;
        sourceChatFile = stringOrNull(turn.externalRefs.chatFile) ?? active?.activeChatFile ?? null;
        upToMessageId = stringOrNull(turn.externalRefs.latestMessageId);
        sourceTurnId = stringOrNull(turn.externalRefs.latestTurnId);
        fallbackCatOptions = decodeStoredCatOptions(turn.externalRefs.catOptions);
      } else {
        avatar = active?.activeCharacterAvatar ?? null;
        characterName = active?.activeCharacterName ?? null;
        sourceChatFile = active?.activeChatFile ?? null;
        if (forkTarget.kind === "msg") {
          upToMessageId = forkTarget.messageHash;
        }
      }

      if (!avatar || !characterName || !sourceChatFile) {
        await ctx.answerCallbackQuery({ text: "当前没有绑定会话，请先使用 /sync 或 /chars" });
        return;
      }

      try {
        await ctx.answerCallbackQuery({ text: "正在创建平行分支…" });
        await createAndBindSessionFork({
          ctx,
          deps,
          botCtx,
          accountId,
          telegramChatId: String(chatId),
          avatar,
          characterName,
          sourceChatFile,
          upToMessageId,
          sourceTurnId,
          fallbackCatOptions,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await replyText(ctx, botCtx, `创建平行分支失败：${message}`, { priority: "critical" });
      }
      return;
    }

    if (data.startsWith("opt:e:")) {
      const copyTarget = decodeCatOptionCopyCallback(data);
      const chatId = ctx.chat?.id;
      if (!copyTarget || !chatId) {
        await ctx.answerCallbackQuery({ text: "这个选项已经失效" });
        return;
      }

      const active = deps.sessionService.getActiveSession(accountId);
      let resolvedOptions: string[] | null = null;
      if (copyTarget.kind === "turn") {
        const turn = deps.repositories.turnRepository.getTurnRecordById(copyTarget.recordId);
        if (
          !turn
          || turn.accountId !== accountId
          || turn.channel !== "telegram"
          || turn.revokedAt
          || String(turn.externalRefs.chatId ?? "") !== String(chatId)
        ) {
          await ctx.answerCallbackQuery({ text: "这个选项已经失效" });
          return;
        }
        resolvedOptions = decodeStoredCatOptions(turn.externalRefs.catOptions);
        if (!resolvedOptions && active?.activeCharacterAvatar && active.activeChatFile && typeof deps.stClient?.getLatestDialogueRecord === "function") {
          const liveLatest = await deps.stClient.getLatestDialogueRecord(
            active.activeCharacterAvatar,
            active.activeChatFile,
          );
          if (liveLatest && !liveLatest.isUser) {
            resolvedOptions = extractCatOptions(liveLatest.text).options;
          }
        }
      } else {
        if (!active?.activeCharacterAvatar || !active.activeChatFile) {
          await ctx.answerCallbackQuery({ text: "当前没有绑定会话，请先使用 /sync 或 /chars" });
          return;
        }
        const liveLatest = await deps.stClient.getLatestDialogueRecord(
          active.activeCharacterAvatar,
          active.activeChatFile,
        );
        if (!liveLatest || liveLatest.isUser) {
          await ctx.answerCallbackQuery({ text: "当前最后一轮不是可选择的角色回复，请发送 /last 查看" });
          return;
        }
        if (copyTarget.kind === "msg" && !liveLatest.messageId.toLowerCase().startsWith(copyTarget.messageHash)) {
          await ctx.answerCallbackQuery({ text: "这个选项已不是最新一轮，请发送 /sync 获取最新选项" });
          return;
        }
        resolvedOptions = extractCatOptions(liveLatest.text).options;
      }

      if (!resolvedOptions || resolvedOptions.length === 0) {
        await ctx.answerCallbackQuery({ text: "未找到可复制的行动选项，请发送 /sync 刷新" });
        return;
      }

      const copyDraft = renderCatOptionsCopyMessage(resolvedOptions);
      await ctx.answerCallbackQuery({ text: "已生成可一键复制的选项文本" });
      await botCtx.sender.reply(ctx, copyDraft.text, {
        entities: copyDraft.entities,
        priority: "normal",
      });
      return;
    }

    if (data.startsWith("opt:")) {
      const decoded = decodeCatOptionCallback(data);
      const chatId = ctx.chat?.id;
      const callbackMessageId = ctx.callbackQuery.message?.message_id;
      if (!decoded || !chatId) {
        await ctx.answerCallbackQuery({ text: "这个选项已经失效" });
        return;
      }

      const active = deps.sessionService.getActiveSession(accountId);
      if (!active?.activeCharacterAvatar || !active.activeCharacterName || !active.activeChatFile) {
        await ctx.answerCallbackQuery({ text: "当前没有绑定会话，请先使用 /sync 或 /chars" });
        return;
      }
      const activeSessionKey = buildSessionKey(active.activeCharacterAvatar, active.activeChatFile);
      const operationKey = swipeOperationKey(accountId, active.activeCharacterAvatar, active.activeChatFile);
      if (activeSwipeOperations.has(operationKey) || deps.generationRegistry.hasActive(accountId, activeSessionKey)) {
        await ctx.answerCallbackQuery({ text: "当前回复正在处理，请稍后再点" });
        return;
      }
      activeSwipeOperations.add(operationKey);

      try {
        let resolvedOptions: string[] | null = null;
        let selectedText: string | null = null;
        let matchedTurn: ReturnType<typeof deps.repositories.turnRepository.getTurnRecordById> = null;
        if (decoded.target.kind === "turn") {
          const turn = deps.repositories.turnRepository.getTurnRecordById(decoded.target.recordId);
          const latestTurn = getLatestTelegramTurn(
            deps,
            accountId,
            String(chatId),
            active.activeCharacterAvatar,
            active.activeChatFile,
          );
          const expectedControlMsgId = Number(turn?.externalRefs.swipeControlMessageId ?? 0);
          if (
            !turn
            || turn.accountId !== accountId
            || turn.channel !== "telegram"
            || turn.status !== "completed"
            || turn.revokedAt
            || turn.sessionKey !== activeSessionKey
            || String(turn.externalRefs.chatId ?? "") !== String(chatId)
            || latestTurn?.id !== turn.id
            || (expectedControlMsgId > 0 && callbackMessageId && expectedControlMsgId !== callbackMessageId)
          ) {
            const priorSelected = typeof turn?.externalRefs.selectedCatOptionIndex === "number"
              ? turn.externalRefs.selectedCatOptionIndex
              : null;
            await ctx.answerCallbackQuery({
              text: priorSelected !== null
                ? `该轮已选择回应 ${formatOptionBadge(priorSelected)}，请使用最新回复下方的选项`
                : "这个选项已失效，请使用最新回复下方的选项",
            });
            return;
          }
          matchedTurn = turn;

          let liveLatest: Awaited<ReturnType<typeof deps.stClient.getLatestDialogueRecord>> = null;
          if (typeof deps.stClient?.getLatestDialogueRecord === "function") {
            liveLatest = await deps.stClient.getLatestDialogueRecord(
              active.activeCharacterAvatar,
              active.activeChatFile,
            );
            const expectedLatestMsgId = stringOrNull(turn.externalRefs.latestMessageId);
            if (expectedLatestMsgId && liveLatest && liveLatest.messageId !== expectedLatestMsgId) {
              await ctx.answerCallbackQuery({ text: "酒馆对话已在其他设备继续，请先发 /sync 同步最新一轮" });
              return;
            }
          }

          resolvedOptions = decodeStoredCatOptions(turn.externalRefs.catOptions)
            ?? (liveLatest && !liveLatest.isUser ? extractCatOptions(liveLatest.text).options : null);
          selectedText = resolvedOptions?.[decoded.optionIndex] ?? null;
        } else {
          const liveLatest = await deps.stClient.getLatestDialogueRecord(
            active.activeCharacterAvatar,
            active.activeChatFile,
          );
          if (!liveLatest || liveLatest.isUser) {
            await ctx.answerCallbackQuery({ text: "当前最后一轮不是可选择的角色回复，请发送 /last 查看" });
            return;
          }
          if (
            decoded.target.kind === "msg"
            && !liveLatest.messageId.toLowerCase().startsWith(decoded.target.messageHash)
          ) {
            await ctx.answerCallbackQuery({ text: "这个选项已不是最新一轮，请发送 /sync 获取最新选项" });
            return;
          }
          resolvedOptions = extractCatOptions(liveLatest.text).options;
          selectedText = resolvedOptions?.[decoded.optionIndex] ?? null;
        }

        if (!selectedText || !resolvedOptions) {
          await ctx.answerCallbackQuery({ text: "未找到对应的行动选项，请发送 /sync 刷新" });
          return;
        }

        if (matchedTurn && typeof deps.repositories.turnRepository.updateTurnExternalRefs === "function") {
          deps.repositories.turnRepository.updateTurnExternalRefs(matchedTurn.id, {
            ...matchedTurn.externalRefs,
            selectedCatOptionIndex: decoded.optionIndex,
          });
        }

        const badge = formatOptionBadge(decoded.optionIndex);
        await ctx.answerCallbackQuery({ text: `已选择回应 ${badge}` });
        try {
          const markedCatKeyboard = renderCatOptionsKeyboard(resolvedOptions, decoded.target, {
            selectedIndex: decoded.optionIndex,
          });
          const existingRows = (
            (ctx.callbackQuery.message as {
              reply_markup?: { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> };
            } | undefined)?.reply_markup?.inline_keyboard ?? []
          ).filter((row) => !row.some((btn) => String(btn?.callback_data ?? "").startsWith("opt:")));
          const nextInlineKeyboard = [
            ...(markedCatKeyboard?.inline_keyboard ?? []),
            ...existingRows,
          ];
          await ctx.editMessageReplyMarkup({
            reply_markup: { inline_keyboard: nextInlineKeyboard as never },
          });
        } catch {
          // Safe to ignore if Telegram cannot edit an older message's markup.
        }

        const headerLabel = `🎯 已选择回应 ${badge}`;
        const confirmText = `${headerLabel}\n${selectedText}`;
        const selectionMessage = await botCtx.sender.reply(ctx, confirmText, {
          entities: [
            { type: "bold", offset: 0, length: headerLabel.length },
            { type: "blockquote", offset: headerLabel.length + 1, length: selectedText.length },
          ],
          priority: "normal",
        });

        await sendConversationText(
          ctx,
          deps,
          botCtx,
          userId,
          selectedText,
          `catopt:${ctx.callbackQuery.id}`,
          selectionMessage.message_id,
        );
      } finally {
        activeSwipeOperations.delete(operationKey);
      }
      return;
    }

    if (data.startsWith("branch:")) {
      const choice = data.slice("branch:".length).trim().toUpperCase();
      if (!/^(?:[A-Z]|\d{1,2})$/.test(choice)) {
        await ctx.answerCallbackQuery({ text: "这个选项已经失效" });
        return;
      }

      const active = deps.sessionService.getActiveSession(accountId);
      const operationKey = active?.activeCharacterAvatar && active.activeChatFile
        ? swipeOperationKey(accountId, active.activeCharacterAvatar, active.activeChatFile)
        : null;
      if (operationKey && activeSwipeOperations.has(operationKey)) {
        await ctx.answerCallbackQuery({ text: "当前回复正在处理，请稍后再点" });
        return;
      }
      if (operationKey) activeSwipeOperations.add(operationKey);

      try {
        await ctx.answerCallbackQuery({ text: `已选择 ${choice}` });
        try {
          await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
        } catch {
          // The choice can still be processed if Telegram could not remove stale buttons.
        }
        const selectionMessage = await replyText(ctx, botCtx, `你选择了：${choice}`);
        await sendConversationText(
          ctx,
          deps,
          botCtx,
          userId,
          choice,
          `branch:${ctx.callbackQuery.id}`,
          selectionMessage.message_id,
        );
      } finally {
        if (operationKey) activeSwipeOperations.delete(operationKey);
      }
      return;
    }

    if (data.startsWith("characters:")) {
      const parts = data.split(":");
      const hasSearch = parts.length >= 3;
      const search = hasSearch ? decodeCallbackToken(parts[1] ?? "") ?? "" : "";
      const page = Number(hasSearch ? parts[2] : parts[1]);
      await ctx.answerCallbackQuery();
      await replyCharacters(ctx, deps, botCtx, Number.isFinite(page) ? page : 0, search);
      return;
    }

    if (data.startsWith("char:")) {
      const parts = data.split(":");
      const hasSearch = parts.length >= 4;
      const search = hasSearch ? decodeCallbackToken(parts[1] ?? "") ?? "" : "";
      const page = Number(hasSearch ? parts[2] : parts[1]);
      const index = Number(hasSearch ? parts[3] : parts[2]);
      const allCharacters = await getCharacters(deps);
      const normalizedSearch = search.trim().toLocaleLowerCase();
      const characters = normalizedSearch
        ? allCharacters.filter((character) => `${character.name} ${character.avatar}`.toLocaleLowerCase().includes(normalizedSearch))
        : allCharacters;
      const character = characters[(Number.isFinite(page) ? page : 0) * botCtx.config.pageSize + index];
      await ctx.answerCallbackQuery();

      if (!character) {
        await replyText(ctx, botCtx, "角色选择已失效，请重新执行 /characters。");
        return;
      }

      deps.sessionService.setActiveCharacter(accountId, character.avatar, character.name);
      await replyCharacterMode(ctx, botCtx, character.name);
      return;
    }

    if (data === "char-mode:history") {
      await ctx.answerCallbackQuery();
      await replyHistory(ctx, deps, accountId, botCtx, 0);
      return;
    }

    if (data === "char-mode:new") {
      await ctx.answerCallbackQuery();
      await replyGreetingSelection(ctx, deps, botCtx, accountId, 0);
      return;
    }

    if (data.startsWith("greet:")) {
      const [, action, indexToken] = data.split(":");
      const currentIndex = Number(indexToken ?? 0);
      if (!Number.isInteger(currentIndex) || currentIndex < 0) {
        await ctx.answerCallbackQuery({ text: "开场白选择已失效" });
        return;
      }
      const greetingChatId = ctx.chat?.id;
      const greetingMenu = greetingChatId ? getGreetingMenu(`${accountId}:${greetingChatId}`) : undefined;
      const activeGreetingState = deps.sessionService.getActiveSession(accountId);
      if (!greetingChatId) {
        await ctx.answerCallbackQuery({ text: "开场白选择已失效" });
        return;
      }
      if (
        !greetingMenu
        || !activeGreetingState?.activeCharacterAvatar
        || greetingMenu.avatar !== activeGreetingState.activeCharacterAvatar
        || greetingMenu.index !== currentIndex
        || Number(ctx.callbackQuery.message?.message_id ?? 0) !== Number(greetingMenu.messageIds.at(-1) ?? 0)
      ) {
        await ctx.answerCallbackQuery({ text: "开场白选择已失效，请重新使用 /new" });
        return;
      }
      if (action === "p" || action === "n") {
        const targetIndex = action === "p" ? currentIndex - 1 : currentIndex + 1;
        if (targetIndex < 0 || targetIndex >= greetingMenu.greetings.length) {
          await ctx.answerCallbackQuery({ text: "已经没有更多开场白了" });
          return;
        }
        await ctx.answerCallbackQuery();
        await replyGreetingSelection(ctx, deps, botCtx, accountId, targetIndex);
        return;
      }
      if (action === "i") {
        await ctx.answerCallbackQuery({ text: `第 ${currentIndex + 1} / ${greetingMenu.greetings.length} 条开场白` });
        return;
      }
      if (action === "u") {
        await ctx.answerCallbackQuery({ text: "正在创建新会话" });
        greetingMenus.delete(`${accountId}:${greetingChatId}`);
        await deleteMessagesBestEffort(ctx, botCtx, greetingChatId, greetingMenu.messageIds);
        await createNewChat(ctx, deps, botCtx, accountId, currentIndex);
        return;
      }
      await replyText(ctx, botCtx, "开场白选择已失效，请重新使用 /new。", { priority: "critical" });
      return;
    }

    if (data.startsWith("history:")) {
      await ctx.answerCallbackQuery();
      await replyHistory(ctx, deps, accountId, botCtx, Number(data.split(":")[1] ?? 0));
      return;
    }

    if (data.startsWith("open:")) {
      const [, pageToken, indexToken] = data.split(":");
      const result = await getCurrentCharacterChats(accountId, deps);
      await ctx.answerCallbackQuery();

      if (!result) {
        await replyText(ctx, botCtx, "当前角色状态不存在，请重新使用 /characters。");
        return;
      }

      const chat = result.chats[Number(pageToken) * botCtx.config.pageSize + Number(indexToken)];
      if (!chat) {
        await replyText(ctx, botCtx, "会话选择已失效，请重新使用 /history。");
        return;
      }

      const cleanChatId = chat.fileId.replace(/\.jsonl$/i, "");
      deps.sessionService.setActiveSession(accountId, result.avatar, result.characterName, cleanChatId);
      const latestRecord = await deps.stClient.getLatestDialogueRecord(result.avatar, cleanChatId);
      await replyRenderedResponse(ctx, botCtx, renderLatestDialogueRich(result.characterName, cleanChatId, latestRecord));
      return;
    }

    if (data === "sync:now") {
      await ctx.answerCallbackQuery({ text: "正在同步酒馆当前会话…" });
      try {
        await executeSyncToLatestStSession(ctx, deps, botCtx, accountId);
      } catch (error) {
        await replyText(ctx, botCtx, `同步失败：${errorText(error)}`, { priority: "critical" });
      }
      return;
    }

    if (data.startsWith("recent:")) {
      const index = Number(data.split(":")[1] ?? 0);
      const menuKey = ctx.chat?.id ? `${accountId}:${ctx.chat.id}` : "";
      const cachedItems = menuKey ? getRecentMenu(menuKey)?.items : undefined;
      const fallbackItems = deps.sessionService.listRecentSessions(accountId, botCtx.config.pageSize);
      const recent = cachedItems ? cachedItems[index] : fallbackItems[index];
      await ctx.answerCallbackQuery();

      if (!recent) {
        await replyText(ctx, botCtx, "最近会话记录已失效，请重新执行 /recent。");
        return;
      }

      const cleanChatFile = recent.chatFile.replace(/\.jsonl$/i, "");
      deps.sessionService.setActiveSession(accountId, recent.characterAvatar, recent.characterName, cleanChatFile);
      const latestRecord = await deps.stClient.getLatestDialogueRecord(recent.characterAvatar, cleanChatFile);
      await replyRenderedResponse(ctx, botCtx, renderLatestDialogueRich(recent.characterName, cleanChatFile, latestRecord));
      return;
    }

    if (
      data.startsWith("gapi:")
      || data.startsWith("gpreset:")
      || data.startsWith("gpmode:")
      || data.startsWith("gprompt:")
      || data.startsWith("gsettings:")
    ) {
      if (!await requireGlobalSettingsAdmin(ctx, deps, botCtx, accountId)) {
        await ctx.answerCallbackQuery({ text: "需要 SillyTavern 管理员权限" });
        return;
      }
      let globalCallbackAnswered = false;
      const answerGlobalCallback = async (options?: Parameters<typeof ctx.answerCallbackQuery>[0]) => {
        if (globalCallbackAnswered) return;
        globalCallbackAnswered = true;
        await ctx.answerCallbackQuery(options);
      };
      try {
        const mutating = /^(?:gapi:s:|gpreset:s:|gpmode:s:|gprompt:a:|gprompt:ba:|gsettings:undo$)/.test(data);
        await answerGlobalCallback({ text: mutating ? "正在处理酒馆全局设置" : "正在读取酒馆全局设置" });
        if (data.startsWith("gapi:p:")) {
          const page = Number(data.split(":")[2] ?? 0);
          const snapshot = await getGlobalSettings(accountId, deps);
          await editGlobalSettingsMessage(ctx, botCtx, renderGlobalProfilePage(snapshot, page, botCtx.config.pageSize));
          return;
        }
        if (data.startsWith("gapi:s:")) {
          const [, , pageToken, indexToken] = data.split(":");
          const page = Number(pageToken ?? 0);
          const snapshot = await getGlobalSettings(accountId, deps);
          const name = snapshot.profiles[page * botCtx.config.pageSize + Number(indexToken)];
          if (!name) {
            await answerGlobalCallback({ text: "连接配置列表已经变化" });
            return;
          }
          if (name === snapshot.currentProfile) {
            await answerGlobalCallback({ text: "已经是当前全局连接配置" });
            return;
          }
          await answerGlobalCallback({ text: "正在切换全局连接配置" });
          const updated = await deps.webRelayService.executeControl({
            accountId,
            operation: "settings_select_profile",
            payload: { name },
          });
          deps.modelService.clearModelSelection(accountId);
          const rendered = renderGlobalProfilePage(updated, page, botCtx.config.pageSize);
          rendered.text = `✅ 已全局切换连接配置：${name}\n\n${rendered.text}`;
          await editGlobalSettingsMessage(ctx, botCtx, rendered);
          return;
        }
        if (data.startsWith("gpreset:p:")) {
          const page = Number(data.split(":")[2] ?? 0);
          const snapshot = await getGlobalSettings(accountId, deps);
          await editGlobalSettingsMessage(ctx, botCtx, renderGlobalPresetPage(snapshot, page, botCtx.config.pageSize));
          return;
        }
        if (data.startsWith("gpreset:s:")) {
          const [, , pageToken, indexToken] = data.split(":");
          const page = Number(pageToken ?? 0);
          const snapshot = await getGlobalSettings(accountId, deps);
          const name = snapshot.presets[page * botCtx.config.pageSize + Number(indexToken)];
          if (!name) {
            await answerGlobalCallback({ text: "预设列表已经变化" });
            return;
          }
          if (name === snapshot.currentPreset) {
            await answerGlobalCallback({ text: "已经是当前全局聊天预设" });
            return;
          }
          await answerGlobalCallback({ text: "正在切换全局聊天预设" });
          const updated = await deps.webRelayService.executeControl({
            accountId,
            operation: "settings_select_preset",
            payload: { name },
          });
          const rendered = renderGlobalPresetPage(updated, page, botCtx.config.pageSize);
          rendered.text = `✅ 已全局切换聊天预设：${name}\n\n${rendered.text}`;
          await editGlobalSettingsMessage(ctx, botCtx, rendered);
          return;
        }
        if (data.startsWith("gpmode:s:")) {
          const index = Number(data.split(":")[2]);
          const snapshot = await getGlobalSettings(accountId, deps);
          const profile = snapshot.presetProfiles[index];
          if (!profile) {
            await answerGlobalCallback({ text: "预设内模型方案已经变化" });
            return;
          }
          if (profile.active) {
            await answerGlobalCallback({ text: "已经是当前预设内模型方案" });
            return;
          }
          await answerGlobalCallback({ text: "正在切换预设内模型方案" });
          const updated = await deps.webRelayService.executeControl({
            accountId,
            operation: "settings_select_preset_profile",
            payload: { name: profile.id },
          });
          const rendered = renderPromptSections(updated, 0, botCtx.config.pageSize);
          rendered.text = `✅ 已全局切换预设内模型方案：${profile.label}\n\n${rendered.text}`;
          await editGlobalSettingsMessage(ctx, botCtx, rendered);
          return;
        }
        if (data.startsWith("gprompt:sections:")) {
          const page = Number(data.split(":")[2] ?? 0);
          const snapshot = await getGlobalSettings(accountId, deps);
          await editGlobalSettingsMessage(ctx, botCtx, renderPromptSections(snapshot, page, botCtx.config.pageSize));
          return;
        }
        if (data.startsWith("gprompt:section:")) {
          const [, , sectionToken, pageToken] = data.split(":");
          const snapshot = await getGlobalSettings(accountId, deps);
          const rendered = renderPromptGroups(
            snapshot,
            Number(sectionToken),
            Number(pageToken),
            botCtx.config.pageSize,
          );
          await answerGlobalCallback(rendered ? undefined : { text: "预设分类已经变化" });
          if (rendered) await editGlobalSettingsMessage(ctx, botCtx, rendered);
          return;
        }
        if (data.startsWith("gprompt:group:")) {
          const [, , sectionToken, groupToken, pageToken] = data.split(":");
          const snapshot = await getGlobalSettings(accountId, deps);
          const rendered = renderPromptOptions(
            snapshot,
            Number(sectionToken),
            Number(groupToken),
            Number(pageToken),
            botCtx.config.pageSize,
          );
          await answerGlobalCallback(rendered ? undefined : { text: "预设分组已经变化" });
          if (rendered) await editGlobalSettingsMessage(ctx, botCtx, rendered);
          return;
        }
        if (data.startsWith("gprompt:q:")) {
          const [, , sectionToken, groupToken, pageToken, optionToken] = data.split(":");
          const snapshot = await getGlobalSettings(accountId, deps);
          const rendered = renderPromptChangePreview(
            snapshot,
            Number(sectionToken),
            Number(groupToken),
            Number(pageToken),
            Number(optionToken),
          );
          await answerGlobalCallback(rendered ? undefined : { text: "预设选项已经变化" });
          if (rendered) await editGlobalSettingsMessage(ctx, botCtx, rendered);
          return;
        }
        if (data.startsWith("gprompt:a:")) {
          const [, , sectionToken, groupToken, pageToken, optionToken, enabledToken] = data.split(":");
          const sectionIndex = Number(sectionToken);
          const groupIndex = Number(groupToken);
          const page = Number(pageToken);
          const optionIndex = Number(optionToken);
          const enabled = enabledToken === "1";
          const snapshot = await getGlobalSettings(accountId, deps);
          const entry = groupGlobalPrompts(snapshot.prompts, snapshot.promptLayout)[sectionIndex]?.groups[groupIndex]?.entries[optionIndex];
          if (!entry) {
            await answerGlobalCallback({ text: "预设选项已经变化" });
            return;
          }
          await answerGlobalCallback({ text: enabled ? "正在全局启用" : "正在全局禁用" });
          const updated = entry.enabled === enabled
            ? snapshot
            : await deps.webRelayService.executeControl({
              accountId,
              operation: "settings_set_prompt_entries",
              payload: { identifiers: [entry.identifier], enabled },
            });
          const rendered = renderPromptOptions(updated, sectionIndex, groupIndex, page, botCtx.config.pageSize);
          if (!rendered) throw new AppError("GLOBAL_PROMPT_STALE", "修改后预设结构发生变化，请重新执行 /preset", 409);
          rendered.text = `✅ 已${enabled ? "启用" : "禁用"}：${entry.name}\n\n${rendered.text}`;
          await editGlobalSettingsMessage(ctx, botCtx, rendered);
          return;
        }
        if (data.startsWith("gprompt:bq:")) {
          const [, , sectionToken, groupToken, pageToken, enabledToken] = data.split(":");
          const snapshot = await getGlobalSettings(accountId, deps);
          const rendered = renderPromptBulkPreview(
            snapshot,
            Number(sectionToken),
            Number(groupToken),
            Number(pageToken),
            enabledToken === "1",
          );
          await answerGlobalCallback(rendered ? undefined : { text: "预设分组已经变化" });
          if (rendered) await editGlobalSettingsMessage(ctx, botCtx, rendered);
          return;
        }
        if (data.startsWith("gprompt:ba:")) {
          const [, , sectionToken, groupToken, pageToken, enabledToken] = data.split(":");
          const sectionIndex = Number(sectionToken);
          const groupIndex = Number(groupToken);
          const page = Number(pageToken);
          const enabled = enabledToken === "1";
          const snapshot = await getGlobalSettings(accountId, deps);
          const group = groupGlobalPrompts(snapshot.prompts, snapshot.promptLayout)[sectionIndex]?.groups[groupIndex];
          if (!group) {
            await answerGlobalCallback({ text: "预设分组已经变化" });
            return;
          }
          const identifiers = group.entries.filter((entry) => entry.enabled !== enabled).map((entry) => entry.identifier);
          await answerGlobalCallback({ text: enabled ? "正在全部启用" : "正在全部禁用" });
          const updated = identifiers.length === 0
            ? snapshot
            : await deps.webRelayService.executeControl({
              accountId,
              operation: "settings_set_prompt_entries",
              payload: { identifiers, enabled },
            });
          const rendered = renderPromptOptions(updated, sectionIndex, groupIndex, page, botCtx.config.pageSize);
          if (!rendered) throw new AppError("GLOBAL_PROMPT_STALE", "修改后预设结构发生变化，请重新执行 /preset", 409);
          rendered.text = `✅ 已${enabled ? "全部启用" : "全部禁用"}：${group.name}\n\n${rendered.text}`;
          await editGlobalSettingsMessage(ctx, botCtx, rendered);
          return;
        }
        if (data === "gsettings:undo") {
          await answerGlobalCallback({ text: "正在撤销上次全局修改" });
          const updated = await deps.webRelayService.executeControl({ accountId, operation: "settings_undo" });
          deps.modelService.clearModelSelection(accountId);
          const rendered = renderGlobalPresetPage(updated, 0, botCtx.config.pageSize);
          rendered.text = `✅ 已撤销上次全局设置修改。\n\n${rendered.text}`;
          await editGlobalSettingsMessage(ctx, botCtx, rendered);
          return;
        }
      } catch (error) {
        await reportGlobalSettingsError(ctx, botCtx, error);
        return;
      }
    }

    const isGlobalModelCallback = data.startsWith("providers:")
      || data.startsWith("provider:")
      || data.startsWith("pmodels:")
      || data.startsWith("pmodel:")
      || data.startsWith("models:")
      || data.startsWith("model:");
    if (isGlobalModelCallback && !await requireGlobalSettingsAdmin(ctx, deps, botCtx, accountId)) {
      await ctx.answerCallbackQuery({ text: "需要 SillyTavern 管理员权限" });
      return;
    }

    if (data.startsWith("providers:")) {
      await ctx.answerCallbackQuery();
      try {
        await replyModels(ctx, deps, accountId, botCtx, Number(data.split(":")[1] ?? 0));
      } catch (error) {
        await reportGlobalSettingsError(ctx, botCtx, error);
      }
      return;
    }

    if (data.startsWith("provider:")) {
      const providerIdx = Number(data.split(":")[1] ?? 0);
      await ctx.answerCallbackQuery();
      try {
        await replyProviderModels(ctx, deps, accountId, botCtx, providerIdx, 0);
      } catch (error) {
        await reportGlobalSettingsError(ctx, botCtx, error);
      }
      return;
    }

    if (data.startsWith("pmodels:")) {
      const [, providerToken, pageToken] = data.split(":");
      await ctx.answerCallbackQuery();
      try {
        await replyProviderModels(ctx, deps, accountId, botCtx, Number(providerToken ?? 0), Number(pageToken ?? 0));
      } catch (error) {
        await reportGlobalSettingsError(ctx, botCtx, error);
      }
      return;
    }

    if (data.startsWith("pmodel:")) {
      try {
        const [, providerToken, pageToken, indexToken] = data.split(":");
        const providerIdx = Number(providerToken ?? 0);
        const { models, currentModel } = await getModels(accountId, deps);
        const groups = groupModelsByProvider(models);
        const group = groups[providerIdx];
        if (!group) {
          await ctx.answerCallbackQuery({ text: "供应商选择已失效" });
          return;
        }

        const model = group.models[Number(pageToken) * botCtx.config.pageSize + Number(indexToken)];
        if (!model) {
          await ctx.answerCallbackQuery({ text: "模型选择已失效" });
          return;
        }

        if (model.id.toLocaleLowerCase() === currentModel.toLocaleLowerCase()) {
          await ctx.answerCallbackQuery({ text: "已经是当前酒馆全局模型" });
          return;
        }

        await ctx.answerCallbackQuery({ text: "正在切换酒馆全局模型" });
        await deps.webRelayService.executeControl({
          accountId,
          operation: "settings_select_model",
          payload: { name: model.id },
        });
        deps.modelService.clearModelSelection(accountId);
        await replyText(ctx, botCtx, `✅ 已全局切换模型：${model.id}\n该模型对所有角色和聊天生效。`);
        await replyProviderModels(ctx, deps, accountId, botCtx, providerIdx, Number(pageToken));
      } catch (error) {
        await reportGlobalSettingsError(ctx, botCtx, error);
      }
      return;
    }

    if (data.startsWith("models:")) {
      await ctx.answerCallbackQuery();
      try {
        await replyModels(ctx, deps, accountId, botCtx, Number(data.split(":")[1] ?? 0));
      } catch (error) {
        await reportGlobalSettingsError(ctx, botCtx, error);
      }
      return;
    }

    if (data === "model:reset") {
      deps.modelService.clearModelSelection(accountId);
      await ctx.answerCallbackQuery({ text: "已清除旧版 Telegram 模型覆盖" });
      try {
        await replyModels(ctx, deps, accountId, botCtx, 0);
      } catch (error) {
        await reportGlobalSettingsError(ctx, botCtx, error);
      }
      return;
    }

    if (data.startsWith("model:")) {
      try {
        const [, pageToken, indexToken] = data.split(":");
        const { models, currentModel } = await getModels(accountId, deps);
        const model = models[Number(pageToken) * botCtx.config.pageSize + Number(indexToken)];
        if (!model) {
          await ctx.answerCallbackQuery({ text: "模型选择已失效" });
          return;
        }

        if (model.id.toLocaleLowerCase() === currentModel.toLocaleLowerCase()) {
          await ctx.answerCallbackQuery({ text: "已经是当前酒馆全局模型" });
          return;
        }

        await ctx.answerCallbackQuery({ text: "正在切换酒馆全局模型" });
        await deps.webRelayService.executeControl({
          accountId,
          operation: "settings_select_model",
          payload: { name: model.id },
        });
        deps.modelService.clearModelSelection(accountId);
        await replyText(ctx, botCtx, `✅ 已全局切换模型：${model.id}\n该模型对所有角色和聊天生效。`);
        await replyModels(ctx, deps, accountId, botCtx, Number(pageToken));
      } catch (error) {
        await reportGlobalSettingsError(ctx, botCtx, error);
      }
      return;
    }

    if (data.startsWith("cproviders:")) {
      await ctx.answerCallbackQuery();
      await replyCompressionModels(ctx, deps, accountId, botCtx, Number(data.split(":")[1] ?? 0));
      return;
    }

    if (data.startsWith("cprovider:")) {
      const providerIdx = Number(data.split(":")[1] ?? 0);
      await ctx.answerCallbackQuery();
      await replyCompressionProviderModels(ctx, deps, accountId, botCtx, providerIdx, 0);
      return;
    }

    if (data.startsWith("cpmodels:")) {
      const [, providerToken, pageToken] = data.split(":");
      await ctx.answerCallbackQuery();
      await replyCompressionProviderModels(ctx, deps, accountId, botCtx, Number(providerToken ?? 0), Number(pageToken ?? 0));
      return;
    }

    if (data.startsWith("cpmodel:")) {
      const [, providerToken, pageToken, indexToken] = data.split(":");
      const providerIdx = Number(providerToken ?? 0);
      const { models } = await getCompressionModels(accountId, deps);
      const groups = groupModelsByProvider(models);
      const group = groups[providerIdx];
      await ctx.answerCallbackQuery();

      if (!group) {
        await replyText(ctx, botCtx, "供应商选择已失效，请重新执行 /cmodel。");
        return;
      }

      const model = group.models[Number(pageToken) * botCtx.config.pageSize + Number(indexToken)];
      if (!model) {
        await replyText(ctx, botCtx, "模型选择已失效，请重新执行 /cmodel。");
        return;
      }

      deps.modelService.selectCompressionModel(accountId, model.id);
      await replyText(ctx, botCtx, `已切换压缩模型：${model.id}`);
      await replyCompressionProviderModels(ctx, deps, accountId, botCtx, providerIdx, Number(pageToken));
      return;
    }

    if (data === "cmodel:reset") {
      deps.modelService.clearCompressionModelSelection(accountId);
      await ctx.answerCallbackQuery({ text: "已恢复压缩模型为聊天模型" });
      await replyCompressionModels(ctx, deps, accountId, botCtx, 0);
      return;
    }

    await ctx.answerCallbackQuery();
  });

  bot.on("edited_message:text", async (ctx) => {
    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) return;
    const accountId = getAccountId(userId, deps, botCtx);
    const state = getActiveSessionMessage(ctx.chat?.id, accountId, deps);
    if (!state?.chatId) {
      await replyText(ctx, botCtx, "未同步这次编辑：当前没有绑定角色和会话。");
      return;
    }

    const latestTurn = getLatestTelegramTurn(
      deps,
      accountId,
      state.chatId,
      state.activeCharacterAvatar!,
      state.activeChatFile!,
    );
    const editedMessageId = ctx.editedMessage.message_id;
    if (!latestTurn || Number(latestTurn.externalRefs.userMessageId ?? 0) !== editedMessageId) {
      await replyText(ctx, botCtx, "未同步这次编辑：只支持编辑当前会话最新一轮的用户消息。");
      return;
    }
    if (latestTurn.status !== "completed") {
      await replyText(ctx, botCtx, "当前回复仍在生成，请生成完成后再编辑最新消息。");
      return;
    }
    if (deps.generationRegistry.hasActive(accountId, buildSessionKey(state.activeCharacterAvatar!, state.activeChatFile!))) {
      await replyText(ctx, botCtx, "当前有生成任务正在进行，请先 /stop 或等待完成后再编辑最新消息。");
      return;
    }

    const operationKey = swipeOperationKey(accountId, state.activeCharacterAvatar!, state.activeChatFile!);
    if (activeSwipeOperations.has(operationKey)) {
      await replyText(ctx, botCtx, "当前回复正在处理，请完成后再编辑最新消息。");
      return;
    }
    activeSwipeOperations.add(operationKey);

    try {
      const result = await deps.chatEditService.editLatestUserMessage({
        accountId,
        avatar: state.activeCharacterAvatar!,
        characterName: state.activeCharacterName!,
        chatFile: state.activeChatFile!,
        text: ctx.editedMessage.text,
        // The ST chat tail must still be this Telegram turn; otherwise nothing is edited or marked edited.
        expect: { latestMessageId: stringOrNull(latestTurn.externalRefs.latestMessageId) },
      });
      deps.repositories.turnRepository.updateTurnExternalRefs(latestTurn.id, {
        ...latestTurn.externalRefs,
        editedUserMessageAt: new Date((ctx.editedMessage.edit_date ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(),
        swipeIndex: result.swipeIndex,
        swipeCount: result.swipeCount || Number(latestTurn.externalRefs.swipeCount ?? 1),
      });
      await replyText(
        ctx,
        botCtx,
        "✏️ 已同步修改到酒馆。当前回复暂时保留；请点击“重新生成”或“生成备选”。",
      );
    } catch (error) {
      await replyText(
        ctx,
        botCtx,
        error instanceof TurnTailMismatchError
          ? `⚠️ 未同步这次编辑：${error.message}`
          : `同步编辑失败：${error instanceof Error ? error.message : String(error)}`,
        { priority: "critical" },
      );
    } finally {
      activeSwipeOperations.delete(operationKey);
    }
  });

  bot.on("message:text", async (ctx) => {
    if (ctx.message.text.startsWith("/")) {
      return;
    }

    const userId = await requireAuthorized(ctx, deps, botCtx);
    if (!userId) {
      return;
    }

    const accountId = getAccountId(userId, deps, botCtx);
    const worldBookState = getWorldBookMenu(accountId, ctx.chat?.id, userId);
    const repliedMessageId = Number(ctx.message.reply_to_message?.message_id ?? 0);
    if (worldBookState?.editPromptMessageId && repliedMessageId === worldBookState.editPromptMessageId) {
      const entry = selectedWorldBookEntry(worldBookState);
      if (!worldBookState.currentBook || !entry) {
        worldBookMenus.delete(worldBookMenuKey(accountId, worldBookState.chatId, userId));
        worldBookState.cleanup.resume();
        await replyText(ctx, botCtx, "世界书编辑状态已失效，请重新使用 /worldbook。", { priority: "critical" });
        return;
      }
      const nextContent = ctx.message.text;
      if (nextContent === entry.content) {
        worldBookState.editPromptMessageId = null;
        await replyWorldBookText(ctx, botCtx, worldBookState, "新正文与原正文相同，没有需要保存的修改。");
        await showWorldBookEntry(ctx, botCtx, worldBookState);
        return;
      }
      worldBookState.pending = {
        entryRef: entry.ref,
        expectedRevision: worldBookState.currentBook.revision,
        content: nextContent,
      };
      worldBookState.expiresAt = Date.now() + WORLD_BOOK_EDIT_TTL_MS;
      worldBookState.editPromptMessageId = null;
      const rendered = renderWorldBookChangePreview({
        bookName: worldBookState.currentBook.name,
        entry,
        nextContent,
      });
      const message = await replyWorldBookText(ctx, botCtx, worldBookState, rendered.text, { reply_markup: rendered.keyboard });
      worldBookState.messageId = message.message_id;
      return;
    }

    // Generation runs detached from the update loop (see detach), so this returns as soon as the run is
    // registered; a message sent while another generation is running is queued behind it by the session lock.
    await sendConversationText(
      ctx,
      deps,
      botCtx,
      userId,
      ctx.message.text,
      String(ctx.message.message_id),
      ctx.message.message_id,
    );
  });
}
