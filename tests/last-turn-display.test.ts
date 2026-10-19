/**
 * /last is a READ-ONLY display. It must tell a completed turn, a user message still awaiting a reply, and an
 * empty/whitespace assistant message at the tail apart, and must never present an older reply as the current result.
 * The shared mutation analysis (undo / revoke / edit / redo) is pinned here so it provably did not change.
 */
import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../src/core/models/index";
import type { AppServices } from "../src/plugin/build-services";
import {
  ChatEditService,
  analyzeLastTurn,
  describeLastTurnView,
  getLastTurnDetails,
  removeLastTurnMessages,
} from "../src/core/services/chat-edit-service";
import { SessionTaskQueue } from "../src/core/services/session-task-queue";
import { registerHandlers, type BotInstanceContext } from "../src/delivery/telegram/handlers";
import { GenerationRegistry } from "../src/core/services/generation-registry";
import { renderLastTurn } from "../src/delivery/telegram/render";

const OLD_REPLY = "上一轮的回复SENTINEL";
const NEW_QUESTION = "新的问题SENTINEL";

const header: ChatMessage = { chat_metadata: { note: "meta" } };
const greeting: ChatMessage = { name: "角色", is_user: false, mes: "开场", send_date: "t0", extra: {} };
const q1: ChatMessage = { name: "用户", is_user: true, mes: "上一个问题", send_date: "t1", extra: {} };
const a1: ChatMessage = { name: "角色", is_user: false, mes: OLD_REPLY, send_date: "t2", extra: {} };
const q2: ChatMessage = { name: "用户", is_user: true, mes: NEW_QUESTION, send_date: "t3", extra: {} };
const blank: ChatMessage = { name: "角色", is_user: false, mes: "", send_date: "t4", extra: { api: "custom" }, swipes: [""], swipe_id: 0 } as ChatMessage;
const whitespace: ChatMessage = { ...blank, mes: " \n\t " };
const system: ChatMessage = { name: "系统", is_user: false, is_system: true, mes: "系统提示", send_date: "t5", extra: {} };

const view = (messages: ChatMessage[]) => describeLastTurnView("card.png", "chat", messages);
const shown = (messages: ChatMessage[]) => renderLastTurn(view(messages));

