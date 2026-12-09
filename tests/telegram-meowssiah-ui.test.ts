import { describe, expect, it, vi } from "vitest";
import type { AppServices } from "../src/plugin/build-services";
import { CharacterService } from "../src/core/services/character-service";
import { GenerationRegistry } from "../src/core/services/generation-registry";
import { toDialogueRecord } from "../src/infra/st/st-chat-mapper";
import { registerHandlers, renderRelayStatus, type BotInstanceContext } from "../src/delivery/telegram/handlers";
import {
  decodeCatOptionCallback,
  decodeCatOptionCopyCallback,
  decodeCatOptionForkCallback,
  decodeForkControlCallback,
  extractCatOptions,
  formatOptionButtonLabel,
} from "../src/delivery/telegram/cat-options";
import {
  formatStreamingPreview,
  renderCurrentStateRich,
  renderLastTurnRich,
  renderTelegramResponse,
  splitTelegramResponse,
  stripReplyMarkupForPreview,
} from "../src/delivery/telegram/render";

const SAMPLE_MEOWSSIAH_REPLY = [
  "<think_nya~>",
  "先回顾历史设定喵，确认 &lt;&#8203;game&gt; 正文节奏和三楼露台伏笔喵~",
  "</think_nya~>",
  "<game>",
  "『2024年-10月19日-星期六–09,46-204号房一楼超大沙发-晨光晴朗』",
  "",
  "阳光顺着落地窗洒进来，电话那头传来一句『喂，听得到吗？』。",
  "",
  "<details><summary>内心-真昼</summary>",
  "只要安澜靠过来，心跳就会不自觉加快呢。",
  "</details>",
  "",
  "<thought>不能被她们看出自己在害羞。</thought>",
  "",
  "---",
  "",
  "『2024年-10月19日-星期六–09,54-204号房三楼顶楼露台泳池畔-晴空万里』",
  "",
  "微风拂过温水泳池，草莓与香草奶油的甜香弥漫开来。",
  "</game>",
  "",
  "<background>",
  "与此同时，一楼扫地机器人正在安静巡航清洁地毯。",
  "</background>",
  "",
  "<options>",
  "<option>🍓先低头一口咬住结女递到嘴边的奶油草莓，顺手舔掉她指尖蹭到的一点白奶油，再挽起裤腿坐到结女和沙季中间把脚伸进温水里：「真昼不用回二楼，直接坐我身后的躺椅上脱连裤袜就行。」</option>",
  "<option>🥰先走过去把真昼按坐在泳池边的藤编遮阳躺椅上，蹲下身帮她把百褶长裙下的白色连裤袜从腰际褪下来，再去吃结女和沙季手里的草莓：「跑下楼多费劲，男闺蜜直接提供脱袜子服务。」</option>",
  "<option>😏挽起裤腿直接坐在结女和沙季中间的池沿上，左边就着沙季的银叉咬下草莓，右边张嘴接住结女喂过来的大草莓，再用湿漉漉的脚掌在水下贴住她们俩的脚背。</option>",
  "</options>",
  "",
  "<summary>",
  "- 【时空与在场】：2024年10月19日周六09:54，204号房三楼露台，四人都在场。",
  "- 【本轮事件链】：全员上三楼露台准备泡脚吃奶油草莓。",
  "</summary>",
  "",
  "<comment>",
  "喵呼呼~ 主人这波露台晒太阳太甜啦喵！快选一条回应奖励小猫草莓味小鱼干喵~ 🍓🐟✨",
  "</comment>",
].join("\n");

function assertValidTelegramEntities(text: string, entities: Array<{ type: string; offset: number; length: number }>) {
  for (let index = 0; index < entities.length; index += 1) {
    const entity = entities[index]!;
    expect(entity.offset).toBeGreaterThanOrEqual(0);
    expect(entity.length).toBeGreaterThan(0);
    expect(entity.offset + entity.length).toBeLessThanOrEqual(text.length);
    // Verify neither boundary splits a UTF-16 surrogate pair
    const startPrev = entity.offset > 0 ? text.charCodeAt(entity.offset - 1) : 0;
    expect(startPrev >= 0xd800 && startPrev <= 0xdbff).toBe(false);
    const endIdx = entity.offset + entity.length;
    const endPrev = endIdx > 0 && endIdx < text.length ? text.charCodeAt(endIdx - 1) : 0;
    expect(endPrev >= 0xd800 && endPrev <= 0xdbff).toBe(false);

    if (index > 0) {
      const prev = entities[index - 1]!;
      const ordered = prev.offset < entity.offset || (prev.offset === entity.offset && prev.length >= entity.length);
      expect(ordered).toBe(true);
    }
  }
}

