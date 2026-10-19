import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSqlitePersistence } from "../src/infra/persistence/sqlite-store";

let tmpDir: string;
let persistence: ReturnType<typeof createSqlitePersistence>;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "st-im-bridge-turns-"));
  persistence = createSqlitePersistence(path.join(tmpDir, "app.db"));
});

afterEach(() => {
  persistence.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function addSend(overrides: Partial<Parameters<typeof persistence.turnRepository.createTurnRecord>[0]> & { chatId?: string } = {}) {
  const { chatId = "99", ...rest } = overrides;
  return persistence.turnRepository.createTurnRecord({
    accountId: "handle:alice",
    channel: "telegram",
    sessionKey: "card.png::chat",
    clientTurnId: "123",
    operation: "telegram_send_stream",
    status: "started",
    externalRefs: { chatId },
    ...rest,
  });
}

describe("turn dedupe lookup (account + Telegram chat + Telegram message)", () => {
  it("finds a delivered message and only that exact identity", () => {
    const id = addSend();
    const repo = persistence.turnRepository;
    expect(repo.findTelegramSendByMessage({ accountId: "handle:alice", chatId: "99", messageId: "123" })?.id).toBe(id);
    // same message id in another Telegram chat, another account, or a different message: not a duplicate
    expect(repo.findTelegramSendByMessage({ accountId: "handle:alice", chatId: "100", messageId: "123" })).toBeNull();
    expect(repo.findTelegramSendByMessage({ accountId: "handle:bob", chatId: "99", messageId: "123" })).toBeNull();
    expect(repo.findTelegramSendByMessage({ accountId: "handle:alice", chatId: "99", messageId: "124" })).toBeNull();
  });

  it("matches regardless of the record's status, so a redelivered update never regenerates", () => {
    const repo = persistence.turnRepository;
    for (const status of ["started", "completed", "failed", "cancelled", "interrupted", "uncertain"] as const) {
      const id = addSend({ clientTurnId: `m-${status}`, status });
      expect(repo.findTelegramSendByMessage({ accountId: "handle:alice", chatId: "99", messageId: `m-${status}` })?.id).toBe(id);
    }
  });

  it("does not treat an intentional retry or a redo as the original message", () => {
    const repo = persistence.turnRepository;
    addSend({ clientTurnId: "retry:42:callback-1" });
    addSend({ clientTurnId: "123", operation: "telegram_redo_stream" });
    expect(repo.findTelegramSendByMessage({ accountId: "handle:alice", chatId: "99", messageId: "123" })).toBeNull();
  });

  it("returns the newest record when a message was somehow recorded twice", () => {
    addSend();
    const newer = addSend();
    expect(persistence.turnRepository.findTelegramSendByMessage({
      accountId: "handle:alice", chatId: "99", messageId: "123",
    })?.id).toBe(newer);
  });
});

describe("startup recovery of interrupted turns", () => {
  it("marks unfinished sends interrupted, restores interrupted redos to completed, and leaves the rest", () => {
    const repo = persistence.turnRepository;
    const startedSend = addSend({ clientTurnId: "1" });
    const startedRedo = addSend({ clientTurnId: "2", operation: "telegram_redo_stream" });
    const completed = addSend({ clientTurnId: "3", status: "completed" });
    const failed = addSend({ clientTurnId: "4", status: "failed" });

    expect(repo.recoverInterruptedTurns()).toBe(2);

    expect(repo.getTurnRecordById(startedSend)?.status).toBe("interrupted");
    expect(repo.getTurnRecordById(startedSend)?.errorMessage).toMatch(/重启|restarted/);
    expect(repo.getTurnRecordById(startedRedo)).toMatchObject({ status: "completed" });
    expect(repo.getTurnRecordById(completed)?.status).toBe("completed");
    expect(repo.getTurnRecordById(failed)?.status).toBe("failed");
    expect(repo.recoverInterruptedTurns()).toBe(0);
  });

  it("a recovered turn is neither 'in progress' nor the latest verified turn", () => {
    const repo = persistence.turnRepository;
    const completed = addSend({ clientTurnId: "1", status: "completed" });
    const interrupted = addSend({ clientTurnId: "2" });
    repo.recoverInterruptedTurns();

    const latest = repo.listLatestActiveTurnRecords({
      accountId: "handle:alice", channel: "telegram", sessionKey: "card.png::chat", limit: 10,
    });
    expect(latest.map((turn) => turn.id)).toEqual([completed]);
    expect(latest.map((turn) => turn.id)).not.toContain(interrupted);
  });

  it("keeps cancelled / uncertain / failed turns out of the revoke and edit target list", () => {
    const repo = persistence.turnRepository;
    const ok = addSend({ clientTurnId: "1", status: "completed" });
    addSend({ clientTurnId: "2", status: "cancelled" });
    addSend({ clientTurnId: "3", status: "uncertain" });
    addSend({ clientTurnId: "4", status: "failed" });
    addSend({ clientTurnId: "5", status: "interrupted" });
    const latest = repo.listLatestActiveTurnRecords({
      accountId: "handle:alice", channel: "telegram", sessionKey: "card.png::chat", limit: 10,
    });
    expect(latest.map((turn) => turn.id)).toEqual([ok]);
  });
});
