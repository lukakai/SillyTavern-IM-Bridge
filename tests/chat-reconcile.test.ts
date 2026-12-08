import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../src/core/models/index";
import {
  bodyHash,
  fnv1a32,
  isBlankAssistant,
  messageSignature,
  parseJobProof,
  sameBody,
  verifyJobOwnership,
} from "../src/core/services/chat-reconcile";
import { JOB, owned, proofFor } from "./helpers/proof";

const header: ChatMessage = { chat_metadata: { integrity: "a" } };
const greeting: ChatMessage = { name: "角色", is_user: false, mes: "开场", send_date: "t0" };
const q1: ChatMessage = { name: "用户", is_user: true, mes: "问题一", send_date: "t1" };
const a1: ChatMessage = { name: "角色", is_user: false, mes: "回答一", send_date: "t2" };
const q2: ChatMessage = { name: "用户", is_user: true, mes: "问题二", send_date: "t3" };
const a2: ChatMessage = { name: "角色", is_user: false, mes: "回答二", send_date: "t4" };
const foreignUser: ChatMessage = {
  name: "User", is_user: true, is_system: false, mes: "unrelated edit from the ST webpage", send_date: "later",
};

const backup = [header, greeting, q1, a1];

describe("isBlankAssistant", () => {
  it("is true only for an assistant-side message with empty or whitespace text", () => {
    expect(isBlankAssistant({ is_user: false, mes: "" })).toBe(true);
    expect(isBlankAssistant({ is_user: false, mes: " \n\t" })).toBe(true);
    expect(isBlankAssistant({ is_user: false, mes: "有内容" })).toBe(false);
    expect(isBlankAssistant({ is_user: true, mes: "" })).toBe(false);
    expect(isBlankAssistant({ is_user: false, is_system: true, mes: "" })).toBe(false);
    expect(isBlankAssistant(undefined)).toBe(false);
  });
});

describe("fnv1a32 / signatures", () => {
  it("matches the published FNV-1a vectors and is stable for unicode", () => {
    expect(fnv1a32("")).toBe("811c9dc5");
    expect(fnv1a32("a")).toBe("e40c292c");
    expect(fnv1a32("foobar")).toBe("bf9cf968");
    expect(fnv1a32("回复")).not.toBe(fnv1a32("回覆"));
  });

  it("ignores extra/swipe bookkeeping that ST rewrites on save, but not the saved text", () => {
    const rewritten = { ...a1, extra: { token_count: 9 }, swipes: ["回答一"], swipe_id: 0 } as ChatMessage;
    expect(messageSignature(rewritten)).toBe(messageSignature(a1));
    expect(messageSignature({ ...a1, mes: "改过" })).not.toBe(messageSignature(a1));
  });

  it("sameBody ignores the header and only compares messages", () => {
    expect(sameBody(backup, [{ chat_metadata: { other: 1 } }, greeting, q1, a1])).toBe(true);
    expect(sameBody(backup, [header, greeting, q1])).toBe(false);
    expect(sameBody(backup, [header, greeting, q1, { ...a1, mes: "x" }])).toBe(false);
  });
});

describe("parseJobProof", () => {
  const good = { baselineHash: "0a0b0c0d", baselineLength: 3, finalHash: "deadbeef", finalLength: 4, ownedFrom: 3 };
  it("accepts a well-formed proof and rejects anything else", () => {
    expect(parseJobProof(good)).toEqual(good);
    for (const bad of [null, 1, "x", [], { ...good, baselineHash: "XYZ" }, { ...good, ownedFrom: -1 }, { ...good, finalLength: 1.5 }, { ...good, finalHash: undefined }]) {
      expect(parseJobProof(bad)).toBeNull();
    }
  });
});

