import { afterEach, describe, expect, it, vi } from "vitest";
import { WebRelayService, type WebRelayCompletion } from "../src/core/services/web-relay-service";
import { WebRelayOutcomeError } from "../src/core/services/generation-errors";

const job = {
  accountId: "account",
  operation: "send" as const,
  avatar: "card.png",
  characterName: "角色",
  chatFile: "chat",
  text: "你好",
};

const services: WebRelayService[] = [];

function createService(options: ConstructorParameters<typeof WebRelayService>[0] = {}): WebRelayService {
  const service = new WebRelayService({
    jobTimeoutMs: 5_000,
    presenceTimeoutMs: 60_000,
    leaseTimeoutMs: 5_000,
    maxPollWaitMs: 0,
    cancelGraceMs: 5_000,
    ...options,
  });
  services.push(service);
  return service;
}

function online(service: WebRelayService, workerId = "worker", capabilities: string[] = ["cancel"]): void {
  service.heartbeat("account", { workerId, relayVersion: "1.4.0", capabilities });
}

async function claim(service: WebRelayService, workerId = "worker") {
  const claimed = await service.poll("account", { workerId, capabilities: ["cancel"] }, 0);
  if (!claimed) throw new Error("expected a job to claim");
  return claimed;
}

const settle = <T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> =>
  promise.then((value) => ({ value }), (error) => ({ error }));

afterEach(() => {
  vi.useRealTimers();
  for (const service of services.splice(0)) service.close();
});

