import { AppError } from "../../shared/errors/app-error";
import type { JobProof } from "./chat-reconcile";

/**
 * Outcome of a web-relay job that failed on the relay/browser side.
 *
 * `settled === true`  : the browser has reported (or provably never started) the job, so the
 *                       chat can be reconciled against the pre-turn backup.
 * `settled === false` : the browser may still be generating or saving. Nothing may be restored
 *                       or adopted automatically; the result is uncertain.
 */
export class WebRelayOutcomeError extends AppError {
  public readonly settled: boolean;
  public readonly kind: "failed" | "timeout" | "lost" | "closed";
  /** Id of the relay job this outcome belongs to, and the ownership proof its page reported (if any). */
  public jobId: string | null = null;
  public proof: JobProof | null = null;

  public constructor(
    code: string,
    message: string,
    statusCode: number,
    settled: boolean,
    kind: "failed" | "timeout" | "lost" | "closed",
  ) {
    super(code, message, statusCode);
    this.name = "WebRelayOutcomeError";
    this.settled = settled;
    this.kind = kind;
  }
}

/** The user (or a shutdown) stopped a generation and the system settled cleanly. */
export class GenerationCancelledError extends AppError {
  public readonly kept: "none" | "partial_reply";
  public readonly partialText: string | null;
  public readonly reason: "user" | "timeout" | "shutdown";

  public constructor(
    kept: "none" | "partial_reply",
    reason: "user" | "timeout" | "shutdown" = "user",
    partialText: string | null = null,
  ) {
    super(
      "GENERATION_CANCELLED",
      kept === "partial_reply" ? "生成已停止，酒馆保留了已生成的部分回复" : "生成已停止，本次没有保存任何内容",
      409,
    );
    this.name = "GenerationCancelledError";
    this.kept = kept;
    this.reason = reason;
    this.partialText = partialText;
  }
}

/**
 * The real SillyTavern result cannot be reconciled safely (browser state unknown, save not
 * confirmed, or the chat changed in a way this turn cannot explain). Never auto-retry.
 */
export class GenerationUncertainError extends AppError {
  public readonly reason: string;

  public constructor(reason: string) {
    super("GENERATION_OUTCOME_UNCERTAIN", `无法确认酒馆中的最终结果：${reason}`, 502);
    this.name = "GenerationUncertainError";
    this.reason = reason;
  }
}

/**
 * The generation finished but produced NO usable reply: a blank or whitespace-only reply, no assistant message at all,
 * or a regeneration that changed nothing. It is never answered with an earlier reply.
 *
 * Normally the job's own (proven-owned) messages were removed again, so the chat is exactly as before and a retry is
 * safe. `savedTail` is only set when the job saved a reply that is not blank in ST but has nothing displayable after
 * normalisation (e.g. only a name prefix); that message is NOT deleted, and its identity is carried so the turn can be
 * recorded against the NEW message instead of any earlier one.
 */
export class GenerationEmptyReplyError extends AppError {
  public readonly operation: "send" | "regenerate";
  public readonly savedTail: { messageId: string; turnId: string | null } | null;

  public constructor(operation: "send" | "regenerate", savedTail: { messageId: string; turnId: string | null } | null = null) {
    super(
      "GENERATION_EMPTY_REPLY",
      savedTail
        ? "本次生成的回复没有可显示的正文（内容已保存在酒馆里）；没有使用上一轮的回复"
        : operation === "regenerate"
          ? "重新生成没有返回可用的回复，原回复保持不变；没有使用其他回复"
          : "本次生成没有返回可用的回复（模型返回了空内容），酒馆聊天已恢复到发送前的状态；没有使用上一轮的回复，可以重试",
      502,
    );
    this.name = "GenerationEmptyReplyError";
    this.operation = operation;
    this.savedTail = savedTail;
  }
}

export function isGenerationEmptyReply(error: unknown): error is GenerationEmptyReplyError {
  return error instanceof GenerationEmptyReplyError;
}

export function isGenerationCancelled(error: unknown): error is GenerationCancelledError {
  return error instanceof GenerationCancelledError;
}

export function isGenerationUncertain(error: unknown): error is GenerationUncertainError {
  return error instanceof GenerationUncertainError;
}