describe("verifyJobOwnership (send)", () => {
  const verify = (current: ChatMessage[], proof = proofFor(backup, current, "send"), jobId: string | null = JOB) =>
    verifyJobOwnership({ backup, current, operation: "send", jobId, proof });

  it("accepts a job's own user message, and its own user + assistant turn, with their positions", () => {
    expect(verify([header, greeting, q1, a1, owned(q2)])).toMatchObject({ ok: true, state: "user_appended", ownedFrom: 3 });
    expect(verify([header, greeting, q1, a1, owned(q2), owned(a2)])).toMatchObject({ ok: true, state: "turn_complete", assistantIndex: 5 });
    expect(verify([header, greeting, q1, a1])).toMatchObject({ ok: true, state: "unchanged" });
  });

  it("REGRESSION: a foreign user message appended by another ST tab is never mistaken for ours", () => {
    // the job itself wrote nothing (its proof says final == baseline); another tab appended a message afterwards
    const proof = proofFor(backup, backup, "send");
    const current = [header, greeting, q1, a1, foreignUser];
    expect(verify(current, proof)).toEqual({ ok: false, reason: "foreign_change" });
  });

  it("REGRESSION: our user message edited by another tab (same tail shape, same stamp) is refused", () => {
    const saved = [header, greeting, q1, a1, owned(q2)];
    const proof = proofFor(backup, saved, "send");
    const edited = [header, greeting, q1, a1, owned({ ...q2, mes: "edited from the ST webpage" })];
    expect(verify(edited, proof)).toEqual({ ok: false, reason: "foreign_change" });
  });

  it("REGRESSION: our user message replaced by an identical-looking message without our stamp is refused", () => {
    const saved = [header, greeting, q1, a1, owned(q2)];
    const proof = proofFor(backup, saved, "send");
    // same role, name, text and date: indistinguishable by content, distinguishable only by ownership
    const replaced = [header, greeting, q1, a1, { ...q2 }];
    expect(verifyJobOwnership({ backup, current: replaced, operation: "send", jobId: JOB, proof })).toEqual({ ok: false, reason: "not_owned" });
  });

  it("REGRESSION: identical text produced by a different job/operation does not prove ownership", () => {
    const saved = [header, greeting, q1, a1, owned(q2, "job-from-another-operation")];
    const proof = proofFor(backup, saved, "send");
    expect(verifyJobOwnership({ backup, current: saved, operation: "send", jobId: JOB, proof })).toEqual({ ok: false, reason: "not_owned" });
  });

  it("refuses a proof for a chat the page did not start from (baseline differs from the backup)", () => {
    const otherBackup = [header, greeting, q1, { ...a1, mes: "someone edited this before the job" }];
    const saved = [header, greeting, q1, a1, owned(q2)];
    const proof = proofFor(otherBackup, saved, "send");
    expect(verify(saved, proof)).toEqual({ ok: false, reason: "baseline_mismatch" });
  });

  it("refuses edits to older history even when the owned tail is perfect", () => {
    const saved = [header, greeting, q1, { ...a1, mes: "history edited by the job's page?" }, owned(q2)];
    const proof = proofFor([header, greeting, q1, { ...a1, mes: "history edited by the job's page?" }], saved, "send");
    expect(verify(saved, proof)).toEqual({ ok: false, reason: "baseline_mismatch" });
    const sneaky = { ...proofFor(backup, saved, "send") };
    expect(verify(saved, sneaky)).toEqual({ ok: false, reason: "foreign_change" });
  });

  it("refuses without a proof or a job id, and for shapes a send cannot produce", () => {
    expect(verify([header, greeting, q1, a1, owned(q2)], null as never)).toEqual({ ok: false, reason: "no_proof" });
    expect(verify([header, greeting, q1, a1, owned(q2)], undefined, null)).toEqual({ ok: false, reason: "no_proof" });
    const threeOwned = [header, greeting, q1, a1, owned(q2), owned(a2), owned({ ...q2, send_date: "t9" })];
    expect(verify(threeOwned)).toEqual({ ok: false, reason: "shape" });
    expect(verify([header, greeting, q1, a1, owned(a2)])).toEqual({ ok: false, reason: "shape" });
    // a whitespace-only assistant message is the recognised blank_reply state, and in no case a finished turn
    expect(verify([header, greeting, q1, a1, owned(q2), owned({ ...a2, mes: "  " })])).toMatchObject({ ok: true, state: "blank_reply" });
  });

  it("is not fooled by the header: metadata changes neither prove nor break ownership", () => {
    const saved = [{ chat_metadata: { variables: { hp: 3 } } }, greeting, q1, a1, owned(q2)];
    expect(verifyJobOwnership({ backup, current: saved, operation: "send", jobId: JOB, proof: proofFor(backup, saved, "send") }))
      .toMatchObject({ ok: true, state: "user_appended" });
  });

  it("bodyHash changes with any saved-text change, but not with extra", () => {
    expect(bodyHash([q1, a1])).toBe(bodyHash([{ ...q1, extra: { x: 1 } }, a1]));
    expect(bodyHash([q1, a1])).not.toBe(bodyHash([q1, { ...a1, mes: "x" }]));
  });
});

