/**
 * "A generation produced a blank reply and I was sent the previous turn's reply."
 *
 * Reproduced against the REAL web-relay.js and the real server code with a fake ST that follows SillyTavern 1.18.0:
 * with streaming (this deployment's setting) ST pushes the still-empty assistant message when streaming starts and
 * never removes it, so a blank reply is a blank assistant message sitting after the new user message. Both the old
 * relay helper and the old server helper then skipped that blank message and found the PREVIOUS turn's reply.
 *
 * Every scenario here proves the old text is neither returned nor re-recorded, not merely that a helper returns null.
 */
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../src/core/models/index";
import { pickLatestDialogueRecord } from "../src/infra/st/st-chat-mapper";
import { FakeSt, bodies, foreignMessage, priorExchange, relayAvailable, startSimulation } from "./helpers/relay-sim";

const OLD_REPLY = "旧回复";

async function withPriorTurn(options: { swipes?: boolean } = {}) {
  const sim = await startSimulation();
  const prior = structuredClone(priorExchange);
  if (options.swipes) {
    // the previous reply has an alternative swipe and the older one is selected
    Object.assign(prior[1]!, { swipes: [OLD_REPLY, "旧回复的另一个备选"], swipe_id: 0, swipe_info: [{ send_date: "p2", extra: {} }, { send_date: "p3", extra: {} }] });
  }
  sim.st.store = [{ chat_metadata: { before: true } }, { name: "角色", is_user: false, mes: "开场", send_date: "t0", extra: {} }, ...prior];
  sim.st.metadata = { before: true };
  await sim.st.reloadCurrentChat();
  const original = structuredClone(sim.st.store);
  const regenerate = (signal?: AbortSignal, persist = false) => persist
    ? sim.conversation.regenerateReplyStreamWithinLock({
      accountId: sim.accountId, avatar: "card.png", characterName: "角色", chatFile: "chat",
      prefetchedChat: sim.st.store.slice(0, -1), signal,
    })
    : sim.conversation.generateReplyCandidateStreamWithinLock({
      accountId: sim.accountId, avatar: "card.png", characterName: "角色", chatFile: "chat",
      prefetchedChat: sim.st.store.slice(0, -1), signal,
    });
  return { sim, original, regenerate };
}

/** Run a generation and report what came back: a result (any text) or an error; never throws. */
async function outcomeOf<T>(run: () => Promise<T>): Promise<{ result?: T; error?: { code?: string; message?: string } }> {
  try { return { result: await run() }; } catch (error) { return { error: error as { code?: string; message?: string } }; }
}

const storeWithoutVolatile = (st: FakeSt): ChatMessage[] => st.store.slice(1).map((message) => structuredClone(message));

