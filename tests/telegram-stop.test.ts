import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppServices } from "../src/plugin/build-services";
import { registerHandlers, type BotInstanceContext } from "../src/delivery/telegram/handlers";
import { decodeStopCallback, renderStopKeyboard } from "../src/delivery/telegram/stop";
import { GenerationRegistry } from "../src/core/services/generation-registry";
import {
  GenerationCancelledError,
  GenerationUncertainError,
} from "../src/core/services/generation-errors";
import { TurnTailMismatchError } from "../src/core/services/chat-edit-service";
import { createSqlitePersistence } from "../src/infra/persistence/sqlite-store";
import { buildSessionKey } from "../src/shared/utils/ids";

type Handler = (ctx: any) => Promise<void>;

const session = {
  activeCharacterAvatar: "card.png",
  activeCharacterName: "角色",
  activeChatFile: "chat",
  activeModelOverride: null,
};
const sessionKey = buildSessionKey("card.png", "chat");

let tmpDir: string;
let persistence: ReturnType<typeof createSqlitePersistence>;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "st-im-bridge-tg-"));
  persistence = createSqlitePersistence(path.join(tmpDir, "app.db"));
});

afterEach(() => {
  persistence.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface PendingGeneration {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  signal: AbortSignal | undefined;
}

function createHarness(options: {
  accountId?: string;
  registry?: GenerationRegistry;
  mode?: "web" | "direct";
  relaySupportsCancel?: boolean;
  generation?: "pending" | ((params: any) => Promise<unknown>);
} = {}) {
  const accountId = options.accountId ?? "account";
  const registry = options.registry ?? new GenerationRegistry();
  const commands = new Map<string, Handler>();
  const events = new Map<string, Handler>();
  const bot = {
    command: vi.fn((names: string | string[], handler: Handler) => {
      for (const name of Array.isArray(names) ? names : [names]) commands.set(name, handler);
    }),
    on: vi.fn((name: string, handler: Handler) => { events.set(name, handler); }),
  };

  const pending: PendingGeneration[] = [];
  const sendMessageStream = vi.fn((params: any) => {
    if (typeof options.generation === "function") return options.generation(params);
    return new Promise((resolve, reject) => {
      pending.push({ resolve, reject, signal: params.signal });
      void params.onProgress?.({ type: "started", sessionKey });
      params.signal?.addEventListener("abort", () => reject(new GenerationCancelledError("none", "user")));
    });
  });

  let nextMessageId = 700;
  const sender = {
    reply: vi.fn(async () => ({ message_id: nextMessageId++ })),
    sendText: vi.fn(async () => ({ message_id: nextMessageId++ })),
    editText: vi.fn(async () => undefined),
    deleteMessage: vi.fn(async () => undefined),
    isDegraded: vi.fn(() => false),
    markRoundCompleted: vi.fn(),
  };

  const chatEditService = {
    getLastTurn: vi.fn(async () => ({ userMessage: null, assistantMessage: null })),
    deleteLastTurn: vi.fn(async () => ({ removed: { userMessage: null, assistantMessage: null }, latestRecord: null })),
    deleteLastTurns: vi.fn(async () => ({ removed: [], latestRecord: null })),
    editLatestUserMessage: vi.fn(async () => ({ swipeIndex: 0, swipeCount: 1 })),
    regenerateLastReply: vi.fn(),
    replaceLastReplySwipe: vi.fn(),
  };

  const deps = {
    accountConfigService: {
      isTelegramUserAllowed: vi.fn(() => true),
      linkTelegramIdentity: vi.fn(),
      getPromptMode: vi.fn(() => (options.mode === "web" ? "web" : "compact")),
    },
    sessionService: {
      getActiveSession: vi.fn(() => session),
      requireActiveSession: vi.fn(() => session),
    },
    conversationService: { sendMessageStream },
    chatEditService,
    webRelayService: {
      getStatus: vi.fn(() => ({ supportsCancel: options.relaySupportsCancel ?? true })),
    },
    generationRegistry: registry,
    repositories: { turnRepository: persistence.turnRepository },
  } as unknown as AppServices;

  const botCtx = {
    accountId,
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

  const message = (messageId: number, text: string, chatId = 99) =>
    events.get("message:text")!({ from: { id: 555 }, chat: { id: chatId }, message: { text, message_id: messageId } });
  const command = (name: string, text = `/${name}`, chatId = 99) =>
    commands.get(name)!({ from: { id: 555 }, chat: { id: chatId }, message: { text, message_id: 1 } });
  const callback = (data: string, messageId: number, chatId = 99) => {
    const ctx = {
      from: { id: 555 },
      chat: { id: chatId },
      callbackQuery: { id: `cb-${Math.random()}`, data, message: { message_id: messageId } },
      answerCallbackQuery: vi.fn(async () => undefined),
      editMessageReplyMarkup: vi.fn(async () => undefined),
    };
    return { ctx, run: events.get("callback_query:data")!(ctx) };
  };
  const edited = (messageId: number, text: string, chatId = 99) =>
    events.get("edited_message:text")!({
      from: { id: 555 },
      chat: { id: chatId },
      editedMessage: { message_id: messageId, text, edit_date: 1_700_000_000 },
    });

  const replies = () => sender.reply.mock.calls.map((call: unknown[]) => String(call[1]));
  const edits = () => sender.editText.mock.calls.map((call: unknown[]) => ({
    messageId: call[2] as number,
    text: String(call[3]),
    options: (call[4] ?? {}) as { replyMarkup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> } },
  }));
  const turn = (id: number) => persistence.turnRepository.getTurnRecordById(id)!;
  const activeRun = () => registry.listForChat(accountId, "99")[0]!;

  return {
    accountId, registry, deps, sender, chatEditService, sendMessageStream, pending,
    message, command, callback, edited, replies, edits, turn, activeRun,
  };
}

const stopCallbackData = (data: string | undefined): boolean => Boolean(data && data.startsWith("gs:"));

describe("responsive control path and /stop", () => {
  it("returns from the update handler while generating, so /stop is processed and reaches the active run", async () => {
    const h = createHarness();

    await h.message(123, "你好"); // grammY would be blocked here for the whole generation if this awaited it
    await vi.waitFor(() => expect(h.sendMessageStream).toHaveBeenCalledTimes(1));
    const run = h.activeRun();
    expect(run.state).toBe("running");
    expect(h.pending[0]!.signal!.aborted).toBe(false);

    // the placeholder carries the Stop button bound to this run
    const placeholderOptions = (h.sender.reply.mock.calls[0] as unknown[])[2] as { replyMarkup: { inline_keyboard: Array<Array<{ callback_data: string }>> } };
    expect(placeholderOptions.replyMarkup.inline_keyboard[0]![0]!.callback_data).toBe(`gs:${run.id}`);

    await h.command("stop"); // returns promptly even though a generation is pending
    expect(h.pending[0]!.signal!.aborted).toBe(true);
    expect(h.replies().some((text) => text.includes("已请求停止 1 个生成任务"))).toBe(true);

    await h.registry.whenIdle();
    const turnId = run.turnRecordId!;
    expect(h.turn(turnId).status).toBe("cancelled");
    const finalEdit = h.edits().find((edit) => edit.messageId === run.progressMessageId && edit.text.includes("已停止生成"));
    expect(finalEdit?.text).toContain("本次没有保存任何内容");
    // terminal edit has no markup, which removes the Stop button
    expect(finalEdit?.options.replyMarkup).toBeUndefined();
    expect(h.registry.hasActive("account", sessionKey)).toBe(false);
  });

  it("answers /stop with 'nothing to stop' when no generation is running", async () => {
    const h = createHarness();
    await h.command("stop");
    expect(h.replies()).toContain("当前没有正在生成的回复。");
  });

  it("the Stop button stops exactly its own run and settles it", async () => {
    const h = createHarness();
    await h.message(123, "你好");
    await vi.waitFor(() => expect(h.sendMessageStream).toHaveBeenCalled());
    const run = h.activeRun();

    const { ctx, run: handled } = h.callback(`gs:${run.id}`, run.progressMessageId!);
    await handled;

    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "正在停止…" });
    expect(h.pending[0]!.signal!.aborted).toBe(true);
    await h.registry.whenIdle();
    expect(h.turn(run.turnRecordId!).status).toBe("cancelled");
  });

  it("ignores stop buttons from another chat, another account, a stale message or a settled run", async () => {
    const h = createHarness();
    const other = createHarness({ accountId: "account-b", registry: h.registry });
    await h.message(123, "你好");
    await vi.waitFor(() => expect(h.sendMessageStream).toHaveBeenCalled());
    const run = h.activeRun();
    const data = `gs:${run.id}`;

    for (const attempt of [
      h.callback(data, run.progressMessageId!, 100),        // another Telegram chat
      other.callback(data, run.progressMessageId!),         // another account's bot
      h.callback(data, run.progressMessageId! + 50),        // not the progress message
    ]) {
      await attempt.run;
      expect(attempt.ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "这次生成已经结束，或不属于当前对话" });
    }
    expect(h.pending[0]!.signal!.aborted).toBe(false);
    expect(run.state).toBe("running");

    const own = h.callback(data, run.progressMessageId!);
    await own.run;
    await h.registry.whenIdle();
    const late = h.callback(data, run.progressMessageId!);
    await late.run;
    expect(late.ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "这次生成已经结束，或不属于当前对话" });
    expect(decodeStopCallback("gs:zzzzzzzz")).toBeNull();
    expect(renderStopKeyboard("0123abcd").inline_keyboard[0]![0]!.callback_data).toBe("gs:0123abcd");
  });

  it("/stop never touches another account's or another chat's run", async () => {
    const h = createHarness();
    const other = createHarness({ accountId: "account-b", registry: h.registry });
    await other.message(321, "别人的消息");
    await vi.waitFor(() => expect(other.sendMessageStream).toHaveBeenCalled());

    await h.command("stop"); // account "account" has nothing running
    expect(other.pending[0]!.signal!.aborted).toBe(false);
    expect(h.replies()).toContain("当前没有正在生成的回复。");

    await other.command("stop");
    expect(other.pending[0]!.signal!.aborted).toBe(true);
    await h.registry.whenIdle();
  });

  it("refuses to pretend to stop a web generation when the relay page is too old to cancel", async () => {
    const h = createHarness({ mode: "web", relaySupportsCancel: false });
    await h.message(123, "你好");
    await vi.waitFor(() => expect(h.sendMessageStream).toHaveBeenCalled());
    const run = h.activeRun();

    await h.command("stop");
    const button = h.callback(`gs:${run.id}`, run.progressMessageId!);
    await button.run;

    expect(h.pending[0]!.signal!.aborted).toBe(false);
    expect(h.replies().some((text) => text.includes("版本较旧"))).toBe(true);
    expect(button.ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "网页中继版本过旧，无法停止这次生成" });

    h.pending[0]!.resolve({ replyText: "照常完成", latestRecord: { messageId: "m1", turnId: "turn-1" }, mvuStatus: null });
    await h.registry.whenIdle();
    expect(h.turn(run.turnRecordId!).status).toBe("completed");
  });

  it("queues a message sent during a generation and /stop settles every run of the chat", async () => {
    const h = createHarness();
    await h.message(123, "第一条");
    await vi.waitFor(() => expect(h.sendMessageStream).toHaveBeenCalledTimes(1));
    await h.message(124, "第二条");
    await vi.waitFor(() => expect(h.sendMessageStream).toHaveBeenCalledTimes(2));

    expect(h.registry.listForChat("account", "99")).toHaveLength(2);
    expect(h.replies().some((text) => text.includes("已排队（前面还有 1 个任务）"))).toBe(true);

    await h.command("stop");
    await h.registry.whenIdle();
    expect(h.pending.every((entry) => entry.signal!.aborted)).toBe(true);
  });

  it("refuses new generations once a session already has the maximum queued", async () => {
    const h = createHarness();
    for (let index = 0; index < 4; index += 1) {
      await h.message(200 + index, `消息${index}`);
      await vi.waitFor(() => expect(h.sendMessageStream).toHaveBeenCalledTimes(index + 1));
    }
    await h.message(300, "一条太多");
    expect(h.replies().some((text) => text.includes("排队的生成任务过多"))).toBe(true);
    expect(h.sendMessageStream).toHaveBeenCalledTimes(4);
    await h.command("stop");
    await h.registry.whenIdle();
  });

  it("shutdown stops the run with a clear message and keeps nothing running", async () => {
    const h = createHarness();
    await h.message(123, "你好");
    await vi.waitFor(() => expect(h.sendMessageStream).toHaveBeenCalled());
    const run = h.activeRun();

    expect(await h.registry.closeAccount("account", 2_000)).toBe(0);

    expect(h.turn(run.turnRecordId!).status).toBe("cancelled");
    expect(h.edits().some((edit) => edit.text.includes("机器人正在停止"))).toBe(true);
    await h.message(124, "关停期间");
    expect(h.replies().some((text) => text.includes("正在停止"))).toBe(true);
    expect(h.sendMessageStream).toHaveBeenCalledTimes(1);
  });
});

