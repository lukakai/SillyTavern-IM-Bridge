import { describe, expect, it } from "vitest";
import { GenerationRegistry, MAX_RUNS_PER_SESSION } from "../src/core/services/generation-registry";

const base = {
  accountId: "account-a",
  telegramChatId: "99",
  sessionKey: "card.png::chat",
  kind: "send" as const,
  mode: "web" as const,
};

describe("GenerationRegistry", () => {
  it("stops are synchronous, scoped to account + Telegram chat, and abort the run's signal", () => {
    const registry = new GenerationRegistry();
    const mine = registry.begin(base);
    const otherChat = registry.begin({ ...base, telegramChatId: "100", sessionKey: "card.png::chat2" });
    const otherAccount = registry.begin({ ...base, accountId: "account-b", sessionKey: "card.png::chat3" });

    const result = registry.requestStop({ accountId: "account-a", telegramChatId: "99", requestedBy: "555" });

    expect(result.stopped.map((run) => run.id)).toEqual([mine.id]);
    expect(mine.controller.signal.aborted).toBe(true);
    expect(mine.state).toBe("stopping");
    expect(mine.stopRequestedBy).toBe("555");
    expect(otherChat.controller.signal.aborted).toBe(false);
    expect(otherAccount.controller.signal.aborted).toBe(false);
  });

  it("a run id only stops that run, and never one owned by another account or chat", () => {
    const registry = new GenerationRegistry();
    const first = registry.begin(base);
    const second = registry.begin({ ...base, sessionKey: "card.png::chat-b" });

    expect(registry.requestStop({ accountId: "account-b", telegramChatId: "99", runId: first.id, requestedBy: "1" }).stopped)
      .toEqual([]);
    expect(registry.requestStop({ accountId: "account-a", telegramChatId: "100", runId: first.id, requestedBy: "1" }).stopped)
      .toEqual([]);
    expect(first.controller.signal.aborted).toBe(false);

    const result = registry.requestStop({ accountId: "account-a", telegramChatId: "99", runId: first.id, requestedBy: "1" });
    expect(result.stopped).toEqual([first]);
    expect(second.controller.signal.aborted).toBe(false);
  });

  it("reports a repeated stop as already in progress and ignores settled runs", () => {
    const registry = new GenerationRegistry();
    const run = registry.begin(base);
    registry.requestStop({ accountId: "account-a", telegramChatId: "99", requestedBy: "1" });
    expect(registry.requestStop({ accountId: "account-a", telegramChatId: "99", requestedBy: "1" }).already).toEqual([run]);

    registry.settle(run);
    expect(registry.get(run.id)).toBeNull();
    expect(registry.requestStop({ accountId: "account-a", telegramChatId: "99", runId: run.id, requestedBy: "1" }))
      .toEqual({ stopped: [], already: [] });
    expect(registry.hasActive("account-a", base.sessionKey)).toBe(false);
  });

  it("tracks queued/running state and per-session ownership", () => {
    const registry = new GenerationRegistry();
    const run = registry.begin(base);
    expect(run.state).toBe("queued");
    expect(registry.hasActive("account-a", base.sessionKey)).toBe(true);
    expect(registry.hasActive("account-a", "other::session")).toBe(false);
    expect(registry.hasActive("account-b", base.sessionKey)).toBe(false);
    registry.markRunning(run);
    expect(run.state).toBe("running");
    registry.requestStop({ accountId: "account-a", telegramChatId: "99", requestedBy: "1" });
    registry.markRunning(run);
    expect(run.state).toBe("stopping");
  });

  it("bounds how many generations may pile up on one session", () => {
    const registry = new GenerationRegistry();
    for (let index = 0; index < MAX_RUNS_PER_SESSION; index += 1) registry.begin(base);
    expect(() => registry.begin(base)).toThrowError(/排队的生成任务过多/);
    expect(() => registry.begin({ ...base, sessionKey: "card.png::other" })).not.toThrow();
  });

  it("shutdown aborts every run of the account, waits for them to settle and refuses new work", async () => {
    const registry = new GenerationRegistry();
    const run = registry.begin(base);
    const other = registry.begin({ ...base, accountId: "account-b", sessionKey: "x::y" });
    run.controller.signal.addEventListener("abort", () => setTimeout(() => registry.settle(run), 10));

    const unsettled = await registry.closeAccount("account-a", 1_000);

    expect(unsettled).toBe(0);
    expect(run.controller.signal.aborted).toBe(true);
    expect(run.stopRequestedBy).toBe("shutdown");
    expect(other.controller.signal.aborted).toBe(false);
    expect(() => registry.begin(base)).toThrowError(/正在停止/);
    registry.reopen("account-a");
    expect(() => registry.begin(base)).not.toThrow();
  });

  it("does not hang shutdown on a run that never settles", async () => {
    const registry = new GenerationRegistry();
    registry.begin(base);
    const started = Date.now();
    expect(await registry.closeAccount("account-a", 50)).toBe(1);
    expect(Date.now() - started).toBeLessThan(500);
  });
});