describe.skipIf(!relayAvailable)("blank replies never fall back to a previous turn (normal send)", () => {
  it("BLANK streamed reply: the user is told there is no usable reply, the old reply is not returned, and the chat is cleaned up", async () => {
    const { sim, original } = await withPriorTurn();
    sim.st.script = { tokens: [], tickMs: 1, firstTokenDelayMs: 0 }; // streaming started, nothing ever arrived

    const outcome = await outcomeOf(() => sim.send("新问题"));

    expect(outcome.result, "a blank generation must not produce a reply at all").toBeUndefined();
    expect(JSON.stringify(outcome)).not.toContain(OLD_REPLY);
    expect(outcome.error?.code).toBe("GENERATION_EMPTY_REPLY");
    // our own user message and the blank assistant message are removed; nothing else changed
    expect(sim.st.store.slice(1)).toEqual(original.slice(1));
    expect(sim.st.store[0]!.chat_metadata).toEqual({ before: true });
    expect(sim.stClient.saveChat).toHaveBeenCalledTimes(1);
  });

  it("WHITESPACE-only reply is treated exactly like a blank one", async () => {
    const { sim, original } = await withPriorTurn();
    sim.st.script = { tokens: ["  ", "\n ", "\t"], tickMs: 1, firstTokenDelayMs: 0 };

    const outcome = await outcomeOf(() => sim.send("新问题"));

    expect(outcome.result).toBeUndefined();
    expect(outcome.error?.code).toBe("GENERATION_EMPTY_REPLY");
    expect(sim.st.store.slice(1)).toEqual(original.slice(1));
  });

  it("NO assistant message at all (ST saved the user message and produced nothing): empty result, user message removed, retry is safe", async () => {
    const { sim, original } = await withPriorTurn();
    sim.st.noop = "after_user";

    const outcome = await outcomeOf(() => sim.send("新问题"));

    expect(outcome.result).toBeUndefined();
    expect(outcome.error?.code).toBe("GENERATION_EMPTY_REPLY");
    expect(sim.st.store.slice(1)).toEqual(original.slice(1));
    // a retry after the cleanup produces exactly one new turn
    sim.st.noop = null;
    sim.st.script = { tokens: ["重试后的新回复"], tickMs: 1, firstTokenDelayMs: 0 };
    const retry = await sim.send("新问题");
    expect(retry.replyText).toBe("重试后的新回复");
    expect(bodies(sim.st)).toEqual(["A:开场", "U:旧问题", `A:${OLD_REPLY}`, "U:新问题", "A:重试后的新回复"]);
  });

  it("ST DECLINED to start (a no-op: nothing changed at all): empty result, nothing written, old reply not reused", async () => {
    const { sim, original } = await withPriorTurn();
    sim.st.noop = "generate";

    const outcome = await outcomeOf(() => sim.send("新问题"));

    expect(outcome.result).toBeUndefined();
    expect(JSON.stringify(outcome)).not.toContain(OLD_REPLY);
    expect(outcome.error?.code).toBe("GENERATION_EMPTY_REPLY");
    expect(sim.st.store.slice(1)).toEqual(original.slice(1));
    expect(sim.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("a genuinely NEW reply whose text equals the previous reply still succeeds, with the NEW message's provenance", async () => {
    const { sim } = await withPriorTurn();
    sim.st.script = { tokens: [OLD_REPLY], tickMs: 1, firstTokenDelayMs: 0 };

    const result = await sim.send("新问题");

    expect(result.replyText).toBe(OLD_REPLY);
    const store = sim.st.store;
    const newReplyIndex = store.length - 1;
    expect(store[newReplyIndex]!.mes).toBe(OLD_REPLY);
    expect((store[newReplyIndex]!.extra as Record<string, unknown>).imBridgeJob).toEqual(expect.any(String));
    // provenance is the new tail, not the previous reply that happens to read the same
    const tail = pickLatestDialogueRecord("card.png", "chat", store);
    expect(result.latestRecord?.messageId).toBe(tail?.messageId);
    const previous = pickLatestDialogueRecord("card.png", "chat", store.slice(0, newReplyIndex - 1));
    expect(result.latestRecord?.messageId).not.toBe(previous?.messageId);
  });

  it("STOP before the first streamed token is a clean cancellation (ST leaves a blank message that must not make it 'uncertain')", async () => {
    const { sim, original } = await withPriorTurn();
    sim.st.script = { tokens: ["回", "复"], tickMs: 5, firstTokenDelayMs: 1_500 };
    const controller = new AbortController();

    const outcomePromise = outcomeOf(() => sim.send("新问题", controller.signal));
    const { vi } = await import("vitest");
    await vi.waitFor(() => expect(sim.st.streamingProcessor).not.toBeNull(), { timeout: 3_000 });
    controller.abort();
    const outcome = await outcomePromise;

    expect(outcome.error?.code).toBe("GENERATION_CANCELLED");
    expect(sim.st.store.slice(1)).toEqual(original.slice(1));
  });

  it("a blank reply while another tab appended a message is uncertain and deletes nothing", async () => {
    const { sim } = await withPriorTurn();
    sim.st.script = { tokens: [], tickMs: 1, firstTokenDelayMs: 0 };
    sim.onRead(2, () => sim.st.foreignAppend(foreignMessage));

    const outcome = await outcomeOf(() => sim.send("新问题"));

    expect(outcome.result).toBeUndefined();
    expect(outcome.error?.code).toBe("GENERATION_OUTCOME_UNCERTAIN");
    expect(sim.stClient.saveChat).not.toHaveBeenCalled();
    expect(sim.st.store.at(-1)!.mes).toBe(foreignMessage.mes);
  });
});

describe.skipIf(!relayAvailable)("blank or no-op regeneration never adopts the previous reply (regenerate / swipe candidates)", () => {
  it("BLANK regenerated candidate with an existing reply AND an old swipe: original message restored intact, no new reply", async () => {
    const { sim, original, regenerate } = await withPriorTurn({ swipes: true });
    sim.st.script = { tokens: [], tickMs: 1, firstTokenDelayMs: 0 };

    const outcome = await outcomeOf(() => regenerate());

    expect(outcome.result).toBeUndefined();
    expect(outcome.error?.code).toBe("GENERATION_EMPTY_REPLY");
    // the previous reply with all of its swipes / selected swipe / extra is exactly as it was
    expect(storeWithoutVolatile(sim.st)).toEqual(original.slice(1));
    expect(sim.st.store.at(-1)!.swipes).toEqual([OLD_REPLY, "旧回复的另一个备选"]);
    expect(sim.st.store[0]!.chat_metadata).toEqual({ before: true });
  });

  it("NO-OP regeneration (ST did nothing, old reply untouched): empty result, the untouched reply is not re-stamped, adopted or returned", async () => {
    const { sim, original, regenerate } = await withPriorTurn({ swipes: true });
    sim.st.noop = "generate";

    const outcome = await outcomeOf(() => regenerate());

    expect(outcome.result).toBeUndefined();
    expect(JSON.stringify(outcome)).not.toContain(OLD_REPLY);
    expect(outcome.error?.code).toBe("GENERATION_EMPTY_REPLY");
    expect(storeWithoutVolatile(sim.st)).toEqual(original.slice(1));
    // no job stamp was written onto the old reply, and nothing was saved
    expect((sim.st.store.at(-1)!.extra as Record<string, unknown>).imBridgeJob).toBeUndefined();
    expect(sim.stClient.saveChat).not.toHaveBeenCalled();
  });

  it("BLANK /redo fallback (regeneration persisted into the chat): original reply restored, empty result", async () => {
    const { sim, original, regenerate } = await withPriorTurn();
    sim.st.script = { tokens: ["   "], tickMs: 1, firstTokenDelayMs: 0 };

    const outcome = await outcomeOf(() => regenerate(undefined, true));

    expect(outcome.result).toBeUndefined();
    expect(outcome.error?.code).toBe("GENERATION_EMPTY_REPLY");
    expect(storeWithoutVolatile(sim.st)).toEqual(original.slice(1));
  });

  it("a genuinely NEW regenerated candidate identical in text to the old reply still succeeds", async () => {
    const { sim, original, regenerate } = await withPriorTurn();
    sim.st.script = { tokens: [OLD_REPLY], tickMs: 1, firstTokenDelayMs: 0 };

    const result = await regenerate();

    expect(result.assistantMessage.mes).toBe(OLD_REPLY);
    expect((result.assistantMessage.extra as Record<string, unknown>).imBridgeJob).toEqual(expect.any(String));
    // candidates are not persisted: the original is back afterwards
    expect(storeWithoutVolatile(sim.st)).toEqual(original.slice(1));
  });
});
