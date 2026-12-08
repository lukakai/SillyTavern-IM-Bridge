/**
 * End-to-end simulation of Telegram -> ConversationService -> WebRelayService -> real web-relay.js -> "ST".
 *
 * What is real:   ConversationService (web mode), WebRelayService, the Express routes, and the *actual*
 *                 web-relay.js from the sibling UI repository (its four SillyTavern imports are rewritten to
 *                 stubs in a scratch directory; one timing constant is shortened).
 * What is faked:  SillyTavern itself. FakeSt models only what the relay relies on: a page-memory chat, a saved
 *                 chat file, generate() that saves the user message first and streams tokens, stopGeneration()
 *                 that aborts the stream (partial text is kept and saved; a blank reply stays as a blank
 *                 assistant message), and saveChat(). It follows SillyTavern 1.18.0 as read from the installed
 *                 source (see tests/helpers/relay-sim.ts) but it is NOT the real thing: the production
 *                 behaviour still has to be confirmed in a real browser (see README, "Validation").
 */
import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../src/core/models/index";
import { GenerationCancelledError, GenerationUncertainError } from "../src/core/services/generation-errors";
import { FakeSt, bodies, foreignMessage, priorExchange, relayAvailable, sleep, startSimulation } from "./helpers/relay-sim";

describe.skipIf(!relayAvailable)("real web-relay.js against a simulated ST", () => {
  it("a normal send completes only after ST saved the reply, with no bridge-side rewrite", async () => {
    const sim = await startSimulation();

    const result = await sim.send("问题");

    expect(result.replyText).toBe("你好呀");
    expect(bodies(sim.st)).toEqual(["A:开场", "U:问题", "A:你好呀"]);
    expect(sim.stClient.saveChat).not.toHaveBeenCalled();
    expect(sim.st.stopCalls).toBe(0);
    expect(sim.relayService.getStatus(sim.accountId)).toMatchObject({ pendingJobs: 0, activeJobs: 0 });
  });

  it("Stop reaches the browser, aborts ST's stream, keeps the saved partial reply and settles the job", async () => {
    const sim = await startSimulation();
    sim.st.script = { tokens: Array.from({ length: 80 }, (_, index) => `字${index}`), tickMs: 25, firstTokenDelayMs: 0 };
    const controller = new AbortController();

    const running = sim.send("长问题", controller.signal);
    const outcome = running.catch((error) => error);
    await vi.waitFor(() => expect(sim.st.chat.at(-1)?.mes.length ?? 0).toBeGreaterThan(6), { timeout: 3_000 });
    controller.abort();
    const error = await outcome;

    expect(error).toBeInstanceOf(GenerationCancelledError);
    expect(error).toMatchObject({ kept: "partial_reply", reason: "user" });
    expect(sim.st.stopCalls).toBeGreaterThanOrEqual(1);
    expect(sim.st.streamingProcessor).toBeNull();

    const partial = (error as GenerationCancelledError).partialText!;
    expect(partial.length).toBeGreaterThan(0);
    expect(partial.length).toBeLessThan(sim.st.script.tokens.join("").length);
    expect(bodies(sim.st)).toEqual(["A:开场", "U:长问题", `A:${partial}`]);
    expect(sim.stClient.saveChat).not.toHaveBeenCalled(); // no rollback of saved history
    expect(sim.relayService.getStatus(sim.accountId)).toMatchObject({ pendingJobs: 0, activeJobs: 0, cancellingJobs: 0 });

    // ST really stopped: the reply does not keep growing after the job was settled
    await sleep(150);
    expect(sim.st.store.at(-1)!.mes).toBe(partial);
  });

  it("Stop before any token: only the bridge's own user message is removed, and a resend is not duplicated", async () => {
    const sim = await startSimulation();
    sim.st.script = { tokens: ["回", "复"], tickMs: 5, firstTokenDelayMs: 2_000 };
    const controller = new AbortController();

    const outcome = sim.send("先停掉", controller.signal).catch((error) => error);
    await vi.waitFor(() => expect(sim.st.streamingProcessor).not.toBeNull(), { timeout: 3_000 });
    controller.abort();
    const error = await outcome;

    expect(error).toMatchObject({ code: "GENERATION_CANCELLED", kept: "none" });
    expect(bodies(sim.st)).toEqual(["A:开场"]);
    expect(sim.stClient.saveChat).toHaveBeenCalledTimes(1);

    // the user can simply send again; the turn exists exactly once
    sim.st.script = { tokens: ["好"], tickMs: 1, firstTokenDelayMs: 0 };
    await sim.send("先停掉");
    expect(bodies(sim.st)).toEqual(["A:开场", "U:先停掉", "A:好"]);
  });

  it("a message queued behind a running generation can be stopped without ever reaching the browser", async () => {
    const sim = await startSimulation();
    sim.st.script = { tokens: Array.from({ length: 20 }, () => "字"), tickMs: 20, firstTokenDelayMs: 0 };
    const first = sim.send("第一条");
    const controller = new AbortController();
    await vi.waitFor(() => expect(sim.st.generateCalls).toBe(1), { timeout: 3_000 });
    const second = sim.send("第二条", controller.signal).catch((error) => error);

    controller.abort();
    const firstResult = await first;
    const secondError = await second;

    expect(firstResult.replyText).toBe("字".repeat(20));
    expect(secondError).toBeInstanceOf(GenerationCancelledError);
    expect(sim.st.generateCalls).toBe(1);
    expect(bodies(sim.st)).toEqual(["A:开场", "U:第一条", `A:${"字".repeat(20)}`]);
  });

  it("a stop that lands after ST already finished keeps the finished reply (cancel race lost)", async () => {
    const sim = await startSimulation();
    sim.st.script = { tokens: ["好"], tickMs: 0, firstTokenDelayMs: 0 };
    const controller = new AbortController();

    const outcome = sim.send("快速问题", controller.signal).catch((error) => error);
    await vi.waitFor(() => expect(sim.st.generateCalls).toBe(1), { timeout: 3_000 });
    await vi.waitFor(() => expect(sim.st.streamingProcessor).toBeNull());
    controller.abort();
    const result = await outcome;

    expect(result).toMatchObject({ replyText: "好" });
    expect(sim.st.stopCalls).toBe(0);
    expect(bodies(sim.st)).toEqual(["A:开场", "U:快速问题", "A:好"]);
  });

  it("lease loss mid-generation: reported as uncertain, nothing restored, and the late completion is not applied twice", async () => {
    const sim = await startSimulation({ leaseTimeoutMs: 1_000 });
    vi.spyOn(console, "warn").mockImplementation(() => undefined); // the page logs every failed heartbeat
    sim.st.script = { tokens: Array.from({ length: 30 }, () => "字"), tickMs: 80, firstTokenDelayMs: 0 };

    const outcome = sim.send("会断线的问题").catch((error) => error);
    await vi.waitFor(() => expect(sim.st.streamingProcessor).not.toBeNull(), { timeout: 3_000 });
    sim.flags.blockHeartbeat = true; // the page keeps generating but its lease can no longer be renewed
    const error = await outcome;

    expect(error).toBeInstanceOf(GenerationUncertainError);
    expect(sim.stClient.saveChat).not.toHaveBeenCalled(); // never restored while the browser may still be generating
    expect(sim.relayService.getStatus(sim.accountId).activeJobs).toBe(0);

    // the browser finishes by itself and ST saves the full turn exactly once
    await vi.waitFor(() => expect(sim.st.streamingProcessor).toBeNull(), { timeout: 5_000 });
    await vi.waitFor(() => expect(sim.reports.some((report) => report.path.endsWith("/complete"))).toBe(true), { timeout: 3_000 });
    expect(bodies(sim.st)).toEqual(["A:开场", "U:会断线的问题", `A:${"字".repeat(30)}`]);
    const late = sim.reports.find((report) => report.path.endsWith("/complete"))!;
    expect(late.status).toBe(200);
    expect(late.body).toEqual({ late: true });
    expect(sim.stClient.saveChat).not.toHaveBeenCalled();
    sim.flags.blockHeartbeat = false;
  });

  it("the page stamps exactly the messages it produced with the job id, and nothing else", async () => {
    const sim = await startSimulation();
    sim.st.store = [{ chat_metadata: {} }, ...structuredClone(priorExchange)];
    await sim.st.reloadCurrentChat();

    await sim.send("新问题");

    const body = sim.st.store.slice(1);
    expect(body.map((message) => Boolean((message.extra as Record<string, unknown>)?.imBridgeJob))).toEqual([false, false, true, true]);
    expect(new Set(body.slice(2).map((message) => (message.extra as Record<string, unknown>).imBridgeJob)).size).toBe(1);
    expect(body[1]!.extra).toEqual({ keep: "me" }); // older messages' extra is untouched
  });

  it("GENUINE OWNED FAILURE: the job's own user message is removed, ST's live metadata is kept, and a retry does not duplicate", async () => {
    const sim = await startSimulation();
    sim.st.store = [{ chat_metadata: { before: true } }, ...structuredClone(priorExchange)];
    await sim.st.reloadCurrentChat();
    sim.st.metadata = { before: true };
    sim.st.failMode = "after_user";

    const error = await sim.send("会失败的问题").catch((caught) => caught);

    expect(error).toMatchObject({ code: "WEB_RELAY_GENERATE_FAILED" });
    expect(sim.stClient.saveChat).toHaveBeenCalledTimes(1);
    expect(bodies(sim.st)).toEqual(["U:旧问题", "A:旧回复"]);
    // metadata the page changed while building the turn is NOT rolled back to the stale pre-turn header
    expect(sim.st.store[0]!.chat_metadata).toEqual({ before: true, touched: true });
    expect(sim.st.store[2]!.extra).toEqual({ keep: "me" });

    sim.st.failMode = null;
    sim.st.script = { tokens: ["好"], tickMs: 1, firstTokenDelayMs: 0 };
    await sim.send("会失败的问题");
    expect(bodies(sim.st)).toEqual(["U:旧问题", "A:旧回复", "U:会失败的问题", "A:好"]);
  });

  it("REPORTED BUG: a job that wrote nothing does not delete a message another ST tab appended", async () => {
    const sim = await startSimulation();
    sim.st.failMode = "before_user"; // ST fails before saving anything: the page's memory never changed
    sim.onRead(2, () => sim.st.foreignAppend(foreignMessage)); // another tab appends before the bridge reconciles

    const error = await sim.send("什么都没写入").catch((caught) => caught);

    expect(error).toBeInstanceOf(GenerationUncertainError);
    expect(sim.stClient.saveChat).not.toHaveBeenCalled();
    expect(bodies(sim.st)).toEqual(["A:开场", "U:unrelated edit from the ST webpage"]);
  });

  it("the job's own user message edited by another tab before cleanup is not deleted", async () => {
    const sim = await startSimulation();
    sim.st.failMode = "after_user";
    sim.onRead(2, () => sim.st.foreignEditLast("edited from the ST webpage"));

    const error = await sim.send("原始问题").catch((caught) => caught);

    expect(error).toBeInstanceOf(GenerationUncertainError);
    expect(sim.stClient.saveChat).not.toHaveBeenCalled();
    expect(bodies(sim.st)).toEqual(["A:开场", "U:edited from the ST webpage"]);
  });

  it("identical text from a different operation is not mistaken for this job's message", async () => {
    const sim = await startSimulation();
    sim.st.failMode = "before_user";
    // another tab writes the same text with the same name/date that this job would have used: content alone proves nothing
    sim.onRead(2, () => sim.st.foreignAppend({ name: "用户", is_user: true, mes: "同样的话", send_date: "u1", extra: {} }));

    await expect(sim.send("同样的话")).rejects.toBeInstanceOf(GenerationUncertainError);
    expect(sim.stClient.saveChat).not.toHaveBeenCalled();
    expect(bodies(sim.st)).toEqual(["A:开场", "U:同样的话"]);
  });

  it("stopped partial reply followed by a foreign write is neither kept nor cleaned up", async () => {
    const sim = await startSimulation();
    sim.st.script = { tokens: Array.from({ length: 80 }, (_, index) => `字${index}`), tickMs: 25, firstTokenDelayMs: 0 };
    sim.onRead(2, () => sim.st.foreignAppend(foreignMessage));
    const controller = new AbortController();

    const outcome = sim.send("长问题", controller.signal).catch((error) => error);
    await vi.waitFor(() => expect(sim.st.chat.at(-1)?.mes.length ?? 0).toBeGreaterThan(6), { timeout: 3_000 });
    controller.abort();
    const error = await outcome;

    expect(error).toBeInstanceOf(GenerationUncertainError);
    expect(sim.stClient.saveChat).not.toHaveBeenCalled();
    expect(sim.st.store.at(-1)!.mes).toBe(foreignMessage.mes);
  });

  it("stop before the first token still cleans up only the job's own message, keeping metadata", async () => {
    const sim = await startSimulation();
    sim.st.metadata = { variables: { hp: 3 } };
    sim.st.script = { tokens: ["回", "复"], tickMs: 5, firstTokenDelayMs: 2_000 };
    const controller = new AbortController();

    const outcome = sim.send("先停掉", controller.signal).catch((error) => error);
    await vi.waitFor(() => expect(sim.st.streamingProcessor).not.toBeNull(), { timeout: 3_000 });
    controller.abort();

    expect(await outcome).toMatchObject({ code: "GENERATION_CANCELLED", kept: "none" });
    expect(bodies(sim.st)).toEqual(["A:开场"]);
    expect(sim.st.store[0]!.chat_metadata).toEqual({ variables: { hp: 3 } });
  });

  describe("regenerate candidates (swipes)", () => {
    async function withPriorExchange() {
      const sim = await startSimulation();
      sim.st.store = [{ chat_metadata: {} }, ...structuredClone(priorExchange)];
      await sim.st.reloadCurrentChat();
      const candidate = (signal?: AbortSignal) => sim.conversation.generateReplyCandidateStreamWithinLock({
        accountId: sim.accountId, avatar: "card.png", characterName: "角色", chatFile: "chat",
        prefetchedChat: sim.st.store.slice(0, -1), signal,
      });
      return { sim, candidate };
    }

    it("a finished candidate is captured, then the ORIGINAL reply is put back (with its own extra)", async () => {
      const { sim, candidate } = await withPriorExchange();
      sim.st.script = { tokens: ["新", "回复"], tickMs: 2, firstTokenDelayMs: 0 };

      const result = await candidate();

      expect(result.assistantMessage.mes).toBe("新回复");
      expect(bodies(sim.st)).toEqual(["U:旧问题", "A:旧回复"]);
      expect(sim.st.store[2]!.extra).toEqual({ keep: "me" });
    });

    it("a stopped candidate is discarded and the original reply is restored", async () => {
      const { sim, candidate } = await withPriorExchange();
      sim.st.script = { tokens: Array.from({ length: 80 }, (_, index) => `字${index}`), tickMs: 25, firstTokenDelayMs: 0 };
      const controller = new AbortController();
      const outcome = candidate(controller.signal).catch((error) => error);
      await vi.waitFor(() => expect(sim.st.chat.at(-1)?.mes.length ?? 0).toBeGreaterThan(6), { timeout: 3_000 });
      controller.abort();
      expect(await outcome).toMatchObject({ code: "GENERATION_CANCELLED", kept: "none" });
      expect(bodies(sim.st)).toEqual(["U:旧问题", "A:旧回复"]);
    });

    it("a stopped candidate is not 'restored' over a reply another tab deleted meanwhile", async () => {
      const second = await withPriorExchange();
      second.sim.st.script = { tokens: Array.from({ length: 80 }, (_, index) => `字${index}`), tickMs: 25, firstTokenDelayMs: 0 };
      second.sim.onRead(2, () => { second.sim.st.store = second.sim.st.store.slice(0, 2); });
      const controller2 = new AbortController();
      const outcome2 = second.candidate(controller2.signal).catch((error) => error);
      await vi.waitFor(() => expect(second.sim.st.chat.at(-1)?.mes.length ?? 0).toBeGreaterThan(6), { timeout: 3_000 });
      controller2.abort();
      expect(await outcome2).toBeInstanceOf(GenerationUncertainError);
      expect(second.sim.stClient.saveChat).not.toHaveBeenCalled();
      expect(bodies(second.sim.st)).toEqual(["U:旧问题"]);
    });

    it("REGRESSION: stopping regenerate before stream starts flushes ST's popped state and restores the original reply", async () => {
      const { sim, candidate } = await withPriorExchange();
      sim.st.script = { tokens: ["新", "回复"], tickMs: 5, firstTokenDelayMs: 0, preStreamDelayMs: 2_000 };
      const controller = new AbortController();

      const outcome = candidate(controller.signal).catch((error) => error);
      await vi.waitFor(() => expect(sim.st.inPreStream).toBe(true), { timeout: 3_000 });
      // ST has already popped `A:旧回复` from in-memory `chat`, while `store` on disk was not flushed by ST yet
      expect(sim.st.chat).toHaveLength(1);
      controller.abort();

      expect(await outcome).toMatchObject({ code: "GENERATION_CANCELLED", kept: "none" });
      expect(bodies(sim.st)).toEqual(["U:旧问题", "A:旧回复"]);
      expect(sim.st.store[2]!.extra).toEqual({ keep: "me" });
    });

    it("self-heals a dangling user message tail via regenerate candidate without duplicating the user message", async () => {
      const sim = await startSimulation();
      sim.st.store = [
        { chat_metadata: {} },
        { name: "用户", is_user: true, mes: "悬挂的用户消息", send_date: "u-dangling", extra: { oracle: 1 } },
      ];
      await sim.st.reloadCurrentChat();
      sim.st.script = { tokens: ["补", "齐", "回复"], tickMs: 2, firstTokenDelayMs: 0 };

      const result = await sim.conversation.generateReplyCandidateStreamWithinLock({
        accountId: sim.accountId,
        avatar: "card.png",
        characterName: "角色",
        chatFile: "chat",
        prefetchedChat: sim.st.store,
      });

      expect(result.assistantMessage.mes).toBe("补齐回复");
      // Candidate mode leaves the underlying chat untouched for ChatEditService to commit cleanly
      expect(bodies(sim.st)).toEqual(["U:悬挂的用户消息"]);
      expect(sim.st.store[1]!.extra).toEqual({ oracle: 1 });
    });
  });
});
