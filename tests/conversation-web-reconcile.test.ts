import { describe, expect, it, vi } from "vitest";
import type { CharacterCardDetails, ChatMessage, StGenerationSettings } from "../src/core/models/index";
import { fnv1a32, type JobProof } from "../src/core/services/chat-reconcile";
import { ConversationService } from "../src/core/services/conversation-service";
import {
  GenerationCancelledError,
  GenerationUncertainError,
  WebRelayOutcomeError,
} from "../src/core/services/generation-errors";
import { SessionTaskQueue } from "../src/core/services/session-task-queue";
import type { WebRelayCompletion, WebRelayService } from "../src/core/services/web-relay-service";
import { JOB, owned, proofFor } from "./helpers/proof";

const settings: StGenerationSettings = {
  username: "用户", chatCompletionSource: "custom", model: "model", customUrl: "",
  customPromptPostProcessing: "", temperature: 1, topP: 1, maxTokens: 1024,
};
const card: CharacterCardDetails = {
  avatar: "card.png", name: "角色", description: "", personality: "", scenario: "", firstMes: "开场",
  alternateGreetings: [], mesExample: "", systemPrompt: "", postHistoryInstructions: "",
  worldBookEntries: [], mvu: null, xuanxiang: null,
};

// The backup was taken before the job; ST's live header has since gained metadata (e.g. variables set by macros).
const backupHeader: ChatMessage = { chat_metadata: { note: "before" } };
const liveHeader: ChatMessage = { chat_metadata: { note: "after", variables: { hp: 7 } } };
const greeting: ChatMessage = { name: "角色", is_user: false, mes: "开场", send_date: "t0", extra: {} };
const oldQ: ChatMessage = { name: "用户", is_user: true, mes: "旧问题", send_date: "t1", extra: {} };
const oldA: ChatMessage = { name: "角色", is_user: false, mes: "旧回复", send_date: "t2", extra: { swipes_note: "keep me" } };
const newQ: ChatMessage = { name: "用户", is_user: true, mes: "新问题", send_date: "t3", extra: {} };
const newA: ChatMessage = { name: "角色", is_user: false, mes: "网页完整回复", send_date: "t4", extra: { model: "m" } };
const partialA: ChatMessage = { name: "角色", is_user: false, mes: "停下来之前的半句", send_date: "t4", extra: {} };
const foreignUser: ChatMessage = {
  name: "User", is_user: true, is_system: false, mes: "unrelated edit from the ST webpage", send_date: "later", extra: {},
};

const backup: ChatMessage[] = [backupHeader, greeting, oldQ, oldA];

/** What a correct relay page leaves in ST for this job, plus the proof it reports. */
function saved(...ownedMessages: ChatMessage[]): ChatMessage[] {
  return [liveHeader, greeting, oldQ, oldA, ...ownedMessages.map((message) => owned(message))];
}

function completion(overrides: Partial<WebRelayCompletion> = {}): WebRelayCompletion {
  const final = saved(newQ, newA);
  return {
    jobId: JOB,
    proof: proofFor(backup, final, "send"),
    messageIndex: 4, // page index (no header): greeting0 oldQ1 oldA2 newQ3 newA4
    chatId: "chat",
    characterAvatar: "card.png",
    replyHash: fnv1a32(newA.mes as string),
    replyLength: (newA.mes as string).length,
    cancelled: false,
    cancelReason: null,
    stopApplied: false,
    neverStarted: false,
    cancelRaceLost: false,
    ...overrides,
  };
}

function failure(proof: JobProof | null, jobId: string | null = JOB): WebRelayOutcomeError {
  const error = new WebRelayOutcomeError("WEB_RELAY_GENERATE_FAILED", "酒馆网页生成失败：502", 502, true, "failed");
  error.jobId = jobId;
  error.proof = proof;
  return error;
}

