import { describe, expect, it, vi } from "vitest";
import { CharacterService } from "../src/core/services/character-service";
import { ConversationService } from "../src/core/services/conversation-service";
import { SessionTaskQueue } from "../src/core/services/session-task-queue";
import { computeSettingsRevision, decodeWorkspaceStatus } from "../src/infra/st/st-decoders";
import { renderCurrentState, renderRecentSessionsPage } from "../src/delivery/telegram/render";

describe("Workspace status decoding and settings-drift fingerprint", () => {
  const baseSettings = {
    main_api: "openai",
    username: "哥哥",
    active_character: "char-a.png",
    oai_settings: {
      chat_completion_source: "custom",
      custom_url: "http://127.0.0.1:3000/v1",
      custom_model: "pg-gemini-4-argon",
      preset_settings_openai: "Meowssiah-2.0.0",
      temp_openai: 1,
      top_p_openai: 0.95,
      openai_max_tokens: 4096,
      prompts: [{ identifier: "main", enabled: true }],
      prompt_order: [{ order: [{ identifier: "main", enabled: true }] }],
    },
    extension_settings: {
      connectionManager: {
        selectedProfile: "p-1",
        profiles: [{ id: "p-1", name: "主力 Gemini 线路" }],
      },
    },
  };

  it("ignores active_character navigation changes in settingsRev while detecting API/preset/model edits", () => {
    const statusA = decodeWorkspaceStatus({ settings: JSON.stringify(baseSettings) });
    expect(statusA).toMatchObject({
      activeCharacterAvatar: "char-a.png",
      connectionProfile: "主力 Gemini 线路",
      presetName: "Meowssiah-2.0.0",
      chatCompletionSource: "custom",
      model: "pg-gemini-4-argon",
    });

    const switchedCharOnly = { ...baseSettings, active_character: "char-b.png" };
    expect(computeSettingsRevision(switchedCharOnly)).toBe(statusA.settingsRev);

    const changedModel = {
      ...baseSettings,
      oai_settings: { ...baseSettings.oai_settings, custom_model: "pg-gemini-4-carbon" },
    };
    expect(computeSettingsRevision(changedModel)).not.toBe(statusA.settingsRev);
  });

  it("auto-refreshes an idle web relay page before generating when external ST settings drifted", async () => {
    const refreshPage = vi.fn(async () => undefined);
    const execute = vi.fn(async () => ({
      jobId: "job-1",
      proof: {
        baselineHash: "b5c0c98d",
        baselineLength: 1,
        finalHash: "00000000",
        finalLength: 1,
        ownedFrom: 1,
      },
      messageIndex: null,
      chatId: "chat",
      characterAvatar: "card.png",
      replyHash: null,
      replyLength: 0,
      cancelled: true,
      cancelReason: "user" as const,
      stopApplied: false,
      neverStarted: true,
      cancelRaceLost: false,
    }));

    const webRelay = {
      getStatus: vi.fn(() => ({
        online: true,
        workerCount: 1,
        lastSeenAt: "2026-12-06T00:00:00.000Z",
        relayVersion: "1.4.4",
        pageUrl: "/",
        pageInstanceId: "p1",
        settingsRev: "old-rev1",
        pendingJobs: 0,
        activeJobs: 0,
        supportsCancel: true,
        supportsJobProof: true,
        cancellingJobs: 0,
      })),
      refreshPage,
      execute,
    };

    const stClient = {
      getWorkspaceStatus: vi.fn(async () => ({
        activeCharacterAvatar: "card.png",
        connectionProfile: "Profile A",
        presetName: "Preset A",
        chatCompletionSource: "custom",
        model: "pg-gemini-4-argon",
        settingsRev: "new-rev2",
      })),
      getChatMessages: vi.fn(async () => [
        { chat_metadata: {} },
        { name: "角色", is_user: false, mes: "开场", send_date: "t0", extra: {} },
      ]),
    };

    const service = new ConversationService(
      stClient as never,
      new SessionTaskQueue(),
      () => "web",
      webRelay as never,
    );

    await expect(service.sendMessageStream({
      accountId: "handle:default-user",
      avatar: "card.png",
      characterName: "角色",
      chatFile: "chat",
      text: "测试",
    })).rejects.toThrow();

    expect(refreshPage).toHaveBeenCalledOnce();
    expect(refreshPage).toHaveBeenCalledWith("handle:default-user");
    expect(execute).toHaveBeenCalledOnce();
  });
});

