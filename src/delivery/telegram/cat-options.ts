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
  tips?: string[];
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
 * Masks `<think>`, `<thinking>`, `<thought>`, `<think_nya~>`, `<report_nya~>`, and
 * `<!-- begin_of_think -->` blocks (including unclosed trailing thinking blocks during streaming)
 * so literal mentions like `"需要输出 <options>..."` inside model reasoning can never swallow `<game>` prose.
 */
function maskThinkingBlocks(rawText: string): { masked: string; restore: (text: string) => string } {
  const stashed: string[] = [];
  const stash = (fragment: string): string => {
    const token = `\u0000CAT_THINK_${stashed.length}\u0000`;
    stashed.push(fragment);
    return token;
  };

  const masked = rawText
    .replace(/<!--\s*begin_of_(?:Subtext_)?think\s*-->[\s\S]*?<!--\s*end_of_(?:Subtext_)?think\s*-->/gi, stash)
    .replace(/<(?:think_nya|report_nya)(?:~|\b)[^>]*>[\s\S]*?<\/(?:think_nya|report_nya)~?\s*>/gi, stash)
    .replace(/<(think|thinking|thought)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, stash)
    .replace(/<(?:think_nya|report_nya|think|thinking|thought)(?:~|\b)[^>]*>[\s\S]*$/i, stash);

  return {
    masked,
    restore: (text: string): string =>
      text.replace(/\u0000CAT_THINK_(\d+)\u0000/g, (_full, idx) => stashed[Number(idx)] ?? ""),
  };
}

function parseSmallOptionsBlock(body: string): { options: string[]; tips: string[] } | null {
  const cleaned = cleanHtmlFragment(body);
  if (!cleaned) return null;

  const tips: string[] = [];
  let mainSection = cleaned;
  const tipsMatch = mainSection.match(/(?:^|\n)\s*(?:tips?|提示)\s*[:：]\s*([\s\S]*)$/i);
  if (tipsMatch && typeof tipsMatch.index === "number") {
    let tipBody = (tipsMatch[1] ?? "").trim();
    // Unwrap JSON-like `["..."]` wrapper occasionally emitted by prompt templates
    const bracketQuoted = tipBody.match(/^\[\s*["“”']([\s\S]*?)["“”']\s*\]$/);
    if (bracketQuoted) {
      tipBody = bracketQuoted[1].trim();
    }
    if (tipBody) {
      tips.push(tipBody);
    }
    mainSection = mainSection.slice(0, tipsMatch.index).trim();
  }

  const lines = mainSection.split("\n");
  // Require keycap digits (1️⃣..9️⃣/🔟), circled digits (①..⑫), or standard numbered items (1. / 1、 / 1))
  const itemStartPattern = /^(?:(?:[1-9]\uFE0F?\u20E3|🔟)|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]|\d{1,2}[.)、])\s*(.*)$/;
  const options: string[] = [];
  let current: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const itemMatch = line.match(itemStartPattern);
    if (itemMatch) {
      if (current) {
        options.push(current.slice(0, MAX_OPTION_LENGTH));
      }
      current = (itemMatch[1] ?? "").trim();
    } else if (current !== null) {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) {
    options.push(current.slice(0, MAX_OPTION_LENGTH));
  }

  const validOptions = options.map((entry) => entry.trim()).filter(Boolean).slice(0, MAX_OPTIONS_COUNT);
  if (validOptions.length < 2) {
    return null;
  }
  return { options: validOptions, tips };
}

/**
 * Extracts `<options><option>...</option></options>` blocks (such as Meowssiah / 小猫之神)
 * as well as `<small>1️⃣ ... 4️⃣ ... tips: ...</small>` action option blocks (such as Ny-Gemini / SogonSigon)
 * from an assistant reply, returning cleaned prose text, normalized full-text options, and optional tips.
 */
export function extractCatOptions(rawText: string): CatOptionsExtraction {
  const { masked, restore } = maskThinkingBlocks(rawText);
  // Match innermost `<options>...</options>` blocks only so an unclosed literal `<options>` mention in prose
  // cannot bridge across story paragraphs into a later `<options>` block.
  const blockPattern = /<options\b[^>]*>((?:(?!<options\b)[\s\S])*?)<\/options>/gi;
  const collected: string[] = [];
  const collectedTips: string[] = [];
  let foundBlock = false;

  let strippedMasked = masked.replace(blockPattern, (fullMatch, body: string) => {
    const parsed = parseOptionsBlockBody(body);
    if (parsed.length === 0) return fullMatch;
    foundBlock = true;
    collected.push(...parsed);
    return "";
  });

  if (!foundBlock) {
    const smallPattern = /<small\b[^>]*>((?:(?!<small\b)[\s\S])*?)<\/small>/gi;
    strippedMasked = strippedMasked.replace(smallPattern, (fullMatch, body: string) => {
      const parsed = parseSmallOptionsBlock(body);
      if (!parsed) return fullMatch;
      foundBlock = true;
      collected.push(...parsed.options);
      collectedTips.push(...parsed.tips);
      return "";
    });
  }

  if (!foundBlock || collected.length === 0) {
    return { text: rawText, options: null };
  }

  const normalized = restore(strippedMasked)
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n")
    .trim();
  return {
    text: normalized,
    options: collected.slice(0, MAX_OPTIONS_COUNT),
    ...(collectedTips.length > 0 ? { tips: collectedTips } : {}),
  };
}

export function formatOptionBadge(index: number): string {
  return CIRCLED_NUMBERS[index] ?? `${index + 1}.`;
}

/**
 * Truncates by Unicode code points (`Array.from`) so surrogate-pair emojis (e.g. 🍓, 🥰, 😏)
 * are never sliced in half into invalid UTF-16 surrogates.
 */
export function formatOptionButtonLabel(
  index: number,
  optionText: string,
  maxCodePoints = 24,
  selected = false,
): string {
  const badge = formatOptionBadge(index);
  const prefix = selected ? `✅ ${badge}` : badge;
  const compact = optionText.replace(/\s+/g, " ").trim();
  const codePoints = Array.from(compact);
  const effectiveLimit = selected ? Math.max(8, maxCodePoints - 2) : maxCodePoints;
  const preview = codePoints.length > effectiveLimit
    ? `${codePoints.slice(0, effectiveLimit - 1).join("")}…`
    : compact;
  return `${prefix} ${preview}`;
}

export function encodeCatOptionCopyCallback(target: CatOptionCallbackTarget): string {
  if (target.kind === "turn") {
    return `opt:e:t:${target.recordId}`;
  }
  if (target.kind === "msg") {
    const cleanHash = target.messageHash.trim().slice(0, 12) || "tail";
    return cleanHash === "tail" ? "opt:e:tail" : `opt:e:m:${cleanHash}`;
  }
  return "opt:e:tail";
}

export function decodeCatOptionCopyCallback(
  data: string,
): DecodedCatOptionCallback["target"] | null {
  const turnMatch = data.match(/^opt:e:t:(\d+)$/);
  if (turnMatch) {
    const recordId = Number(turnMatch[1]);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) return null;
    return { kind: "turn", recordId };
  }
  const msgMatch = data.match(/^opt:e:m:([a-f0-9]{6,16})$/i);
  if (msgMatch) {
    return { kind: "msg", messageHash: msgMatch[1].toLowerCase() };
  }
  if (data === "opt:e:tail") {
    return { kind: "tail" };
  }
  return null;
}