function harness(options: {
  reads: ChatMessage[][];
  execute: () => Promise<WebRelayCompletion>;
  saveFails?: boolean;
  supportsJobProof?: boolean;
}) {
  const reads = [...options.reads];
  const stClient = {
    getGenerationSettings: vi.fn(async () => structuredClone(settings)),
    getCharacterCard: vi.fn(async () => structuredClone(card)),
    getChatMessages: vi.fn(async () => structuredClone(reads.length > 1 ? reads.shift()! : reads[0]!)),
    saveChat: vi.fn(async () => {
      if (options.saveFails) throw new Error("integrity mismatch");
    }),
  };
  const webRelay = {
    execute: vi.fn(options.execute),
    getStatus: vi.fn(() => ({ online: true, supportsJobProof: options.supportsJobProof ?? true })),
  } as unknown as WebRelayService;
  const service = new ConversationService(
    stClient as never, new SessionTaskQueue(), () => "web", webRelay, { saveConfirmAttempts: 3, saveConfirmDelayMs: 0 },
  );
  const base = { accountId: "account", avatar: "card.png", characterName: "角色", chatFile: "chat" };
  return { stClient, webRelay, service, base };
}

const send = (h: ReturnType<typeof harness>, extra: Record<string, unknown> = {}) =>
  h.service.sendMessageStreamWithinLock({ ...h.base, text: "新问题", ...extra });

const writtenChat = (h: ReturnType<typeof harness>): ChatMessage[] =>
  (h.stClient.saveChat.mock.calls as unknown as Array<[{ chat: ChatMessage[] }]>)[0]![0].chat;

