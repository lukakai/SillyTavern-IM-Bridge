import type {
  CharacterCardDetails,
  ChatMessage,
  GeneratedReplyCandidate,
  PromptMode,
  SendMessageResult,
  StreamEvent,
  StGenerationSettings,
} from "../models/index";
import { AppError } from "../../shared/errors/app-error";
import { buildSessionKey, buildSessionMutationKey } from "../../shared/utils/ids";
import { pickLatestDialogueRecord } from "../../infra/st/st-chat-mapper";
import { StClient } from "../../infra/st/st-client";
import { normalizeAssistantReply, normalizeModelInputText } from "./reply-format";
import { SessionTaskQueue } from "./session-task-queue";
import {
  attachMvuSnapshot,
  createMvuTurnContext,
  processMvuReply,
  type MvuReplyResult,
} from "./mvu-service";
import { createXuanxiangTurnPrompt } from "./xuanxiang-service";
import { buildEnhancedSystemPrompt } from "./enhanced-prompt-service";
import { WebRelayService, type WebRelayCompletion, type WebRelayGenerationOperation } from "./web-relay-service";
import {
  describeOwnershipFailure,
  fnv1a32,
  sameBody,
  verifyJobOwnership,
  type JobProof,
} from "./chat-reconcile";
import {
  GenerationCancelledError,
  GenerationEmptyReplyError,
  GenerationUncertainError,
  WebRelayOutcomeError,
} from "./generation-errors";

function substitutePlaceholders(input: string, characterName: string, userName: string): string {
  return input
    .replaceAll("{{char}}", characterName)
    .replaceAll("{{user}}", userName);
}

function sanitizeCardText(input: string, characterName: string, userName: string, maxLength: number): string {
  const substituted = substitutePlaceholders(input, characterName, userName);
  const stopMarkers = ["*重点", "nsfw", "NSFW", "18岁", "18周岁", "无内容限制"];
  let trimmed = substituted;

  for (const marker of stopMarkers) {
    const index = trimmed.indexOf(marker);
    if (index >= 0) {
      trimmed = trimmed.slice(0, index);
    }
  }

  return trimmed.slice(0, maxLength).trim();
}

function buildSystemPrompt(card: CharacterCardDetails, settings: StGenerationSettings): string {
  return [
    `你是 ${card.name}。你必须严格保持角色设定，继续当前剧情，不要跳出角色，不要写元说明。`,
    sanitizeCardText(card.description, card.name, settings.username, 2200),
    sanitizeCardText(card.personality, card.name, settings.username, 600),
    sanitizeCardText(card.scenario, card.name, settings.username, 1200),
    card.mesExample ? `示例对话：\n${sanitizeCardText(card.mesExample, card.name, settings.username, 1200)}` : "",
  ].filter(Boolean).join("\n\n");
}

function getRecentMessages(messages: ChatMessage[], limit = 24): ChatMessage[] {
  const headerRemoved = messages.slice(1);
  const digestMessages = headerRemoved.filter((message) => typeof message.mes === "string" && message.mes.startsWith("[CompressionDigest]"));
  const normalMessages = headerRemoved.filter((message) => !message.is_system);
  const recentNormalMessages = normalMessages.slice(-limit);
  return [...digestMessages.slice(0, 1), ...recentNormalMessages];
}

function toOpenAiMessages(messages: ChatMessage[], settings: StGenerationSettings): Array<{ role: string; content: string; name?: string }> {
  return messages
    .filter((message) => typeof message.mes === "string" && message.mes.trim())
    .map((message) => {
      if (message.is_system) {
        return {
          role: "system",
          content: normalizeModelInputText(String(message.mes)),
        };
      }

      return {
        role: message.is_user ? "user" : "assistant",
        name: typeof message.name === "string" && message.name.trim() ? message.name.trim() : (message.is_user ? settings.username : "Assistant"),
        content: normalizeModelInputText(typeof message.extra?.display_text === "string" && message.extra.display_text.trim()
          ? message.extra.display_text
          : String(message.mes)),
      };
    });
}

