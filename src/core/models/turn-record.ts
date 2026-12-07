import type { IdentityChannel } from "./account";

export type TurnOperation =
  | "telegram_send_stream"
  | "telegram_undo"
  | "telegram_revoke"
  | "telegram_redo_stream"
  | "telegram_compress"
  | "telegram_fork"
  | "http_send"
  | "http_undo"
  | "http_send_stream"
  | "http_redo_stream"
  | "http_compress";

/**
 * started      : in progress
 * completed    : finished and saved (a stop that kept a partial reply is also "completed")
 * failed       : settled failure, nothing kept; a manual retry may be offered
 * cancelled    : stopped by the user and nothing was kept
 * interrupted  : the bridge restarted while it was running; the ST result is unknown
 * uncertain    : the real ST result could not be reconciled safely; never auto-retried
 */
export type TurnStatus = "started" | "completed" | "failed" | "cancelled" | "interrupted" | "uncertain";

export interface TurnRecord {
  id: number;
  accountId: string;
  channel: IdentityChannel;
  sessionKey: string;
  clientTurnId: string | null;
  requestId: string | null;
  traceId: string | null;
  operation: TurnOperation | null;
  status: TurnStatus;
  errorMessage: string | null;
  externalRefs: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}
