import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSqlitePersistence,
  decryptBotToken,
  encryptBotToken,
  runDatabaseMaintenance,
} from "../src/infra/persistence/sqlite-store";

describe("SQLite token encryption at rest and maintenance pruning", () => {
  const dirs: string[] = [];
  const originalSecret = process.env.IM_BRIDGE_TOKEN_SECRET;

  afterEach(() => {
    if (originalSecret === undefined) delete process.env.IM_BRIDGE_TOKEN_SECRET;
    else process.env.IM_BRIDGE_TOKEN_SECRET = originalSecret;
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("transparently encrypts bot tokens and upgrades legacy plaintext rows when IM_BRIDGE_TOKEN_SECRET is set", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imb-sqlite-enc-"));
    dirs.push(dir);
    const dbPath = path.join(dir, "app.db");

    delete process.env.IM_BRIDGE_TOKEN_SECRET;
    const p1 = createSqlitePersistence(dbPath);
    p1.accountRepository.ensureSTUserAccount({ handle: "alice", role: "admin" });
    p1.accountConfigRepository.upsert("handle:alice", { telegramBotToken: "111:PLAINTEXT_TOKEN", botEnabled: true });
    const rawBefore = p1.db.prepare("SELECT telegram_bot_token FROM account_configs WHERE account_id = 'handle:alice'").get() as { telegram_bot_token: string };
    expect(rawBefore.telegram_bot_token).toBe("111:PLAINTEXT_TOKEN");
    p1.close();

    process.env.IM_BRIDGE_TOKEN_SECRET = "my-super-secret-master-key";
    const p2 = createSqlitePersistence(dbPath);
    const rawAfter = p2.db.prepare("SELECT telegram_bot_token FROM account_configs WHERE account_id = 'handle:alice'").get() as { telegram_bot_token: string };
    expect(rawAfter.telegram_bot_token.startsWith("enc:v1:")).toBe(true);
    expect(rawAfter.telegram_bot_token).not.toContain("PLAINTEXT_TOKEN");
    expect(p2.accountConfigRepository.get("handle:alice")?.telegramBotToken).toBe("111:PLAINTEXT_TOKEN");
    expect(decryptBotToken(encryptBotToken("222:NEW", "k1"), "k1")).toBe("222:NEW");
    p2.close();
  });

  it("prunes expired bind codes, old finished turn records beyond retention, and stale history snapshots", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imb-sqlite-prune-"));
    dirs.push(dir);
    const persistence = createSqlitePersistence(path.join(dir, "app.db"));
    persistence.accountRepository.ensureSTUserAccount({ handle: "alice", role: "admin" });

    persistence.bindCodeRepository.upsert("handle:alice", "123456", "2020-01-01T00:00:00.000Z");

    const oldDate = "2020-01-01T00:00:00.000Z";
    for (let i = 0; i < 6; i += 1) {
      const id = persistence.turnRepository.createTurnRecord({
        accountId: "handle:alice",
        channel: "telegram",
        sessionKey: "c.png:chat",
        status: i === 0 ? "started" : "completed",
      });
      persistence.db.prepare("UPDATE turn_records SET created_at = ? WHERE id = ?").run(oldDate, id);
    }

    for (let i = 0; i < 4; i += 1) {
      persistence.historySyncRepository.replaceSnapshot({
        sessionKey: `c.png:chat-${i}`,
        avatar: "c.png",
        chatFile: `chat-${i}`,
        messageCount: 1,
        lastMessageAt: oldDate,
        previewMessage: "hi",
        items: [{ sortIndex: 0, messageId: "m0", turnId: "t0", speaker: "A", text: "hi", sendDate: oldDate, isUser: false }],
        incrementRevision: true,
      });
    }

    const result = runDatabaseMaintenance(persistence.db, {
      now: new Date("2026-12-06T00:00:00.000Z"),
      turnRetentionDays: 30,
      turnMinKeepPerAccount: 2,
      historySyncMaxSessions: 2,
    });

    expect(result.expiredCodes).toBe(1);
    // 6 records: 1 is 'started' (never deleted), top 2 by id are kept -> 3 old 'completed' records pruned
    expect(result.prunedTurns).toBe(3);
    expect(result.prunedSnapshots).toBe(2);

    const orphanMessages = persistence.db.prepare(`
      SELECT COUNT(*) AS cnt FROM history_sync_messages
      WHERE session_key NOT IN (SELECT session_key FROM history_sync_snapshots)
    `).get() as { cnt: number };
    expect(Number(orphanMessages.cnt)).toBe(0);
    persistence.close();
  });
});
