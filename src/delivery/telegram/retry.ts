import { InlineKeyboard } from "grammy";

const RETRY_CALLBACK_PREFIX = "retry:";

export function renderRetryKeyboard(recordId: number | string): InlineKeyboard {
  return new InlineKeyboard()
    .text("🔄 重试生成", `${RETRY_CALLBACK_PREFIX}${recordId}`)
    .row();
}

export function decodeRetryCallback(data: string): { recordId: number } | null {
  const match = data.match(/^retry:(\d+)$/);
  if (!match) return null;
  const recordId = Number(match[1]);
  if (!Number.isSafeInteger(recordId) || recordId <= 0) return null;
  return { recordId };
}