describe("terminal states of a generation", () => {
  it("normal completion still records the turn with its tail fingerprint and replaces the Stop button", async () => {
    const h = createHarness({
      generation: async () => ({
        replyText: "角色回复",
        latestRecord: { messageId: "tail-1", turnId: "turn-1" },
        mvuStatus: null,
      }),
    });
    await h.message(123, "你好");
    await h.registry.whenIdle();

    const record = persistence.turnRepository.findTelegramSendByMessage({ accountId: "account", chatId: "99", messageId: "123" })!;
    expect(record.status).toBe("completed");
    expect(record.externalRefs).toMatchObject({ latestMessageId: "tail-1", latestTurnId: "turn-1", userMessageId: 123 });
    const finalEdits = h.edits().filter((edit) => edit.text.includes("角色回复"));
    expect(finalEdits.length).toBeGreaterThan(0);
    for (const edit of finalEdits) {
      const buttons = (edit.options.replyMarkup?.inline_keyboard ?? []).flat();
      expect(buttons.some((button) => stopCallbackData(button.callback_data))).toBe(false);
    }
  });

  it("a settled failure offers a manual retry and removes the dead Stop button", async () => {
    const h = createHarness({ generation: async () => { throw new Error("酒馆网页生成失败：502"); } });
    await h.message(123, "你好");
    await h.registry.whenIdle();

    const record = persistence.turnRepository.findTelegramSendByMessage({ accountId: "account", chatId: "99", messageId: "123" })!;
    expect(record.status).toBe("failed");
    const failure = h.sender.reply.mock.calls.find((call: unknown[]) => String(call[1]).includes("生成失败：酒馆网页生成失败：502"));
    expect(failure).toBeTruthy();
    expect(JSON.stringify((failure![2] as { replyMarkup: unknown }).replyMarkup)).toContain(`retry:${record.id}`);
    expect(h.edits().some((edit) => edit.text === "生成未完成。")).toBe(true);
  });

  it("an uncertain outcome is never auto-retried: no retry button, status 'uncertain', clear guidance", async () => {
    const h = createHarness({ generation: async () => { throw new GenerationUncertainError("网页中继失去连接"); } });
    await h.message(123, "你好");
    await h.registry.whenIdle();

    const record = persistence.turnRepository.findTelegramSendByMessage({ accountId: "account", chatId: "99", messageId: "123" })!;
    expect(record.status).toBe("uncertain");
    const notice = h.edits().find((edit) => edit.text.includes("无法确认酒馆中的最终结果"));
    expect(notice?.text).toContain("不会自动回滚、采用或重试");
    expect(h.replies().some((text) => text.startsWith("生成失败"))).toBe(false);

    // an uncertain turn is not a revoke/edit target
    const latest = persistence.turnRepository.listLatestActiveTurnRecords({
      accountId: "account", channel: "telegram", sessionKey, limit: 5,
    });
    expect(latest).toHaveLength(0);
  });

  it("a stop that kept a partial reply records it as a real turn so it can be verified later", async () => {
    const h = createHarness({
      generation: async () => { throw new GenerationCancelledError("partial_reply", "user", "说到一半的话"); },
    });
    h.chatEditService.getLastTurn.mockResolvedValue({
      userMessage: null,
      assistantMessage: { messageId: "partial-tail", turnId: "turn-2" },
    } as never);
    await h.message(123, "你好");
    await h.registry.whenIdle();

    const record = persistence.turnRepository.findTelegramSendByMessage({ accountId: "account", chatId: "99", messageId: "123" })!;
    expect(record.status).toBe("completed");
    expect(record.externalRefs).toMatchObject({ stoppedPartial: true, latestMessageId: "partial-tail", latestTurnId: "turn-2" });
    expect(h.edits().some((edit) => edit.text.includes("说到一半的话"))).toBe(true);
    expect(h.replies().some((text) => text.includes("酒馆已保留停止前生成的部分回复"))).toBe(true);
  });

  it("a stop that arrives after the reply was already saved keeps the reply and says so", async () => {
    const h = createHarness({
      generation: async (params) => {
        // the stop request lands, but generation still resolved with a saved reply (cancel race lost)
        h.registry.requestStop({ accountId: "account", telegramChatId: "99", requestedBy: "555" });
        void params;
        return { replyText: "已经生成完的回复", latestRecord: { messageId: "tail-9", turnId: "turn-9" }, mvuStatus: null };
      },
    });
    await h.message(123, "你好");
    await h.registry.whenIdle();

    expect(persistence.turnRepository.findTelegramSendByMessage({ accountId: "account", chatId: "99", messageId: "123" })!.status)
      .toBe("completed");
    expect(h.replies().some((text) => text.includes("停止请求到达时回复已经生成并保存完毕"))).toBe(true);
  });
});

