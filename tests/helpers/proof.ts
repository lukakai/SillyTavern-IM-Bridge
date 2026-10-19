import type { ChatMessage } from "../../src/core/models/index";
import { bodyHash, JOB_OWNER_KEY, type JobProof, type WebTurnOperation } from "../../src/core/services/chat-reconcile";

export const JOB = "job-1";

/** A message as the relay leaves it: stamped with the id of the job that produced it. */
export function owned(message: ChatMessage, jobId = JOB): ChatMessage {
  return { ...message, extra: { ...(message.extra ?? {}), [JOB_OWNER_KEY]: jobId } };
}

/**
 * The proof a correct relay page would report: it started from `backup`, last saved `final`, and everything
 * from `ownedFrom` on was produced by the job.
 */
export function proofFor(backup: ChatMessage[], final: ChatMessage[], operation: WebTurnOperation): JobProof {
  const backupBody = backup.slice(1);
  const finalBody = final.slice(1);
  return {
    baselineHash: bodyHash(backupBody),
    baselineLength: backupBody.length,
    finalHash: bodyHash(finalBody),
    finalLength: finalBody.length,
    ownedFrom: operation === "send" ? backupBody.length : backupBody.length - 1,
  };
}
