import { describe, expect, it, vi } from "vitest";
import type { TurnRecord } from "../src/core/models/index";
import type { AppServices } from "../src/plugin/build-services";
import { registerHandlers, type BotInstanceContext } from "../src/delivery/telegram/handlers";
import { decodeRetryCallback, renderRetryKeyboard } from "../src/delivery/telegram/retry";
import { GenerationRegistry } from "../src/core/services/generation-registry";
import { buildSessionKey } from "../src/shared/utils/ids";

describe("Telegram manual retry", () => {
  it("renders and decodes a compact retry button", () => {
    expect(renderRetryKeyboard(42).inline_keyboard.flat()).toEqual([
      { text: "🔄 重试生成", callback_data: "retry:42" },
    ]);
    expect(decodeRetryCallback("retry:42")).toEqual({ recordId: 42 });
    expect(decodeRetryCallback("retry:0")).toBeNull();
    expect(decodeRetryCallback("retry:nope")).toBeNull();
  });

  it("only regenerates after the failed-turn retry button is clicked and consumes that button", async () => {
    const callbacks = new Map<string, (ctx: any) => Promise<void>>();
    const bot = {
      command: vi.fn(),
      on: vi.fn((name: string, handler: (ctx: any) => Promise<void>) => {
        callbacks.set(name, handler);
      }),
    };

    const sessionKey = buildSessionKey("card.png", "chat");
    const turns = new Map<number, TurnRecord>();
    turns.set(42, {
      id: 42,
      accountId: "account",
      channel: "telegram",
      sessionKey,
      clientTurnId: "123",
      requestId: "req-old",
      traceId: "req-old",
      operation: "telegram_send_stream",
      status: "failed",
      errorMessage: "酒馆网页生成失败：Got response status 502",
      externalRefs: {
        chatId: "99",
        userMessageId: 123,
        retryText: "问题",
        retryMessageId: 700,
        botMessageIds: [],
        characterAvatar: "card.png",
        characterName: "角色",
        chatFile: "chat",
      },
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      revokedAt: null,
    });

    let nextTurnId = 43;
    const turnRepository = {
      getTurnRecordById: vi.fn((id: number) => turns.get(id) ?? null),
      listLatestActiveTurnRecords: vi.fn(() => [...turns.values()]
        .filter((turn) => !turn.revokedAt)
        .sort((a, b) => b.id - a.id)),
      createTurnRecord: vi.fn((params: any) => {
        const id = nextTurnId++;
        turns.set(id, {
          id,
          accountId: params.accountId,
          channel: params.channel,
          sessionKey: params.sessionKey,
          clientTurnId: params.clientTurnId ?? null,
          requestId: params.requestId ?? null,
          traceId: params.traceId ?? null,
          operation: params.operation ?? null,
          status: params.status ?? "completed",
          errorMessage: params.errorMessage ?? null,
          externalRefs: params.externalRefs ?? {},
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          revokedAt: null,
        });
        return id;
      }),
      updateTurnExternalRefs: vi.fn((id: number, externalRefs: Record<string, unknown>) => {
        const turn = turns.get(id);
        if (turn) turn.externalRefs = externalRefs;
      }),
      updateTurnRecord: vi.fn((id: number, params: any) => {
        const turn = turns.get(id);
        if (!turn) return;
        Object.assign(turn, {
          ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
          ...(params.traceId !== undefined ? { traceId: params.traceId } : {}),
          ...(params.operation !== undefined ? { operation: params.operation } : {}),
          ...(params.status !== undefined ? { status: params.status } : {}),
          ...(params.errorMessage !== undefined ? { errorMessage: params.errorMessage } : {}),
          ...(params.externalRefs !== undefined ? { externalRefs: params.externalRefs } : {}),
        });
      }),
    };

    const activeSession = {
      activeCharacterAvatar: "card.png",
      activeCharacterName: "角色",
      activeChatFile: "chat",
      activeModelOverride: null,
    };
    const conversationService = {
      sendMessageStream: vi.fn(async () => ({
        replyText: "角色回复",
        latestRecord: null,
        mvuStatus: null,
      })),
    };
    const sender = {
      reply: vi.fn(async () => ({ message_id: 800 })),
      isDegraded: vi.fn(() => false),
      editText: vi.fn(async () => undefined),
      sendText: vi.fn(async () => ({ message_id: 801 })),
      deleteMessage: vi.fn(async () => undefined),
      markRoundCompleted: vi.fn(),
    };

    const generationRegistry = new GenerationRegistry();
    const deps = {
      accountConfigService: {
        isTelegramUserAllowed: vi.fn(() => true),
        linkTelegramIdentity: vi.fn(),
        getPromptMode: vi.fn(() => "compact"),
      },
      generationRegistry,
      sessionService: {
        getActiveSession: vi.fn(() => activeSession),
        requireActiveSession: vi.fn(() => activeSession),
      },
      conversationService,
      repositories: { turnRepository },
    } as unknown as AppServices;
    const botCtx = {
      accountId: "account",
      config: {
        pageSize: 8,
        tgStreamMinRenderIntervalMs: 5000,
        tgStreamMinDeltaChars: 700,
        tgStreamFirstRenderMinChars: 300,
        tgStreamHardChunkSize: 3200,
        tgStreamProgressSingleMessageOnly: true,
        tgDisableProgressWhenDegraded: true,
      },
      sender,
    } as unknown as BotInstanceContext;

    registerHandlers(bot as never, deps, botCtx);
    const callbackHandler = callbacks.get("callback_query:data");
    expect(callbackHandler).toBeTypeOf("function");

    const ctx = {
      from: { id: 555 },
      chat: { id: 99 },
      callbackQuery: {
        id: "callback-1",
        data: "retry:42",
        message: { message_id: 700 },
      },
      answerCallbackQuery: vi.fn(async () => undefined),
      editMessageReplyMarkup: vi.fn(async () => undefined),
    };

    expect(conversationService.sendMessageStream).not.toHaveBeenCalled();
    await callbackHandler!(ctx);
    // generation runs detached from the update loop; wait for the run to settle before asserting on it
    await generationRegistry.whenIdle();

    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "正在重试生成" });
    expect(ctx.editMessageReplyMarkup).toHaveBeenCalledWith({ reply_markup: { inline_keyboard: [] } });
    expect(conversationService.sendMessageStream).toHaveBeenCalledTimes(1);
    expect(conversationService.sendMessageStream).toHaveBeenCalledWith(expect.objectContaining({
      accountId: "account",
      avatar: "card.png",
      chatFile: "chat",
      text: "问题",
    }));
    expect(turnRepository.createTurnRecord).toHaveBeenCalledWith(expect.objectContaining({
      clientTurnId: "retry:42:callback-1",
      externalRefs: expect.objectContaining({
        userMessageId: 123,
        retryText: "问题",
      }),
    }));
    expect(turns.get(42)?.externalRefs.retryConsumedAt).toEqual(expect.any(String));

    await callbackHandler!(ctx);
    expect(conversationService.sendMessageStream).toHaveBeenCalledTimes(1);
    expect(ctx.answerCallbackQuery).toHaveBeenLastCalledWith({
      text: "这个重试操作已失效，请使用当前会话最新的失败消息",
    });
  });
});