describe("Telegram update redelivery", () => {
  it("never runs the same account + chat + message twice", async () => {
    const h = createHarness();
    await h.message(123, "你好");
    await vi.waitFor(() => expect(h.sendMessageStream).toHaveBeenCalledTimes(1));

    await h.message(123, "你好"); // redelivered while running
    await h.command("stop");
    await h.registry.whenIdle();
    await h.message(123, "你好"); // redelivered after it finished
    await h.registry.whenIdle();

    expect(h.sendMessageStream).toHaveBeenCalledTimes(1);
  });

  it("treats the same message id in another Telegram chat, or a new message with the same text, as new work", async () => {
    const h = createHarness({ generation: async () => ({ replyText: "ok", latestRecord: null, mvuStatus: null }) });
    await h.message(123, "你好");
    await h.message(123, "你好", 100);
    await h.message(124, "你好");
    await h.registry.whenIdle();
    expect(h.sendMessageStream).toHaveBeenCalledTimes(3);
  });

  it("after a restart an interrupted turn is not regenerated and the user is told why", async () => {
    const before = createHarness();
    await before.message(123, "你好");
    await vi.waitFor(() => expect(before.sendMessageStream).toHaveBeenCalled());
    const turnId = before.activeRun().turnRecordId!;

    // process dies: pending record is swept on startup, a new process/registry/bot is created
    persistence.turnRepository.recoverInterruptedTurns();
    expect(before.turn(turnId).status).toBe("interrupted");
    const after = createHarness();
    await after.message(123, "你好"); // Telegram redelivers the unacknowledged update

    expect(after.sendMessageStream).not.toHaveBeenCalled();
    expect(after.replies().some((text) => text.includes("上次重启时被中断") && text.includes("不会自动重新生成"))).toBe(true);

    // an explicit new send of the same text is a different Telegram message and runs normally
    await after.message(124, "你好");
    await vi.waitFor(() => expect(after.sendMessageStream).toHaveBeenCalledTimes(1));
    await after.registry.closeAccount("account", 1_000);
    await before.registry.closeAccount("account", 1_000);
  });
});

