import type { ChatMessage } from "../models/index";

/** FNV-1a (32-bit) over UTF-16 code units. The relay (web-relay.js) uses the identical function. */
export function fnv1a32(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Identity of a message for "did anything else change?" comparisons. Deliberately ignores `extra`,
 * swipe bookkeeping and token counts, which ST legitimately rewrites on every save. It compares what ST
 * actually saved, never the text the user typed, so ST macros / regex / prompt transformations cannot
 * cause false mismatches. The relay computes the same signature (web-relay.js `messageSignature`).
 */
export function messageSignature(message: ChatMessage): string {
  const raw = message as Record<string, unknown>;
  return JSON.stringify([
    Boolean(message.is_user),
    Boolean(message.is_system),
    typeof message.name === "string" ? message.name : "",
    typeof message.mes === "string" ? message.mes : "",
    raw.send_date === undefined || raw.send_date === null ? "" : String(raw.send_date),
  ]);
}

/** Fingerprint of a whole chat body (messages without the header line). Same algorithm as the relay. */
export function bodyHash(body: ChatMessage[]): string {
  return fnv1a32(body.map(messageSignature).join("\n"));
}

/** True when two chats (header first) contain exactly the same messages; the header is not compared. */
export function sameBody(left: ChatMessage[], right: ChatMessage[]): boolean {
  const a = left.slice(1);
  const b = right.slice(1);
  return a.length === b.length && a.every((message, index) => messageSignature(message) === messageSignature(b[index]!));
}

export function isAssistantReply(message: ChatMessage | undefined): message is ChatMessage {
  return Boolean(message)
    && !message!.is_user
    && !message!.is_system
    && typeof message!.mes === "string"
    && message!.mes.trim().length > 0;
}

/** An assistant-side message whose text is empty or whitespace only (ST keeps these after a blank streamed reply). */
export function isBlankAssistant(message: ChatMessage | undefined): message is ChatMessage {
  return Boolean(message)
    && !message!.is_user
    && !message!.is_system
    && (typeof message!.mes !== "string" || message!.mes.trim().length === 0);
}

/** A non-empty user dialogue message (eligible to be answered in place by ST's `Generate("regenerate")`). */
export function isUserDialogue(message: ChatMessage | undefined): message is ChatMessage {
  return Boolean(message)
    && Boolean(message!.is_user)
    && !message!.is_system
    && typeof message!.mes === "string"
    && message!.mes.trim().length > 0;
}

/** `extra` key the relay writes on every message a job produced, set to that job's id. */
export const JOB_OWNER_KEY = "imBridgeJob";

/**
 * Proof recorded by the relay page from its own in-memory chat for ONE job:
 *  - baseline*: the chat the page started the job from (so the server can check it equals its own backup)
 *  - final*:    the chat the page last saved for this job (so the server can check ST's file still equals it)
 *  - ownedFrom: body index where the messages produced by this job start (send: baselineLength,
 *               regenerate: baselineLength - 1, the reply that regeneration replaces)
 */
export interface JobProof {
  baselineHash: string;
  baselineLength: number;
  finalHash: string;
  finalLength: number;
  ownedFrom: number;
}

export function parseJobProof(value: unknown): JobProof | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const hash = (item: unknown): string | null => (typeof item === "string" && /^[0-9a-f]{8}$/.test(item) ? item : null);
  const count = (item: unknown): number | null =>
    typeof item === "number" && Number.isInteger(item) && item >= 0 && item <= 10_000_000 ? item : null;
  const baselineHash = hash(input.baselineHash);
  const finalHash = hash(input.finalHash);
  const baselineLength = count(input.baselineLength);
  const finalLength = count(input.finalLength);
  const ownedFrom = count(input.ownedFrom);
  if (baselineHash === null || finalHash === null || baselineLength === null || finalLength === null || ownedFrom === null) {
    return null;
  }
  return { baselineHash, baselineLength, finalHash, finalLength, ownedFrom };
}

export type WebTurnOperation = "send" | "regenerate";

/**
 * - unchanged          : the job produced nothing that is still in the chat
 * - user_appended      : send: exactly one message owned by this job, the user message
 * - assistant_removed  : regenerate: the previous reply was removed and nothing replaced it yet
 * - turn_complete      : send: owned user + assistant reply; regenerate: one owned assistant reply
 * - blank_reply        : the owned region ends in a BLANK assistant message (send: user + blank, regenerate: blank).
 *                        ST 1.18.0 pushes the empty assistant message when streaming starts and never removes it
 */
export type OwnedTurnState = "unchanged" | "user_appended" | "assistant_removed" | "turn_complete" | "blank_reply";

export type OwnershipFailure =
  | "no_proof"          // the relay reported no proof (old page, or it failed before it could record one)
  | "baseline_mismatch" // the page did not start this job from the chat the bridge backed up
  | "foreign_change"    // ST's file is not exactly what the page last saved (someone else wrote, or save lag)
  | "not_owned"         // a message in the owned region lacks this job's id
  | "shape";            // the owned region is not a shape this operation can produce

export type OwnershipVerdict =
  | { ok: true; state: OwnedTurnState; ownedFrom: number; assistantIndex: number | null }
  | { ok: false; reason: OwnershipFailure };