describe("WebRelayService cancellation and settlement", () => {
  it("drops a still-pending job when its signal aborts and never hands it to a browser", async () => {
    const service = createService();
    online(service);
    const controller = new AbortController();
    const execution = service.execute({ ...job, signal: controller.signal });

    controller.abort();

    await expect(execution).resolves.toMatchObject({ cancelled: true, neverStarted: true, cancelReason: "user" });
    expect(service.getStatus("account")).toMatchObject({ pendingJobs: 0, activeJobs: 0 });
    expect(await service.poll("account", { workerId: "worker" }, 0)).toBeNull();
  });

  it("does not enqueue anything when the signal is already aborted", async () => {
    const service = createService();
    online(service);
    const controller = new AbortController();
    controller.abort();

    await expect(service.execute({ ...job, signal: controller.signal })).resolves.toMatchObject({
      cancelled: true,
      neverStarted: true,
    });
    expect(service.getStatus("account").pendingJobs).toBe(0);
  });

  it("tells the claiming page to stop through the heartbeat and only resolves when the page settles it", async () => {
    const service = createService();
    online(service);
    const controller = new AbortController();
    const execution = service.execute({ ...job, signal: controller.signal });
    const claimed = await claim(service);

    expect(service.heartbeat("account", { workerId: "worker", capabilities: ["cancel"] }, claimed.id).cancelJobIds)
      .toEqual([]);

    controller.abort();
    const heartbeat = service.heartbeat("account", { workerId: "worker", capabilities: ["cancel"] }, claimed.id);
    expect(heartbeat.cancelJobIds).toEqual([claimed.id]);
    expect(heartbeat.cancellingJobs).toBe(1);

    // Server state is not cleared by the request alone: the browser may still be generating.
    const early = await Promise.race([settle(execution), new Promise((resolve) => setTimeout(() => resolve("pending"), 50))]);
    expect(early).toBe("pending");
    expect(service.getStatus("account").activeJobs).toBe(1);

    service.cancelled("account", "worker", claimed.id, {
      messageIndex: 3,
      replyHash: "0a0b0c0d",
      stopApplied: true,
      chatId: "chat",
      characterAvatar: "card.png",
    });
    await expect(execution).resolves.toMatchObject({
      cancelled: true,
      cancelReason: "user",
      stopApplied: true,
      neverStarted: false,
      messageIndex: 3,
      replyHash: "0a0b0c0d",
    });
    expect(service.getStatus("account")).toMatchObject({ pendingJobs: 0, activeJobs: 0, cancellingJobs: 0 });
  });

  it("only cancels jobs of the owning account and only lets the claiming worker settle them", async () => {
    const service = createService();
    online(service, "worker");
    online(service, "intruder");
    service.heartbeat("other-account", { workerId: "other", capabilities: ["cancel"] });
    const controller = new AbortController();
    const execution = service.execute({ ...job, signal: controller.signal });
    const claimed = await claim(service);

    expect(service.requestCancel("other-account", claimed.id, "user")).toBe("not_found");
    expect(() => service.cancelled("other-account", "other", claimed.id, {})).toThrowError(/不存在/);
    controller.abort();
    expect(() => service.cancelled("account", "intruder", claimed.id, {})).toThrowError(/不属于当前网页中继/);
    expect(service.heartbeat("account", { workerId: "intruder", capabilities: ["cancel"] }).cancelJobIds).toEqual([]);

    service.cancelled("account", "worker", claimed.id, { stopApplied: true });
    await expect(execution).resolves.toMatchObject({ cancelled: true });
  });

  it("refuses to cancel a job whose worker cannot stop generation and lets it finish", async () => {
    const service = createService();
    online(service, "old-worker", []);
    const controller = new AbortController();
    const execution = service.execute({ ...job, signal: controller.signal });
    const claimed = await service.poll("account", { workerId: "old-worker" }, 0);

    expect(service.getStatus("account").supportsCancel).toBe(false);
    controller.abort();
    expect(service.requestCancel("account", claimed!.id, "user")).toBe("unsupported");
    expect(service.heartbeat("account", { workerId: "old-worker" }).cancelJobIds).toEqual([]);

    service.complete("account", "old-worker", claimed!.id, { messageIndex: 2, chatId: "chat", characterAvatar: "card.png" });
    await expect(execution).resolves.toMatchObject({ cancelled: false, cancelRaceLost: false });
  });

  it("lets a normal completion win when the stop arrives after the page already finished", async () => {
    const service = createService();
    online(service);
    const controller = new AbortController();
    const execution = service.execute({ ...job, signal: controller.signal });
    const claimed = await claim(service);

    controller.abort();
    service.complete("account", "worker", claimed.id, {
      messageIndex: 2,
      chatId: "chat",
      characterAvatar: "card.png",
      replyHash: "00112233",
    });

    await expect(execution).resolves.toMatchObject({
      cancelled: false,
      cancelRaceLost: true,
      replyHash: "00112233",
    });
  });

  it("reports an uncertain (unsettled) outcome when the page never acknowledges a stop, and ignores its late reports", async () => {
    vi.useFakeTimers();
    const service = createService({ cancelGraceMs: 100 });
    online(service);
    const controller = new AbortController();
    const execution = settle(service.execute({ ...job, signal: controller.signal }));
    const claimed = await claim(service);

    controller.abort();
    await vi.advanceTimersByTimeAsync(150);
    const { error } = await execution;

    expect(error).toBeInstanceOf(WebRelayOutcomeError);
    expect(error).toMatchObject({ code: "WEB_RELAY_UNSETTLED", settled: false });

    // The page finally reports after the server gave up: acknowledged, never an error, never reapplied.
    expect(service.cancelled("account", "worker", claimed.id, { stopApplied: true })).toBe("late");
    expect(service.complete("account", "worker", claimed.id, { messageIndex: 2 })).toBe("late");
    expect(service.fail("account", "worker", claimed.id, "x")).toBe("late");
  });

  it("treats a lost lease as unsettled (never as a safe failure) and acknowledges the late completion", async () => {
    vi.useFakeTimers();
    const service = createService({ leaseTimeoutMs: 1_000, presenceTimeoutMs: 600_000 });
    online(service);
    const execution = settle(service.execute({ ...job }));
    const claimed = await claim(service);

    await vi.advanceTimersByTimeAsync(1_500);
    service.getStatus("account");
    const { error } = await execution;

    expect(error).toMatchObject({ code: "WEB_RELAY_DISCONNECTED", settled: false, kind: "lost" });
    expect(service.complete("account", "worker", claimed.id, { messageIndex: 2, chatId: "chat" })).toBe("late");
    expect(service.getStatus("account").activeJobs).toBe(0);
  });

  it("detects a dead page proactively, without anyone polling the status", async () => {
    vi.useFakeTimers();
    const service = createService({ leaseTimeoutMs: 1_000, presenceTimeoutMs: 600_000 });
    online(service);
    const execution = settle(service.execute({ ...job }));
    await claim(service);

    // nothing calls getStatus()/poll(): only the service's own sweep can notice the lost lease
    await vi.advanceTimersByTimeAsync(2_500);

    expect((await execution).error).toMatchObject({ code: "WEB_RELAY_DISCONNECTED", settled: false });
  });

  it("keeps a worker's advertised capabilities when a later request omits them, and honours an explicit list", async () => {
    const service = createService();
    service.heartbeat("account", { workerId: "worker", capabilities: ["cancel"] });
    service.heartbeat("account", { workerId: "worker" });
    await service.poll("account", { workerId: "worker" }, 0);
    expect(service.getStatus("account").supportsCancel).toBe(true);

    service.heartbeat("account", { workerId: "worker", capabilities: [] });
    expect(service.getStatus("account").supportsCancel).toBe(false);
  });

  it("keeps a job alive while heartbeats renew its lease", async () => {
    vi.useFakeTimers();
    const service = createService({ leaseTimeoutMs: 1_000, jobTimeoutMs: 60_000, presenceTimeoutMs: 600_000 });
    online(service);
    const execution = settle(service.execute({ ...job }));
    const claimed = await claim(service);

    for (let tick = 0; tick < 5; tick += 1) {
      await vi.advanceTimersByTimeAsync(800);
      service.heartbeat("account", { workerId: "worker", capabilities: ["cancel"] }, claimed.id);
    }
    expect(service.getStatus("account").activeJobs).toBe(1);

    service.complete("account", "worker", claimed.id, { messageIndex: 2 });
    expect((await execution).value).toMatchObject({ cancelled: false });
  });

  it("asks the page to stop at the generation timeout and settles as a timeout cancellation", async () => {
    vi.useFakeTimers();
    const service = createService({ jobTimeoutMs: 1_000, leaseTimeoutMs: 60_000, presenceTimeoutMs: 600_000 });
    online(service);
    const execution = settle(service.execute({ ...job }));
    const claimed = await claim(service);

    await vi.advanceTimersByTimeAsync(1_100);
    expect(service.heartbeat("account", { workerId: "worker", capabilities: ["cancel"] }, claimed.id).cancelJobIds)
      .toEqual([claimed.id]);

    service.cancelled("account", "worker", claimed.id, { stopApplied: true });
    expect((await execution).value).toMatchObject({ cancelled: true, cancelReason: "timeout", stopApplied: true });
  });

  it("cannot stop a timed-out job on an old page, so the outcome is uncertain rather than rolled back", async () => {
    vi.useFakeTimers();
    const service = createService({ jobTimeoutMs: 1_000, leaseTimeoutMs: 60_000, presenceTimeoutMs: 600_000 });
    online(service, "old-worker", []);
    const execution = settle(service.execute({ ...job }));
    await service.poll("account", { workerId: "old-worker" }, 0);

    await vi.advanceTimersByTimeAsync(1_100);
    const { error } = await execution;
    expect(error).toMatchObject({ code: "WEB_RELAY_TIMEOUT", settled: false, kind: "timeout" });
  });

  it("starts the generation timeout at claim, not at enqueue, but still bounds queue waiting", async () => {
    vi.useFakeTimers();
    const service = createService({ jobTimeoutMs: 1_000, leaseTimeoutMs: 60_000, presenceTimeoutMs: 600_000 });
    online(service);
    const first = settle(service.execute({ ...job }));
    await vi.advanceTimersByTimeAsync(800);
    const claimed = await claim(service);
    await vi.advanceTimersByTimeAsync(800);
    service.heartbeat("account", { workerId: "worker", capabilities: ["cancel"] }, claimed.id);
    expect(service.getStatus("account").activeJobs).toBe(1);
    service.complete("account", "worker", claimed.id, { messageIndex: 2 });
    expect((await first).value).toMatchObject({ cancelled: false });

    const queued = settle(service.execute({ ...job, chatFile: "other-chat" }));
    await vi.advanceTimersByTimeAsync(1_100);
    expect((await queued).error).toMatchObject({ code: "WEB_RELAY_TIMEOUT", settled: true });
  });

  it("separates a settled failure from one the page could not confirm", async () => {
    const service = createService();
    online(service);
    const failed = settle(service.execute({ ...job }));
    const first = await claim(service);
    service.fail("account", "worker", first.id, "API 502");
    expect((await failed).error).toMatchObject({ code: "WEB_RELAY_GENERATE_FAILED", settled: true });

    const unknown = settle(service.execute({ ...job }));
    const second = await claim(service);
    service.fail("account", "worker", second.id, "stop did not settle", { settled: false });
    expect((await unknown).error).toMatchObject({ code: "WEB_RELAY_UNSETTLED", settled: false });
  });

  it("treats a page error after a user stop as a cancellation", async () => {
    const service = createService();
    online(service);
    const controller = new AbortController();
    const execution = service.execute({ ...job, signal: controller.signal });
    const claimed = await claim(service);
    controller.abort();

    service.fail("account", "worker", claimed.id, "AbortError: Clicked stop button");
    await expect(execution).resolves.toMatchObject({ cancelled: true, cancelReason: "user" });
  });

  it("rejects a cancel report for a job that was never asked to stop", async () => {
    const service = createService();
    online(service);
    const execution = service.execute({ ...job });
    const claimed = await claim(service);

    expect(() => service.cancelled("account", "worker", claimed.id, {})).toThrowError(/没有收到停止请求/);
    service.complete("account", "worker", claimed.id, { messageIndex: 2 });
    await execution;
  });

  it("settles pending jobs as safe and claimed jobs as uncertain when the relay service shuts down", async () => {
    const service = createService();
    online(service);
    const claimedRun = settle(service.execute({ ...job }));
    await claim(service);
    const pendingRun = settle(service.execute({ ...job, chatFile: "queued-chat" }));

    service.close();

    expect((await claimedRun).error).toMatchObject({ code: "WEB_RELAY_CLOSED", settled: false });
    expect((await pendingRun).error).toMatchObject({ code: "WEB_RELAY_CLOSED", settled: true });
  });

  it("exposes the completion fields used to confirm a save", async () => {
    const service = createService();
    online(service);
    const execution = service.execute({ ...job });
    const claimed = await claim(service);
    service.complete("account", "worker", claimed.id, {
      messageIndex: 2,
      chatId: "chat",
      characterAvatar: "card.png",
      replyHash: "deadbeef",
      replyLength: 12,
    });
    const completion: WebRelayCompletion = await execution;
    expect(completion).toMatchObject({ replyHash: "deadbeef", replyLength: 12, cancelled: false });
  });
});
