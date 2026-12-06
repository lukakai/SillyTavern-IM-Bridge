import { InlineKeyboard } from "grammy";

const MAX_OPTIONS_COUNT = 12;
const MAX_OPTION_LENGTH = 2000;

const CIRCLED_NUMBERS = [
  "①",
  "②",
  "③",
  "④",
  "⑤",
  "⑥",
  "⑦",
  "⑧",
  "⑨",
  "⑩",
  "⑪",
  "⑫",
];

export type CatOptionCallbackTarget =
  | { kind: "turn"; recordId: number | string }
  | { kind: "msg"; messageHash: string }
  | { kind: "tail" };

export interface DecodedCatOptionCallback {
  target:
    | { kind: "turn"; recordId: number }
    | { kind: "msg"; messageHash: string }
    | { kind: "tail" };
  optionIndex: number;
}

export interface CatOptionsExtraction {
  text: string;
  options: string[] | null;
}

function decodeBasicHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&#8203;|\u200b/gi, "")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function cleanHtmlFragment(html: string): string {
  return decodeBasicHtmlEntities(
    html
      .replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li)>/gi, "\n")
      .replace(/<\/?[a-zA-Z][^>\n]*>/g, ""),
  )
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function parseLooseOptionLines(fragment: string): string[] {
  const cleaned = cleanHtmlFragment(fragment);
  if (!cleaned) return [];
  return cleaned
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*•]\s+|\d{1,2}[.)、]\s*)/, "").trim())
    .filter(Boolean);
}

function parseOptionsBlockBody(body: string): string[] {
  const entries: string[] = [];
  const optionPattern = /<option\b[^>]*>([\s\S]*?)<\/option>/gi;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = optionPattern.exec(body)) !== null) {
    entries.push(...parseLooseOptionLines(body.slice(cursor, match.index)));
    const cleaned = cleanHtmlFragment(match[1]);
    if (cleaned) {
      entries.push(cleaned.slice(0, MAX_OPTION_LENGTH));
    }
    cursor = optionPattern.lastIndex;
  }
  entries.push(...parseLooseOptionLines(body.slice(cursor)));

  return entries.slice(0, MAX_OPTIONS_COUNT);
}

/**
 * Extracts `<options><option>...</option></options>` blocks (such as Meowssiah / 小猫之神)
 * from an assistant reply, returning cleaned prose text and normalized full-text options.
 */
export function extractCatOptions(rawText: string): CatOptionsExtraction {
  const blockPattern = /<options\b[^>]*>([\s\S]*?)<\/options>/gi;
  const collected: string[] = [];
  let foundBlock = false;

  const stripped = rawText.replace(blockPattern, (_match, body: string) => {
    foundBlock = true;
    collected.push(...parseOptionsBlockBody(body));
    return "";
  });

  if (!foundBlock || collected.length === 0) {
    return { text: rawText, options: null };
  }

  const normalized = stripped
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n")
    .trim();
  return {
    text: normalized,
    options: collected.slice(0, MAX_OPTIONS_COUNT),
  };
}

export function formatOptionBadge(index: number): string {
  return CIRCLED_NUMBERS[index] ?? `${index + 1}.`;
}

/**
 * Truncates by Unicode code points (`Array.from`) so surrogate-pair emojis (e.g. 🍓, 🥰, 😏)
 * are never sliced in half into invalid UTF-16 surrogates.
 */
export function formatOptionButtonLabel(index: number, optionText: string, maxCodePoints = 24): string {
  const badge = formatOptionBadge(index);
  const compact = optionText.replace(/\s+/g, " ").trim();
  const codePoints = Array.from(compact);
  const preview = codePoints.length > maxCodePoints
    ? `${codePoints.slice(0, maxCodePoints - 1).join("")}…`
    : compact;
  return `${badge} ${preview}`;
}

export function encodeCatOptionCallback(target: CatOptionCallbackTarget, optionIndex: number): string {
  const safeIndex = Math.max(0, Math.floor(optionIndex));
  if (target.kind === "turn") {
    return `opt:t:${target.recordId}:${safeIndex}`;
  }
  if (target.kind === "msg") {
    const cleanHash = target.messageHash.trim().slice(0, 12) || "tail";
    return cleanHash === "tail" ? `opt:tail:${safeIndex}` : `opt:m:${cleanHash}:${safeIndex}`;
  }
  return `opt:tail:${safeIndex}`;
}

export function decodeCatOptionCallback(data: string): DecodedCatOptionCallback | null {
  const turnMatch = data.match(/^opt:t:(\d+):(\d{1,2})$/);
  if (turnMatch) {
    const recordId = Number(turnMatch[1]);
    const optionIndex = Number(turnMatch[2]);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) return null;
    if (!Number.isSafeInteger(optionIndex) || optionIndex < 0 || optionIndex >= MAX_OPTIONS_COUNT) return null;
    return { target: { kind: "turn", recordId }, optionIndex };
  }

  const msgMatch = data.match(/^opt:m:([a-f0-9]{6,16}):(\d{1,2})$/i);
  if (msgMatch) {
    const optionIndex = Number(msgMatch[2]);
    if (!Number.isSafeInteger(optionIndex) || optionIndex < 0 || optionIndex >= MAX_OPTIONS_COUNT) return null;
    return {
      target: { kind: "msg", messageHash: msgMatch[1].toLowerCase() },
      optionIndex,
    };
  }

  const tailMatch = data.match(/^opt:tail:(\d{1,2})$/);
  if (tailMatch) {
    const optionIndex = Number(tailMatch[1]);
    if (!Number.isSafeInteger(optionIndex) || optionIndex < 0 || optionIndex >= MAX_OPTIONS_COUNT) return null;
    return { target: { kind: "tail" }, optionIndex };
  }

  return null;
}

export function renderCatOptionsKeyboard(
  options: string[],
  target: CatOptionCallbackTarget,
): InlineKeyboard | null {
  if (options.length === 0) return null;
  const keyboard = new InlineKeyboard();
  options.forEach((optionText, index) => {
    keyboard
      .text(formatOptionButtonLabel(index, optionText), encodeCatOptionCallback(target, index))
      .row();
  });
  return keyboard;
}

export function createStoredCatOptions(rawText: string): string[] | null {
  return extractCatOptions(rawText).options;
}

export function decodeStoredCatOptions(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_OPTIONS_COUNT) {
    return null;
  }
  const cleaned = value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0 && item.length <= MAX_OPTION_LENGTH);
  return cleaned.length === value.length ? cleaned : null;
}