describe("Meowssiah (小猫之神) Telegram rich UI and interactive options", () => {
  it("cleans all Meowssiah XML tags and builds native collapsible cards + option buttons", () => {
    const rendered = renderTelegramResponse(SAMPLE_MEOWSSIAH_REPLY, null, {
      xuanxiangCallbackId: "88",
    });

    // Zero raw XML tag leakage outside unescaped thinking reference
    const bodyAfterThinking = rendered.text.slice(rendered.text.indexOf("📍"));
    expect(bodyAfterThinking).not.toContain("<game>");
    expect(bodyAfterThinking).not.toContain("</game>");
    for (const rawTag of [
      "<think_nya", "</think_nya",
      "<options>", "</options>",
      "<option>", "</option>",
      "<summary>", "</summary>",
      "<comment>", "</comment>",
      "<background>", "</background>",
      "<details>", "</details>",
      "<thought>", "</thought>",
      "&#8203;",
    ]) {
      expect(rendered.text).not.toContain(rawTag);
    }

    // Escaped tag inside think_nya is unescaped cleanly
    expect(rendered.text).toContain("确认 <game> 正文节奏");
    // Ensure paragraph break separates inner_thought blockquote from subsequent scene banner blockquote
    expect(rendered.text).toContain("不能被她们看出自己在害羞。\n\n📍 2024年-10月19日-星期六–09,54");
    // Scene banners become 📍 cards while normal 『...』 dialogue remains intact
    expect(rendered.text).toContain("📍 2024年-10月19日-星期六–09,46-204号房一楼超大沙发-晨光晴朗");
    expect(rendered.text).toContain("电话那头传来一句『喂，听得到吗？』。");
    expect(rendered.text).not.toContain("\n---\n");

    // Collapsible headers & option header present
    expect(rendered.text).toContain("🐾 小猫思考（点击展开）");
    expect(rendered.text).toContain("💭 内心-真昼（点击展开）");
    expect(rendered.text).toContain("💭 内心独白");
    expect(rendered.text).toContain("🎬 幕后剧情（点击展开）");
    expect(rendered.text).toContain("🐾 小猫悄悄话（点击展开）");
    expect(rendered.text).toContain("📖 剧情场记卡（点击展开）");
    expect(rendered.text).toContain("• 【时空与在场】：");
    expect(rendered.text).toContain("🎯 请选择行动回应");
    expect(rendered.text).toContain("① 🍓先低头一口咬住结女递到嘴边的奶油草莓");
    expect(rendered.text).toContain("② 🥰先走过去把真昼按坐在泳池边的藤编遮阳躺椅上");
    expect(rendered.text).toContain("③ 😏挽起裤腿直接坐在结女和沙季中间的池沿上");

    assertValidTelegramEntities(rendered.text, rendered.entities);

    // Verify Summary bold inner entity maps to exact substring
    const boldTexts = rendered.entities
      .filter((e) => e.type === "bold")
      .map((e) => rendered.text.slice(e.offset, e.offset + e.length));
    expect(boldTexts).toContain("【时空与在场】");
    expect(boldTexts).toContain("①");
    expect(boldTexts).toContain("②");
    expect(boldTexts).toContain("③");

    // Verify 3 option rows + 1 action row ([copy-to-edit, fork-trial]) (< 64 bytes each)
    const rows = rendered.keyboard?.inline_keyboard ?? [];
    expect(rows).toHaveLength(4);
    const flatCallbacks = rows.flatMap((row) => row.map((btn) => (btn as { text: string; callback_data: string }).callback_data));
    expect(flatCallbacks).toEqual(["opt:t:88:0", "opt:t:88:1", "opt:t:88:2", "opt:e:t:88", "opt:f:t:88"]);
    for (const cb of flatCallbacks) {
      expect(Buffer.byteLength(cb, "utf8")).toBeLessThanOrEqual(64);
    }
  });

  it("truncates emoji-prefixed option button labels without splitting UTF-16 surrogate pairs", () => {
    const label = formatOptionButtonLabel(0, "🍓🥰😏😈🥺" + "超长选项内容测试".repeat(5), 10);
    expect(label.startsWith("① 🍓🥰😏😈🥺")).toBe(true);
    expect(label.endsWith("…")).toBe(true);
    // Ensure valid UTF-16 (no lone surrogates)
    expect(Buffer.from(label, "utf8").toString("utf8")).toBe(label);
    expect(decodeCatOptionCallback("opt:m:9f8e7d6c5b:2")).toEqual({
      target: { kind: "msg", messageHash: "9f8e7d6c5b" },
      optionIndex: 2,
    });
    expect(decodeCatOptionCopyCallback("opt:e:m:9f8e7d6c5b")).toEqual({
      kind: "msg",
      messageHash: "9f8e7d6c5b",
    });
    expect(decodeCatOptionForkCallback("opt:f:m:9f8e7d6c5b")).toEqual({
      kind: "msg",
      messageHash: "9f8e7d6c5b",
    });
    expect(decodeForkControlCallback("fork:new:362")).toEqual({
      action: "new",
      forkRecordId: 362,
    });
    const selectedLabel = formatOptionButtonLabel(1, "🥰选择第二项测试", 24, true);
    expect(selectedLabel).toBe("✅ ② 🥰选择第二项测试");
  });

  it("keeps the bottom Oracle panel intact across multi-chunk message splits", () => {
    const longStory = `<game>\n${"这是一段描写细腻的日常剧情段落，阳光洒在露台木地板上。\n\n".repeat(90)}</game>\n`
      + `<comment>猫猫点评喵~</comment>\n`
      + `<summary>- 【时空与在场】：露台</summary>\n`
      + `<options><option>🍓选项一</option><option>🥰选项二</option></options>`;

    const rendered = renderTelegramResponse(longStory, null, { xuanxiangCallbackId: "15" });
    const parts = splitTelegramResponse(rendered, 1800);
    expect(parts.length).toBeGreaterThanOrEqual(2);

    const lastPart = parts.at(-1)!;
    // Entire bottom panel stays together in the final message chunk
    expect(lastPart.text).toContain("🐾 小猫悄悄话（点击展开）");
    expect(lastPart.text).toContain("📖 剧情场记卡（点击展开）");
    expect(lastPart.text).toContain("🎯 请选择行动回应");
    expect(lastPart.text).toContain("① 🍓选项一");

    for (const part of parts) {
      assertValidTelegramEntities(part.text, part.entities ?? []);
    }
  });

  it("cleans streaming previews and session list previews without leaking XML tags", () => {
    const thinkingStream = "<think_nya~>正在思考接下来的草莓剧情&lt;&#8203;game&gt;走向";
    const thinkingPreview = formatStreamingPreview(thinkingStream);
    expect(thinkingPreview).toContain("🐾 小猫正在思考构思中…");
    expect(thinkingPreview).toContain("正在思考接下来的草莓剧情<game>走向");
    expect(thinkingPreview).not.toContain("<think_nya");

    const tailPanelStream = "<game>\n『2024年-10月19日-星期六–09,46-客厅』\n\n正文内容正在输出。\n</game>\n<options><option>🍓半截选项";
    const tailPreview = formatStreamingPreview(tailPanelStream);
    expect(tailPreview).toContain("📍 2024年-10月19日-星期六–09,46-客厅");
    expect(tailPreview).toContain("正文内容正在输出。");
    expect(tailPreview).toContain("✨ 正在整理神谕手札与行动选项…");
    expect(tailPreview).not.toContain("<options>");
    expect(tailPreview).not.toContain("<game>");

    const strippedPreview = stripReplyMarkupForPreview(SAMPLE_MEOWSSIAH_REPLY);
    expect(strippedPreview).not.toContain("<game>");
    expect(strippedPreview).not.toContain("<options>");
  });

  it("renders clickable option buttons in /sync, /now, and /last rich views and dispatches full option text on click", async () => {
    const messageId = "9f8e7d6c5b11223344556677889900aabbccddee";
    const latestRecord = {
      messageId,
      turnId: "turn-9",
      speaker: "204号房·三位一体",
      text: SAMPLE_MEOWSSIAH_REPLY,
      sendDate: "2026-12-06T15:09:11.655Z",
      isUser: false,
    };

    const syncRender = renderCurrentStateRich(
      {
        accountId: "handle:default-user",
        activeCharacterAvatar: "204.png",
        activeCharacterName: "204号房·三位一体",
        activeChatFile: "204-chat",
        activeModelOverride: null,
        compressionModelOverride: null,
        currentModel: null,
        updatedAt: "2026-12-06T15:10:00.000Z",
      },
      latestRecord,
      {
        promptMode: "web",
        relayOnline: true,
        connectionProfile: "custom",
        presetName: "Meowssiah-2.0.0",
        model: "claude-sonnet-4-6",
      },
      "✅ 已同步到酒馆当前会话",
    );

    expect(syncRender.keyboard?.inline_keyboard.flatMap((r) => r.map((b: any) => b.callback_data))).toEqual([
      "opt:m:9f8e7d6c5b:0",
      "opt:m:9f8e7d6c5b:1",
      "opt:m:9f8e7d6c5b:2",
      "opt:e:m:9f8e7d6c5b",
      "opt:f:m:9f8e7d6c5b",
    ]);

    const lastRender = renderLastTurnRich({
      tail: "completed",
      userMessage: {
        messageId: "u1",
        turnId: "turn-9",
        speaker: "陆安澜",
        text: "上一句行动",
        sendDate: "2026-12-06T15:07:00.000Z",
        isUser: true,
      },
      assistantMessage: latestRecord,
      earlierTurn: null,
    });
    expect(lastRender.keyboard?.inline_keyboard).toHaveLength(4);

    // Wire real handler callback_query:data and verify clicking opt:m:9f8e7d6c5b:1 sends full Option 2 prose
    let callbackHandler: ((ctx: any) => Promise<void>) | null = null;
    const bot = {
      command: vi.fn(),
      on: vi.fn((event: string, handler: (ctx: any) => Promise<void>) => {
        if (event === "callback_query:data") callbackHandler = handler;
      }),
    };

    const sentReplies: Array<{ text: string; options: any }> = [];
    const sender = {
      reply: vi.fn(async (_c: unknown, text: string, options?: any) => {
        sentReplies.push({ text, options });
        return { message_id: 500 + sentReplies.length };
      }),
      sendText: vi.fn(async (_c: unknown, _chat: number, text: string, options?: any) => {
        sentReplies.push({ text, options });
        return { message_id: 600 + sentReplies.length };
      }),
      editText: vi.fn(async () => undefined),
      deleteMessage: vi.fn(async () => undefined),
      isDegraded: vi.fn(() => false),
      markRoundCompleted: vi.fn(),
    };

    let resolveSendText = "";
    const sendMessageStream = vi.fn(async (params: { text: string }) => {
      resolveSendText = params.text;
      return {
        replyText: "<game>下一轮新剧情正文。</game>",
        mvuStatus: null,
        latestRecord: {
          messageId: "next-msg-id",
          turnId: "turn-10",
          speaker: "204号房·三位一体",
          text: "<game>下一轮新剧情正文。</game>",
          sendDate: "2026-12-06T15:12:00.000Z",
          isUser: false,
        },
      };
    });

    const session = {
      activeCharacterAvatar: "204.png",
      activeCharacterName: "204号房·三位一体",
      activeChatFile: "204-chat",
      activeModelOverride: null,
    };
    const deps = {
      accountConfigService: {
        isTelegramUserAllowed: vi.fn(() => true),
        linkTelegramIdentity: vi.fn(),
        getPromptMode: vi.fn(() => "web"),
      },
      sessionService: {
        getActiveSession: vi.fn(() => session),
        requireActiveSession: vi.fn(() => session),
      },
      stClient: {
        getLatestDialogueRecord: vi.fn(async () => latestRecord),
      },
      conversationService: {
        sendMessageStream,
      },
      generationRegistry: new GenerationRegistry(),
      repositories: {
        turnRepository: {
          findTelegramSendByMessage: vi.fn(() => null),
          createTurnRecord: vi.fn(() => 301),
          getTurnRecordById: vi.fn(() => ({ id: 301, externalRefs: {} })),
          updateTurnExternalRefs: vi.fn(),
          updateTurnRecord: vi.fn(),
        },
      },
    } as unknown as AppServices;

    const botCtx = {
      accountId: "handle:default-user",
      config: {
        pageSize: 8,
        tgStreamMinRenderIntervalMs: 1000,
        tgStreamMinDeltaChars: 200,
        tgStreamFirstRenderMinChars: 100,
        tgStreamHardChunkSize: 3200,
        tgStreamProgressSingleMessageOnly: true,
        tgDisableProgressWhenDegraded: true,
      },
      sender,
    } as unknown as BotInstanceContext;

    registerHandlers(bot as never, deps, botCtx);
    expect(callbackHandler).not.toBeNull();

    // Clicking copy-to-edit sends one-tap copyable `code` entities without starting generation
    const copyAnswer = vi.fn(async () => undefined);
    await callbackHandler!({
      from: { id: 777 },
      chat: { id: 888 },
      callbackQuery: {
        id: "cb-copy",
        data: "opt:e:m:9f8e7d6c5b",
        message: { message_id: 222 },
      },
      answerCallbackQuery: copyAnswer,
      editMessageReplyMarkup: vi.fn(async () => undefined),
    });
    expect(copyAnswer).toHaveBeenCalledWith({ text: "已生成可一键复制的选项文本" });
    expect(sendMessageStream).not.toHaveBeenCalled();
    expect(sentReplies).toHaveLength(1);
    const copyDraftReply = sentReplies[0]!;
    expect(copyDraftReply.text).toContain("一键复制");
    assertValidTelegramEntities(copyDraftReply.text, copyDraftReply.options.entities);
    const codeSnippets = copyDraftReply.options.entities
      .filter((e: { type: string }) => e.type === "code")
      .map((e: { offset: number; length: number }) => copyDraftReply.text.slice(e.offset, e.offset + e.length));
    const expectedOptions = extractCatOptions(SAMPLE_MEOWSSIAH_REPLY).options!;
    expect(codeSnippets).toEqual(expectedOptions);
    sentReplies.length = 0;

    const answerCallbackQuery = vi.fn(async () => undefined);
    const editMessageReplyMarkup = vi.fn(async () => undefined);
    await callbackHandler!({
      from: { id: 777 },
      chat: { id: 888 },
      callbackQuery: {
        id: "cb-1",
        data: "opt:m:9f8e7d6c5b:1",
        message: {
          message_id: 222,
          reply_markup: {
            inline_keyboard: [
              ...(syncRender.keyboard?.inline_keyboard ?? []),
              [{ text: "🔄 重生成", callback_data: "swipe:301:regen" }],
            ],
          },
        },
      },
      answerCallbackQuery,
      editMessageReplyMarkup,
    });

    // Wait one tick for detached send run
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(answerCallbackQuery).toHaveBeenCalledWith({ text: "已选择回应 ②" });
    expect(editMessageReplyMarkup).toHaveBeenCalledTimes(1);
    const updatedKeyboard = (editMessageReplyMarkup.mock.calls[0] as any[])?.[0]?.reply_markup?.inline_keyboard ?? [];
    expect(updatedKeyboard[1]?.[0]?.text?.startsWith("✅ ②")).toBe(true);
    expect(updatedKeyboard[0]?.[0]?.text?.startsWith("①")).toBe(true);
    // Swipe row preserved beneath marked option rows
    expect(updatedKeyboard.at(-1)?.[0]?.callback_data).toBe("swipe:301:regen");
    expect(resolveSendText).toBe(expectedOptions[1]);
    expect(sentReplies[0]?.text).toContain("🎯 已选择回应 ②");
    expect(sentReplies[0]?.text).toContain(expectedOptions[1]!);

    // Clicking a stale hash when ST moved forward is rejected safely
    const staleAnswer = vi.fn(async () => undefined);
    await callbackHandler!({
      from: { id: 777 },
      chat: { id: 888 },
      callbackQuery: {
        id: "cb-2",
        data: "opt:m:0000000000:0",
        message: { message_id: 222 },
      },
      answerCallbackQuery: staleAnswer,
      editMessageReplyMarkup,
    });
    expect(staleAnswer).toHaveBeenCalledWith({
      text: "这个选项已不是最新一轮，请发送 /sync 获取最新选项",
    });
    expect(sendMessageStream).toHaveBeenCalledTimes(1);
  });

  it("formats Unraid container relay status with live memory and uptime metrics", () => {
    const text = renderRelayStatus(
      {
        online: true,
        workerCount: 1,
        lastSeenAt: "2026-12-07T06:45:00.000Z",
        relayVersion: "1.4.6",
        pageUrl: "/",
        pageInstanceId: "inst-1",
        settingsRev: "28f7051b",
        pendingJobs: 0,
        activeJobs: 0,
        supportsCancel: true,
        supportsJobProof: true,
        cancellingJobs: 0,
      },
      {
        configured: true,
        reachable: true,
        state: "running",
        label: "sillytavern-relay",
        pid: 15,
        memoryBytes: 340 * 1024 * 1024,
        uptimeSeconds: 2 * 3600 + 18 * 60,
        message: null,
      },
    );
    expect(text).toContain("Unraid 容器网页中继 (sillytavern-relay)：");
    expect(text).toContain("中继版本：1.4.6");
    expect(text).toContain("运行指标：内存 340 MiB · 已运行 2 小时 18 分");
  });

  it("clones and retroactively slices chats into parallel branches and supports 1-click timeline switching", async () => {
    const savedChats = new Map<string, any[]>();
    const mainChatId = "204号房·三位一体 - 2026-11-30@16h44m10s480ms";
    const mainMessages: any[] = [
      { chat_metadata: { integrity: "orig-uuid", timedWorldInfo: { sticky: {} } }, user_name: "安澜", character_name: "204号房·三位一体" },
      { name: "安澜", is_user: true, is_system: false, send_date: "2026-12-07T06:00:00Z", mes: "上三楼露台吃草莓" },
      { name: "204号房·三位一体", is_user: false, is_system: false, send_date: "2026-12-07T06:01:00Z", mes: SAMPLE_MEOWSSIAH_REPLY },
      { name: "安澜", is_user: true, is_system: false, send_date: "2026-12-07T06:05:00Z", mes: "已选了第一条线继续聊" },
      { name: "204号房·三位一体", is_user: false, is_system: false, send_date: "2026-12-07T06:06:00Z", mes: "<game>第一条线后续剧情。</game>" },
    ];
    savedChats.set(mainChatId, mainMessages);

    const turn1Record = toDialogueRecord("204.png", mainChatId, mainMessages[2], 2, mainMessages)!;
    const fakeStClient = {
      getChatMessages: vi.fn(async (_avatar: string, fileId: string) => {
        const found = savedChats.get(fileId.replace(/\.jsonl$/i, ""));
        if (!found) throw new Error("chat not found");
        return found;
      }),
      saveChat: vi.fn(async (params: { chatFile: string; chat: any[] }) => {
        savedChats.set(params.chatFile.replace(/\.jsonl$/i, ""), params.chat);
      }),
      getLatestDialogueRecord: vi.fn(async (avatar: string, fileId: string) => {
        const msgs = savedChats.get(fileId.replace(/\.jsonl$/i, ""));
        if (!msgs) throw new Error("not found");
        for (let idx = msgs.length - 1; idx >= 0; idx -= 1) {
          const rec = toDialogueRecord(avatar, fileId, msgs[idx], idx, msgs);
          if (rec) return rec;
        }
        return null;
      }),
    };

    const characterService = new CharacterService(fakeStClient as never);

    // Retroactive fork at turn 1 (index 2) slices off index 3..4 without modifying mainChatId
    const forked = await characterService.forkChatSession({
      avatar: "204.png",
      characterName: "204号房·三位一体",
      sourceChatFile: mainChatId,
      upToMessageId: turn1Record.messageId.slice(0, 10),
      branchLabel: "路线B:测试/特殊*字符",
    });

    expect(forked.sliced).toBe(true);
    expect(forked.messageCount).toBe(3);
    expect(forked.branchChatFile).not.toMatch(/[:/*?"<>|]/);
    expect(savedChats.get(mainChatId)).toHaveLength(5);
    const savedBranch = savedChats.get(forked.branchChatFile)!;
    expect(savedBranch).toHaveLength(3);
    expect(savedBranch[0].chat_metadata.main_chat).toBe(mainChatId);
    expect(savedBranch[0].chat_metadata.integrity).not.toBe("orig-uuid");

    // Verify Telegram callback flow: opt:f:t:50 -> creates branch 1 -> fork:new:51 -> creates sibling branch 2 -> fork:src:51 -> switches back
    let callbackHandler: ((ctx: any) => Promise<void>) | null = null;
    const bot = {
      command: vi.fn(),
      on: vi.fn((event: string, handler: (ctx: any) => Promise<void>) => {
        if (event === "callback_query:data") callbackHandler = handler;
      }),
    };

    const activeState = {
      accountId: "handle:default-user",
      activeCharacterAvatar: "204.png",
      activeCharacterName: "204号房·三位一体",
      activeChatFile: mainChatId,
      activeModelOverride: null,
      compressionModelOverride: null,
      currentModel: null,
      updatedAt: "2026-12-07T06:10:00Z",
    };

    const turnStore = new Map<number, any>();
    let nextId = 50;
    turnStore.set(50, {
      id: 50,
      accountId: "handle:default-user",
      channel: "telegram",
      operation: "telegram_send_stream",
      status: "completed",
      revokedAt: null,
      externalRefs: {
        chatId: "888",
        characterAvatar: "204.png",
        characterName: "204号房·三位一体",
        chatFile: mainChatId,
        latestMessageId: turn1Record.messageId,
        latestTurnId: "turn-1",
        catOptions: extractCatOptions(SAMPLE_MEOWSSIAH_REPLY).options,
      },
    });

    const replies: Array<{ text: string; options: any }> = [];
    const sender = {
      reply: vi.fn(async (_c: unknown, text: string, options?: any) => {
        replies.push({ text, options });
        return { message_id: 900 + replies.length };
      }),
      sendText: vi.fn(async (_c: unknown, _chat: number, text: string, options?: any) => {
        replies.push({ text, options });
        return { message_id: 950 + replies.length };
      }),
      editText: vi.fn(async () => undefined),
      deleteMessage: vi.fn(async () => undefined),
      isDegraded: vi.fn(() => false),
      markRoundCompleted: vi.fn(),
    };

    const deps = {
      accountConfigService: {
        isTelegramUserAllowed: vi.fn(() => true),
        linkTelegramIdentity: vi.fn(),
        getPromptMode: vi.fn(() => "web"),
      },
      characterService,
      sessionService: {
        getActiveSession: vi.fn(() => activeState),
        requireActiveSession: vi.fn(() => activeState),
        setActiveSession: vi.fn((_acc: string, avatar: string, name: string, chatFile: string) => {
          activeState.activeCharacterAvatar = avatar;
          activeState.activeCharacterName = name;
          activeState.activeChatFile = chatFile;
        }),
      },
      stClient: fakeStClient,
      generationRegistry: new GenerationRegistry(),
      repositories: {
        turnRepository: {
          createTurnRecord: vi.fn((input: any) => {
            nextId += 1;
            turnStore.set(nextId, { id: nextId, ...input, revokedAt: null });
            return nextId;
          }),
          getTurnRecordById: vi.fn((id: number) => turnStore.get(id) ?? null),
        },
      },
    } as unknown as AppServices;

    const botCtx = {
      accountId: "handle:default-user",
      config: { pageSize: 8, tgStreamHardChunkSize: 3200 },
      sender,
    } as unknown as BotInstanceContext;

    registerHandlers(bot as never, deps, botCtx);

    // 1. Tap 🌿 分支试玩 on turn 50
    await callbackHandler!({
      from: { id: 777 },
      chat: { id: 888 },
      callbackQuery: { id: "cb-f1", data: "opt:f:t:50", message: { message_id: 100 } },
      answerCallbackQuery: vi.fn(async () => undefined),
    });

    const branch1File = activeState.activeChatFile;
    expect(branch1File).not.toBe(mainChatId);
    expect(replies.at(-1)?.text).toContain("已创建平行分支并自动切换");
    expect(replies.at(-1)?.text).toContain("已回溯至 turn-1");
    const card1Callbacks = replies.at(-1)?.options.replyMarkup.inline_keyboard.flatMap((r: any[]) => r.map((b) => b.callback_data));
    expect(card1Callbacks).toContain("fork:new:51");
    expect(card1Callbacks).toContain("fork:br:51");
    expect(card1Callbacks).toContain("fork:src:51");

    // 2. Wait 2ms so ms timestamp differs, then tap 🌿 回分叉点另开新线 (fork:new:51)
    await new Promise((r) => setTimeout(r, 3));
    await callbackHandler!({
      from: { id: 777 },
      chat: { id: 888 },
      callbackQuery: { id: "cb-f2", data: "fork:new:51", message: { message_id: 901 } },
      answerCallbackQuery: vi.fn(async () => undefined),
    });
    const branch2File = activeState.activeChatFile;
    expect(branch2File).not.toBe(branch1File);
    expect(branch2File).not.toBe(mainChatId);
    expect(savedChats.get(branch2File)).toHaveLength(3);

    // 3. Tap 📂 切到此分支 on Card 1 (fork:br:51) -> jumps straight back to Branch 1!
    await callbackHandler!({
      from: { id: 777 },
      chat: { id: 888 },
      callbackQuery: { id: "cb-f3", data: "fork:br:51", message: { message_id: 901 } },
      answerCallbackQuery: vi.fn(async () => undefined),
    });
    expect(activeState.activeChatFile).toBe(branch1File);

    // 4. Tap 📂 切回原存档 on Card 1 (fork:src:51) -> jumps back to untouched 5-message mainChatId!
    await callbackHandler!({
      from: { id: 777 },
      chat: { id: 888 },
      callbackQuery: { id: "cb-f4", data: "fork:src:51", message: { message_id: 901 } },
      answerCallbackQuery: vi.fn(async () => undefined),
    });
    expect(activeState.activeChatFile).toBe(mainChatId);
  });

  it("REGRESSION: ignores literal unclosed <options> mentions inside <think_nya~> without swallowing <game> prose", () => {
    const rawWithThinkMention = [
      "<think_nya~>",
      "规划格式：最后需要输出 <options>（3个带emoji的多样化选项）和 <UpdateVariable>。",
      "</think_nya~>",
      "<game>",
      "『2024年-10月19日-星期六–21,15-204号房客厅-温馨灯光』",
      "",
      "这里是完整的正文剧情，绝不能被思考块里的标签名吞掉。",
      "</game>",
      "<options>",
      "<option>😏 真正选项一</option>",
      "<option>🥰 真正选项二</option>",
      "<option>🍓 真正选项三</option>",
      "</options>",
    ].join("\n");

    const extracted = extractCatOptions(rawWithThinkMention);
    expect(extracted.options).toEqual([
      "😏 真正选项一",
      "🥰 真正选项二",
      "🍓 真正选项三",
    ]);
    expect(extracted.text).toContain("这里是完整的正文剧情，绝不能被思考块里的标签名吞掉。");
    expect(extracted.text).toContain("<think_nya~>");

    const rendered = renderTelegramResponse(rawWithThinkMention, null, { xuanxiangCallbackId: "365" });
    expect(rendered.text).toContain("这里是完整的正文剧情，绝不能被思考块里的标签名吞掉。");
    expect(rendered.text).toContain("① 😏 真正选项一");
    expect(rendered.keyboard?.inline_keyboard).toHaveLength(4);
    assertValidTelegramEntities(rendered.text, rendered.entities);
  });

  it("adapts Ny-Gemini SogonSigon HTML frontend widgets, <small> 1️⃣-4️⃣ options, and tips into native Telegram cards", () => {
    const nyGeminiReply = [
      "『2024年-10月18日-星期五–18,46-204号房餐厅-室内』",
      "",
      "餐桌底下的气氛正微妙升温，桌上的手机屏幕忽然亮起。",
      "",
      "```html",
      "<!DOCTYPE html>",
      "<html lang=\"zh-CN\">",
      "<head><style>.card { color: #fff; background: #18191c; }</style></head>",
      "<body>",
      "<div class=\"dashboard-card\">",
      "  <div class=\"d-top\"><span>📱 餐桌桌面动态 · 18:48</span><span>● 水斗即将抵达</span></div>",
      "  <div class=\"msg-box\">",
      "    <div class=\"m-head\"><span>LINE · 伊理户水斗</span><span>刚刚</span></div>",
      "    <div class=\"m-body\">我已经买好热可可往你们公寓走了，七点零五分到楼下。</div>",
      "  </div>",
      "  <div class=\"status-panel\">",
      "    <div class=\"s-row\"><span>伊理户结女 (左脚掌)</span><span class=\"badge\">被安澜双脚夹住摩挲中</span></div>",
      "  </div>",
      "  <div class=\"d-foot\"><input type=\"text\" placeholder=\"回复...\" /><button onclick=\"sendQuick()\">发送</button></div>",
      "</div>",
      "<script>async function sendQuick(){ await STscript('/trigger'); }</script>",
      "</body></html>",
      "```",
      "",
      "结女急忙站起身准备上二楼拿书。",
      "",
      "<small>",
      "请选择{{user}}的下一步行动：",
      "1️⃣ 😏 走到结女身后托举起她去够顶层的书。",
      "2️⃣ 😈 单手撑在书架上把她困在怀里，先帮她吹干头发。",
      "3️⃣ 🤗 干脆利落地把书拿下来递给她，再规矩吹干湿发。",
      "4️⃣ 🏃 拿了书就下楼去厨房陪真昼聊天。",
      "",
      "tips: 【来自便利店门口的伊理户水斗】：“奇怪，她怎么连个已读都没有？”",
      "</small>",
    ].join("\n");

    const extracted = extractCatOptions(nyGeminiReply);
    expect(extracted.options).toEqual([
      "😏 走到结女身后托举起她去够顶层的书。",
      "😈 单手撑在书架上把她困在怀里，先帮她吹干头发。",
      "🤗 干脆利落地把书拿下来递给她，再规矩吹干湿发。",
      "🏃 拿了书就下楼去厨房陪真昼聊天。",
    ]);
    expect(extracted.tips).toEqual([
      "【来自便利店门口的伊理户水斗】：“奇怪，她怎么连个已读都没有？”",
    ]);

    // Non-option <small> note is never misclassified as options
    expect(extractCatOptions("正文。<small>注：仅作说明。</small>").options).toBeNull();

    const rendered = renderTelegramResponse(nyGeminiReply, null, { xuanxiangCallbackId: "401" });
    expect(rendered.text).toContain("📍 2024年-10月18日-星期五–18,46-204号房餐厅-室内");
    expect(rendered.text).toContain("📱 餐桌桌面动态 · 18:48 · ● 水斗即将抵达（点击展开）");
    expect(rendered.text).toContain("LINE · 伊理户水斗 · 刚刚");
    expect(rendered.text).toContain("伊理户结女 (左脚掌) · 被安澜双脚夹住摩挲中");
    expect(rendered.text).toContain("💡 旁白小贴士（点击展开）");
    expect(rendered.text).toContain("🎯 请选择行动回应");
    expect(rendered.text).toContain("① 😏 走到结女身后托举起她去够顶层的书。");
    expect(rendered.text).toContain("④ 🏃 拿了书就下楼去厨房陪真昼聊天。");
    // No raw HTML/CSS/JS or dead button leakage
    for (const forbidden of ["<!DOCTYPE", "<style>", "<script>", "STscript", "```html", "<small>", "</small>"]) {
      expect(rendered.text).not.toContain(forbidden);
    }
    assertValidTelegramEntities(rendered.text, rendered.entities);

    // 4 option rows + 1 action row ([copy-to-edit, fork-trial])
    const rows = rendered.keyboard?.inline_keyboard ?? [];
    expect(rows).toHaveLength(5);
    const callbacks = rows.flatMap((row) => row.map((btn) => (btn as { callback_data: string }).callback_data));
    expect(callbacks).toEqual([
      "opt:t:401:0",
      "opt:t:401:1",
      "opt:t:401:2",
      "opt:t:401:3",
      "opt:e:t:401",
      "opt:f:t:401",
    ]);

    // Streaming preview masks unfinished HTML blocks and <small> options cleanly
    const streamingHtml = "手机屏幕亮起。\n```html\n<!DOCTYPE html>\n<style>.card{color:#fff;";
    const previewHtml = formatStreamingPreview(streamingHtml);
    expect(previewHtml).toContain("📱 正在生成互动界面卡片…");
    expect(previewHtml).not.toContain("<!DOCTYPE");
    expect(previewHtml).not.toContain(".card");

    const streamingSmall = "结女转过头瞪了你一眼。\n<small>\n请选择下一步行动：\n1️⃣ 😏";
    const previewSmall = formatStreamingPreview(streamingSmall);
    expect(previewSmall).toContain("✨ 正在整理神谕手札与行动选项…");
    expect(previewSmall).not.toContain("<small>");
  });
});
