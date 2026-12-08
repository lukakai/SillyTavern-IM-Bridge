/**
 * Shared harness: Telegram -> ConversationService -> WebRelayService -> the REAL web-relay.js -> a fake "ST".
 *
 * Real: ConversationService (web mode), WebRelayService, the Express routes and the actual relay script (its four
 *       SillyTavern imports are rewritten to stubs in a scratch directory; one timing constant is shortened).
 * Fake: SillyTavern. FakeSt follows SillyTavern 1.18.0 as read from the installed source (see FakeSt.generate), but it
 *       is NOT the real front end; real-browser behaviour still has to be confirmed live.
 * RELAY_SRC may point at another web-relay.js (used to reproduce bugs against an older relay).
 */
import { afterEach, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { CharacterCardDetails, ChatMessage, StGenerationSettings } from "../../src/core/models/index";
import { ConversationService } from "../../src/core/services/conversation-service";
import { SessionTaskQueue } from "../../src/core/services/session-task-queue";
import { WebRelayService } from "../../src/core/services/web-relay-service";
import { buildRelayApp, createRelayFetch } from "./relay-app";

export const relaySource = process.env.RELAY_SRC ?? path.resolve(__dirname, "../../../st-im-bridge-ui-web-relay/web-relay.js");
export const relayAvailable = fs.existsSync(relaySource);

const nativeImport = (url: string): Promise<{ enableWebRelay: () => void; disableWebRelay: () => void }> =>
  import(/* @vite-ignore */ url);

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class FakeTextarea {
  value = "";
  dispatchEvent(): boolean { return true; }
}

export class FakeSt {
  store: ChatMessage[] = [{ chat_metadata: {} }, { name: "角色", is_user: false, mes: "开场", send_date: "t0", extra: {} }];
  chat: ChatMessage[] = [];
  /** chat_metadata the page holds in memory and writes into the saved header (variables set by macros, etc.). */
  metadata: Record<string, unknown> = {};
  /** Make generate() fail: before ST wrote anything, or right after it saved the user message. */
  failMode: "before_user" | "after_user" | null = null;
  /** ST accepted the call but produced nothing: "generate" = nothing at all changed, "after_user" = user message saved, no reply message. */
  noop: "generate" | "after_user" | null = null;
  characters = [{ avatar: "card.png" }];
  characterId = 0;
  chatId = "chat";
  onlineStatus = "ok";
  streamingProcessor: object | null = null;
  textarea = new FakeTextarea();
  stopButton = { style: { display: "none", visibility: "visible" }, click: () => { this.stopGeneration(); } };
  stopCalls = 0;
  generateCalls = 0;
  aborted = false;
  inPreStream = false;
  script: { tokens: string[]; tickMs: number; firstTokenDelayMs: number; preStreamDelayMs?: number } = {
    tokens: ["你", "好", "呀"], tickMs: 5, firstTokenDelayMs: 0,
  };
  private counter = 0;

  constructor() { this.reloadCurrentChat(); }

  getContext = (): FakeSt => this;

  persist(): void {
    this.store = [{ chat_metadata: structuredClone(this.metadata) }, ...structuredClone(this.chat)];
  }

  /** Another ST tab / device writes to the saved chat; this page's memory is not affected. */
  foreignAppend(message: ChatMessage): void {
    this.store = [...structuredClone(this.store), structuredClone(message)];
  }

  foreignEditLast(mes: string): void {
    const next = structuredClone(this.store);
    next[next.length - 1]!.mes = mes;
    this.store = next;
  }

  async reloadCurrentChat(): Promise<void> {
    this.chat = structuredClone(this.store.slice(1));
  }

  async saveChat(): Promise<void> {
    this.persist();
  }

  stopGeneration(): boolean {
    this.stopCalls += 1;
    if (this.streamingProcessor || this.inPreStream) {
      this.aborted = true;
      return true;
    }
    return false;
  }

  private async pause(ms: number): Promise<void> {
    for (let waited = 0; waited < ms && !this.aborted; waited += 5) await sleep(Math.min(5, ms - waited));
  }

  /**
   * Models SillyTavern 1.18.0 (read from the installed script.js, not assumed):
   *  - sendMessageAsUser pushes the user message and saves the chat BEFORE generating
   *  - Generate("regenerate") first removes the last non-user message (`chat.length = chat.length - 1`)
   *  - with streaming, StreamingProcessor.onStartStreaming -> saveReply(fromStreaming) pushes the still-EMPTY
   *    assistant message immediately, and finalizeIntermediaryMessage never deletes it: a blank reply stays in the chat
   *  - stopGeneration() aborts the stream; whatever text arrived is kept and saved
   */
  async generate(type: string): Promise<void> {
    this.generateCalls += 1;
    if (this.noop === "generate") return;
    if (type === "normal") {
      if (this.failMode === "before_user") throw new Error("502 before ST wrote anything");
      const text = this.textarea.value;
      this.textarea.value = "";
      this.chat.push({ name: "用户", is_user: true, mes: text, send_date: `u${++this.counter}`, extra: {} });
      this.persist(); // ST saves the user message before generating
      if (this.failMode === "after_user") {
        this.metadata = { ...this.metadata, touched: true }; // e.g. a macro set a variable while building the prompt
        this.persist();
        throw new Error("502 after the user message was saved");
      }
      if (this.noop === "after_user") return;
    } else if (type === "regenerate") {
      const last = this.chat.at(-1);
      if (last && !last.is_user) this.chat.pop();
    }
    this.aborted = false;
    if ((this.script.preStreamDelayMs ?? 0) > 0) {
      this.inPreStream = true;
      this.stopButton.style.display = "block";
      try {
        await this.pause(this.script.preStreamDelayMs!);
        if (this.aborted) {
          throw new Error("The operation was aborted.");
        }
      } finally {
        this.inPreStream = false;
        this.stopButton.style.display = "none";
      }
    }
    this.streamingProcessor = {};
    const date = `a${++this.counter}`;
    const message = {
      name: "角色", is_user: false, mes: "", send_date: date,
      swipe_id: 0, swipes: [""], swipe_info: [{ send_date: date, extra: {} }], extra: {},
    } as ChatMessage;
    this.chat.push(message); // pushed at stream START, so a blank reply is a blank message
    try {
      await this.pause(this.script.firstTokenDelayMs);
      for (const token of this.script.tokens) {
        if (this.aborted) break;
        message.mes += token;
        (message.swipes as string[])[0] = message.mes;
        await this.pause(this.script.tickMs);
      }
    } finally {
      this.streamingProcessor = null;
      this.persist(); // a blank (or stopped-before-first-token) reply stays in the chat and is saved as such
    }
  }
}

export const settings: StGenerationSettings = {
  username: "用户", chatCompletionSource: "custom", model: "model", customUrl: "",
  customPromptPostProcessing: "", temperature: 1, topP: 1, maxTokens: 1024,
};
const card: CharacterCardDetails = {
  avatar: "card.png", name: "角色", description: "", personality: "", scenario: "", firstMes: "开场",
  alternateGreetings: [], mesExample: "", systemPrompt: "", postHistoryInstructions: "",
  worldBookEntries: [], mvu: null, xuanxiang: null,
};

const globalNames = ["localStorage", "sessionStorage", "window", "location", "document", "HTMLTextAreaElement", "getComputedStyle", "navigator", "fetch"] as const;
const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
let counter = 0;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, String(value)); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

