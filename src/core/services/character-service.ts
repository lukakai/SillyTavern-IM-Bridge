import crypto from "node:crypto";
import type {
  CharacterCardDetails,
  CharacterSummary,
  ChatMessage,
  ChatSearchResult,
  LatestDialogueRecord,
  RecentSession,
  RecentSessionPreview,
  StWorkspaceStatus,
  StoredChatSession,
} from "../models/index";
import { StClient } from "../../infra/st/st-client";
import {
  normalizeChatFileName,
  pickLatestDialogueRecord,
  timestampToMillis,
  toDialogueRecord,
} from "../../infra/st/st-chat-mapper";
import { AppError } from "../../shared/errors/app-error";
import { attachMvuSnapshot, createMvuTurnContext, processMvuReply } from "./mvu-service";

function applyPlaceholders(input: string, characterName: string, userName: string): string {
  return input
    .replaceAll("{{char}}", characterName)
    .replaceAll("{{user}}", userName);
}

function openingTextsFor(card: CharacterCardDetails, userName: string): string[] {
  const fallback = `你好，我是${card.name}。我们开始新的故事吧。`;
  const first = applyPlaceholders(card.firstMes.trim() || fallback, card.name, userName).trim();
  const alternatives = (card.alternateGreetings ?? [])
    .map((greeting) => applyPlaceholders(greeting, card.name, userName).trim())
    .filter(Boolean);
  return [first, ...alternatives];
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

function buildChatFileId(characterName: string, now = new Date()): string {
  const safeName = characterName.replaceAll("/", "-").trim() || "New Chat";
  return [
    safeName,
    " - ",
    now.getFullYear(),
    "-",
    pad(now.getMonth() + 1),
    "-",
    pad(now.getDate()),
    "@",
    pad(now.getHours()),
    "h",
    pad(now.getMinutes()),
    "m",
    pad(now.getSeconds()),
    "s",
    pad(now.getMilliseconds(), 3),
    "ms",
  ].join("");
}

function sanitizeChatFileSegment(input: string, maxCodePoints = 32): string {
  const cleaned = input
    .replace(/[/\\:*?"<>|.\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const points = Array.from(cleaned);
  return points.length > maxCodePoints ? points.slice(0, maxCodePoints).join("").trim() : cleaned;
}

export function buildBranchChatFileId(
  characterName: string,
  branchLabel?: string | null,
  now = new Date(),
): string {
  const safeName = sanitizeChatFileSegment(characterName, 40) || "New Chat";
  const safeLabel = branchLabel ? sanitizeChatFileSegment(branchLabel, 20) : "";
  return [
    safeName,
    " - 分支",
    safeLabel ? ` ${safeLabel}` : "",
    " ",
    pad(now.getMonth() + 1),
    "-",
    pad(now.getDate()),
    "@",
    pad(now.getHours()),
    "h",
    pad(now.getMinutes()),
    "m",
    pad(now.getSeconds()),
    "s",
    pad(now.getMilliseconds(), 3),
    "ms",
  ].join("");
}

export interface ForkChatSessionParams {
  avatar: string;
  characterName: string;
  sourceChatFile: string;
  /** Optional full or prefix SHA-1 messageId to slice the cloned chat up to (inclusive). */
  upToMessageId?: string | null;
  branchLabel?: string | null;
}

export interface ForkChatSessionResult {
  avatar: string;
  characterName: string;
  sourceChatFile: string;
  branchChatFile: string;
  sliced: boolean;
  messageCount: number;
  latestRecord: LatestDialogueRecord | null;
}

function buildChatMetadata(userName: string, characterName: string): ChatMessage {
  return {
    chat_metadata: {
      integrity: crypto.randomUUID(),
      chat_id_hash: Date.now(),
      note_prompt: "",
      note_interval: 1,
      note_position: 1,
      note_depth: 4,
      note_role: 0,
      timedWorldInfo: {
        sticky: {},
        cooldown: {},
      },
      tainted: false,
    },
    user_name: userName,
    character_name: characterName,
  };
}

function buildAssistantOpeningMessage(characterName: string, text: string, snapshot: Record<string, unknown> | null): ChatMessage {
  return attachMvuSnapshot({
    name: characterName,
    is_user: false,
    is_system: false,
    send_date: new Date().toISOString(),
    mes: text,
    extra: {},
  }, snapshot);
}

const DEFAULT_LIST_CACHE_TTL_MS = 10_000;
const DEFAULT_CHAT_SCAN_CONCURRENCY = 6;

async function mapSettledWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  if (items.length === 0) return [];
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(items.length, Math.floor(concurrency)));
  await Promise.all(Array.from({ length: limit }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        results[index] = { status: "fulfilled", value: await worker(items[index]!) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }));
  return results;
}

export class CharacterService {
  private readonly stClient: StClient;
  private readonly listCacheTtlMs: number;
  private readonly chatScanConcurrency: number;
  private listCache: { expiresAt: number; items: CharacterSummary[] } | null = null;
  private listInFlight: Promise<CharacterSummary[]> | null = null;

  public constructor(
    stClient: StClient,
    options: { listCacheTtlMs?: number; chatScanConcurrency?: number } = {},
  ) {
    this.stClient = stClient;
    this.listCacheTtlMs = Math.max(0, options.listCacheTtlMs ?? DEFAULT_LIST_CACHE_TTL_MS);
    this.chatScanConcurrency = Math.max(1, options.chatScanConcurrency ?? DEFAULT_CHAT_SCAN_CONCURRENCY);
  }

  public invalidateCache(): void {
    this.listCache = null;
  }

  public async listCharacters(): Promise<CharacterSummary[]> {
    const now = Date.now();
    if (this.listCache && this.listCache.expiresAt > now) {
      return structuredClone(this.listCache.items);
    }
    if (this.listInFlight) {
      return structuredClone(await this.listInFlight);
    }
    const pending = this.stClient.listCharacters().then((items) => {
      if (this.listCacheTtlMs > 0) {
        this.listCache = { expiresAt: Date.now() + this.listCacheTtlMs, items };
      }
      return items;
    }).finally(() => {
      if (this.listInFlight === pending) this.listInFlight = null;
    });
    this.listInFlight = pending;
    return structuredClone(await pending);
  }

  public getCharacterCard(avatar: string): Promise<CharacterCardDetails> {
    return this.stClient.getCharacterCard(avatar);
  }

  public listCharacterChats(avatar: string): Promise<ChatSearchResult[]> {
    return this.stClient.listCharacterChats(avatar);
  }

  public async addRecentSessionPreviews(items: RecentSession[]): Promise<RecentSessionPreview[]> {
    const avatars = Array.from(new Set(items.map((item) => item.characterAvatar)));
    const results = await mapSettledWithConcurrency(
      avatars,
      this.chatScanConcurrency,
      async (avatar) => ({ avatar, chats: await this.stClient.listCharacterChats(avatar) }),
    );
    const chatsByAvatar = new Map<string, ChatSearchResult[]>();
    for (const result of results) {
      if (result.status === "fulfilled") {
        chatsByAvatar.set(result.value.avatar, result.value.chats);
      }
    }

    return items.map((item) => {
      const normalizedChatFile = normalizeChatFileName(item.chatFile);
      const summary = chatsByAvatar.get(item.characterAvatar)
        ?.find((chat) => normalizeChatFileName(chat.fileId) === normalizedChatFile);
      return {
        ...item,
        messageCount: summary?.messageCount ?? null,
        lastMessageAt: summary?.lastMessageAt ?? item.lastUsedAt,
        previewMessage: summary?.previewMessage?.trim() || null,
      };
    });
  }

  public async listCharacterOpenings(avatar: string): Promise<string[]> {
    const [card, settings] = await Promise.all([
      this.stClient.getCharacterCard(avatar),
      this.stClient.getGenerationSettings(),
    ]);
    return openingTextsFor(card, settings.username);
  }

  public async listAllChats(): Promise<StoredChatSession[]> {
    const characters = await this.listCharacters();
    const results = await mapSettledWithConcurrency(
      characters,
      this.chatScanConcurrency,
      async (character) => {
        const chats = await this.stClient.listCharacterChats(character.avatar);
        return chats.map((chat) => ({
          ...chat,
          avatar: character.avatar,
          characterName: character.name,
        }));
      },
    );

    return results
      .flatMap((result) => result.status === "fulfilled" ? result.value : [])
      .sort((left, right) => timestampToMillis(right.lastMessageAt) - timestampToMillis(left.lastMessageAt));
  }

  public async listGlobalRecentSessions(
    accountId: string,
    tgRecent: RecentSession[],
    limit = 8,
  ): Promise<RecentSessionPreview[]> {
    const safeLimit = Math.max(1, Math.floor(limit));
    let allChats: StoredChatSession[];
    try {
      if (typeof this.stClient.listCharacters !== "function") {
        return (await this.addRecentSessionPreviews(tgRecent)).slice(0, safeLimit);
      }
      allChats = await this.listAllChats();
    } catch {
      return (await this.addRecentSessionPreviews(tgRecent)).slice(0, safeLimit);
    }

    const stripExt = (value: string): string => value.replace(/\.jsonl$/i, "");
    const merged = new Map<string, RecentSessionPreview & { sortTimeMs: number }>();

    for (const chat of allChats) {
      const normalized = normalizeChatFileName(chat.fileId);
      const key = `${chat.avatar}::${normalized}`;
      const timeMs = timestampToMillis(chat.lastMessageAt);
      merged.set(key, {
        accountId,
        characterAvatar: chat.avatar,
        characterName: chat.characterName,
        chatFile: stripExt(chat.fileId),
        activeModelOverride: null,
        lastUsedAt: typeof chat.lastMessageAt === "string" && chat.lastMessageAt
          ? chat.lastMessageAt
          : new Date(timeMs || 0).toISOString(),
        messageCount: chat.messageCount ?? null,
        lastMessageAt: chat.lastMessageAt ?? null,
        previewMessage: chat.previewMessage?.trim() || null,
        sortTimeMs: timeMs,
      });
    }

    for (const item of tgRecent) {
      const normalized = normalizeChatFileName(item.chatFile);
      const key = `${item.characterAvatar}::${normalized}`;
      const usedMs = timestampToMillis(item.lastUsedAt);
      const existing = merged.get(key);
      if (existing) {
        existing.activeModelOverride = item.activeModelOverride ?? existing.activeModelOverride;
        existing.lastUsedAt = item.lastUsedAt;
        existing.sortTimeMs = Math.max(existing.sortTimeMs, usedMs);
      } else {
        merged.set(key, {
          ...item,
          chatFile: stripExt(item.chatFile),
          messageCount: null,
          lastMessageAt: item.lastUsedAt,
          previewMessage: null,
          sortTimeMs: usedMs,
        });
      }
    }

    return [...merged.values()]
      .sort((left, right) => right.sortTimeMs - left.sortTimeMs)
      .slice(0, safeLimit)
      .map(({ sortTimeMs: _unused, ...preview }) => preview);
  }

  public async resolveLatestStSession(): Promise<{
    avatar: string;
    characterName: string;
    chatFile: string;
    workspace: StWorkspaceStatus;
  }> {
    const stripExt = (value: string): string => value.replace(/\.jsonl$/i, "");
    const workspace = await this.stClient.getWorkspaceStatus();

    if (workspace.activeCharacterAvatar) {
      try {
        const [card, chats] = await Promise.all([
          this.getCharacterCard(workspace.activeCharacterAvatar),
          this.listCharacterChats(workspace.activeCharacterAvatar),
        ]);
        if (card.activeChat) {
          const matched = chats.find(
            (chat) => normalizeChatFileName(chat.fileId) === normalizeChatFileName(card.activeChat!),
          );
          if (matched) {
            return {
              avatar: card.avatar,
              characterName: card.name,
              chatFile: stripExt(matched.fileId),
              workspace,
            };
          }
          if (chats.length === 0) {
            return {
              avatar: card.avatar,
              characterName: card.name,
              chatFile: stripExt(card.activeChat),
              workspace,
            };
          }
        }
        if (chats[0]) {
          return {
            avatar: card.avatar,
            characterName: card.name,
            chatFile: stripExt(chats[0].fileId),
            workspace,
          };
        }
      } catch {
        // Fall through to scanning global recent chats if active_character is stale.
      }
    }

    const allChats = await this.listAllChats();
    if (allChats[0]) {
      return {
        avatar: allChats[0].avatar,
        characterName: allChats[0].characterName,
        chatFile: stripExt(allChats[0].fileId),
        workspace,
      };
    }

    throw new AppError("NO_ST_SESSION_FOUND", "酒馆中尚未找到可同步的历史会话，请先使用 /chars 新建会话。", 404);
  }

  public async createChatFromCharacter(avatar: string, openingIndex = 0): Promise<StoredChatSession> {
    const [card, settings] = await Promise.all([
      this.stClient.getCharacterCard(avatar),
      this.stClient.getGenerationSettings(),
    ]);
    const chatFile = buildChatFileId(card.name);
    const openings = openingTextsFor(card, settings.username);
    if (!Number.isInteger(openingIndex) || openingIndex < 0 || openingIndex >= openings.length) {
      throw new AppError("GREETING_NOT_FOUND", "这个开场白不存在，请重新选择。", 400);
    }
    const openingText = openings[openingIndex];
    const mvuContext = createMvuTurnContext(card, [], settings.username);
    const mvu = processMvuReply(openingText, mvuContext);
    if (mvu?.error) {
      console.warn(JSON.stringify({ scope: "mvu", event: "opening_patch_ignored", error: mvu.error }));
    }

    await this.stClient.saveChat({
      avatar,
      characterName: card.name,
      chatFile,
      chat: [
        buildChatMetadata(settings.username, card.name),
        buildAssistantOpeningMessage(card.name, openingText, mvu?.snapshot ?? mvuContext?.snapshot ?? null),
      ],
    });
    this.invalidateCache();

    return {
      avatar,
      characterName: card.name,
      fileId: chatFile,
      fileName: normalizeChatFileName(chatFile),
      fileSize: "0 KB",
      messageCount: 1,
      lastMessageAt: new Date().toISOString(),
      previewMessage: openingText,
    };
  }

  public async forkChatSession(params: ForkChatSessionParams): Promise<ForkChatSessionResult> {
    const cleanSourceFile = params.sourceChatFile.replace(/\.jsonl$/i, "").trim();
    if (!cleanSourceFile) {
      throw new AppError("CHAT_FILE_REQUIRED", "源会话文件名不能为空。", 400);
    }

    const messages = await this.stClient.getChatMessages(params.avatar, cleanSourceFile);
    if (messages.length === 0) {
      throw new AppError("CHAT_EMPTY", "当前会话为空，无法创建平行分支。", 400);
    }

    let endExclusive = messages.length;
    let sliced = false;
    const targetPrefix = params.upToMessageId?.trim().toLowerCase() ?? "";
    if (targetPrefix) {
      let matchedIndex = -1;
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const record = toDialogueRecord(params.avatar, cleanSourceFile, messages[index], index, messages);
        if (record && record.messageId.toLowerCase().startsWith(targetPrefix)) {
          matchedIndex = index;
          break;
        }
      }
      if (matchedIndex < 0) {
        throw new AppError(
          "FORK_TARGET_NOT_FOUND",
          "在当前会话中未找到该分叉节点（可能已被撤回或切到了其他会话），请先发 /sync 同步。",
          409,
        );
      }
      if (matchedIndex + 1 < messages.length) {
        endExclusive = matchedIndex + 1;
        sliced = true;
      }
    }

    const cloned: ChatMessage[] = structuredClone(messages.slice(0, endExclusive));
    const first = cloned[0] as Record<string, unknown> | undefined;
    if (first && typeof first === "object" && !("mes" in first) && first.chat_metadata && typeof first.chat_metadata === "object") {
      const existingMeta = first.chat_metadata as Record<string, unknown>;
      first.chat_metadata = {
        ...existingMeta,
        integrity: crypto.randomUUID(),
        chat_id_hash: Date.now(),
        main_chat: typeof existingMeta.main_chat === "string" && existingMeta.main_chat.trim()
          ? existingMeta.main_chat
          : cleanSourceFile,
      };
    }

    const branchChatFile = buildBranchChatFileId(params.characterName, params.branchLabel);
    await this.stClient.saveChat({
      avatar: params.avatar,
      characterName: params.characterName,
      chatFile: branchChatFile,
      chat: cloned,
    });
    this.invalidateCache();

    const latestRecord = pickLatestDialogueRecord(params.avatar, branchChatFile, cloned);
    return {
      avatar: params.avatar,
      characterName: params.characterName,
      sourceChatFile: cleanSourceFile,
      branchChatFile,
      sliced,
      messageCount: cloned.length,
      latestRecord,
    };
  }
}
