import { afterEach, describe, expect, it } from "vitest";
import request from "supertest";
import { WebRelayService } from "../src/core/services/web-relay-service";
import { buildRelayApp } from "./helpers/relay-app";

const services: WebRelayService[] = [];
afterEach(() => { for (const service of services.splice(0)) service.close(); });

function setup(handle = "alice") {
  const service = new WebRelayService({ jobTimeoutMs: 5_000, leaseTimeoutMs: 5_000, presenceTimeoutMs: 60_000, maxPollWaitMs: 0, cancelGraceMs: 5_000 });
  services.push(service);
  const { app, accountId } = buildRelayApp(service, handle);
  return { service, app, accountId };
}

const job = { avatar: "card.png", characterName: "角色", chatFile: "chat", text: "你好", operation: "send" as const };

describe("web-relay HTTP routes", () => {
  it("advertises the cancel capability and pushes stop requests back in the heartbeat response", async () => {
    const { service, app, accountId } = setup();
    await request(app).post("/web-relay/heartbeat").send({ workerId: "w", relayVersion: "1.4.0", capabilities: ["cancel", "save-confirm"] }).expect(200);
    expect(service.getStatus(accountId).supportsCancel).toBe(true);

    const controller = new AbortController();
    const execution = service.execute({ accountId, ...job, signal: controller.signal });
    const polled = await request(app).post("/web-relay/poll").send({ workerId: "w", capabilities: ["cancel"], waitMs: 0 }).expect(200);
    const jobId = polled.body.job.id as string;

    const before = await request(app).post("/web-relay/heartbeat").send({ workerId: "w", activeJobId: jobId, capabilities: ["cancel"] }).expect(200);
    expect(before.body.cancelJobIds).toEqual([]);
    controller.abort();
    const after = await request(app).post("/web-relay/heartbeat").send({ workerId: "w", activeJobId: jobId, capabilities: ["cancel"] }).expect(200);
    expect(after.body.cancelJobIds).toEqual([jobId]);

    await request(app).post(`/web-relay/jobs/${jobId}/cancelled`).send({
      workerId: "w", messageIndex: 3, replyHash: "0a0b0c0d", chatId: "chat", characterAvatar: "card.png", stopApplied: true,
    }).expect(204);
    await expect(execution).resolves.toMatchObject({ cancelled: true, stopApplied: true, replyHash: "0a0b0c0d", messageIndex: 3 });
  });

  it("carries the save-confirmation fields through /complete", async () => {
    const { service, app, accountId } = setup();
    await request(app).post("/web-relay/heartbeat").send({ workerId: "w", capabilities: ["cancel"] });
    const execution = service.execute({ accountId, ...job });
    const polled = await request(app).post("/web-relay/poll").send({ workerId: "w", waitMs: 0 }).expect(200);

    await request(app).post(`/web-relay/jobs/${polled.body.job.id}/complete`).send({
      workerId: "w", messageIndex: 2, chatId: "chat", characterAvatar: "card.png", replyHash: "deadbeef", replyLength: 12,
    }).expect(204);
    await expect(execution).resolves.toMatchObject({ replyHash: "deadbeef", replyLength: 12, cancelled: false });
  });

  it("acknowledges (200 {late:true}) a report for a job the server already settled, instead of a 404", async () => {
    const service = new WebRelayService({ jobTimeoutMs: 5_000, leaseTimeoutMs: 5_000, presenceTimeoutMs: 60_000, maxPollWaitMs: 0, cancelGraceMs: 50 });
    services.push(service);
    const { app, accountId } = buildRelayApp(service);
    await request(app).post("/web-relay/heartbeat").send({ workerId: "w", capabilities: ["cancel"] });
    const controller = new AbortController();
    const execution = service.execute({ accountId, ...job, signal: controller.signal }).catch((error) => error);
    const polled = await request(app).post("/web-relay/poll").send({ workerId: "w", waitMs: 0 });
    const jobId = polled.body.job.id as string;

    controller.abort();
    expect(await execution).toMatchObject({ code: "WEB_RELAY_UNSETTLED", settled: false }); // grace expired, page silent

    for (const [route, body] of [
      ["complete", { workerId: "w", messageIndex: 2 }],
      ["cancelled", { workerId: "w", stopApplied: true }],
      ["fail", { workerId: "w", message: "late" }],
    ] as const) {
      const response = await request(app).post(`/web-relay/jobs/${jobId}/${route}`).send(body);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ late: true });
    }
    // a job id this server never issued is still a real 404
    await request(app).post("/web-relay/jobs/never-issued/complete").send({ workerId: "w" }).expect(404);
  });

  it("reports an unconfirmed failure as unsettled and a normal failure as settled", async () => {
    const { service, app, accountId } = setup();
    await request(app).post("/web-relay/heartbeat").send({ workerId: "w", capabilities: ["cancel"] });

    const first = service.execute({ accountId, ...job }).catch((error) => error);
    const a = await request(app).post("/web-relay/poll").send({ workerId: "w", waitMs: 0 });
    await request(app).post(`/web-relay/jobs/${a.body.job.id}/fail`).send({ workerId: "w", message: "502", settled: true }).expect(204);
    expect(await first).toMatchObject({ code: "WEB_RELAY_GENERATE_FAILED", settled: true });

    const second = service.execute({ accountId, ...job }).catch((error) => error);
    const b = await request(app).post("/web-relay/poll").send({ workerId: "w", waitMs: 0 });
    await request(app).post(`/web-relay/jobs/${b.body.job.id}/fail`).send({ workerId: "w", message: "stop stuck", settled: false }).expect(204);
    expect(await second).toMatchObject({ code: "WEB_RELAY_UNSETTLED", settled: false });
  });

  it("rejects a cancel report for a job that is not being cancelled (409) and one from another user (404)", async () => {
    const { service, app, accountId } = setup();
    const other = buildRelayApp(service, "mallory");
    await request(app).post("/web-relay/heartbeat").send({ workerId: "w", capabilities: ["cancel"] });
    await request(other.app).post("/web-relay/heartbeat").send({ workerId: "m", capabilities: ["cancel"] });
    const execution = service.execute({ accountId, ...job });
    const polled = await request(app).post("/web-relay/poll").send({ workerId: "w", waitMs: 0 });
    const jobId = polled.body.job.id as string;

    const notCancelling = await request(app).post(`/web-relay/jobs/${jobId}/cancelled`).send({ workerId: "w" });
    expect(notCancelling.status).toBe(409);
    expect(notCancelling.body.error.code).toBe("WEB_RELAY_JOB_NOT_CANCELLING");

    const foreign = await request(other.app).post(`/web-relay/jobs/${jobId}/complete`).send({ workerId: "m", messageIndex: 2 });
    expect(foreign.status).toBe(404);

    await request(app).post(`/web-relay/jobs/${jobId}/complete`).send({ workerId: "w", messageIndex: 2 }).expect(204);
    await execution;
  });
});