export async function startSimulation(options: { leaseTimeoutMs?: number; legacy?: boolean } = {}) {
  const st = new FakeSt();
  const flags = { blockHeartbeat: false };
  const reports: Array<{ path: string; status: number; body: unknown }> = [];

  const relayService = new WebRelayService({
    jobTimeoutMs: 30_000,
    leaseTimeoutMs: options.leaseTimeoutMs ?? 1_000,
    presenceTimeoutMs: 60_000,
    maxPollWaitMs: 40,
    cancelGraceMs: 4_000,
  });
  const { app, accountId } = buildRelayApp(relayService, "alice");
  const relayFetch = createRelayFetch(app, {
    blockHeartbeat: () => flags.blockHeartbeat,
    onResponse: (route, status, body) => { reports.push({ path: route, status, body }); },
  });

  // scratch copy of the real relay with its SillyTavern imports pointing at stubs (kept outside both repos)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "st-relay-sim-"));
  fs.writeFileSync(path.join(dir, "stubs.mjs"), [
    "export const getContext = () => globalThis.__stSim.getContext();",
    "export const getPresetManager = () => null;",
    "export const SlashCommandParser = { commands: {} };",
    "export const worldInfoCache = { clear() {} };",
  ].join("\n"));
  let source = fs.readFileSync(relaySource, "utf8");
  const importLines = [
    'import { getContext } from "../../../extensions.js";',
    'import { getPresetManager } from "../../../preset-manager.js";',
    'import { SlashCommandParser } from "../../../slash-commands/SlashCommandParser.js";',
    'import { worldInfoCache } from "../../../world-info.js";',
  ];
  for (const line of importLines) {
    if (!source.includes(line)) throw new Error(`relay import changed, update the simulation: ${line}`);
    source = source.replace(line, line.replace(/from ".*"/, 'from "./stubs.mjs"'));
  }
  const heartbeat = "const HEARTBEAT_ACTIVE_MS = 2_000;";
  if (!source.includes(heartbeat) && !options.legacy) throw new Error("HEARTBEAT_ACTIVE_MS constant changed, update the simulation");
  source = source.replace(heartbeat, "const HEARTBEAT_ACTIVE_MS = 100;");
  const file = path.join(dir, `web-relay-${++counter}.mjs`);
  fs.writeFileSync(file, source);

  const defineGlobal = (name: string, value: unknown) => {
    if (!savedGlobals.has(name)) savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  defineGlobal("__stSim", st);
  defineGlobal("localStorage", memoryStorage({ "st-im-bridge.web-relay.enabled": "true" }));
  defineGlobal("sessionStorage", memoryStorage());
  defineGlobal("window", { addEventListener() {}, location: { reload() {} } });
  defineGlobal("location", { pathname: "/", search: "" });
  defineGlobal("navigator", {});
  defineGlobal("HTMLTextAreaElement", FakeTextarea);
  defineGlobal("getComputedStyle", (element: { style: unknown }) => element.style);
  defineGlobal("document", {
    querySelector: (selector: string) => (selector === "#send_textarea" ? st.textarea : selector === "#mes_stop" ? st.stopButton : null),
    getElementById: () => null,
  });
  defineGlobal("fetch", relayFetch);

  let relayModule: Awaited<ReturnType<typeof nativeImport>> | null = null;
  // registered before the import so a failing import cannot leave the scratch directory or globals behind
  cleanups.push(async () => {
    relayModule?.disableWebRelay();
    await sleep(80);
    relayService.close();
    for (const name of globalNames) {
      const original = savedGlobals.get(name);
      if (original) Object.defineProperty(globalThis, name, original);
      else delete (globalThis as Record<string, unknown>)[name];
    }
    savedGlobals.clear();
    delete (globalThis as Record<string, unknown>).__stSim;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  relayModule = await nativeImport(`${pathToFileURL(file).href}?v=${counter}`);

  await vi.waitFor(
    () => (options.legacy
      ? expect(relayService.getStatus(accountId).online).toBe(true)
      : expect(relayService.getStatus(accountId).supportsCancel).toBe(true)),
    { timeout: 3_000 },
  );

  const readHooks = new Map<number, () => void>();
  let reads = 0;
  const stClient = {
    getGenerationSettings: vi.fn(async () => structuredClone(settings)),
    getCharacterCard: vi.fn(async () => structuredClone(card)),
    getChatMessages: vi.fn(async () => {
      reads += 1;
      readHooks.get(reads)?.(); // lets a test play "another tab wrote between the page's save and the bridge's read"
      return structuredClone(st.store);
    }),
    saveChat: vi.fn(async ({ chat }: { chat: ChatMessage[] }) => { st.store = structuredClone(chat); }),
  };
  const conversation = new ConversationService(
    stClient as never, new SessionTaskQueue(), () => "web", relayService, { saveConfirmAttempts: 6, saveConfirmDelayMs: 60 },
  );
  const send = (text: string, signal?: AbortSignal) => conversation.sendMessageStreamWithinLock({
    accountId, avatar: "card.png", characterName: "角色", chatFile: "chat", text, signal,
  });
  const onRead = (callNumber: number, action: () => void) => { readHooks.set(callNumber, action); };
  return { st, flags, reports, relayService, accountId, stClient, conversation, send, onRead };
}


export const foreignMessage: ChatMessage = {
  name: "User", is_user: false === true, is_system: false, mes: "unrelated edit from the ST webpage", send_date: "later", extra: {},
} as ChatMessage;
foreignMessage.is_user = true;

export const priorExchange: ChatMessage[] = [
  { name: "用户", is_user: true, mes: "旧问题", send_date: "p1", extra: {} },
  { name: "角色", is_user: false, mes: "旧回复", send_date: "p2", extra: { keep: "me" } },
];

export const bodies = (st: FakeSt) => st.store.slice(1).map((message) => `${message.is_user ? "U" : "A"}:${message.mes}`);
