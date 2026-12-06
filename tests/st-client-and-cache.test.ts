import { afterEach, describe, expect, it, vi } from "vitest";
import { StClient } from "../src/infra/st/st-client";
import { CharacterService } from "../src/core/services/character-service";

describe("StClient single-card fetch & safe SSE streaming", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetches single character cards via /api/characters/get instead of /api/characters/all", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/csrf-token") {
        return new Response(JSON.stringify({ token: "csrf" }), {
          status: 200,
          headers: { "content-type": "application/json", "set-cookie": "sid=1; Path=/" },
        });
      }
      if (url.pathname === "/api/characters/get") {
        return new Response(JSON.stringify({
          name: "洛云希",
          first_mes: "开场白",
          data: { description: "设定", alternate_greetings: ["备选"] },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected path: ${url.pathname}`);
    });

    const client = new StClient({
      baseUrl: "http://127.0.0.1:8000",
      hostHeader: null,
      authorizationHeader: null,
      timeoutMs: 1000,
      generateTimeoutMs: 1000,
      generateIdleTimeoutMs: 1000,
    });

    const card = await client.getCharacterCard("luo.png");
    expect(card.avatar).toBe("luo.png");
    expect(card.name).toBe("洛云希");
    expect(card.alternateGreetings).toEqual(["备选"]);
    const calledPaths = fetchMock.mock.calls.map(([u]) => new URL(String(u)).pathname);
    expect(calledPaths).toEqual(["/csrf-token", "/api/characters/get"]);
  });

  it("maps /api/characters/get 404 to CHARACTER_NOT_FOUND", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/csrf-token") {
        return new Response(JSON.stringify({ token: "csrf" }), {
          status: 200,
          headers: { "content-type": "application/json", "set-cookie": "sid=1; Path=/" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = new StClient({
      baseUrl: "http://127.0.0.1:8000",
      hostHeader: null,
      authorizationHeader: null,
      timeoutMs: 1000,
      generateTimeoutMs: 1000,
      generateIdleTimeoutMs: 1000,
    });

    await expect(client.getCharacterCard("missing.png")).rejects.toMatchObject({
      code: "CHARACTER_NOT_FOUND",
    });
  });

  it("ignores malformed SSE frames and does not trigger duplicate non-stream calls on empty stream", async () => {
    let generateCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/csrf-token") {
        return new Response(JSON.stringify({ token: "csrf" }), {
          status: 200,
          headers: { "content-type": "application/json", "set-cookie": "sid=1; Path=/" },
        });
      }
      generateCalls += 1;
      const body = new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode("data: keepalive-non-json\n\n"));
          controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":""}}]}\n\n'));
          controller.enqueue(enc.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    });

    const client = new StClient({
      baseUrl: "http://127.0.0.1:8000",
      hostHeader: null,
      authorizationHeader: null,
      timeoutMs: 1000,
      generateTimeoutMs: 2000,
      generateIdleTimeoutMs: 2000,
    });

    const res = await client.generateChatReplyStream({
      settings: {
        username: "用户",
        chatCompletionSource: "openai",
        model: "gpt-test",
        customUrl: "",
        customPromptPostProcessing: "",
        temperature: 1,
        topP: 1,
        maxTokens: 256,
      },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.choices[0].message.content).toBe("");
    expect(generateCalls).toBe(1);
  });
});

describe("CharacterService caching and bounded concurrency", () => {
  it("deduplicates concurrent listCharacters calls and bounds listAllChats concurrency", async () => {
    let activeScans = 0;
    let peakScans = 0;
    const listCharacters = vi.fn(async () =>
      Array.from({ length: 12 }, (_, i) => ({
        avatar: `c${i}.png`,
        name: `角色${i}`,
        dateLastChat: i,
        chatSize: 1,
        dataSize: 1,
      })),
    );
    const listCharacterChats = vi.fn(async (avatar: string) => {
      activeScans += 1;
      peakScans = Math.max(peakScans, activeScans);
      await new Promise((r) => setTimeout(r, 10));
      activeScans -= 1;
      return [{
        fileId: `${avatar}.jsonl`,
        fileName: avatar,
        fileSize: "1 KB",
        messageCount: 2,
        lastMessageAt: "2026-01-01T00:00:00.000Z",
        previewMessage: "hi",
      }];
    });

    const service = new CharacterService(
      { listCharacters, listCharacterChats } as never,
      { listCacheTtlMs: 5_000, chatScanConcurrency: 3 },
    );

    const [a, b] = await Promise.all([service.listCharacters(), service.listCharacters()]);
    expect(a).toHaveLength(12);
    expect(b).toHaveLength(12);
    expect(listCharacters).toHaveBeenCalledTimes(1);

    const chats = await service.listAllChats();
    expect(chats).toHaveLength(12);
    expect(listCharacters).toHaveBeenCalledTimes(1);
    expect(peakScans).toBeLessThanOrEqual(3);
  });
});
