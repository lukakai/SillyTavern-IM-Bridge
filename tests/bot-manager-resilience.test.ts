import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "grammy";
import { BotManager } from "../src/core/services/bot-manager";
import type { AccountConfigPatch, AccountConfigRecord, AccountConfigRepository } from "../src/core/ports/repositories";

function createMemoryConfigRepo(initial: Partial<AccountConfigRecord> = {}): {
  repo: AccountConfigRepository;
  read: () => AccountConfigRecord;
} {
  let state: AccountConfigRecord = {
    accountId: "handle:alice",
    telegramBotToken: "123456:ABCDEF_VALID_TOKEN",
    telegramAllowedUserIds: ["10001"],
    botEnabled: true,
    compress: { keepRecent: 15, batchSize: 5, timeoutMs: 60000, retryCount: 3, retryDelayMs: 1500 },
    tg: { interMessageDelayMs: 1400, streamMinIntervalMs: 5000, streamMinDeltaChars: 700, advanced: {} },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...initial,
  };
  const repo: AccountConfigRepository = {
    get: (id) => (id === state.accountId ? { ...state } : null),
    ensure: () => ({ ...state }),
    upsert: (_id, patch: AccountConfigPatch) => {
      state = {
        ...state,
        ...(patch.telegramBotToken !== undefined ? { telegramBotToken: patch.telegramBotToken } : {}),
        ...(patch.botEnabled !== undefined ? { botEnabled: patch.botEnabled } : {}),
      };
      return { ...state };
    },
    listEnabledWithToken: () => (state.botEnabled && state.telegramBotToken ? [{ ...state }] : []),
    listAll: () => [{ ...state }],
    remove: () => undefined,
  };
  return { repo, read: () => ({ ...state }) };
}

describe("BotManager resilience and self-healing", () => {
  const managers: BotManager[] = [];

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      await manager.stopAll();
    }
    vi.restoreAllMocks();
  });

  it("keeps botEnabled=true on transient autostart network failure and recovers automatically", async () => {
    const { repo, read } = createMemoryConfigRepo();
    let attempts = 0;
    const manager = new BotManager({
      configRepo: repo,
      resolveHandle: () => "alice",
      buildRuntimeConfig: () => ({
        pageSize: 8,
        tgStreamMinRenderIntervalMs: 5000,
        tgStreamMinDeltaChars: 700,
        tgStreamFirstRenderMinChars: 300,
        tgStreamHardChunkSize: 3200,
        tgStreamProgressSingleMessageOnly: true,
        tgDisableProgressWhenDegraded: true,
      }),
      buildQueueOptions: () => ({}),
      registerBot: () => undefined,
      createBot: () => {
        attempts += 1;
        const currentAttempt = attempts;
        return {
          catch: vi.fn(),
          api: {
            getMe: vi.fn(async () => {
              if (currentAttempt === 1) throw new Error("fetch failed: ETIMEDOUT");
              return { username: "alice_bot" };
            }),
            setMyCommands: vi.fn(async () => true),
            setMyDescription: vi.fn(async () => true),
            setMyShortDescription: vi.fn(async () => true),
            sendMessage: vi.fn(async () => ({})),
          },
          start: vi.fn(async ({ onStart }: { onStart: (info: { username: string }) => void }) => {
            onStart({ username: "alice_bot" });
          }),
          stop: vi.fn(async () => undefined),
        } as unknown as Bot;
      },
    }, { retryDelaysMs: [30], maxPollingRetries: 3, stableResetMs: 50 });
    managers.push(manager);

    await manager.autostartAll();
    expect(read().botEnabled).toBe(true);

    await vi.waitFor(() => {
      expect(manager.get("handle:alice")?.status).toBe("running");
      expect(manager.get("handle:alice")?.username).toBe("alice_bot");
    }, { timeout: 2_000 });
    expect(attempts).toBe(2);
    expect(read().botEnabled).toBe(true);
  });

  it("disables botEnabled in SQLite only when Telegram returns 401 Unauthorized", async () => {
    const { repo, read } = createMemoryConfigRepo();
    let attempts = 0;
    const manager = new BotManager({
      configRepo: repo,
      resolveHandle: () => "alice",
      buildRuntimeConfig: () => ({
        pageSize: 8,
        tgStreamMinRenderIntervalMs: 5000,
        tgStreamMinDeltaChars: 700,
        tgStreamFirstRenderMinChars: 300,
        tgStreamHardChunkSize: 3200,
        tgStreamProgressSingleMessageOnly: true,
        tgDisableProgressWhenDegraded: true,
      }),
      buildQueueOptions: () => ({}),
      registerBot: () => undefined,
      createBot: () => {
        attempts += 1;
        return {
          catch: vi.fn(),
          api: {
            getMe: vi.fn(async () => {
              throw Object.assign(new Error("Call to 'getMe' failed! (401: Unauthorized)"), { error_code: 401 });
            }),
            setMyCommands: vi.fn(async () => true),
            setMyDescription: vi.fn(async () => true),
            setMyShortDescription: vi.fn(async () => true),
          },
          start: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
        } as unknown as Bot;
      },
    }, { retryDelaysMs: [20] });
    managers.push(manager);

    await manager.autostartAll();
    expect(read().botEnabled).toBe(false);
    expect(manager.get("handle:alice")).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(attempts).toBe(1);
  });

  it("recovers from 409 Conflict polling exit and does not let setMyCommands rate-limits kill startup", async () => {
    const { repo, read } = createMemoryConfigRepo();
    let botCreations = 0;
    const manager = new BotManager({
      configRepo: repo,
      resolveHandle: () => "alice",
      buildRuntimeConfig: () => ({
        pageSize: 8,
        tgStreamMinRenderIntervalMs: 5000,
        tgStreamMinDeltaChars: 700,
        tgStreamFirstRenderMinChars: 300,
        tgStreamHardChunkSize: 3200,
        tgStreamProgressSingleMessageOnly: true,
        tgDisableProgressWhenDegraded: true,
      }),
      buildQueueOptions: () => ({}),
      registerBot: () => undefined,
      createBot: () => {
        botCreations += 1;
        const round = botCreations;
        return {
          catch: vi.fn(),
          api: {
            getMe: vi.fn(async () => ({ username: "alice_bot" })),
            setMyCommands: vi.fn(async () => {
              if (round === 1) throw new Error("429: Too Many Requests: retry after 10");
              return true;
            }),
            setMyDescription: vi.fn(async () => true),
            setMyShortDescription: vi.fn(async () => true),
            sendMessage: vi.fn(async () => ({})),
          },
          start: vi.fn(async ({ onStart }: { onStart: (info: { username: string }) => void }) => {
            if (round === 1) {
              throw Object.assign(new Error("409: Conflict: terminated by other getUpdates request"), { error_code: 409 });
            }
            onStart({ username: "alice_bot" });
          }),
          stop: vi.fn(async () => undefined),
        } as unknown as Bot;
      },
    }, { retryDelaysMs: [30], maxPollingRetries: 3 });
    managers.push(manager);

    await manager.startBot("handle:alice");
    await vi.waitFor(() => {
      expect(botCreations).toBe(2);
      expect(manager.get("handle:alice")?.status).toBe("running");
    }, { timeout: 2_000 });
    expect(read().botEnabled).toBe(true);
  });
});