function seedCompletedTurn(overrides: Record<string, unknown> = {}) {
  return persistence.turnRepository.createTurnRecord({
    accountId: "account",
    channel: "telegram",
    sessionKey,
    clientTurnId: "50",
    operation: "telegram_send_stream",
    status: "completed",
    externalRefs: {
      chatId: "99",
      userMessageId: 50,
      botMessageIds: [900],
      latestMessageId: "abc",
      latestTurnId: "turn-1",
      retryText: "问题",
      ...overrides,
    },
  });
}

describe("revoke / edit / undo against a changed ST tail", () => {
  it("revokes the recorded turn only after the ST tail was verified", async () => {
    const h = createHarness();
    const id = seedCompletedTurn();

    await h.command("revoke");

    expect(h.chatEditService.deleteLastTurn).toHaveBeenCalledWith(expect.objectContaining({
      expect: { latestMessageId: "abc" },
    }));
    expect(h.turn(id).revokedAt).not.toBeNull();
    expect(h.edits().some((edit) => edit.messageId === 900 && edit.text === "已撤回")).toBe(true);
  });

  it("reports a conflict and leaves the record and the Telegram message untouched when ST moved on", async () => {
    const h = createHarness();
    const id = seedCompletedTurn();
    h.chatEditService.deleteLastTurn.mockRejectedValue(new TurnTailMismatchError("酒馆当前的聊天末尾已不是这条记录对应的那一轮"));

    await h.command("revoke");

    expect(h.turn(id).revokedAt).toBeNull();
    expect(h.edits().some((edit) => edit.text === "已撤回")).toBe(false);
    expect(h.replies().some((text) => text.startsWith("⚠️ 没有撤回：") && text.includes("不是这条记录对应的那一轮"))).toBe(true);
  });

  it("syncs a Telegram edit only when the ST tail still matches, otherwise reports a conflict", async () => {
    const h = createHarness();
    const id = seedCompletedTurn();

    await h.edited(50, "改后的问题");
    expect(h.chatEditService.editLatestUserMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: "改后的问题",
      expect: { latestMessageId: "abc" },
    }));
    expect(h.turn(id).externalRefs.editedUserMessageAt).toEqual(expect.any(String));

    const second = createHarness();
    const conflicted = seedCompletedTurn({ userMessageId: 51 });
    second.chatEditService.editLatestUserMessage.mockRejectedValue(new TurnTailMismatchError("酒馆当前的聊天末尾已不是这条记录对应的那一轮"));
    await second.edited(51, "不该写入");
    expect(second.turn(conflicted).externalRefs.editedUserMessageAt).toBeUndefined();
    expect(second.replies().some((text) => text.startsWith("⚠️ 未同步这次编辑："))).toBe(true);
  });

  it("explicit /undo still deletes the last turns, but only marks bridge records whose tail was really removed", async () => {
    const h = createHarness();
    const owned = seedCompletedTurn();
    const other = seedCompletedTurn({ latestMessageId: "not-removed", userMessageId: 77 });
    h.chatEditService.deleteLastTurns.mockResolvedValue({
      removed: [{
        userMessage: { messageId: "u1", turnId: "turn-1", speaker: "用户", text: "问题", sendDate: null, isUser: true },
        assistantMessage: { messageId: "not-removed-yet", turnId: "turn-1", speaker: "角色", text: "回答", sendDate: null, isUser: false },
      }],
      latestRecord: null,
    } as never);

    await h.command("undo", "/undo");

    expect(h.chatEditService.deleteLastTurns).toHaveBeenCalledTimes(1);
    expect(h.chatEditService.deleteLastTurns.mock.calls[0]![0]).not.toHaveProperty("expect");
    expect(h.turn(owned).revokedAt).toBeNull();
    expect(h.turn(other).revokedAt).toBeNull();
    expect(h.replies().some((text) => text.includes("没有被标记为已撤回"))).toBe(true);
  });

  it("explicit /undo marks the record whose recorded tail matches the deleted assistant message", async () => {
    const h = createHarness();
    const owned = seedCompletedTurn();
    h.chatEditService.deleteLastTurns.mockResolvedValue({
      removed: [{
        userMessage: { messageId: "u1", turnId: "turn-1", speaker: "用户", text: "问题", sendDate: null, isUser: true },
        assistantMessage: { messageId: "abc", turnId: "turn-1", speaker: "角色", text: "回答", sendDate: null, isUser: false },
      }],
      latestRecord: null,
    } as never);
    await h.command("undo", "/undo");
    expect(h.turn(owned).revokedAt).not.toBeNull();
  });

  it("refuses revoke, undo, edit-sync and redo while a generation owns the session", async () => {
    const h = createHarness();
    seedCompletedTurn();
    await h.message(123, "新的一条");
    await vi.waitFor(() => expect(h.sendMessageStream).toHaveBeenCalled());

    await h.command("revoke");
    await h.command("undo", "/undo");
    await h.edited(123, "编辑正在生成的这条"); // the running turn is the latest Telegram turn
    await h.edited(50, "编辑旧的一条");        // a stale target is refused as well
    await h.command("redo");

    expect(h.chatEditService.deleteLastTurn).not.toHaveBeenCalled();
    expect(h.chatEditService.deleteLastTurns).not.toHaveBeenCalled();
    expect(h.chatEditService.editLatestUserMessage).not.toHaveBeenCalled();
    expect(h.chatEditService.regenerateLastReply).not.toHaveBeenCalled();
    expect(h.chatEditService.replaceLastReplySwipe).not.toHaveBeenCalled();
    const text = h.replies().join("\n");
    expect(text).toContain("请先 /stop 或等待完成后再撤回");
    expect(text).toContain("请先 /stop 或等待完成后再删除");
    expect(text).toContain("当前回复仍在生成，请生成完成后再编辑最新消息");
    expect(text).toContain("只支持编辑当前会话最新一轮的用户消息");
    expect(text).toContain("当前回复正在处理，请完成后再试，或先 /stop");

    await h.command("stop");
    await h.registry.whenIdle();
  });
});

describe("run bookkeeping survives Telegram API failures", () => {
  it("never leaves a swipe/regenerate run registered when answering the callback query fails", async () => {
    const h = createHarness();
    const id = seedCompletedTurn({ swipeControlMessageId: 900, swipeIndex: 0, swipeCount: 1 });
    h.chatEditService.replaceLastReplySwipe.mockRejectedValue(new GenerationCancelledError("none", "user"));
    const { ctx, run } = h.callback(`sw:${id}:r`, 900);
    ctx.answerCallbackQuery.mockRejectedValue(new Error("query is too old"));

    await run;
    await h.registry.whenIdle();

    expect(h.registry.hasActive("account", sessionKey)).toBe(false);
    expect(h.chatEditService.replaceLastReplySwipe).toHaveBeenCalledTimes(1);
  });
});