/**
 * Direct modes: an empty model response is the same user-facing outcome as an empty web reply. Nothing has been saved
 * at this point, so there is nothing to clean up and no earlier reply can ever stand in for it.
 */
function extractReplyOrEmpty(response: any, operation: "send" | "regenerate"): string {
  try {
    return extractAssistantReply(response);
  } catch (error) {
    if (error instanceof AppError && error.code === "GENERATE_EMPTY") throw new GenerationEmptyReplyError(operation);
    throw error;
  }
}

function extractAssistantReply(response: any): string {
  if (typeof response?.error?.message === "string" && response.error.message.trim()) {
    throw new AppError("GENERATE_FAILED", `生成接口返回错误: ${response.error.message.trim()}`, 502);
  }

  const message = response?.choices?.[0]?.message?.content;
  if (typeof message === "string" && message.trim()) {
    return message.trim();
  }

  if (Array.isArray(message)) {
    const joined = message
      .map((item) => typeof item?.text === "string" ? item.text : "")
      .join("")
      .trim();
    if (joined) {
      return joined;
    }
  }

  throw new AppError("GENERATE_EMPTY", "生成响应中没有可用文本", 502);
}

function buildUserMessage(userName: string, text: string): ChatMessage {
  return {
    name: userName,
    is_user: true,
    send_date: new Date().toISOString(),
    mes: text,
    extra: {},
  };
}

function buildAssistantMessage(characterName: string, text: string, mvu: MvuReplyResult | null = null): ChatMessage {
  return attachMvuSnapshot({
    name: characterName,
    is_user: false,
    is_system: false,
    send_date: new Date().toISOString(),
    mes: text,
    extra: {},
  }, mvu?.snapshot ?? null);
}

function logMvuError(mvu: MvuReplyResult | null): void {
  if (!mvu?.error) return;
  console.warn(JSON.stringify({
    scope: "mvu",
    event: "patch_ignored",
    error: mvu.error,
  }));
}

function assertChatIntact(avatar: string, chatFile: string, chat: ChatMessage[]): void {
  if (chat.length === 0) {
    throw new AppError(
      "CHAT_READ_EMPTY",
      `读取会话为空，拒绝覆盖写入以防数据丢失。avatar=${avatar} chatFile=${chatFile}`,
      502,
    );
  }

  const header = chat[0] as Record<string, unknown> | undefined;
  if (!header || typeof (header as { chat_metadata?: unknown }).chat_metadata !== "object") {
    throw new AppError(
      "CHAT_HEADER_MISSING",
      `读取会话首行缺少 chat_metadata，拒绝覆盖写入。avatar=${avatar} chatFile=${chatFile}`,
      502,
    );
  }
}

