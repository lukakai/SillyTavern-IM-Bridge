import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../src/core/models/index";
import { ChatEditService } from "../src/core/services/chat-edit-service";
import { SessionTaskQueue } from "../src/core/services/session-task-queue";
import { pickLatestDialogueRecord } from "../src/infra/st/st-chat-mapper";

const avatar = "card.png";
const chatFile = "chat";

function twoTurnChat(): ChatMessage[] {
  return [
    { chat_metadata: {} },
    { name: "用户", is_user: true, mes: "问题一", send_date: "t1", extra: {} },
    { name: "角色", is_user: false, mes: "回答一", send_date: "t2", extra: {} },
    { name: "用户", is_user: true, mes: "问题二", send_date: "t3", extra: {} },
    { name: "角色", is_user: false, mes: "回答二", send_date: "t4", extra: {} },
  ];
}

function setup(chat: ChatMessage[]) {
  const stClient = {
    getChatMessages: vi.fn(async () => structuredClone(chat)),
    saveChat: vi.fn(async () => undefined),
  };
  const service = new ChatEditService(stClient as never, {} as never, new SessionTaskQueue(), {} as never);
  const recordedId = pickLatestDialogueRecord(avatar, chatFile, chat)!.messageId;
  const base = { accountId: "account", avatar, characterName: "角色", chatFile };
  return { stClient, service, recordedId, base };
}