describe("Cross-device /sync resolution, global /recent merging, and rich /now display", () => {
  it("resolves ST's active character and exact active chat file for /sync", async () => {
    const stClient = {
      getWorkspaceStatus: vi.fn(async () => ({
        activeCharacterAvatar: "204.png",
        connectionProfile: "主力配置",
        presetName: "Meowssiah-2.0.0",
        chatCompletionSource: "custom",
        model: "pg-gemini-4-argon",
        settingsRev: "rev1",
      })),
      getCharacterCard: vi.fn(async () => ({
        avatar: "204.png",
        name: "204号房·三位一体",
        activeChat: "204号房·三位一体 - 2026-11-30@16h44m10s480ms",
      })),
      listCharacterChats: vi.fn(async () => [
        {
          fileId: "204号房·三位一体 - 2026-11-30@16h44m10s480ms.jsonl",
          fileName: "204号房·三位一体 - 2026-11-30@16h44m10s480ms.jsonl",
          fileSize: "12 KB",
          messageCount: 30,
          lastMessageAt: "2026-11-30T08:44:10.480Z",
          previewMessage: "最新一轮",
        },
      ]),
    };

    const characterService = new CharacterService(stClient as never);
    const resolved = await characterService.resolveLatestStSession();
    expect(resolved).toMatchObject({
      avatar: "204.png",
      characterName: "204号房·三位一体",
      chatFile: "204号房·三位一体 - 2026-11-30@16h44m10s480ms",
    });
  });

  it("merges newer ST web chats ahead of stale TG recent_sessions without duplicating .jsonl", async () => {
    const stClient = {
      listCharacters: vi.fn(async () => [
        { avatar: "204.png", name: "204号房", dateLastChat: 200, chatSize: 1, dataSize: 1 },
        { avatar: "asuna.png", name: "亚丝娜", dateLastChat: 100, chatSize: 1, dataSize: 1 },
      ]),
      listCharacterChats: vi.fn(async (avatar: string) => (avatar === "204.png"
        ? [{
          fileId: "204-new.jsonl",
          fileName: "204-new.jsonl",
          fileSize: "8 KB",
          messageCount: 18,
          lastMessageAt: "2026-11-30T10:00:00.000Z",
          previewMessage: "网页端新进度",
        }]
        : [{
          fileId: "asuna-old.jsonl",
          fileName: "asuna-old.jsonl",
          fileSize: "4 KB",
          messageCount: 6,
          lastMessageAt: "2026-10-16T10:00:00.000Z",
          previewMessage: "十月老进度",
        }])),
    };

    const service = new CharacterService(stClient as never);
    const merged = await service.listGlobalRecentSessions("handle:default-user", [{
      accountId: "handle:default-user",
      characterAvatar: "asuna.png",
      characterName: "亚丝娜",
      chatFile: "asuna-old",
      activeModelOverride: null,
      lastUsedAt: "2026-10-16T10:00:00.000Z",
    }], 8);

    expect(merged.map((m) => m.chatFile)).toEqual(["204-new", "asuna-old"]);
    const rendered = renderRecentSessionsPage(merged);
    expect(rendered.text).toContain("204-new.jsonl");
    expect(rendered.text).not.toContain(".jsonl.jsonl");
    expect(rendered.keyboard.inline_keyboard.flat()).toContainEqual({ text: "🔄 同步酒馆当前会话", callback_data: "sync:now" });
  });

  it("renders live prompt mode, connection profile, preset and model in /now", () => {
    const text = renderCurrentState(
      {
        accountId: "handle:default-user",
        activeCharacterAvatar: "204.png",
        activeCharacterName: "204号房",
        activeChatFile: "204-new",
        activeModelOverride: null,
        compressionModelOverride: null,
        currentModel: null,
        updatedAt: "2026-12-06T00:00:00.000Z",
      },
      {
        messageId: "m1",
        turnId: "turn-1",
        speaker: "204号房",
        text: "欢迎回来。",
        sendDate: "2026-12-06T00:00:00.000Z",
        isUser: false,
      },
      {
        promptMode: "web",
        relayOnline: true,
        connectionProfile: "custom pg-gemini-4",
        presetName: "Meowssiah-2.0.0",
        model: "pg-gemini-4-argon",
      },
    );

    expect(text).toContain("提示词模式：网页完整模式 (web) · 🟢 中继在线");
    expect(text).toContain("连接配置：custom pg-gemini-4");
    expect(text).toContain("当前预设：Meowssiah-2.0.0");
    expect(text).toContain("当前模型：pg-gemini-4-argon");
  });
});