describe("describeLastTurnView + renderLastTurn: the three tail states", () => {
  it("COMPLETED: a normal reply at the tail is labelled completed and shows that turn", () => {
    const messages = [header, greeting, q1, a1];
    expect(view(messages)).toMatchObject({ tail: "completed", earlierTurn: null });
    const text = shown(messages);
    expect(text).toContain("状态：✅ 已完成");
    expect(text).toContain("上一个问题");
    expect(text).toContain(OLD_REPLY);
  });

  it("AWAITING REPLY: a user message nothing answered is labelled as such; the older reply is not shown as its answer", () => {
    const messages = [header, greeting, q1, a1, q2];
    expect(view(messages)).toMatchObject({ tail: "awaiting_reply", assistantMessage: null });
    const text = shown(messages);
    expect(text).toContain("状态：⏳ 用户消息还没有角色回复");
    expect(text).toContain(NEW_QUESTION);
    expect(text).toContain("角色：（还没有回复）");
    expect(text).not.toContain(OLD_REPLY);
  });

  it("BLANK ASSISTANT after a user message: the unanswered message is shown with an explicit empty reply, never the old reply", () => {
    for (const emptyTail of [blank, whitespace]) {
      const messages = [header, greeting, q1, a1, q2, emptyTail];
      expect(view(messages)).toMatchObject({ tail: "blank_reply", assistantMessage: null, earlierTurn: null });
      const text = shown(messages);
      expect(text).toContain("状态：⚠️ 尾部是一条空的角色消息（这次生成没有可用回复），不是有效结果。");
      expect(text).toContain(NEW_QUESTION);
      expect(text).toContain("角色：（空，没有可用回复）");
      expect(text).not.toContain(OLD_REPLY); // the previous turn's reply is NOT presented as the current result
    }
  });

  it("BLANK ASSISTANT not following a user message: an older turn is shown only under an explicit 'earlier, not the result' label", () => {
    const messages = [header, greeting, q1, a1, blank];
    expect(view(messages)).toMatchObject({ tail: "blank_reply", userMessage: null, assistantMessage: null });
    const text = shown(messages);
    const label = text.indexOf("下面是更早的一轮，不是这次的结果：");
    expect(text).toContain("状态：⚠️ 尾部是一条空的角色消息");
    expect(label).toBeGreaterThan(-1);
    expect(text.indexOf(OLD_REPLY)).toBeGreaterThan(label); // the old reply only ever appears under that label
    expect(text.slice(0, label)).not.toContain(OLD_REPLY);
  });

  it("system messages after the blank do not hide it; an empty user message and an empty chat have their own text", () => {
    expect(view([header, greeting, q1, a1, q2, blank, system]).tail).toBe("blank_reply");
    const blankUser = view([header, greeting, q1, a1, { ...q2, mes: "  " }]);
    expect(blankUser.tail).toBe("blank_user");
    expect(renderLastTurn(blankUser)).toContain("状态：⚠️ 尾部是一条空的用户消息，不是有效结果。");
    expect(shown([header])).toContain("当前会话还没有可查看的尾部对话。");
    expect(view([header, system]).tail).toBe("empty");
  });

  it("a blank at the very start of the chat with nothing before it says so instead of inventing a turn", () => {
    const text = shown([header, blank]);
    expect(text).toContain("状态：⚠️ 尾部是一条空的角色消息");
    expect(text).toContain("更早没有可显示的对话。");
  });

  it("renderLastTurn still accepts the plain LastTurnDetails shape (other callers / older data)", () => {
    const legacy = getLastTurnDetails([header, greeting, q1, a1]);
    expect(renderLastTurn(legacy)).toContain(OLD_REPLY);
    expect(renderLastTurn({ userMessage: legacy.userMessage, assistantMessage: null })).toContain("状态：⏳");
  });

  it("record identities in the view match the shared details (same ids), so nothing diverges from what revoke/edit verify", () => {
    const messages = [header, greeting, q1, a1];
    const completed = view(messages);
    const shared = getLastTurnDetails(messages);
    expect(completed.assistantMessage?.text).toBe(shared.assistantMessage?.text);
    expect(completed.userMessage?.text).toBe(shared.userMessage?.text);
  });
});

describe("the shared mutation analysis is unchanged (undo / revoke / edit / redo keep their semantics)", () => {
  it("analyzeLastTurn still ignores blank messages exactly as before", () => {
    const awaitingBlank = analyzeLastTurn([header, greeting, q1, a1, q2, blank]);
    expect(awaitingBlank.user?.message.mes).toBe(NEW_QUESTION);
    expect(awaitingBlank.assistant).toBeNull();
    const blankAfterReply = analyzeLastTurn([header, greeting, q1, a1, blank]);
    expect(blankAfterReply.user?.message.mes).toBe("上一个问题");
    expect(blankAfterReply.assistant?.message.mes).toBe(OLD_REPLY);
  });

  it("getLastTurnDetails / removeLastTurnMessages (used by undo) behave as before on a blank tail", () => {
    const blankAfterReply = [header, greeting, q1, a1, blank];
    expect(getLastTurnDetails(blankAfterReply)).toMatchObject({
      userMessage: { text: "上一个问题" },
      assistantMessage: { text: OLD_REPLY },
    });
    // pinned from the pre-existing behaviour (verified against the committed code): the previous turn is removed and the
    // trailing blank message is left where it is. /last changes none of this.
    const removed = removeLastTurnMessages(blankAfterReply);
    expect(removed.chat.map((message) => message.mes ?? "")).toEqual(["", "开场", ""]);
    expect(removed.removed.assistantMessage?.text).toBe(OLD_REPLY);
  });
});

function createService(messages: ChatMessage[]) {
  const stClient = {
    getChatMessages: vi.fn(async () => structuredClone(messages)),
    saveChat: vi.fn(async () => undefined),
  };
  const service = new ChatEditService(stClient as never, {} as never, new SessionTaskQueue(), {} as never);
  return { stClient, service };
}