function mvuStatusFromChat(
  card: CharacterCardDetails,
  chat: ChatMessage[],
  userName: string,
): import("../models/index").MvuStatusSnapshot | null {
  const context = createMvuTurnContext(card, chat, userName);
  if (!context || !context.snapshot.stat_data || typeof context.snapshot.stat_data !== "object") return null;
  return {
    statData: structuredClone(context.snapshot.stat_data as Record<string, unknown>),
    rangeHints: structuredClone(context.rangeHints),
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new GenerationCancelledError("none", "user");
}

export { assertChatIntact };

export class ConversationService {
  private readonly stClient: StClient;
  private readonly sessionTaskQueue: SessionTaskQueue;
  private readonly resolvePromptMode: (accountId: string) => PromptMode;
  private readonly webRelayService: WebRelayService | null;
  private readonly saveConfirmAttempts: number;
  private readonly saveConfirmDelayMs: number;

  public constructor(
    stClient: StClient,
    sessionTaskQueue: SessionTaskQueue,
    resolvePromptMode: (accountId: string) => PromptMode = () => "compact",
    webRelayService: WebRelayService | null = null,
    options: { saveConfirmAttempts?: number; saveConfirmDelayMs?: number } = {},
  ) {
    this.stClient = stClient;
    this.sessionTaskQueue = sessionTaskQueue;
    this.resolvePromptMode = resolvePromptMode;
    this.webRelayService = webRelayService;
    this.saveConfirmAttempts = Math.max(1, options.saveConfirmAttempts ?? 4);
    this.saveConfirmDelayMs = Math.max(0, options.saveConfirmDelayMs ?? 600);
  }

  public async sendMessage(params: {
    accountId: string;
    avatar: string;
    characterName: string;
    chatFile: string;
    text: string;
    modelOverride?: string | null;
  }): Promise<SendMessageResult> {
    return this.sessionTaskQueue.runExclusive(
      buildSessionMutationKey(params.accountId, params.avatar, params.chatFile),
      () => this.sendMessageWithinLock(params),
    );
  }

  public async sendMessageStream(params: {
    accountId: string;
    avatar: string;
    characterName: string;
    chatFile: string;
    text: string;
    modelOverride?: string | null;
    signal?: AbortSignal;
    onProgress?: (event: StreamEvent) => Promise<void> | void;
  }): Promise<SendMessageResult> {
    return this.sessionTaskQueue.runExclusive(
      buildSessionMutationKey(params.accountId, params.avatar, params.chatFile),
      () => this.sendMessageStreamWithinLock(params),
    );
  }

  public async regenerateReplyStream(params: {
    accountId: string;
    avatar: string;
    characterName: string;
    chatFile: string;
    modelOverride?: string | null;
    signal?: AbortSignal;
    onProgress?: (event: StreamEvent) => Promise<void> | void;
  }): Promise<SendMessageResult> {
    return this.sessionTaskQueue.runExclusive(
      buildSessionMutationKey(params.accountId, params.avatar, params.chatFile),
      () => this.regenerateReplyStreamWithinLock(params),
    );
  }

  public async sendMessageWithinLock(params: {
    accountId: string;
    avatar: string;
    characterName: string;
    chatFile: string;
    text: string;
    modelOverride?: string | null;
  }): Promise<SendMessageResult> {
    if (this.resolvePromptMode(params.accountId) === "web") {
      return this.executeWebRelayGuarded({ ...params, operation: "send" }, true);
    }

    const [settings, card, chat] = await Promise.all([
      this.stClient.getGenerationSettings(),
      this.stClient.getCharacterCard(params.avatar),
      this.stClient.getChatMessages(params.avatar, params.chatFile),
    ]);

    assertChatIntact(params.avatar, params.chatFile, chat);

    if (params.modelOverride && params.modelOverride.trim()) {
      settings.model = params.modelOverride.trim();
    }

    const mvuContext = createMvuTurnContext(card, chat, settings.username);
    const xuanxiangPrompt = createXuanxiangTurnPrompt(card, mvuContext, settings.username);
    const promptMode = this.resolvePromptMode(params.accountId);
    const systemPrompt = promptMode === "enhanced"
      ? buildEnhancedSystemPrompt({
        card,
        settings,
        chat,
        pendingUserText: params.text,
        mvuStatData: mvuContext?.snapshot.stat_data as Record<string, unknown> | undefined,
      })
      : buildSystemPrompt(card, settings);

    const openAiMessages: Array<{ role: string; content: string; name?: string }> = [
      { role: "system", content: systemPrompt },
      ...(mvuContext?.prompt ? [{ role: "system", content: mvuContext.prompt }] : []),
      ...(xuanxiangPrompt ? [{ role: "system", content: xuanxiangPrompt }] : []),
      ...toOpenAiMessages(getRecentMessages(chat, promptMode === "enhanced" ? 48 : 24), settings),
      { role: "user", name: settings.username, content: normalizeModelInputText(params.text) },
    ];

    const generated = await this.stClient.generateChatReply({
      settings,
      messages: openAiMessages,
    });

    const replyText = normalizeAssistantReply(params.characterName, extractAssistantReply(generated));
    const mvu = processMvuReply(replyText, mvuContext);
    logMvuError(mvu);
    const updatedChat = [
      ...chat,
      buildUserMessage(settings.username, params.text),
      buildAssistantMessage(params.characterName, replyText, mvu),
    ];

    await this.stClient.saveChat({
      avatar: params.avatar,
      characterName: params.characterName,
      chatFile: params.chatFile,
      chat: updatedChat,
    });

    return {
      replyText,
      latestRecord: pickLatestDialogueRecord(params.avatar, params.chatFile, updatedChat),
      mvuStatus: mvu?.status ?? null,
    };
  }

  public async sendMessageStreamWithinLock(params: {
    accountId: string;
    avatar: string;
    characterName: string;
    chatFile: string;
    text: string;
    modelOverride?: string | null;
    signal?: AbortSignal;
    onProgress?: (event: StreamEvent) => Promise<void> | void;
  }): Promise<SendMessageResult> {
    return this.runStream({
      ...params,
      includeUserMessage: true,
    });
  }

  public async regenerateReplyStreamWithinLock(params: {
    accountId: string;
    avatar: string;
    characterName: string;
    chatFile: string;
    modelOverride?: string | null;
    prefetchedChat?: ChatMessage[];
    signal?: AbortSignal;
    onProgress?: (event: StreamEvent) => Promise<void> | void;
  }): Promise<SendMessageResult> {
    return this.runStream({
      ...params,
      text: "",
      includeUserMessage: false,
    });
  }

  /** Generates an assistant candidate from a caller-provided chat without saving it. */
  public async generateReplyCandidateStreamWithinLock(params: {
    accountId: string;
    avatar: string;
    characterName: string;
    chatFile: string;
    modelOverride?: string | null;
    prefetchedChat: ChatMessage[];
    signal?: AbortSignal;
    onProgress?: (event: StreamEvent) => Promise<void> | void;
  }): Promise<GeneratedReplyCandidate> {
    return this.runStream({
      ...params,
      text: "",
      includeUserMessage: false,
      persistChat: false,
    });
  }

  private async runStream(params: {
    accountId: string;
    avatar: string;
    characterName: string;
    chatFile: string;
    text: string;
    modelOverride?: string | null;
    includeUserMessage: boolean;
    persistChat?: boolean;
    prefetchedChat?: ChatMessage[];
    signal?: AbortSignal;
    onProgress?: (event: StreamEvent) => Promise<void> | void;
  }): Promise<GeneratedReplyCandidate> {
    const sessionKey = buildSessionKey(params.avatar, params.chatFile);
    let previousText = "";

    try {
      await params.onProgress?.({ type: "started", sessionKey });

      if (this.resolvePromptMode(params.accountId) === "web") {
        let streamChain = Promise.resolve();
        let result: GeneratedReplyCandidate;
        try {
          result = await this.executeWebRelayGuarded({
            accountId: params.accountId,
            avatar: params.avatar,
            characterName: params.characterName,
            chatFile: params.chatFile,
            text: params.text,
            modelOverride: params.modelOverride,
            operation: params.includeUserMessage ? "send" : "regenerate",
            signal: params.signal,
            onStreamText: params.onProgress
              ? (fullText) => {
                if (!fullText || fullText === previousText) return;
                const delta = fullText.startsWith(previousText) ? fullText.slice(previousText.length) : fullText;
                previousText = fullText;
                streamChain = streamChain
                  .then(async () => { await params.onProgress?.({ type: "delta", text: delta, fullText }); })
                  .catch(() => { /* progress rendering is best-effort */ });
              }
              : undefined,
          }, params.persistChat !== false);
        } finally {
          await streamChain;
        }

        await params.onProgress?.({
          type: "done",
          replyText: result.replyText,
          latestRecord: result.latestRecord,
        });
        return result;
      }

      throwIfAborted(params.signal);

      const [settings, card, fetchedChat] = await Promise.all([
        this.stClient.getGenerationSettings(),
        this.stClient.getCharacterCard(params.avatar),
        params.prefetchedChat
          ? Promise.resolve(params.prefetchedChat)
          : this.stClient.getChatMessages(params.avatar, params.chatFile),
      ]);
      const chat = fetchedChat;

      assertChatIntact(params.avatar, params.chatFile, chat);

      if (params.modelOverride && params.modelOverride.trim()) {
        settings.model = params.modelOverride.trim();
      }

      const mvuContext = createMvuTurnContext(card, chat, settings.username);
      const xuanxiangPrompt = createXuanxiangTurnPrompt(card, mvuContext, settings.username);
      const promptMode = this.resolvePromptMode(params.accountId);
      const systemPrompt = promptMode === "enhanced"
        ? buildEnhancedSystemPrompt({
          card,
          settings,
          chat,
          pendingUserText: params.includeUserMessage ? params.text : "",
          mvuStatData: mvuContext?.snapshot.stat_data as Record<string, unknown> | undefined,
        })
        : buildSystemPrompt(card, settings);

      const openAiMessages: Array<{ role: string; content: string; name?: string }> = [
        { role: "system", content: systemPrompt },
        ...(mvuContext?.prompt ? [{ role: "system", content: mvuContext.prompt }] : []),
        ...(xuanxiangPrompt ? [{ role: "system", content: xuanxiangPrompt }] : []),
        ...toOpenAiMessages(getRecentMessages(chat, promptMode === "enhanced" ? 48 : 24), settings),
      ];

      if (params.includeUserMessage) {
        openAiMessages.push({
          role: "user",
          name: settings.username,
          content: normalizeModelInputText(params.text),
        });
      }

      throwIfAborted(params.signal);
      const generated = await this.stClient.generateChatReplyStream({
        settings,
        messages: openAiMessages,
        signal: params.signal,
        onProgress: async (fullText) => {
          const delta = fullText.slice(previousText.length);
          previousText = fullText;
          await params.onProgress?.({
            type: "delta",
            text: delta,
            fullText,
          });
        },
      });

      // A stop that arrives before anything is saved wins: nothing was written to ST in direct modes.
      throwIfAborted(params.signal);
      const replyText = normalizeAssistantReply(
        params.characterName,
        extractReplyOrEmpty(generated, params.includeUserMessage ? "send" : "regenerate"),
      );
      if (!replyText.trim()) {
        // Nothing has been saved yet in direct modes, so there is nothing to clean up.
        throw new GenerationEmptyReplyError(params.includeUserMessage ? "send" : "regenerate");
      }
      const mvu = processMvuReply(replyText, mvuContext);
      logMvuError(mvu);
      const assistantMessage = buildAssistantMessage(params.characterName, replyText, mvu);
      const updatedChat = params.includeUserMessage
        ? [...chat, buildUserMessage(settings.username, params.text), assistantMessage]
        : [...chat, assistantMessage];

      if (params.persistChat !== false) {
        await this.stClient.saveChat({
          avatar: params.avatar,
          characterName: params.characterName,
          chatFile: params.chatFile,
          chat: updatedChat,
        });
      }

      const result = {
        replyText,
        latestRecord: pickLatestDialogueRecord(params.avatar, params.chatFile, updatedChat),
        mvuStatus: mvu?.status ?? null,
        assistantMessage,
      };

      await params.onProgress?.({
        type: "done",
        replyText: result.replyText,
        latestRecord: result.latestRecord,
      });

      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : "未知错误";
      await params.onProgress?.({ type: "error", message });
      throw error;
    }
  }

  /**
   * Run one generation through the dedicated ST browser page and reconcile the result safely.
   *
   * Rules (see the web-relay state machine):
   *  - Nothing in ST is ever written, restored or adopted unless the changes are PROVEN to belong to this job:
   *    the relay page records a job-bound proof from its own memory (baseline + final chat fingerprints and the
   *    job id stamped into `extra` of every message it produced) and the bridge checks it against what ST saved.
   *    A matching message shape or text is never accepted as ownership (see verifyJobOwnership).
   *  - An unsettled job (lease lost, timeout, unacknowledged stop, relay shutdown) is never rolled back
   *    and never adopted: the outcome is reported as uncertain.
   *  - Cleanup removes only the proven-owned messages from the CURRENT chat (its header, metadata and every other
   *    message stay as ST has them); it never overwrites the chat with the pre-turn backup.
   *  - Success is only reported after the saved reply is read back and matches the page's proof and reply hash.
   */
  private async executeWebRelayGuarded(
    params: {
      accountId: string;
      avatar: string;
      characterName: string;
      chatFile: string;
      text?: string | null;
      modelOverride?: string | null;
      operation: WebRelayGenerationOperation;
      signal?: AbortSignal;
      onStreamText?: (text: string) => void;
    },
    persist: boolean,
  ): Promise<GeneratedReplyCandidate> {
    if (!this.webRelayService) {
      throw new AppError("WEB_RELAY_UNAVAILABLE", "当前插件未初始化网页中继服务", 503);
    }
    throwIfAborted(params.signal);

    const relayStatus = typeof this.webRelayService.getStatus === "function"
      ? this.webRelayService.getStatus(params.accountId)
      : null;
    if (relayStatus?.online && !relayStatus.supportsJobProof) {
      // Refuse before anything is written: without a proof no later restore/adopt could be trusted.
      throw new AppError(
        "WEB_RELAY_OUTDATED",
        "网页中继页面版本过旧（缺少 job-proof 能力），无法证明聊天改动属于本次生成。请更新 UI 扩展并刷新网页中继后重试",
        503,
      );
    }

    if (
      relayStatus?.online
      && relayStatus.pendingJobs === 0
      && relayStatus.activeJobs === 0
      && relayStatus.settingsRev
      && typeof this.stClient.getWorkspaceStatus === "function"
      && typeof this.webRelayService.refreshPage === "function"
    ) {
      const workspace = await this.stClient.getWorkspaceStatus().catch(() => null);
      if (workspace?.settingsRev && workspace.settingsRev !== relayStatus.settingsRev) {
        throwIfAborted(params.signal);
        console.log(JSON.stringify({
          scope: "web_relay",
          event: "auto_refresh_settings_drift",
          accountId: params.accountId,
          fromRev: relayStatus.settingsRev,
          toRev: workspace.settingsRev,
        }));
        await this.webRelayService.refreshPage(params.accountId);
      }
    }

    const backupChat = await this.stClient.getChatMessages(params.avatar, params.chatFile);
    assertChatIntact(params.avatar, params.chatFile, backupChat);
    throwIfAborted(params.signal);

    let completion: WebRelayCompletion;
    try {
      completion = await this.webRelayService.execute({
        accountId: params.accountId,
        operation: params.operation,
        avatar: params.avatar,
        characterName: params.characterName,
        chatFile: params.chatFile,
        text: params.text,
        modelOverride: params.modelOverride,
        signal: params.signal,
        onStreamText: params.onStreamText,
      });
    } catch (error) {
      if (!(error instanceof WebRelayOutcomeError)) throw error;
      if (!error.settled) throw new GenerationUncertainError(error.message);
      // Settled failure: the page is idle with respect to this job; undo only what it can be proven to have added.
      await this.reconcileSettled(params, backupChat, { jobId: error.jobId, proof: error.proof }, "uncertain");
      throw error;
    }

    if (completion.cancelled) {
      const reason = completion.cancelReason === "timeout" ? "timeout" : "user";
      if (completion.neverStarted) throw new GenerationCancelledError("none", reason);
      const outcome = await this.reconcileSettled(
        params,
        backupChat,
        { jobId: completion.jobId, proof: completion.proof },
        persist ? "keep" : "restore",
      );
      throw new GenerationCancelledError(
        outcome.kept === "partial" ? "partial_reply" : "none",
        reason,
        outcome.partialText,
      );
    }

    return this.confirmWebCompletion(params, backupChat, completion, persist);
  }

  private async readChatForReconcile(params: { avatar: string; chatFile: string }): Promise<ChatMessage[]> {
    try {
      const chat = await this.stClient.getChatMessages(params.avatar, params.chatFile);
      assertChatIntact(params.avatar, params.chatFile, chat);
      return chat;
    } catch (error) {
      throw new GenerationUncertainError(
        `无法读取酒馆聊天记录来核对结果（${error instanceof Error ? error.message : String(error)}）`,
      );
    }
  }

  private async writeChat(
    params: { avatar: string; characterName: string; chatFile: string },
    chat: ChatMessage[],
  ): Promise<void> {
    try {
      await this.stClient.saveChat({
        avatar: params.avatar,
        characterName: params.characterName,
        chatFile: params.chatFile,
        chat,
      });
    } catch (error) {
      throw new GenerationUncertainError(
        `清理本轮写入失败（${error instanceof Error ? error.message : String(error)}），请在酒馆中检查聊天记录`,
      );
    }
  }

  /**
   * The CURRENT chat with this job's proven-owned messages removed. Header/metadata and all other messages are
   * taken from the current chat. For a regeneration the reply the job replaced is put back from the backup,
   * which is valid because the proof shows the page started from exactly that backup.
   */
  private withoutOwned(
    current: ChatMessage[],
    backupChat: ChatMessage[],
    operation: WebRelayGenerationOperation,
    ownedFrom: number,
  ): ChatMessage[] {
    const kept = current.slice(0, ownedFrom + 1);
    if (operation === "regenerate" && ownedFrom < backupChat.length - 1) {
      kept.push(structuredClone(backupChat[backupChat.length - 1]!));
    }
    return kept;
  }

  /**
   * The browser has settled the job. Compare ST's chat with the backup and only touch it when every
   * difference is proven to be this job's own work.
   *  - onTurnComplete "keep": an owned reply exists (partial after a stop) and is kept as-is
   *  - onTurnComplete "restore": drop the owned reply (candidate generation that is not persisted)
   *  - onTurnComplete "uncertain": an owned reply exists after a reported failure; report instead of guessing
   *
   * Read-check-write: the chat is read once and the cleanup is written from that read. ST's save API has no
   * compare-and-swap, so another tab saving in the milliseconds between this read and the write could still be
   * overwritten. The ownership checks make that window small (the page is idle, ST's file must equal the page's
   * last save) but it is not atomic.
   */
  private async reconcileSettled(
    params: { avatar: string; characterName: string; chatFile: string; operation: WebRelayGenerationOperation },
    backupChat: ChatMessage[],
    owner: { jobId: string | null; proof: JobProof | null },
    onTurnComplete: "keep" | "restore" | "uncertain",
  ): Promise<{ kept: "none" | "partial"; partialText: string | null }> {
    const current = await this.readChatForReconcile(params);
    if (sameBody(backupChat, current)) {
      return { kept: "none", partialText: null }; // nothing was written by anyone; nothing to clean up
    }

    const verdict = verifyJobOwnership({
      backup: backupChat,
      current,
      operation: params.operation,
      jobId: owner.jobId,
      proof: owner.proof,
    });
    if (!verdict.ok) throw new GenerationUncertainError(describeOwnershipFailure(verdict.reason));

    switch (verdict.state) {
      case "unchanged":
        return { kept: "none", partialText: null };
      case "user_appended":
      case "assistant_removed":
      case "blank_reply":
        // a blank assistant message is not a partial reply worth keeping: remove only what this job proved to own
        await this.writeChat(params, this.withoutOwned(current, backupChat, params.operation, verdict.ownedFrom));
        return { kept: "none", partialText: null };
      case "turn_complete": {
        if (onTurnComplete === "restore") {
          await this.writeChat(params, this.withoutOwned(current, backupChat, params.operation, verdict.ownedFrom));
          return { kept: "none", partialText: null };
        }
        if (onTurnComplete === "keep") {
          const message = current[verdict.assistantIndex ?? -1];
          return { kept: "partial", partialText: String(message?.mes ?? "") };
        }
        throw new GenerationUncertainError("酒馆报告生成失败，但聊天记录中已经存在本次生成产生的回复；未自动回滚或重试，请在酒馆中确认");
      }
    }
  }

  private async confirmWebCompletion(
    params: {
      accountId: string;
      avatar: string;
      characterName: string;
      chatFile: string;
      operation: WebRelayGenerationOperation;
    },
    backupChat: ChatMessage[],
    completion: WebRelayCompletion,
    persist: boolean,
  ): Promise<GeneratedReplyCandidate> {
    if (completion.characterAvatar && completion.characterAvatar !== params.avatar) {
      throw new GenerationUncertainError("网页中继生成后角色发生变化，已拒绝读取结果");
    }
    const normalizeChatId = (value: string): string => value.replace(/\.jsonl$/i, "");
    if (completion.chatId && normalizeChatId(completion.chatId) !== normalizeChatId(params.chatFile)) {
      throw new GenerationUncertainError("网页中继生成后会话发生变化，已拒绝读取结果");
    }

    // The page reports completion after it saved, but only the chat file is authoritative: read it back and
    // require the job-bound proof, the exact owned tail shape and the reply fingerprint. Only "ST's file does not
    // match the page's last save yet" is retried (save lag); every other mismatch is final.
    let lastProblem = "服务器尚未读到页面保存的回复";
    for (let attempt = 1; attempt <= this.saveConfirmAttempts; attempt += 1) {
      const chat = await this.readChatForReconcile(params);
      const verdict = verifyJobOwnership({
        backup: backupChat,
        current: chat,
        operation: params.operation,
        jobId: completion.jobId,
        proof: completion.proof,
      });
      if (!verdict.ok && verdict.reason !== "foreign_change") {
        throw new GenerationUncertainError(describeOwnershipFailure(verdict.reason));
      }
      if (!verdict.ok) {
        lastProblem = describeOwnershipFailure(verdict.reason);
      } else if (verdict.state === "turn_complete" && verdict.assistantIndex !== null) {
        const assistant = chat[verdict.assistantIndex]!;
        const mes = String(assistant.mes ?? "");
        if (completion.messageIndex !== null && completion.messageIndex + 1 !== verdict.assistantIndex) {
          throw new GenerationUncertainError("网页中继返回的消息位置与酒馆记录不一致");
        }
        if (completion.replyHash !== null && completion.replyHash !== fnv1a32(mes)) {
          throw new GenerationUncertainError("页面看到的回复与酒馆已保存的回复不一致");
        }
        const [settings, card] = await Promise.all([
          this.stClient.getGenerationSettings(),
          this.stClient.getCharacterCard(params.avatar),
        ]);
        const replyText = normalizeAssistantReply(params.characterName, mes);
        if (!replyText.trim()) {
          // Saved in ST and owned by this job, but nothing displayable remains after normalisation. Never answer it
          // with an earlier reply; candidates are never persisted, so they are removed like any other candidate.
          if (!persist) {
            await this.writeChat(params, this.withoutOwned(chat, backupChat, params.operation, verdict.ownedFrom));
            throw new GenerationEmptyReplyError(params.operation);
          }
          const tail = pickLatestDialogueRecord(params.avatar, params.chatFile, chat);
          throw new GenerationEmptyReplyError(params.operation, tail ? { messageId: tail.messageId, turnId: tail.turnId } : null);
        }
        const result: GeneratedReplyCandidate = {
          replyText,
          latestRecord: pickLatestDialogueRecord(params.avatar, params.chatFile, chat),
          mvuStatus: mvuStatusFromChat(card, chat, settings.username),
          assistantMessage: structuredClone(assistant),
        };
        if (!persist) {
          await this.writeChat(params, this.withoutOwned(chat, backupChat, params.operation, verdict.ownedFrom));
        }
        return result;
      } else {
        // Verified: everything that changed belongs to this job and none of it is a usable reply (a blank or
        // whitespace-only reply, no assistant message at all, or a regeneration that changed nothing). Whatever the
        // page reported about "the latest assistant" is irrelevant: only the job's own messages count, so an earlier
        // reply can never become this result. Remove only what the job proved to own, then say so.
        if (verdict.state !== "unchanged") {
          await this.writeChat(params, this.withoutOwned(chat, backupChat, params.operation, verdict.ownedFrom));
        }
        throw new GenerationEmptyReplyError(params.operation);
      }
      if (attempt < this.saveConfirmAttempts && this.saveConfirmDelayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, this.saveConfirmDelayMs));
      }
    }
    throw new GenerationUncertainError(`网页报告已完成，但无法确认酒馆已保存：${lastProblem}`);
  }
}
