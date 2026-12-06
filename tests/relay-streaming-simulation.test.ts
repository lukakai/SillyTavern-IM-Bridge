import { describe, expect, it } from "vitest";
import type { StreamEvent } from "../src/core/models/index";
import { relayAvailable, startSimulation } from "./helpers/relay-sim";

describe.skipIf(!relayAvailable)("real web-relay.js live streaming preview over heartbeats", () => {
  it("pushes live delta events to ConversationService before native ST generation finishes", async () => {
    const sim = await startSimulation({ leaseTimeoutMs: 2_000 });
    sim.st.script = {
      tokens: ["第", "一", "段", "内", "容", "，", "第", "二", "段", "结", "尾"],
      tickMs: 35,
      firstTokenDelayMs: 10,
    };

    const events: StreamEvent[] = [];
    const result = await sim.conversation.sendMessageStreamWithinLock({
      accountId: sim.accountId,
      avatar: "card.png",
      characterName: "角色",
      chatFile: "chat",
      text: "你好",
      onProgress: (event) => {
        events.push(event);
      },
    });

    expect(result.replyText).toBe("第一段内容，第二段结尾");
    const deltas = events.filter((e): e is Extract<StreamEvent, { type: "delta" }> => e.type === "delta");
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    expect("第一段内容，第二段结尾".startsWith(deltas[0]!.fullText)).toBe(true);
    expect(events.at(-1)?.type).toBe("done");
  });
});