describe("read-only: /last never writes or mutates", () => {
  it("getLastTurnView only reads the chat, and the shared getLastTurn keeps its old (blank-skipping) result", async () => {
    const messages = [header, greeting, q1, a1, q2, blank];
    const snapshot = structuredClone(messages);
    const { stClient, service } = createService(messages);

    const display = await service.getLastTurnView({ avatar: "card.png", chatFile: "chat" });
    const shared = await service.getLastTurn({ avatar: "card.png", chatFile: "chat" });

    expect(display.tail).toBe("blank_reply");
    expect(shared.userMessage?.text).toBe(NEW_QUESTION); // unchanged semantics for other consumers
    expect(shared.assistantMessage).toBeNull();
    expect(stClient.getChatMessages).toHaveBeenCalledTimes(2);
    expect(stClient.saveChat).not.toHaveBeenCalled();
    expect(messages).toEqual(snapshot);
  });
});

describe("the real /last command (real ChatEditService, stubbed ST and Telegram)", () => {
  function runLast(messages: ChatMessage[]) {
    const commands = new Map<string, (ctx: any) => Promise<void>>();
    const bot = {
      command: vi.fn((names: string | string[], handler: (ctx: any) => Promise<void>) => {
        for (const name of Array.isArray(names) ? names : [names]) commands.set(name, handler);
      }),
      on: vi.fn(),
    };
    const { stClient, service } = createService(messages);
    const sent: string[] = [];
    const sender = {
      reply: vi.fn(async (_c: unknown, text: string) => { sent.push(String(text)); return { message_id: 1 }; }),
      sendText: vi.fn(async (_c: unknown, _chat: number, text: string) => { sent.push(String(text)); return { message_id: 2 }; }),
      editText: vi.fn(async () => undefined),
      deleteMessage: vi.fn(async () => undefined),
      isDegraded: vi.fn(() => false),
      markRoundCompleted: vi.fn(),
    };
    const session = { activeCharacterAvatar: "card.png", activeCharacterName: "角色", activeChatFile: "chat", activeModelOverride: null };
    const deps = {
      accountConfigService: { isTelegramUserAllowed: vi.fn(() => true), linkTelegramIdentity: vi.fn(), getPromptMode: vi.fn(() => "web") },
      sessionService: { getActiveSession: vi.fn(() => session), requireActiveSession: vi.fn(() => session) },
      chatEditService: service,
      generationRegistry: new GenerationRegistry(),
      repositories: { turnRepository: {} },
    } as unknown as AppServices;
    const botCtx = { accountId: "account", config: { pageSize: 8 }, sender } as unknown as BotInstanceContext;
    registerHandlers(bot as never, deps, botCtx);
    return {
      stClient,
      sent,
      run: () => commands.get("last")!({ from: { id: 555 }, chat: { id: 99 }, message: { text: "/last", message_id: 1 } }),
    };
  }

  it("shows each tail state exactly as the user would read it, without writing anything", async () => {
    const cases: Array<{ name: string; chat: ChatMessage[]; expectIn: string[]; expectNot: string[] }> = [
      { name: "completed", chat: [header, greeting, q1, a1], expectIn: ["状态：✅ 已完成", OLD_REPLY], expectNot: ["⚠️", "⏳"] },
      { name: "awaiting", chat: [header, greeting, q1, a1, q2], expectIn: ["状态：⏳ 用户消息还没有角色回复", NEW_QUESTION], expectNot: [OLD_REPLY, "✅"] },
      { name: "blank", chat: [header, greeting, q1, a1, q2, blank], expectIn: ["状态：⚠️ 尾部是一条空的角色消息", NEW_QUESTION, "（空，没有可用回复）"], expectNot: [OLD_REPLY, "✅"] },
      { name: "whitespace", chat: [header, greeting, q1, a1, q2, whitespace], expectIn: ["状态：⚠️ 尾部是一条空的角色消息", NEW_QUESTION], expectNot: [OLD_REPLY] },
    ];
    for (const entry of cases) {
      const harness = runLast(entry.chat);
      await harness.run();
      const output = harness.sent.join("\n");
      for (const needle of entry.expectIn) expect(output, `${entry.name}: expected ${needle}`).toContain(needle);
      for (const needle of entry.expectNot) expect(output, `${entry.name}: must not contain ${needle}`).not.toContain(needle);
      expect(harness.stClient.saveChat, `${entry.name}: no write`).not.toHaveBeenCalled();
    }
  });
});
