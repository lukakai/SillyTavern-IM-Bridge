/**
 * Telegram delivery for blank / empty generations, driven through the REAL ConversationService and ChatEditService
 * (only ST, the relay page and Telegram's API are stubbed). Proves what is actually SENT and RECORDED:
 * the previous turn's reply must never be delivered or re-recorded as the result of a generation that produced nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CharacterCardDetails, ChatMessage, StGenerationSettings } from "../src/core/models/index";
import type { AppServices } from "../src/plugin/build-services";
import { registerHandlers, type BotInstanceContext } from "../src/delivery/telegram/handlers";
import { ChatEditService } from "../src/core/services/chat-edit-service";
import { fnv1a32 } from "../src/core/services/chat-reconcile";
import { ConversationService } from "../src/core/services/conversation-service";
import { GenerationRegistry } from "../src/core/services/generation-registry";
import { SessionTaskQueue } from "../src/core/services/session-task-queue";
import type { WebRelayCompletion, WebRelayService } from "../src/core/services/web-relay-service";
import { createSqlitePersistence } from "../src/infra/persistence/sqlite-store";
import { pickLatestDialogueRecord } from "../src/infra/st/st-chat-mapper";
import { buildSessionKey } from "../src/shared/utils/ids";
import { JOB, owned, proofFor } from "./helpers/proof";

type Handler = (ctx: any) => Promise<void>;

const OLD = "上一轮的回复SENTINEL";
const session = { activeCharacterAvatar: "card.png", activeCharacterName: "角色", activeChatFile: "chat", activeModelOverride: null };
const sessionKey = buildSessionKey("card.png", "chat");

const settings: StGenerationSettings = {
  username: "用户", chatCompletionSource: "custom", model: "model", customUrl: "",
  customPromptPostProcessing: "", temperature: 1, topP: 1, maxTokens: 1024,
};
const card: CharacterCardDetails = {
  avatar: "card.png", name: "角色", description: "", personality: "", scenario: "", firstMes: "开场",
  alternateGreetings: [], mesExample: "", systemPrompt: "", postHistoryInstructions: "",
  worldBookEntries: [], mvu: null, xuanxiang: null,
};

const header: ChatMessage = { chat_metadata: { note: "live" } };
const greeting: ChatMessage = { name: "角色", is_user: false, mes: "开场", send_date: "t0", extra: {} };
const oldQ: ChatMessage = { name: "用户", is_user: true, mes: "上一个问题", send_date: "t1", extra: {} };
const oldA: ChatMessage = { name: "角色", is_user: false, mes: OLD, send_date: "t2", extra: { keep: "me" } };
const original = (): ChatMessage[] => [structuredClone(header), greeting, oldQ, oldA].map((m) => structuredClone(m));

let tmpDir: string;
let persistence: ReturnType<typeof createSqlitePersistence>;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "st-im-bridge-blank-"));
  persistence = createSqlitePersistence(path.join(tmpDir, "app.db"));
});
afterEach(() => {
  persistence.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

type PageBehavior = (backup: ChatMessage[], params: { operation: string; text?: string | null }) => { final: ChatMessage[]; operation: "send" | "regenerate"; extra?: Partial<WebRelayCompletion> };

function createHarness(options: { page?: PageBehavior; mode?: "web" | "compact"; directReply?: string } = {}) {
  let store = original();
  const commands = new Map<string, Handler>();
  const events = new Map<string, Handler>();
  const bot = {
    command: vi.fn((names: string | string[], handler: Handler) => { for (const n of Array.isArray(names) ? names : [names]) commands.set(n, handler); }),
    on: vi.fn((name: string, handler: Handler) => { events.set(name, handler); }),
  };

  const stClient = {
    getGenerationSettings: vi.fn(async () => structuredClone(settings)),
    getCharacterCard: vi.fn(async () => structuredClone(card)),
    getChatMessages: vi.fn(async () => structuredClone(store)),
    saveChat: vi.fn(async ({ chat }: { chat: ChatMessage[] }) => { store = structuredClone(chat); }),
    generateChatReplyStream: vi.fn(async () => ({ choices: [{ message: { content: options.directReply ?? "" } }] })),
  };
  const webRelay = {
    getStatus: vi.fn(() => ({ online: true, supportsCancel: true, supportsJobProof: true })),
    execute: vi.fn(async (params: { operation: string; text?: string | null }): Promise<WebRelayCompletion> => {
      const backup = structuredClone(store);
      const outcome = options.page!(backup, params);
      store = structuredClone(outcome.final);
      // A page that produced a real (non-blank, stamped) reply reports that reply's own position and hash. For a blank or
      // missing reply the hints stay deliberately STALE (previous reply) to prove the server never trusts them.
      const last = outcome.final.at(-1);
      const honest = last && !last.is_user && String(last.mes ?? "").trim() && (last.extra as Record<string, unknown> | undefined)?.imBridgeJob
        ? { messageIndex: outcome.final.length - 2, replyHash: fnv1a32(String(last.mes)), replyLength: String(last.mes).length }
        : {};
      return {
        jobId: JOB,
        proof: proofFor(backup, outcome.final, outcome.operation),
        // what a stale relay page would report: the latest NON-EMPTY assistant, i.e. the previous reply
        messageIndex: 2,
        chatId: "chat",
        characterAvatar: "card.png",
        replyHash: fnv1a32(OLD),
        replyLength: OLD.length,
        cancelled: false,
        cancelReason: null,
        stopApplied: false,
        neverStarted: false,
        cancelRaceLost: false,
        ...honest,
        ...outcome.extra,
      };
    }),
  } as unknown as WebRelayService;

  const queue = new SessionTaskQueue();
  const conversation = new ConversationService(
    stClient as never, queue, () => options.mode ?? "web", webRelay, { saveConfirmAttempts: 2, saveConfirmDelayMs: 0 },
  );
  const chatEdit = new ChatEditService(stClient as never, conversation, queue, {} as never);
  const registry = new GenerationRegistry();

  const deps = {
    accountConfigService: {
      isTelegramUserAllowed: vi.fn(() => true),
      linkTelegramIdentity: vi.fn(),
      getPromptMode: vi.fn(() => options.mode ?? "web"),
    },
    sessionService: { getActiveSession: vi.fn(() => session), requireActiveSession: vi.fn(() => session) },
    conversationService: conversation,
    chatEditService: chatEdit,
    webRelayService: webRelay,
    generationRegistry: registry,
    repositories: { turnRepository: persistence.turnRepository },
  } as unknown as AppServices;

  const sent: Array<{ kind: string; text: string; options?: any }> = [];
  let nextMessageId = 700;
  const sender = {
    reply: vi.fn(async (_c: unknown, text: string, opts?: any) => { sent.push({ kind: "reply", text: String(text), options: opts }); return { message_id: nextMessageId++ }; }),
    sendText: vi.fn(async (_c: unknown, _chat: number, text: string, opts?: any) => { sent.push({ kind: "send", text: String(text), options: opts }); return { message_id: nextMessageId++ }; }),
    editText: vi.fn(async (_c: unknown, _chat: number, messageId: number, text: string, opts?: any) => { sent.push({ kind: `edit:${messageId}`, text: String(text), options: opts }); }),
    deleteMessage: vi.fn(async () => undefined),
    isDegraded: vi.fn(() => false),
    markRoundCompleted: vi.fn(),
  };
  const botCtx = {
    accountId: "account",
    config: { pageSize: 8, tgStreamMinRenderIntervalMs: 5000, tgStreamMinDeltaChars: 700, tgStreamFirstRenderMinChars: 300, tgStreamHardChunkSize: 3200, tgStreamProgressSingleMessageOnly: true, tgDisableProgressWhenDegraded: true },
    sender,
  } as unknown as BotInstanceContext;
  registerHandlers(bot as never, deps, botCtx);

  const message = (messageId: number, text: string) =>
    events.get("message:text")!({ from: { id: 555 }, chat: { id: 99 }, message: { text, message_id: messageId } });
  const command = (name: string) => commands.get(name)!({ from: { id: 555 }, chat: { id: 99 }, message: { text: `/${name}`, message_id: 1 } });

  return {
    registry, sent, sender, stClient, webRelay, message, command,
    store: () => structuredClone(store),
    setStore: (next: ChatMessage[]) => { store = structuredClone(next); },
    everythingSent: () => sent.map((entry) => entry.text).join("\n"),
    turn: (id: number) => persistence.turnRepository.getTurnRecordById(id)!,
    sendRecord: (messageId: number) => persistence.turnRepository.findTelegramSendByMessage({ accountId: "account", chatId: "99", messageId: String(messageId) })!,
  };
}

const finalSend = (...tail: ChatMessage[]): PageBehavior => (backup, params) => ({
  operation: "send",
  final: [...backup, owned({ name: "用户", is_user: true, mes: String(params.text ?? ""), send_date: "t3", extra: {} }), ...tail.map((m) => owned(m))],
});
const blankAssistant: ChatMessage = { name: "角色", is_user: false, mes: "", send_date: "t4", extra: {}, swipes: [""], swipe_id: 0 } as ChatMessage;

describe("normal send: a generation with no usable reply", () => {
  it("BLANK reply: nothing from the previous turn is sent, the failure is explained, the chat is cleaned, and a retry is offered", async () => {
    const h = createHarness({ page: finalSend(blankAssistant) });

    await h.message(123, "新问题");
    await h.registry.whenIdle();

    expect(h.everythingSent()).not.toContain(OLD);
    expect(h.everythingSent()).toContain("没有返回可用的回复");
    const record = h.sendRecord(123);
    expect(record.status).toBe("failed");
    expect(record.externalRefs.latestMessageId).toBeUndefined(); // no tail (old or new) is attached to this turn
    const failure = h.sent.find((entry) => entry.text.includes("没有返回可用的回复"))!;
    expect(JSON.stringify(failure.options?.reply_markup ?? failure.options?.replyMarkup)).toContain(`retry:${record.id}`);
    // the progress message no longer offers a Stop button
    expect(h.sent.some((entry) => entry.kind.startsWith("edit:") && entry.text === "生成未完成。")).toBe(true);
    // the job's own user message and blank assistant message are gone; the previous turn is untouched
    expect(h.store().slice(1)).toEqual(original().slice(1));
    expect(h.store()[0]).toEqual(header);
  });

  it("whitespace-only reply behaves the same", async () => {
    const h = createHarness({ page: finalSend({ ...blankAssistant, mes: " \n\t " }) });

    await h.message(123, "新问题");
    await h.registry.whenIdle();

    expect(h.everythingSent()).not.toContain(OLD);
    expect(h.sendRecord(123).status).toBe("failed");
    expect(h.store().slice(1)).toEqual(original().slice(1));
  });

  it("no assistant message at all: same outcome, user message removed so a retry cannot duplicate the turn", async () => {
    const h = createHarness({ page: finalSend() });

    await h.message(123, "新问题");
    await h.registry.whenIdle();

    expect(h.everythingSent()).not.toContain(OLD);
    expect(h.sendRecord(123).status).toBe("failed");
    expect(h.store().slice(1)).toEqual(original().slice(1));
  });

  it("RENDERER-EMPTY: a reply that is only a name prefix is saved in ST but has nothing to show; it is recorded against the NEW message, not the old one", async () => {
    const h = createHarness({ page: finalSend({ name: "角色", is_user: false, mes: "角色：", send_date: "t4", extra: {} }) });
    const oldTail = pickLatestDialogueRecord("card.png", "chat", original());

    await h.message(123, "新问题");
    await h.registry.whenIdle();

    expect(h.everythingSent()).not.toContain(OLD);
    expect(h.everythingSent()).toContain("没有可显示的正文");
    const record = h.sendRecord(123);
    expect(record.status).toBe("completed");
    const newTail = pickLatestDialogueRecord("card.png", "chat", h.store());
    expect(record.externalRefs.latestMessageId).toBe(newTail?.messageId);
    expect(record.externalRefs.latestMessageId).not.toBe(oldTail?.messageId);
    expect(record.externalRefs.emptyReply).toBe(true);
    // ST content is never deleted for this case
    expect(h.store()).toHaveLength(original().length + 2);
    // and the placeholder (with its Stop button) was replaced by the explanation
    expect(h.sent.some((entry) => entry.kind.startsWith("edit:") && entry.text.includes("没有可显示的正文"))).toBe(true);
  });

  it("a genuinely new reply with the same text as the previous one IS delivered and recorded against the new message", async () => {
    const h = createHarness({ page: finalSend({ name: "角色", is_user: false, mes: OLD, send_date: "t4", extra: {} }) });
    const oldTail = pickLatestDialogueRecord("card.png", "chat", original());

    await h.message(123, "新问题");
    await h.registry.whenIdle();

    const record = h.sendRecord(123);
    expect(record.status).toBe("completed");
    const newTail = pickLatestDialogueRecord("card.png", "chat", h.store());
    expect(record.externalRefs.latestMessageId).toBe(newTail?.messageId);
    expect(record.externalRefs.latestMessageId).not.toBe(oldTail?.messageId);
    expect(h.everythingSent()).toContain(OLD); // delivered, because it is the new result
  });

  it("compact/enhanced mode: a blank model reply is never saved and never answered with an earlier reply", async () => {
    const h = createHarness({ mode: "compact", directReply: "   " });

    await h.message(123, "新问题");
    await h.registry.whenIdle();

    expect(h.everythingSent()).not.toContain(OLD);
    expect(h.everythingSent()).toContain("没有返回可用的回复");
    expect(h.sendRecord(123).status).toBe("failed");
    expect(h.sendRecord(123).externalRefs.latestMessageId).toBeUndefined();
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
    expect(h.store()).toEqual(original());
  });
});

describe("/redo with a blank or no-op regeneration", () => {
  function seedCompletedTurn(store: ChatMessage[]) {
    const tail = pickLatestDialogueRecord("card.png", "chat", store)!;
    return persistence.turnRepository.createTurnRecord({
      accountId: "account", channel: "telegram", sessionKey, clientTurnId: "50", operation: "telegram_send_stream", status: "completed",
      externalRefs: {
        chatId: "99", userMessageId: 50, botMessageIds: [900], characterAvatar: "card.png", characterName: "角色", chatFile: "chat",
        latestMessageId: tail.messageId, latestTurnId: tail.turnId, retryText: "上一个问题", swipeIndex: 0, swipeCount: 1,
      },
    });
  }
  const regenerate = (...tail: ChatMessage[]): PageBehavior => (backup) => ({
    operation: "regenerate",
    final: [...backup.slice(0, -1), ...tail.map((m) => owned(m))],
  });

  it("BLANK regenerated candidate: the previous reply is not re-sent, the record keeps its original tail and swipe counters, and the chat is restored", async () => {
    const h = createHarness({ page: regenerate(blankAssistant) });
    const id = seedCompletedTurn(h.store());
    const before = structuredClone(h.turn(id).externalRefs);

    await h.command("redo");
    await h.registry.whenIdle();

    expect(h.everythingSent()).not.toContain(OLD);
    expect(h.everythingSent()).toContain("原回复保持不变");
    const after = h.turn(id);
    expect(after.status).toBe("completed");
    expect(after.externalRefs.latestMessageId).toBe(before.latestMessageId);
    expect(after.externalRefs.swipeIndex).toBe(0);
    expect(after.externalRefs.swipeCount).toBe(1);
    expect(after.externalRefs.botMessageIds).toEqual([900]);
    expect(h.sender.deleteMessage).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), 900);
    expect(h.store().slice(1)).toEqual(original().slice(1));
    expect(h.store()[0]).toEqual(header);
  });

  it("NO-OP regeneration (ST changed nothing): reported as empty, nothing is re-stamped, adopted or re-sent", async () => {
    const h = createHarness({ page: (backup) => ({ operation: "regenerate", final: backup }) });
    // the relay reports ownedFrom = baseline length for a reply ST left untouched (same message object and content)
    h.webRelay.execute = vi.fn(async (): Promise<WebRelayCompletion> => {
      const backup = h.store();
      const proof = proofFor(backup, backup, "regenerate");
      return {
        jobId: JOB, proof: { ...proof, ownedFrom: proof.baselineLength }, messageIndex: null, chatId: "chat", characterAvatar: "card.png",
        replyHash: null, replyLength: 0, cancelled: false, cancelReason: null, stopApplied: false, neverStarted: false, cancelRaceLost: false,
      };
    }) as never;
    const id = seedCompletedTurn(h.store());
    const before = structuredClone(h.turn(id).externalRefs);

    await h.command("redo");
    await h.registry.whenIdle();

    expect(h.everythingSent()).not.toContain(OLD);
    expect(h.everythingSent()).toContain("原回复保持不变");
    expect(h.turn(id).externalRefs.latestMessageId).toBe(before.latestMessageId);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
    expect(h.store()).toEqual(original());
  });
});