describe("verifyJobOwnership (regenerate)", () => {
  const verify = (current: ChatMessage[], proof = proofFor(backup, current, "regenerate")) =>
    verifyJobOwnership({ backup, current, operation: "regenerate", jobId: JOB, proof });

  it("accepts the previous reply removed, and its own replacement reply", () => {
    expect(verify([header, greeting, q1])).toMatchObject({ ok: true, state: "assistant_removed", ownedFrom: 2 });
    expect(verify([header, greeting, q1, owned({ ...a1, mes: "新回答", send_date: "t7" })]))
      .toMatchObject({ ok: true, state: "turn_complete", assistantIndex: 3 });
  });

  it("REGRESSION: a reply removed (or replaced) by another tab is not claimed as ours", () => {
    const pageSaved = [header, greeting, q1, owned({ ...a1, mes: "新回答", send_date: "t7" })];
    const proof = proofFor(backup, pageSaved, "regenerate");
    const foreignReplacement = [header, greeting, q1, { ...a1, mes: "新回答", send_date: "t7" }]; // same text, no stamp
    expect(verify(foreignReplacement, proof)).toEqual({ ok: false, reason: "not_owned" });
    const foreignDeletion = [header, greeting, q1];
    expect(verify(foreignDeletion, proof)).toEqual({ ok: false, reason: "foreign_change" });
    const foreignExtra = [...pageSaved, foreignUser];
    expect(verify(foreignExtra, proof)).toEqual({ ok: false, reason: "foreign_change" });
  });

  it("cannot regenerate a chat that does not end with an assistant reply by deleting the user message", () => {
    const userTail = [header, greeting, q1];
    const proof = proofFor(userTail, [header, greeting], "regenerate");
    expect(verifyJobOwnership({ backup: userTail, current: [header, greeting], operation: "regenerate", jobId: JOB, proof }))
      .toEqual({ ok: false, reason: "shape" });
  });

  it("allows regenerate to answer a dangling user tail in place without touching the user message", () => {
    const userTail = [header, greeting, q1];
    const answered = [header, greeting, q1, owned({ ...a1, mes: "补齐的回答", send_date: "t8" })];
    const proof = { ...proofFor(userTail, answered, "send"), ownedFrom: 2 };
    expect(verifyJobOwnership({ backup: userTail, current: answered, operation: "regenerate", jobId: JOB, proof }))
      .toEqual({ ok: true, state: "turn_complete", ownedFrom: 2, assistantIndex: 3 });
  });
});

describe("verifyJobOwnership: blank replies and untouched regeneration", () => {
  const blank: ChatMessage = { name: "角色", is_user: false, mes: "", send_date: "t5" };
  const sendVerify = (current: ChatMessage[], proof = proofFor(backup, current, "send")) =>
    verifyJobOwnership({ backup, current, operation: "send", jobId: JOB, proof });
  const regenVerify = (current: ChatMessage[], proof = proofFor(backup, current, "regenerate")) =>
    verifyJobOwnership({ backup, current, operation: "regenerate", jobId: JOB, proof });

  it("recognises the job's own user message followed by its own BLANK assistant message", () => {
    expect(sendVerify([header, greeting, q1, a1, owned(q2), owned(blank)])).toMatchObject({ ok: true, state: "blank_reply", ownedFrom: 3, assistantIndex: null });
    expect(sendVerify([header, greeting, q1, a1, owned(q2), owned({ ...blank, mes: " \n\t " })])).toMatchObject({ ok: true, state: "blank_reply" });
  });

  it("a blank assistant message is never a finished turn, never treated as a reply, and never accepted without the job's stamp", () => {
    expect(sendVerify([header, greeting, q1, a1, owned(q2), owned(blank)]).ok && (sendVerify([header, greeting, q1, a1, owned(q2), owned(blank)]) as { state: string }).state).not.toBe("turn_complete");
    expect(sendVerify([header, greeting, q1, a1, owned(q2), { ...blank }])).toEqual({ ok: false, reason: "not_owned" });
    expect(sendVerify([header, greeting, q1, a1, owned(q2), owned({ ...blank, is_system: true })])).toEqual({ ok: false, reason: "shape" });
    const pageSaved = [header, greeting, q1, a1, owned(q2), owned(blank)];
    expect(sendVerify([...pageSaved, foreignMessageForBlank], proofFor(backup, pageSaved, "send"))).toEqual({ ok: false, reason: "foreign_change" });
  });

  it("regenerate: a blank replacement is blank_reply; the replaced reply being absent is assistant_removed", () => {
    expect(regenVerify([header, greeting, q1, owned(blank)])).toMatchObject({ ok: true, state: "blank_reply", ownedFrom: 2 });
    expect(regenVerify([header, greeting, q1])).toMatchObject({ ok: true, state: "assistant_removed" });
  });

  it("regenerate: an UNTOUCHED previous reply (ownedFrom = baseline length) is a no-op and owns nothing", () => {
    const proof = { ...proofFor(backup, backup, "regenerate"), ownedFrom: 3 };
    expect(regenVerify(backup, proof)).toMatchObject({ ok: true, state: "unchanged", ownedFrom: 3 });
    // ...but not if anything was appended after it, and never by claiming the old reply
    const appended = [...backup, foreignMessageForBlank];
    expect(regenVerify(appended, { ...proofFor(backup, appended, "regenerate"), ownedFrom: 3 })).toMatchObject({ ok: false });
    expect(regenVerify(backup, { ...proofFor(backup, backup, "regenerate"), ownedFrom: 4 })).toEqual({ ok: false, reason: "shape" });
  });

  it("regenerate: claiming the old, unstamped reply as the owned result is refused (what a no-op looked like before)", () => {
    expect(regenVerify(backup)).toEqual({ ok: false, reason: "not_owned" });
  });
});

const foreignMessageForBlank: ChatMessage = {
  name: "User", is_user: true, is_system: false, mes: "unrelated edit from the ST webpage", send_date: "later",
};
