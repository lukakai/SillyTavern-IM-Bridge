import { describe, expect, it, vi } from "vitest";
import type { CharacterCardDetails, ChatMessage, StGenerationSettings } from "../src/core/models/index";
import { ConversationService } from "../src/core/services/conversation-service";
import { fnv1a32 } from "../src/core/services/chat-reconcile";
import { WebRelayOutcomeError } from "../src/core/services/generation-errors";
import { SessionTaskQueue } from "../src/core/services/session-task-queue";
import type { WebRelayCompletion, WebRelayService } from "../src/core/services/web-relay-service";
import { JOB, owned, proofFor } from "./helpers/proof";

const settings: StGenerationSettings = {
  username: "用户",
  chatCompletionSource: "custom",
  model: "model",
  customUrl: "",
  customPromptPostProcessing: "",
  temperature: 1,
  topP: 1,
  maxTokens: 1024,
};

const card: CharacterCardDetails = {
  avatar: "card.png",
  name: "角色",
  description: "",
  personality: "",
  scenario: "",
  firstMes: "开场",
  alternateGreetings: [],
  mesExample: "",
  systemPrompt: "",
  postHistoryInstructions: "",
  worldBookEntries: [],
  mvu: null,
  xuanxiang: null,
};

const header: ChatMessage = { chat_metadata: {} };
const greeting: ChatMessage = { name: "角色", is_user: false, mes: "开场", send_date: "t0", extra: {} };
const question: ChatMessage = { name: "用户", is_user: true, mes: "问题", send_date: "t1", extra: {} };
const oldReply: ChatMessage = { name: "角色", is_user: false, mes: "旧回复", send_date: "t2", extra: {} };
const webReply: ChatMessage = { name: "角色", is_user: false, mes: "网页完整回复", send_date: "t3", extra: { model: "model" } };

const sendBackup: ChatMessage[] = [header, greeting];
const sendGenerated: ChatMessage[] = [header, greeting, owned(question), owned(webReply)];
const regenBackup: ChatMessage[] = [header, greeting, question, oldReply];
const regenGenerated: ChatMessage[] = [header, greeting, question, owned(webReply)];

function completion(proof: WebRelayCompletion["proof"], messageIndex: number): WebRelayCompletion {
  return {
    jobId: JOB,
    proof,
    messageIndex,
    chatId: "chat",
    characterAvatar: "card.png",
    replyHash: fnv1a32("网页完整回复"),
    replyLength: 6,
    cancelled: false,
    cancelReason: null,
    stopApplied: false,
    neverStarted: false,
    cancelRaceLost: false,
  };
}

function relay(result: WebRelayCompletion) {
  return {
    execute: vi.fn(async () => result),
    getStatus: vi.fn(() => ({ online: true, supportsJobProof: true })),
  } as unknown as WebRelayService;
}

function service(stClient: unknown, webRelay: WebRelayService) {
  return new ConversationService(stClient as never, new SessionTaskQueue(), () => "web", webRelay, {
    saveConfirmAttempts: 2,
    saveConfirmDelayMs: 0,
  });
}

describe("ConversationService web prompt mode", () => {
  it("delegates a normal message to the browser without direct model generation or save", async () => {
    const webRelay = relay(completion(proofFor(sendBackup, sendGenerated, "send"), 2));
    const stClient = {
      getGenerationSettings: vi.fn(async () => structuredClone(settings)),
      getCharacterCard: vi.fn(async () => structuredClone(card)),
      getChatMessages: vi.fn()
        .mockResolvedValueOnce(structuredClone(sendBackup))
        .mockResolvedValue(structuredClone(sendGenerated)),
      generateChatReply: vi.fn(),
      saveChat: vi.fn(),
    };

    const result = await service(stClient, webRelay).sendMessageWithinLock({
      accountId: "account",
      avatar: "card.png",
      characterName: "角色",
      chatFile: "chat",
      text: "问题",
      modelOverride: "model",
    });

    expect(webRelay.execute).toHaveBeenCalledWith(expect.objectContaining({
      operation: "send",
      text: "问题",
      modelOverride: "model",
    }));
    expect(result.replyText).toBe("网页完整回复");
    expect(stClient.generateChatReply).not.toHaveBeenCalled();
    expect(stClient.saveChat).not.toHaveBeenCalled();
  });

  it("captures a browser-regenerated candidate and puts the original reply back on top of the live chat", async () => {
    const webRelay = relay(completion(proofFor(regenBackup, regenGenerated, "regenerate"), 2));
    const stClient = {
      getGenerationSettings: vi.fn(async () => structuredClone(settings)),
      getCharacterCard: vi.fn(async () => structuredClone(card)),
      getChatMessages: vi.fn()
        .mockResolvedValueOnce(structuredClone(regenBackup))
        .mockResolvedValue(structuredClone(regenGenerated)),
      saveChat: vi.fn(async () => undefined),
    };
    const events: string[] = [];

    const result = await service(stClient, webRelay).generateReplyCandidateStreamWithinLock({
      accountId: "account",
      avatar: "card.png",
      characterName: "角色",
      chatFile: "chat",
      prefetchedChat: regenBackup.slice(0, -1),
      onProgress: (event) => { events.push(event.type); },
    });

    expect(webRelay.execute).toHaveBeenCalledWith(expect.objectContaining({ operation: "regenerate" }));
    expect(result.assistantMessage.mes).toBe("网页完整回复");
    expect(stClient.saveChat).toHaveBeenCalledWith(expect.objectContaining({ chat: regenBackup }));
    expect(events).toEqual(["started", "done"]);
  });

  it("does not automatically retry a transient relay failure and removes only the user message this job proved it added", async () => {
    const afterFailure: ChatMessage[] = [header, greeting, oldReply, owned(question)];
    const failure = new WebRelayOutcomeError("WEB_RELAY_GENERATE_FAILED", "酒馆网页生成失败：Got response status 502", 502, true, "failed");
    failure.jobId = JOB;
    failure.proof = proofFor([header, greeting, oldReply], afterFailure, "send");
    const webRelay = {
      execute: vi.fn().mockRejectedValueOnce(failure),
      getStatus: vi.fn(() => ({ online: true, supportsJobProof: true })),
      refreshPage: vi.fn(async () => undefined),
    } as unknown as WebRelayService;
    const stClient = {
      getChatMessages: vi.fn()
        .mockResolvedValueOnce([header, greeting, oldReply])
        .mockResolvedValue(structuredClone(afterFailure)),
      saveChat: vi.fn(async () => undefined),
    };

    await expect(service(stClient, webRelay).sendMessageWithinLock({
      accountId: "account",
      avatar: "card.png",
      characterName: "角色",
      chatFile: "chat",
      text: "问题",
    })).rejects.toMatchObject({
      code: "WEB_RELAY_GENERATE_FAILED",
      message: expect.stringContaining("502"),
    });

    expect(webRelay.refreshPage).not.toHaveBeenCalled();
    expect(webRelay.execute).toHaveBeenCalledTimes(1);
    expect(stClient.saveChat).toHaveBeenCalledWith(expect.objectContaining({ chat: [header, greeting, oldReply] }));
  });
});