export function encodeCatOptionForkCallback(target: CatOptionCallbackTarget): string {
  if (target.kind === "turn") {
    return `opt:f:t:${target.recordId}`;
  }
  if (target.kind === "msg") {
    const cleanHash = target.messageHash.trim().slice(0, 12) || "tail";
    return cleanHash === "tail" ? "opt:f:tail" : `opt:f:m:${cleanHash}`;
  }
  return "opt:f:tail";
}

export function decodeCatOptionForkCallback(
  data: string,
): DecodedCatOptionCallback["target"] | null {
  const turnMatch = data.match(/^opt:f:t:(\d+)$/);
  if (turnMatch) {
    const recordId = Number(turnMatch[1]);
    if (!Number.isSafeInteger(recordId) || recordId <= 0) return null;
    return { kind: "turn", recordId };
  }
  const msgMatch = data.match(/^opt:f:m:([a-f0-9]{6,16})$/i);
  if (msgMatch) {
    return { kind: "msg", messageHash: msgMatch[1].toLowerCase() };
  }
  if (data === "opt:f:tail") {
    return { kind: "tail" };
  }
  return null;
}

export type ForkControlAction = "new" | "br" | "src";

export interface DecodedForkControlCallback {
  action: ForkControlAction;
  forkRecordId: number;
}

export function encodeForkControlCallback(action: ForkControlAction, forkRecordId: number): string {
  return `fork:${action}:${forkRecordId}`;
}