describe("revoke verifies the recorded turn is still the ST chat tail", () => {
  it("deletes the last turn when the tail still matches the recorded turn", async () => {
    const { stClient, service, recordedId, base } = setup(twoTurnChat());

    const result = await service.deleteLastTurn({ ...base, expect: { latestMessageId: recordedId } });

    expect(stClient.saveChat).toHaveBeenCalledTimes(1);
    const saved = (stClient.saveChat.mock.calls as unknown as Array<[{ chat: ChatMessage[] }]>)[0]![0].chat;
    expect(saved.map((message) => message.mes).filter(Boolean)).toEqual(["问题一", "回答一"]);
    // removed ids now use the real avatar/chat identity, so they can be matched to bridge records
    expect(result.removed.assistantMessage?.messageId).toBe(recordedId);
  });

  it("refuses, and changes nothing, when ST was used afterwards and the tail is a different turn", async () => {
    const original = twoTurnChat();
    const recordedId = pickLatestDialogueRecord(avatar, chatFile, original)!.messageId;
    const continuedInStUi: ChatMessage[] = [
      ...original,
      { name: "用户", is_user: true, mes: "在酒馆网页里继续的问题", send_date: "t5", extra: {} },
      { name: "角色", is_user: false, mes: "在酒馆网页里生成的回复", send_date: "t6", extra: {} },
    ];
    const { stClient, service, base } = setup(continuedInStUi);

    await expect(service.deleteLastTurn({ ...base, expect: { latestMessageId: recordedId } }))
      .rejects.toMatchObject({ code: "TURN_TAIL_MISMATCH", statusCode: 409 });
    expect(stClient.saveChat).not.toHaveBeenCalled();
  });

  it("refuses when the recorded tail reply was edited in ST", async () => {
    const original = twoTurnChat();
    const recordedId = pickLatestDialogueRecord(avatar, chatFile, original)!.messageId;
    const edited = twoTurnChat();
    edited[4]!.mes = "在酒馆里改过的回答二";
    const { stClient, service, base } = setup(edited);

    await expect(service.deleteLastTurn({ ...base, expect: { latestMessageId: recordedId } }))
      .rejects.toMatchObject({ code: "TURN_TAIL_MISMATCH" });
    expect(stClient.saveChat).not.toHaveBeenCalled();
  });

  it("refuses a record that carries no fingerprint instead of guessing", async () => {
    const { stClient, service, base } = setup(twoTurnChat());
    await expect(service.deleteLastTurn({ ...base, expect: { latestMessageId: null } }))
      .rejects.toMatchObject({ code: "TURN_TAIL_UNVERIFIABLE" });
    expect(stClient.saveChat).not.toHaveBeenCalled();
  });

  it("keeps explicit /undo semantics: without an expectation the last N turns are removed as before", async () => {
    const { stClient, service, base } = setup(twoTurnChat());
    await service.deleteLastTurns({ ...base, count: 2 });
    const saved = (stClient.saveChat.mock.calls as unknown as Array<[{ chat: ChatMessage[] }]>)[0]![0].chat;
    expect(saved).toHaveLength(1);
  });

  it("verifies inside the session lock, against the chat as it is when the lock is acquired", async () => {
    const chat = twoTurnChat();
    const recordedId = pickLatestDialogueRecord(avatar, chatFile, chat)!.messageId;
    const queue = new SessionTaskQueue();
    let current = structuredClone(chat);
    const stClient = {
      getChatMessages: vi.fn(async () => structuredClone(current)),
      saveChat: vi.fn(async () => undefined),
    };
    const service = new ChatEditService(stClient as never, {} as never, queue, {} as never);
    const key = `account::${avatar}::${chatFile}`;

    // A generation holds the lock; a bridge turn lands on the chat before the revoke gets its turn.
    let release: (() => void) | null = null;
    const holder = queue.runExclusive(key, () => new Promise<void>((resolve) => { release = resolve; }));
    await vi.waitFor(() => expect(release).not.toBeNull());
    const revoke = service.deleteLastTurn({
      accountId: "account", avatar, characterName: "角色", chatFile, expect: { latestMessageId: recordedId },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stClient.getChatMessages).not.toHaveBeenCalled();
    current = [...current,
      { name: "用户", is_user: true, mes: "排队期间新增", send_date: "t5", extra: {} },
      { name: "角色", is_user: false, mes: "排队期间新增回复", send_date: "t6", extra: {} },
    ];
    release!();
    await holder;

    await expect(revoke).rejects.toMatchObject({ code: "TURN_TAIL_MISMATCH" });
    expect(stClient.saveChat).not.toHaveBeenCalled();
  });
});

describe("edit-sync verifies the recorded turn is still the ST chat tail", () => {
  it("edits the latest user message when the tail still matches", async () => {
    const { stClient, service, recordedId, base } = setup(twoTurnChat());
    await service.editLatestUserMessage({ ...base, text: "改后的问题二", expect: { latestMessageId: recordedId } });
    const saved = (stClient.saveChat.mock.calls as unknown as Array<[{ chat: ChatMessage[] }]>)[0]![0].chat;
    expect(saved[3]!.mes).toBe("改后的问题二");
    expect(saved[4]!.mes).toBe("回答二");
  });

  it("refuses to edit a different turn when ST moved on", async () => {
    const original = twoTurnChat();
    const recordedId = pickLatestDialogueRecord(avatar, chatFile, original)!.messageId;
    const moved = [...original,
      { name: "用户", is_user: true, mes: "另一处的问题", send_date: "t5", extra: {} } as ChatMessage,
      { name: "角色", is_user: false, mes: "另一处的回复", send_date: "t6", extra: {} } as ChatMessage,
    ];
    const { stClient, service, base } = setup(moved);

    await expect(service.editLatestUserMessage({ ...base, text: "不该写进去", expect: { latestMessageId: recordedId } }))
      .rejects.toMatchObject({ code: "TURN_TAIL_MISMATCH" });
    expect(stClient.saveChat).not.toHaveBeenCalled();
  });
});

describe("swipe/regenerate save never overwrites a chat that changed during generation", () => {
  const original = twoTurnChat();
  const candidate = {
    replyText: "新备选",
    latestRecord: null,
    mvuStatus: null,
    assistantMessage: { name: "角色", is_user: false, mes: "新备选", send_date: "t9", extra: {} } as ChatMessage,
  };

  function swipeSetup(reads: ChatMessage[][]) {
    const queue = [...reads];
    const stClient = {
      getChatMessages: vi.fn(async () => structuredClone(queue.length > 1 ? queue.shift()! : queue[0]!)),
      saveChat: vi.fn(async () => undefined),
    };
    const conversationService = { generateReplyCandidateStreamWithinLock: vi.fn(async () => candidate) };
    const service = new ChatEditService(stClient as never, conversationService as never, new SessionTaskQueue(), {} as never);
    const params = { accountId: "account", avatar, characterName: "角色", chatFile };
    return { stClient, service, params };
  }

  it("builds the result from the CURRENT chat, keeping its live header and other messages", async () => {
    const live = structuredClone(original);
    live[0] = { chat_metadata: { variables: { hp: 9 } } }; // metadata changed while generating; messages identical
    const { stClient, service, params } = swipeSetup([original, live]);

    const result = await service.appendLastReplySwipe(params);

    expect(result.swipeCount).toBe(2);
    const saved = (stClient.saveChat.mock.calls as unknown as Array<[{ chat: ChatMessage[] }]>)[0]![0].chat;
    expect(saved[0]).toEqual({ chat_metadata: { variables: { hp: 9 } } });
    expect(saved[3]!.mes).toBe("问题二");
  });

  it("refuses to write, and writes nothing, when another tab changed the chat meanwhile", async () => {
    const changed = structuredClone(original);
    changed.push({ name: "用户", is_user: true, mes: "另一处追加", send_date: "t7", extra: {} });
    const { stClient, service, params } = swipeSetup([original, changed]);

    await expect(service.replaceLastReplySwipe(params)).rejects.toMatchObject({ code: "GENERATION_OUTCOME_UNCERTAIN" });
    expect(stClient.saveChat).not.toHaveBeenCalled();
  });
});