/**
 * Prove that every change between `backup` (taken before the job) and `current` (ST's file now) was made by
 * THIS job. A shape match is never enough: all of these must hold.
 *  1. the page started from exactly the backed-up chat (baseline hash + length)
 *  2. ST's file equals exactly what the page last saved (final hash + length): nobody wrote afterwards
 *  3. everything before the owned region is identical to the backup
 *  4. every message in the owned region carries this job's id in `extra`
 *  5. the owned region has a shape this operation can produce
 * `assistantIndex` is an index into the full chat array (header = 0).
 *
 * Remaining limit: this verifies a snapshot. ST's save API has no compare-and-swap, so a write by another tab
 * between this check and the caller's save cannot be excluded; callers re-read immediately before writing.
 */
export function verifyJobOwnership(params: {
  backup: ChatMessage[];
  current: ChatMessage[];
  operation: WebTurnOperation;
  jobId: string | null;
  proof: JobProof | null;
}): OwnershipVerdict {
  const { proof, jobId } = params;
  if (!proof || !jobId) return { ok: false, reason: "no_proof" };
  const backupBody = params.backup.slice(1);
  const currentBody = params.current.slice(1);

  if (proof.baselineLength !== backupBody.length || proof.baselineHash !== bodyHash(backupBody)) {
    return { ok: false, reason: "baseline_mismatch" };
  }
  if (proof.finalLength !== currentBody.length || proof.finalHash !== bodyHash(currentBody)) {
    return { ok: false, reason: "foreign_change" };
  }

  const ownedFrom = proof.ownedFrom;
  const backupTail = backupBody[backupBody.length - 1];
  const danglingUserRegenerate = params.operation === "regenerate" && isUserDialogue(backupTail);
  const expectedFrom = (params.operation === "send" || danglingUserRegenerate)
    ? backupBody.length
    : backupBody.length - 1;
  // A regeneration in which ST left the previous reply untouched (same message object, same content) owns nothing:
  // the relay reports ownedFrom = baseline length. That is a no-op, never a new reply.
  const untouchedRegeneration = params.operation === "regenerate"
    && !danglingUserRegenerate
    && ownedFrom === backupBody.length;
  if ((ownedFrom !== expectedFrom && !untouchedRegeneration) || ownedFrom < 0 || ownedFrom > currentBody.length) {
    return { ok: false, reason: "shape" };
  }
  if (
    params.operation === "regenerate"
    && !danglingUserRegenerate
    && !isAssistantReply(backupTail)
    && !isBlankAssistant(backupTail)
  ) {
    return { ok: false, reason: "shape" };
  }
  for (let index = 0; index < ownedFrom; index += 1) {
    if (messageSignature(backupBody[index]!) !== messageSignature(currentBody[index]!)) {
      return { ok: false, reason: "foreign_change" };
    }
  }

  const owned = currentBody.slice(ownedFrom);
  for (const message of owned) {
    const extra = message.extra as Record<string, unknown> | undefined;
    if (!extra || extra[JOB_OWNER_KEY] !== jobId) return { ok: false, reason: "not_owned" };
  }

  if (params.operation === "send") {
    if (owned.length === 0) return { ok: true, state: "unchanged", ownedFrom, assistantIndex: null };
    if (owned.length === 1 && owned[0]!.is_user && !owned[0]!.is_system) {
      return { ok: true, state: "user_appended", ownedFrom, assistantIndex: null };
    }
    if (owned.length === 2 && owned[0]!.is_user && !owned[0]!.is_system && isAssistantReply(owned[1])) {
      return { ok: true, state: "turn_complete", ownedFrom, assistantIndex: ownedFrom + 2 };
    }
    if (owned.length === 2 && owned[0]!.is_user && !owned[0]!.is_system && isBlankAssistant(owned[1])) {
      return { ok: true, state: "blank_reply", ownedFrom, assistantIndex: null };
    }
    return { ok: false, reason: "shape" };
  }

  if (untouchedRegeneration) {
    return owned.length === 0 ? { ok: true, state: "unchanged", ownedFrom, assistantIndex: null } : { ok: false, reason: "shape" };
  }
  if (danglingUserRegenerate && owned.length === 0) {
    return { ok: true, state: "unchanged", ownedFrom, assistantIndex: null };
  }
  if (owned.length === 1 && isBlankAssistant(owned[0])) return { ok: true, state: "blank_reply", ownedFrom, assistantIndex: null };
  if (owned.length === 0) return { ok: true, state: "assistant_removed", ownedFrom, assistantIndex: null };
  if (owned.length === 1 && isAssistantReply(owned[0])) {
    return { ok: true, state: "turn_complete", ownedFrom, assistantIndex: ownedFrom + 1 };
  }
  return { ok: false, reason: "shape" };
}

export function describeOwnershipFailure(reason: OwnershipFailure): string {
  switch (reason) {
    case "no_proof":
      return "网页中继没有提供「这些改动属于本次生成」的证明（页面版本过旧或在记录证明前就失败了）；聊天与生成前不同，为避免误删或覆盖，未做任何回滚";
    case "baseline_mismatch":
      return "网页页面开始生成时的聊天记录与桥接生成前的备份不一致（生成开始前聊天已被改动）；未做任何回滚或采用";
    case "foreign_change":
      return "酒馆聊天文件与网页最后一次保存的内容不一致（可能在酒馆网页/其他设备上还有改动，或保存尚未落盘）；未做任何回滚或采用";
    case "not_owned":
      return "聊天末尾的消息没有携带本次生成的归属标记，不能确认是本次生成产生的；未做任何回滚或采用";
    default:
      return "聊天末尾的形状不是这类操作能产生的结果；未做任何回滚或采用";
  }
}