export function decodeForkControlCallback(data: string): DecodedForkControlCallback | null {
  const match = data.match(/^fork:(new|br|src):(\d+)$/);
  if (!match) return null;
  const forkRecordId = Number(match[2]);
  if (!Number.isSafeInteger(forkRecordId) || forkRecordId <= 0) return null;
  return {
    action: match[1] as ForkControlAction,
    forkRecordId,
  };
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

export interface RenderCatOptionsKeyboardOptions {
  selectedIndex?: number | null;
  includeCopyDraftButton?: boolean;
  includeForkButton?: boolean;
}

export function renderCatOptionsKeyboard(
  options: string[],
  target: CatOptionCallbackTarget,
  keyboardOptions: RenderCatOptionsKeyboardOptions = {},
): InlineKeyboard | null {
  if (options.length === 0) return null;
  const selectedIndex = typeof keyboardOptions.selectedIndex === "number"
    ? keyboardOptions.selectedIndex
    : null;
  const includeCopy = keyboardOptions.includeCopyDraftButton !== false;
  const includeFork = keyboardOptions.includeForkButton !== false;
  const keyboard = new InlineKeyboard();
  options.forEach((optionText, index) => {
    keyboard
      .text(
        formatOptionButtonLabel(index, optionText, 24, selectedIndex === index),
        encodeCatOptionCallback(target, index),
      )
      .row();
  });
  if (includeCopy || includeFork) {
    if (includeCopy) {
      keyboard.text(includeFork ? "✏️ 复制微调" : "✏️ 复制文本微调", encodeCatOptionCopyCallback(target));
    }
    if (includeFork) {
      keyboard.text("🌿 分支试玩", encodeCatOptionForkCallback(target));
    }
    keyboard.row();
  }
  return keyboard;
}

export function renderForkCheckpointCard(params: {
  forkRecordId: number;
  characterName: string;
  sourceChatFile: string;
  branchChatFile: string;
  sourceTurnId?: string | null;
  sliced: boolean;
  catOptions?: string[] | null;
  branchLatestMessageId?: string | null;
}): {
  text: string;
  entities: Array<{ type: "bold" | "code"; offset: number; length: number }>;
  keyboard: InlineKeyboard;
} {
  const header = "🌿 已创建平行分支并自动切换";
  let text = header;
  const entities: Array<{ type: "bold" | "code"; offset: number; length: number }> = [
    { type: "bold", offset: 0, length: header.length },
  ];

  const appendCodeLine = (prefix: string, codeValue: string, suffix = "") => {
    text += `\n${prefix}`;
    entities.push({ type: "code", offset: text.length, length: codeValue.length });
    text += codeValue;
    if (suffix) text += suffix;
  };

  text += `\n👤 角色：${params.characterName}`;
  appendCodeLine("📍 当前分支：", params.branchChatFile);
  const turnNote = params.sliced
    ? `（已回溯至 ${params.sourceTurnId ?? "该分叉轮"}，原线后续剧情完好保留）`
    : `（${params.sourceTurnId ? `${params.sourceTurnId}，` : ""}原存档完好保留）`;
  appendCodeLine("🔖 原分叉点：", params.sourceChatFile, turnNote);

  const hasOptions = Boolean(params.catOptions && params.catOptions.length > 0);
  if (hasOptions) {
    text += "\n\n💡 直接点下方选项即可在本分支试看走向；试完想看其他选项，点「🌿 回分叉点另开新线」即可（本分支会完整保留在 /hist）：";
  } else {
    text += "\n\n💡 现在可直接发送消息体验本分支；想试其他走向点「🌿 回分叉点另开新线」即可：";
  }

  const keyboard = new InlineKeyboard();
  if (hasOptions && params.catOptions) {
    const branchTarget: CatOptionCallbackTarget = params.branchLatestMessageId
      ? { kind: "msg", messageHash: params.branchLatestMessageId.slice(0, 10) }
      : { kind: "tail" };
    const optionKeyboard = renderCatOptionsKeyboard(params.catOptions, branchTarget, {
      includeCopyDraftButton: true,
      includeForkButton: false,
    });
    if (optionKeyboard) {
      for (const row of optionKeyboard.inline_keyboard) {
        for (const btn of row) {
          if ("callback_data" in btn && btn.callback_data) {
            keyboard.text(btn.text, btn.callback_data);
          }
        }
        keyboard.row();
      }
    }
  }

  keyboard
    .text("🌿 回分叉点另开新线", encodeForkControlCallback("new", params.forkRecordId))
    .row()
    .text("📂 切到此分支", encodeForkControlCallback("br", params.forkRecordId))
    .text("📂 切回原存档", encodeForkControlCallback("src", params.forkRecordId));

  return { text, entities, keyboard };
}

export function renderCatOptionsCopyMessage(options: string[]): {
  text: string;
  entities: Array<{ type: "bold" | "code"; offset: number; length: number }>;
} {
  const header = "✏️ 点按下方任意选项即可一键复制，粘贴到输入框微调后发送：";
  let text = header;
  const entities: Array<{ type: "bold" | "code"; offset: number; length: number }> = [
    { type: "bold", offset: 0, length: header.length },
  ];

  options.forEach((rawOption, index) => {
    const optionText = rawOption.trim();
    if (!optionText) return;
    text += "\n\n";
    const badge = formatOptionBadge(index);
    entities.push({ type: "bold", offset: text.length, length: badge.length });
    text += `${badge} `;
    entities.push({ type: "code", offset: text.length, length: optionText.length });
    text += optionText;
  });

  return { text, entities };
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