describe("success is only reported for a proven, saved turn", () => {
  it("returns the saved reply when the job's own stamped tail and fingerprints match what ST saved", async () => {
    const h = harness({ reads: [backup, saved(newQ, newA)], execute: async () => completion() });
    expect((await send(h)).replyText).toBe("网页完整回复");
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("waits for a save that is not visible yet, then succeeds", async () => {
    const h = harness({ reads: [backup, backup, saved(newQ, newA)], execute: async () => completion() });
    expect((await send(h)).replyText).toBe("网页完整回复");
    expect(h.stClient.getChatMessages).toHaveBeenCalledTimes(3);
  });

  it("REGRESSION: refuses an unrelated tail that merely has the right shape (no job stamp)", async () => {
    // the page reported a completion, but ST's tail is a user+assistant pair written by someone else
    const lookalike = [liveHeader, greeting, oldQ, oldA, { ...newQ }, { ...newA }];
    const h = harness({ reads: [backup, lookalike], execute: async () => completion() });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("refuses when another tab appended a message after the page's last save", async () => {
    const h = harness({ reads: [backup, [...saved(newQ, newA), foreignUser]], execute: async () => completion() });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("refuses a page that reports no proof, with a message about the page version", async () => {
    const h = harness({ reads: [backup, saved(newQ, newA)], execute: async () => completion({ proof: null }) });
    await expect(send(h)).rejects.toMatchObject({ code: "GENERATION_OUTCOME_UNCERTAIN" });
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("refuses up front, before anything is written, when the relay page cannot produce proofs", async () => {
    const h = harness({ reads: [backup], supportsJobProof: false, execute: async () => completion() });
    await expect(send(h)).rejects.toMatchObject({ code: "WEB_RELAY_OUTDATED" });
    expect(h.webRelay.execute).not.toHaveBeenCalled();
    expect(h.stClient.getChatMessages).not.toHaveBeenCalled();
  });

  it("refuses a result whose page-reported reply hash, position, chat or character disagree", async () => {
    for (const overrides of [{ replyHash: "00000000" }, { messageIndex: 9 }, { chatId: "other-chat" }, { characterAvatar: "other.png" }]) {
      const h = harness({ reads: [backup, saved(newQ, newA)], execute: async () => completion(overrides) });
      await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
      expect(h.stClient.saveChat).not.toHaveBeenCalled();
    }
  });
});

describe("failure cleanup removes only what this job is proven to have written", () => {
  it("GENUINE OWNED CLEANUP: removes just the job's own user message, keeping ST's live header and metadata", async () => {
    const current = saved(newQ);
    const h = harness({ reads: [backup, current], execute: async () => { throw failure(proofFor(backup, current, "send")); } });

    await expect(send(h)).rejects.toMatchObject({ code: "WEB_RELAY_GENERATE_FAILED" });

    expect(h.stClient.saveChat).toHaveBeenCalledTimes(1);
    const written = writtenChat(h);
    expect(written).toEqual([liveHeader, greeting, oldQ, oldA]);           // owned message gone, nothing else touched
    expect(written[0]).toEqual(liveHeader);                                 // NOT the stale backup header
    expect(written[0]).not.toEqual(backupHeader);
  });

  it("REPORTED BUG: a job that wrote nothing must not delete a message another tab appended", async () => {
    // page memory never changed (proof: final == baseline, nothing owned); another tab then appended a message.
    // Old behaviour: backup + [one user message] looked like "our user message appended" and was deleted.
    const current = [liveHeader, greeting, oldQ, oldA, foreignUser];
    const h = harness({ reads: [backup, current], execute: async () => { throw failure(proofFor(backup, backup, "send")); } });

    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);

    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("REGRESSION: our user message edited by another tab (same tail shape) is not deleted", async () => {
    const pageSaved = saved(newQ);
    const edited = [liveHeader, greeting, oldQ, oldA, owned({ ...newQ, mes: "edited from the ST webpage" })];
    const h = harness({ reads: [backup, edited], execute: async () => { throw failure(proofFor(backup, pageSaved, "send")); } });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("REGRESSION: our user message replaced by identical text/date without our stamp is not deleted", async () => {
    const pageSaved = saved(newQ);
    const replaced = [liveHeader, greeting, oldQ, oldA, { ...newQ }];
    const h = harness({ reads: [backup, replaced], execute: async () => { throw failure(proofFor(backup, pageSaved, "send")); } });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("REGRESSION: identical text written by a different operation's job is not ours", async () => {
    const otherJobs = [liveHeader, greeting, oldQ, oldA, owned(newQ, "another-job")];
    const h = harness({ reads: [backup, otherJobs], execute: async () => { throw failure(proofFor(backup, otherJobs, "send")); } });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("does nothing, and keeps the original error, when the chat is exactly the backup (no proof needed)", async () => {
    const h = harness({ reads: [backup, backup], execute: async () => { throw failure(null); } });
    await expect(send(h)).rejects.toMatchObject({ code: "WEB_RELAY_GENERATE_FAILED" });
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("refuses to touch a changed chat when the failing page gave no proof", async () => {
    const h = harness({ reads: [backup, [liveHeader, greeting, oldQ, oldA, newQ]], execute: async () => { throw failure(null); } });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("refuses when the page started from a different chat than the backup", async () => {
    const otherBackup: ChatMessage[] = [backupHeader, greeting, oldQ, { ...oldA, mes: "edited before the job started" }];
    const current = saved(newQ);
    const h = harness({ reads: [backup, current], execute: async () => { throw failure(proofFor(otherBackup, current, "send")); } });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("reports (instead of guessing) when a failure was reported but an owned reply was saved anyway", async () => {
    const current = saved(newQ, newA);
    const h = harness({ reads: [backup, current], execute: async () => { throw failure(proofFor(backup, current, "send")); } });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("never restores while the browser may still be generating (unsettled)", async () => {
    const h = harness({
      reads: [backup, saved(newQ)],
      execute: async () => { throw new WebRelayOutcomeError("WEB_RELAY_DISCONNECTED", "失去连接", 503, false, "lost"); },
    });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
    expect(h.stClient.getChatMessages).toHaveBeenCalledTimes(1);
  });

  it("reports an uncertain outcome when the cleanup write itself fails", async () => {
    const current = saved(newQ);
    const h = harness({
      reads: [backup, current], saveFails: true,
      execute: async () => { throw failure(proofFor(backup, current, "send")); },
    });
    await expect(send(h)).rejects.toMatchObject({ code: "GENERATION_OUTCOME_UNCERTAIN" });
  });
});

describe("stopping a web generation", () => {
  const stopped = (current: ChatMessage[], overrides: Partial<WebRelayCompletion> = {}): WebRelayCompletion => completion({
    cancelled: true, cancelReason: "user", stopApplied: true, proof: proofFor(backup, current, "send"), ...overrides,
  });

  it("keeps a partial reply only when it is proven to be this job's, and writes nothing", async () => {
    const current = saved(newQ, partialA);
    const h = harness({ reads: [backup, current], execute: async () => stopped(current) });
    const error = await send(h).catch((caught) => caught);
    expect(error).toBeInstanceOf(GenerationCancelledError);
    expect(error).toMatchObject({ kept: "partial_reply", partialText: "停下来之前的半句", reason: "user" });
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("removes only its own owned user message when ST stopped before any reply, keeping the live header", async () => {
    const current = saved(newQ);
    const h = harness({ reads: [backup, current], execute: async () => stopped(current) });
    await expect(send(h)).rejects.toMatchObject({ code: "GENERATION_CANCELLED", kept: "none" });
    expect(writtenChat(h)).toEqual([liveHeader, greeting, oldQ, oldA]);
  });

  it("REGRESSION: stopped before writing anything while another tab appended a message: nothing is deleted", async () => {
    const current = [liveHeader, greeting, oldQ, oldA, foreignUser];
    const h = harness({ reads: [backup, current], execute: async () => stopped(backup, { proof: proofFor(backup, backup, "send") }) });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("REGRESSION: a foreign tail after our partial reply blocks both keeping and cleaning up", async () => {
    const pageSaved = saved(newQ, partialA);
    const h = harness({ reads: [backup, [...pageSaved, foreignUser]], execute: async () => stopped(pageSaved) });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("REGRESSION: a partial 'reply' without our stamp is not adopted as ours", async () => {
    const pageSaved = saved(newQ, partialA);
    const unstamped = [liveHeader, greeting, oldQ, oldA, owned(newQ), { ...partialA }];
    const h = harness({ reads: [backup, unstamped], execute: async () => stopped(pageSaved) });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
  });

  it("does nothing to ST when the job was cancelled before the browser started it", async () => {
    const h = harness({ reads: [backup], execute: async () => completion({ cancelled: true, neverStarted: true, proof: null, jobId: "" }) });
    await expect(send(h)).rejects.toMatchObject({ code: "GENERATION_CANCELLED", kept: "none" });
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
    expect(h.stClient.getChatMessages).toHaveBeenCalledTimes(1);
  });

  it("reports a timeout cancellation as a timeout", async () => {
    const current = saved(newQ);
    const h = harness({ reads: [backup, current], execute: async () => stopped(current, { cancelReason: "timeout" }) });
    await expect(send(h)).rejects.toMatchObject({ code: "GENERATION_CANCELLED", reason: "timeout" });
  });

  it("does not start the browser job when the signal is already aborted, and forwards the signal otherwise", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const h1 = harness({ reads: [backup], execute: async () => completion() });
    await expect(send(h1, { signal: aborted.signal })).rejects.toBeInstanceOf(GenerationCancelledError);
    expect(h1.webRelay.execute).not.toHaveBeenCalled();

    const live = new AbortController();
    const h2 = harness({ reads: [backup, saved(newQ, newA)], execute: async () => completion() });
    await send(h2, { signal: live.signal });
    expect(h2.webRelay.execute).toHaveBeenCalledWith(expect.objectContaining({ signal: live.signal }));
  });

  it("lets a finished, proven reply stand when the stop arrived too late (cancel race lost)", async () => {
    const h = harness({ reads: [backup, saved(newQ, newA)], execute: async () => completion({ cancelRaceLost: true }) });
    await expect(send(h)).resolves.toMatchObject({ replyText: "网页完整回复" });
  });
});

describe("regenerate candidates", () => {
  const regenBackup: ChatMessage[] = backup;
  const regenerated = (...ownedMessages: ChatMessage[]): ChatMessage[] => [
    liveHeader, greeting, oldQ, ...ownedMessages.map((message) => owned(message)),
  ];
  const candidateParams = { prefetchedChat: backup.slice(0, -1) };
  const regenCompletion = (current: ChatMessage[], overrides: Partial<WebRelayCompletion> = {}): WebRelayCompletion => completion({
    proof: proofFor(regenBackup, current, "regenerate"),
    messageIndex: 2,
    replyHash: fnv1a32(newA.mes as string),
    ...overrides,
  });

  it("restores the ORIGINAL reply from the backup, on top of the live chat, after a successful candidate", async () => {
    const current = regenerated(newA);
    const h = harness({ reads: [regenBackup, current], execute: async () => regenCompletion(current) });

    const result = await h.service.generateReplyCandidateStreamWithinLock({ ...h.base, ...candidateParams });

    expect(result.assistantMessage.mes).toBe("网页完整回复");
    const written = writtenChat(h);
    expect(written.map((message) => message.mes ?? "")).toEqual(["", "开场", "旧问题", "旧回复"]);
    expect(written[0]).toEqual(liveHeader);
    expect(written[3]!.extra).toEqual(oldA.extra); // the original reply's own extra, not our stamp
  });

  it("restores the original reply after a stopped candidate, and after one that removed it before failing", async () => {
    const stoppedMid = regenerated(partialA);
    const a = harness({
      reads: [regenBackup, stoppedMid],
      execute: async () => regenCompletion(stoppedMid, { cancelled: true, cancelReason: "user", stopApplied: true }),
    });
    await expect(a.service.generateReplyCandidateStreamWithinLock({ ...a.base, ...candidateParams }))
      .rejects.toMatchObject({ code: "GENERATION_CANCELLED", kept: "none" });
    expect(writtenChat(a).map((message) => message.mes ?? "")).toEqual(["", "开场", "旧问题", "旧回复"]);

    const removed = regenerated();
    const b = harness({ reads: [regenBackup, removed], execute: async () => { throw failure(proofFor(regenBackup, removed, "regenerate")); } });
    await expect(b.service.generateReplyCandidateStreamWithinLock({ ...b.base, ...candidateParams }))
      .rejects.toMatchObject({ code: "WEB_RELAY_GENERATE_FAILED" });
    expect(writtenChat(b).map((message) => message.mes ?? "")).toEqual(["", "开场", "旧问题", "旧回复"]);
  });

  it("REGRESSION: a reply that another tab deleted/replaced is not 'restored' over their change", async () => {
    const pageSaved = regenerated(partialA);
    const foreignDeleted = [liveHeader, greeting, oldQ];
    const a = harness({
      reads: [regenBackup, foreignDeleted],
      execute: async () => regenCompletion(pageSaved, { cancelled: true, cancelReason: "user", stopApplied: true }),
    });
    await expect(a.service.generateReplyCandidateStreamWithinLock({ ...a.base, ...candidateParams }))
      .rejects.toBeInstanceOf(GenerationUncertainError);
    expect(a.stClient.saveChat).not.toHaveBeenCalled();

    const unstamped = [liveHeader, greeting, oldQ, { ...partialA }];
    const b = harness({
      reads: [regenBackup, unstamped],
      execute: async () => regenCompletion(pageSaved, { cancelled: true, cancelReason: "user", stopApplied: true }),
    });
    await expect(b.service.generateReplyCandidateStreamWithinLock({ ...b.base, ...candidateParams }))
      .rejects.toBeInstanceOf(GenerationUncertainError);
    expect(b.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("an untouched chat after a failed regeneration needs no write at all", async () => {
    const h = harness({ reads: [regenBackup, regenBackup], execute: async () => { throw failure(null); } });
    await expect(h.service.generateReplyCandidateStreamWithinLock({ ...h.base, ...candidateParams }))
      .rejects.toMatchObject({ code: "WEB_RELAY_GENERATE_FAILED" });
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });
});

describe("direct (compact/enhanced) modes honour stop without writing", () => {
  const chat: ChatMessage[] = [backupHeader, greeting];
  function direct(generate: (params: { signal?: AbortSignal }) => Promise<unknown>) {
    const stClient = {
      getGenerationSettings: vi.fn(async () => structuredClone(settings)),
      getCharacterCard: vi.fn(async () => structuredClone(card)),
      getChatMessages: vi.fn(async () => structuredClone(chat)),
      generateChatReplyStream: vi.fn(generate),
      saveChat: vi.fn(async () => undefined),
    };
    return { stClient, service: new ConversationService(stClient as never, new SessionTaskQueue(), () => "compact", null) };
  }
  const base = { accountId: "account", avatar: "card.png", characterName: "角色", chatFile: "chat", text: "你好" };

  it("still saves user + assistant for a normal send", async () => {
    const { stClient, service } = direct(async () => ({ choices: [{ message: { content: "正常回复" } }] }));
    expect((await service.sendMessageStreamWithinLock(base)).replyText).toBe("正常回复");
    const savedChat = (stClient.saveChat.mock.calls as unknown as Array<[{ chat: ChatMessage[] }]>)[0]![0].chat;
    expect(savedChat.slice(-2).map((message) => message.mes)).toEqual(["你好", "正常回复"]);
  });

  it("aborts the in-flight request and saves nothing", async () => {
    const controller = new AbortController();
    const { stClient, service } = direct(({ signal }) => new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(new GenerationCancelledError("none", "user")));
    }));
    const running = service.sendMessageStreamWithinLock({ ...base, signal: controller.signal });
    await vi.waitFor(() => expect(stClient.generateChatReplyStream).toHaveBeenCalled());
    controller.abort();
    await expect(running).rejects.toMatchObject({ code: "GENERATION_CANCELLED", kept: "none" });
    expect(stClient.saveChat).not.toHaveBeenCalled();
  });

  it("lets a stop that lands before the save win over a reply that just finished", async () => {
    const controller = new AbortController();
    const { stClient, service } = direct(async () => {
      controller.abort();
      return { choices: [{ message: { content: "刚好生成完" } }] };
    });
    await expect(service.sendMessageStreamWithinLock({ ...base, signal: controller.signal }))
      .rejects.toBeInstanceOf(GenerationCancelledError);
    expect(stClient.saveChat).not.toHaveBeenCalled();
  });
});

describe("blank replies at the service level (stale page hints are ignored)", () => {
  const blankA: ChatMessage = { name: "角色", is_user: false, mes: "", send_date: "t4", extra: {} };
  const cleaned: ChatMessage[] = [liveHeader, greeting, oldQ, oldA];
  const emptyError = { code: "GENERATION_EMPTY_REPLY" };

  it("a completion whose hints still point at the PREVIOUS reply is judged by the job's own messages: empty result, owned messages removed", async () => {
    const current = saved(newQ, blankA);
    const h = harness({
      reads: [backup, current],
      // exactly what the old relay reported: index/hash of the latest NON-empty assistant message (the previous reply)
      execute: async () => completion({ proof: proofFor(backup, current, "send"), messageIndex: 2, replyHash: fnv1a32(oldA.mes as string) }),
    });

    const outcome = await send(h).then((value) => ({ value }), (error) => ({ error }));

    expect((outcome as { value?: unknown }).value, "no reply may be produced").toBeUndefined();
    expect((outcome as { error: unknown }).error).toMatchObject(emptyError);
    expect(JSON.stringify((outcome as { error: Error }).error.message)).not.toContain(oldA.mes as string);
    expect(writtenChat(h)).toEqual(cleaned); // only the job's own user + blank messages are gone; live header kept
  });

  it("no usable reply, whatever the shape: blank, whitespace and 'user message only' all remove only what the job owns", async () => {
    for (const tail of [[newQ, blankA], [newQ, { ...blankA, mes: " \n" }], [newQ]]) {
      const current = saved(...tail);
      const h = harness({ reads: [backup, current], execute: async () => completion({ proof: proofFor(backup, current, "send"), messageIndex: null, replyHash: null }) });
      await expect(send(h)).rejects.toMatchObject(emptyError);
      expect(writtenChat(h)).toEqual(cleaned);
    }
  });

  it("when nothing at all changed there is nothing to remove and nothing is written", async () => {
    const h = harness({ reads: [backup, backup], execute: async () => completion({ proof: proofFor(backup, backup, "send"), messageIndex: null, replyHash: null }) });
    await expect(send(h)).rejects.toMatchObject(emptyError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("blank reply + foreign write: uncertain, deletes nothing", async () => {
    const pageSaved = saved(newQ, blankA);
    const h = harness({
      reads: [backup, [...pageSaved, foreignUser]],
      execute: async () => completion({ proof: proofFor(backup, pageSaved, "send") }),
    });
    await expect(send(h)).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("a settled FAILURE that left a blank assistant message cleans up exactly the owned messages and keeps the original error", async () => {
    const current = saved(newQ, blankA);
    const h = harness({ reads: [backup, current], execute: async () => { throw failure(proofFor(backup, current, "send")); } });
    await expect(send(h)).rejects.toMatchObject({ code: "WEB_RELAY_GENERATE_FAILED" });
    expect(writtenChat(h)).toEqual(cleaned);
  });

  it("a STOP that left a blank assistant message is a clean cancellation, not 'uncertain'", async () => {
    const current = saved(newQ, blankA);
    const h = harness({
      reads: [backup, current],
      execute: async () => completion({ cancelled: true, cancelReason: "user", stopApplied: true, proof: proofFor(backup, current, "send") }),
    });
    await expect(send(h)).rejects.toMatchObject({ code: "GENERATION_CANCELLED", kept: "none" });
    expect(writtenChat(h)).toEqual(cleaned);
  });

  it("a candidate whose text normalises to nothing is removed like any candidate (the original reply is put back)", async () => {
    const prefixOnly: ChatMessage = { name: "角色", is_user: false, mes: "角色：", send_date: "t4", extra: {} };
    const current: ChatMessage[] = [liveHeader, greeting, oldQ, owned(prefixOnly)];
    const h = harness({
      reads: [backup, current],
      execute: async () => completion({ proof: proofFor(backup, current, "regenerate"), messageIndex: 2, replyHash: fnv1a32(prefixOnly.mes as string) }),
    });
    await expect(h.service.generateReplyCandidateStreamWithinLock({ ...h.base, prefetchedChat: backup.slice(0, -1) })).rejects.toMatchObject(emptyError);
    expect(writtenChat(h)).toEqual(cleaned);
  });

  it("a saved but undisplayable reply in a persisted send is kept and its NEW identity is carried (never an earlier message's)", async () => {
    const prefixOnly: ChatMessage = { name: "角色", is_user: false, mes: "角色：", send_date: "t4", extra: {} };
    const current = saved(newQ, prefixOnly);
    const h = harness({
      reads: [backup, current],
      execute: async () => completion({ proof: proofFor(backup, current, "send"), messageIndex: 4, replyHash: fnv1a32(prefixOnly.mes as string) }),
    });
    const error = await send(h).catch((caught) => caught);
    expect(error).toMatchObject({ code: "GENERATION_EMPTY_REPLY" });
    expect(error.savedTail).toMatchObject({ messageId: expect.any(String) });
    expect(h.stClient.saveChat).not.toHaveBeenCalled();
  });
});
