import { InlineKeyboard } from "grammy";

export const STOP_CALLBACK_PREFIX = "gs:";

/** Inline keyboard attached to the progress message of a generation run. */
export function renderStopKeyboard(runId: string): InlineKeyboard {
  return new InlineKeyboard().text("⏹ 停止生成", `${STOP_CALLBACK_PREFIX}${runId}`);
}

export function decodeStopCallback(data: string): { runId: string } | null {
  const match = data.match(/^gs:([0-9a-f]{8})$/);
  return match ? { runId: match[1]! } : null;
}
