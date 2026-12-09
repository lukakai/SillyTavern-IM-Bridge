import { InlineKeyboard } from "grammy";
import type { MessageEntity } from "grammy/types";
import type {
  ActiveSession,
  CharacterSummary,
  ChatSearchResult,
  LastTurnDetails,
  LastTurnTail,
  LastTurnView,
  LatestDialogueRecord,
  ModelSummary,
  MvuRangeHint,
  MvuStatusSnapshot,
  PromptMode,
  RecentSessionPreview,
} from "../../core/models/index";
import { compactText, normalizeChatFileName, timestampToMillis } from "../../infra/st/st-chat-mapper";
import {
  createXuanxiangState,
  extractXuanxiang,
  renderXuanxiangPanel,
  type XuanxiangInteractionState,
  type XuanxiangOption,
  type XuanxiangPanel,
} from "./xuanxiang";
import {
  extractCatOptions,
  formatOptionBadge,
  renderCatOptionsKeyboard,
  type CatOptionCallbackTarget,
} from "./cat-options";
import { combineInlineKeyboards } from "./swipe";

function formatDateTime(value: string | number | null): string {
  const timestamp = timestampToMillis(value);
  if (!timestamp) {
    return "Unknown";
  }

  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Shanghai",
  }).format(new Date(timestamp));
}

export function renderCharactersPage(
  characters: CharacterSummary[],
  page: number,
  pageSize: number,
  searchToken = "",
  searchLabel = "",
): { text: string; keyboard: InlineKeyboard } {
  const totalPages = Math.max(1, Math.ceil(characters.length / pageSize));
  const safePage = Math.min(Math.max(page, 0), totalPages - 1);
  const offset = safePage * pageSize;
  const pageItems = characters.slice(offset, offset + pageSize);
  const lines = [searchLabel ? `搜索结果：${searchLabel}` : "请选择角色：", ""];

  if (pageItems.length === 0) {
    lines.push("没有匹配的角色，请换个关键词。", "");
  }

  pageItems.forEach((item, index) => {
    const number = offset + index + 1;
    lines.push(`${number}. ${item.name}`);
    lines.push(`   avatar: ${item.avatar}`);
    lines.push(`   最近聊天: ${formatDateTime(item.dateLastChat)}`);
    lines.push("");
  });

  lines.push(`第 ${safePage + 1} / ${totalPages} 页`);

  const keyboard = new InlineKeyboard();
  for (let index = 0; index < pageItems.length; index += 1) {
    keyboard.text(
      String(offset + index + 1),
      searchToken ? `char:${searchToken}:${safePage}:${index}` : `char:${safePage}:${index}`,
    );
    if ((index + 1) % 4 === 0 || index === pageItems.length - 1) {
      keyboard.row();
    }
  }

  if (safePage > 0) {
    keyboard.text(
      "上一页",
      searchToken ? `characters:${searchToken}:${safePage - 1}` : `characters:${safePage - 1}`,
    );
  }
  if (safePage < totalPages - 1) {
    keyboard.text(
      "下一页",
      searchToken ? `characters:${searchToken}:${safePage + 1}` : `characters:${safePage + 1}`,
    );
  }

  return {
    text: lines.join("\n").trim(),
    keyboard,
  };
}

export function renderCharacterModeSelection(characterName: string): { text: string; keyboard: InlineKeyboard } {
  const keyboard = new InlineKeyboard()
    .text("📚 查看历史会话", "char-mode:history")
    .text("✨ 直接开始新会话", "char-mode:new");
  return {
    text: `已选择角色：${characterName}\n\n请选择接下来的方式：`,
    keyboard,
  };
}

function cleanGreetingText(input: string): string {
  const rendered = renderTelegramResponse(input);
  return rendered.text || input.trim();
}

export function renderGreetingSelection(
  characterName: string,
  greetings: string[],
  index: number,
): { text: string; keyboard: InlineKeyboard } {
  const safeTotal = Math.max(1, greetings.length);
  const safeIndex = Math.min(Math.max(Math.floor(index), 0), safeTotal - 1);
  const keyboard = new InlineKeyboard();
  if (safeTotal > 1) {
    if (safeIndex > 0) keyboard.text("◀️", `greet:p:${safeIndex}`);
    keyboard.text(`${safeIndex + 1} / ${safeTotal}`, `greet:i:${safeIndex}`);
    if (safeIndex < safeTotal - 1) keyboard.text("▶️", `greet:n:${safeIndex}`);
    keyboard.row();
  }
  keyboard.text("✅ 使用这个开头", `greet:u:${safeIndex}`);
  const preview = cleanGreetingText(greetings[safeIndex] ?? "");
  return {
    text: `角色：${characterName}\n请选择开场白（${safeIndex + 1} / ${safeTotal}）：\n\n${preview}`.trim(),
    keyboard,
  };
}

export function renderHistoryPage(characterName: string, chats: ChatSearchResult[], page: number, pageSize: number): { text: string; keyboard: InlineKeyboard } {
  const totalPages = Math.max(1, Math.ceil(chats.length / pageSize));
  const safePage = Math.min(Math.max(page, 0), totalPages - 1);
  const offset = safePage * pageSize;
  const pageItems = chats.slice(offset, offset + pageSize);
  const lines = [`角色：${characterName}`, "请选择历史会话（按最新修改时间排序）：", ""];

  pageItems.forEach((item, index) => {
    const number = offset + index + 1;
    lines.push(`${number}. ${item.fileName}`);
    lines.push(`   ${item.fileSize} | ${formatDateTime(item.lastMessageAt)}`);
    lines.push("");
  });

  lines.push(`第 ${safePage + 1} / ${totalPages} 页`);

  const keyboard = new InlineKeyboard();
  for (let index = 0; index < pageItems.length; index += 1) {
    keyboard.text(String(offset + index + 1), `open:${safePage}:${index}`);
    if ((index + 1) % 4 === 0 || index === pageItems.length - 1) {
      keyboard.row();
    }
  }

  if (safePage > 0) {
    keyboard.text("上一页", `history:${safePage - 1}`);
  }
  if (safePage < totalPages - 1) {
    keyboard.text("下一页", `history:${safePage + 1}`);
  }

  return {
    text: lines.join("\n").trim(),
    keyboard,
  };
}

export function stripReplyMarkupForPreview(input: string): string {
  return input
    .replace(/```(?:html|htm)?\s*\n[\s\S]*?(?:```|$)/gi, (match) =>
      looksLikeHtmlWidget(match) ? " [互动卡片] " : match,
    )
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(?:think_nya|report_nya)~?\b[^>]*>[\s\S]*?<\/(?:think_nya|report_nya)~?>/gi, " ")
    .replace(/<(?:think|thinking)\b[^>]*>[\s\S]*?<\/(?:think|thinking)>/gi, " ")
    .replace(/<UpdateVariable(?:variable)?\b[^>]*>[\s\S]*?(?:<\/UpdateVariable(?:variable)?>|$)/gi, " ")
    .replace(/<status_current_variables\b[^>]*>[\s\S]*?<\/status_current_variables>/gi, " ")
    .replace(/<StatusPlaceHolderImpl\s*\/?>/gi, " ")
    .replace(/<(?:send_message|add_friend)\b[^>]*>[\s\S]*?<\/(?:send_message|add_friend)>/gi, " ")
    .replace(/<(?:options|xuanxiang|branches|comment|summary|background|small)\b[^>]*>[\s\S]*?<\/(?:options|xuanxiang|branches|comment|summary|background|small)>/gi, " ")
    .replace(/<\/?(?:game|content|details|thought|os)\b[^>]*>/gi, " ")
    .trim();
}

function truncatePreview(input: string, maxLength = 100): string {
  const stripped = stripReplyMarkupForPreview(input);
  const compact = compactText(stripped || input);
  const chars = Array.from(compact);
  return chars.length > maxLength ? `${chars.slice(0, maxLength - 1).join("")}…` : compact;
}

export function renderRecentSessionsPage(recentSessions: RecentSessionPreview[]): { text: string; keyboard: InlineKeyboard } {
  const lines = ["最近会话：", ""];

  recentSessions.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.characterName}`);
    lines.push(`   ${normalizeChatFileName(item.chatFile)}`);
    const details = [
      item.messageCount === null ? "" : `${item.messageCount} 条消息`,
      formatDateTime(item.lastMessageAt ?? item.lastUsedAt),
    ].filter(Boolean);
    lines.push(`   ${details.join(" | ")}`);
    if (item.previewMessage) {
      lines.push(`   最后：${truncatePreview(item.previewMessage)}`);
    }
    lines.push("");
  });

  const keyboard = new InlineKeyboard();
  recentSessions.forEach((_, index) => {
    keyboard.text(String(index + 1), `recent:${index}`);
    if ((index + 1) % 4 === 0 || index === recentSessions.length - 1) {
      keyboard.row();
    }
  });
  keyboard.text("🔄 同步酒馆当前会话", "sync:now");

  return {
    text: lines.join("\n").trim(),
    keyboard,
  };
}

export function renderLatestDialogue(characterName: string, chatFile: string, record: LatestDialogueRecord | null): string {
  const lines = ["已切换到：", normalizeChatFileName(chatFile), ""];

  if (!record) {
    lines.push("上一条记录：");
    lines.push("未找到可用的对话记录。");
    return lines.join("\n");
  }

  lines.push("上一条记录：");
  lines.push(`${record.speaker}：`);
  lines.push(record.text);
  lines.push("");
  lines.push(`当前角色：${characterName}`);
  return lines.join("\n");
}

export interface CurrentRuntimeDisplayInfo {
  promptMode?: PromptMode | null;
  relayOnline?: boolean | null;
  connectionProfile?: string | null;
  presetName?: string | null;
  model?: string | null;
}

function formatPromptModeLabel(mode: PromptMode, relayOnline?: boolean | null): string {
  if (mode === "web") {
    const relayTag = relayOnline === true ? " · 🟢 中继在线" : relayOnline === false ? " · ⚪ 中继离线" : "";
    return `网页完整模式 (web)${relayTag}`;
  }
  if (mode === "enhanced") return "安全增强模式 (enhanced)";
  return "简化提示词模式 (compact)";
}

export function renderCurrentState(
  state: ActiveSession | null,
  latestRecord: LatestDialogueRecord | null,
  runtime?: CurrentRuntimeDisplayInfo,
): string {
  if (!state || !state.activeCharacterAvatar || !state.activeCharacterName || !state.activeChatFile) {
    return "当前还没有绑定角色和会话。请使用 /sync 一键同步酒馆当前对话，或使用 /chars 选择角色。";
  }

  const base = renderLatestDialogue(state.activeCharacterName, state.activeChatFile, latestRecord);
  if (!runtime) {
    return `${base}\n当前模型：${state.activeModelOverride ?? "ST 默认"}`;
  }

  const extraLines: string[] = [];
  if (runtime.promptMode) {
    extraLines.push(`提示词模式：${formatPromptModeLabel(runtime.promptMode, runtime.relayOnline)}`);
  }
  if (runtime.connectionProfile) {
    extraLines.push(`连接配置：${runtime.connectionProfile}`);
  }
  if (runtime.presetName) {
    extraLines.push(`当前预设：${runtime.presetName}`);
  }
  const effectiveModel = state.activeModelOverride
    ? `${state.activeModelOverride}（会话覆盖）`
    : (runtime.model ?? "ST 默认");
  extraLines.push(`当前模型：${effectiveModel}`);
  return `${base}\n${extraLines.join("\n")}`;
}

function clampNonSplittingSurrogate(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const prev = text.charCodeAt(index - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) {
    return index - 1;
  }
  return index;
}

export function splitTelegramText(text: string, maxLength = 3500): string[] {
  if (text.length <= maxLength) {
    return [text];
  }

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLength) {
    let splitIndex = remaining.lastIndexOf("\n\n", maxLength);
    if (splitIndex < maxLength / 2) {
      splitIndex = remaining.lastIndexOf("\n", maxLength);
    }
    if (splitIndex < maxLength / 2) {
      splitIndex = clampNonSplittingSurrogate(remaining, maxLength);
    }

    const chunk = remaining.slice(0, splitIndex).trimEnd();
    if (chunk) {
      chunks.push(chunk);
    }

    remaining = remaining.slice(splitIndex).trimStart();
  }

  if (remaining) {
    chunks.push(remaining);
  }

  return chunks;
}

export interface TelegramBranchChoice {
  label: string;
  text: string;
}

export interface TelegramResponseRender {
  text: string;
  entities: MessageEntity[];
  keyboard: InlineKeyboard | null;
  xuanxiang: (XuanxiangPanel & { options: XuanxiangOption[] }) | null;
  catOptions?: string[] | null;
  panelStartOffset?: number | null;
}

export interface TelegramResponseRenderOptions {
  xuanxiangCallbackId?: string | null;
  xuanxiangState?: XuanxiangInteractionState;
  optionCallbackTarget?: CatOptionCallbackTarget | null;
}

export interface TelegramMessagePart {
  text: string;
  entities?: MessageEntity[];
}

type InlineStashBlock =
  | { type: "think"; body: string }
  | { type: "think_nya"; body: string }
  | { type: "report_nya"; body: string }
  | { type: "background"; body: string }
  | { type: "details"; title: string; body: string }
  | { type: "inner_thought"; body: string }
  | { type: "html_widget"; title: string; body: string };

function looksLikeHtmlWidget(source: string): boolean {
  return /<!doctype\s+html|<html\b|<style\b[\s\S]*?<\/style>|<body\b|<div\b[^>]*class=/i.test(source);
}

/**
 * Extracts readable text (messages, status rows, clues) from a fenced HTML/CSS/JS frontend widget
 * (e.g. Ny-Gemini `⚜️自由创建前端`) so Telegram shows a clean collapsible card instead of raw code,
 * while the full interactive HTML remains intact in SillyTavern's chat file.
 */
function extractHtmlWidgetCard(htmlSource: string): { title: string; body: string } | null {
  if (!looksLikeHtmlWidget(htmlSource)) return null;

  const stripped = htmlSource
    .replace(/<!doctype\b[^>]*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(?:head|style|script|svg|noscript|textarea)\b[^>]*>[\s\S]*?<\/(?:head|style|script|svg|noscript|textarea)>/gi, "")
    .replace(/<input\b[^>]*\/?>/gi, "")
    .replace(/<button\b[^>]*>\s*(?:发送|提交|确认|关闭|取消|Send|Submit|OK|×|✕|✖)\s*<\/button>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    // Keep inline label/value pairs (e.g. `<span>角色</span><span>状态</span>`) on the same line
    .replace(/<\/span>\s*<span\b[^>]*>/gi, " · ")
    .replace(/<\/(?:div|p|li|tr|h[1-6]|section|article|header|footer|aside|nav|blockquote|dt|dd|button)>/gi, "\n")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "");

  const decoded = unescapeCatThoughtEntities(stripped.replace(/&nbsp;/gi, " "))
    .replace(/\r\n?/g, "\n");

  const lines: string[] = [];
  for (const rawLine of decoded.split("\n")) {
    const compact = rawLine.replace(/[ \t]+/g, " ").trim();
    if (!compact) continue;
    if (lines[lines.length - 1] === compact) continue;
    lines.push(compact);
  }

  if (lines.length === 0) return null;

  let title = "📱 互动界面内容";
  let bodyLines = lines;
  const firstLine = lines[0]!;
  if (Array.from(firstLine).length <= 42 && lines.length > 1) {
    title = firstLine;
    bodyLines = lines.slice(1);
  }
  const hasLeadingEmoji = /^[\p{Extended_Pictographic}]/u.test(title);
  const formattedTitle = hasLeadingEmoji ? title : `📱 ${title}`;

  return {
    title: formattedTitle,
    body: bodyLines.join("\n").trim(),
  };
}

function unescapeCatThoughtEntities(input: string): string {
  return input
    .replace(/&#8203;|\u200b/gi, "")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

function cleanPanelBlockText(input: string): string {
  return unescapeCatThoughtEntities(
    input
      .replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li)>/gi, "\n")
      .replace(/<\/?[a-zA-Z][^>\n]*>/g, ""),
  )
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function sortTelegramEntities(entities: MessageEntity[]): MessageEntity[] {
  return [...entities].sort((left, right) => (left.offset - right.offset) || (right.length - left.length));
}

class RichTextBuilder {
  private buffer = "";
  private readonly entityList: MessageEntity[] = [];

  public get length(): number {
    return this.buffer.length;
  }

  public get isEmpty(): boolean {
    return this.buffer.length === 0;
  }

  public append(text: string): void {
    if (!text) return;
    this.buffer += text;
  }

  public appendWithEntity(text: string, type: "bold" | "italic" | "code" | "blockquote" | "expandable_blockquote"): void {
    if (!text) return;
    const offset = this.buffer.length;
    this.buffer += text;
    this.entityList.push({ type, offset, length: text.length });
  }

  public appendBlockquote(
    expandable: boolean,
    renderInner: (inner: RichTextBuilder) => void,
  ): void {
    const inner = new RichTextBuilder();
    renderInner(inner);
    const built = inner.build(false);
    if (!built.text) return;
    const baseOffset = this.buffer.length;
    this.buffer += built.text;
    this.entityList.push({
      type: expandable ? "expandable_blockquote" : "blockquote",
      offset: baseOffset,
      length: built.text.length,
    });
    for (const entity of built.entities) {
      this.entityList.push({
        ...entity,
        offset: baseOffset + entity.offset,
      });
    }
  }

  public appendRendered(rendered: { text: string; entities: MessageEntity[] }): void {
    if (!rendered.text) return;
    const baseOffset = this.buffer.length;
    this.buffer += rendered.text;
    for (const entity of rendered.entities) {
      this.entityList.push({
        ...entity,
        offset: baseOffset + entity.offset,
      });
    }
  }

  public ensureParagraphBreak(): void {
    if (!this.buffer) return;
    if (this.buffer.endsWith("\n\n")) return;
    if (this.buffer.endsWith("\n")) {
      this.buffer += "\n";
    } else {
      this.buffer += "\n\n";
    }
  }

  public build(trimWhitespace = true): { text: string; entities: MessageEntity[] } {
    if (!trimWhitespace) {
      return {
        text: this.buffer,
        entities: sortTelegramEntities(this.entityList),
      };
    }

    let leadingTrim = 0;
    while (leadingTrim < this.buffer.length && /\s/.test(this.buffer[leadingTrim]!)) {
      leadingTrim += 1;
    }
    let trailingEnd = this.buffer.length;
    while (trailingEnd > leadingTrim && /\s/.test(this.buffer[trailingEnd - 1]!)) {
      trailingEnd -= 1;
    }

    const text = this.buffer.slice(leadingTrim, trailingEnd);
    const entities = sortTelegramEntities(
      this.entityList.flatMap((entity): MessageEntity[] => {
        const start = Math.max(entity.offset, leadingTrim);
        const end = Math.min(entity.offset + entity.length, trailingEnd);
        if (start >= end) return [];
        return [{
          ...entity,
          offset: start - leadingTrim,
          length: end - start,
        }];
      }),
    );
    return { text, entities };
  }
}

function isSceneBannerLine(trimmedLine: string): string | null {
  const match = trimmedLine.match(/^『([^』\n]{6,140})』$/);
  if (!match) return null;
  const inner = match[1].trim();
  if (!inner || /[？！?!…~～]$/.test(inner)) return null;
  const hasTimeOrDate = /\d{1,2}[:：,，]\d{2}|\d{1,4}年|\d{1,2}月\d{1,2}日|星期[一二三四五六日天]|周[一二三四五六日天]/.test(inner);
  const separatorSegments = inner.split(/[-–—｜|·]/).filter((part) => part.trim().length > 0);
  if (hasTimeOrDate || separatorSegments.length >= 3) {
    return inner;
  }
  return null;
}

function appendPlainProseWithSceneStyling(builder: RichTextBuilder, segment: string): void {
  if (!segment) return;
  const lines = segment.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index]!;
    const trimmed = rawLine.trim();
    const sceneBanner = isSceneBannerLine(trimmed);
    if (sceneBanner) {
      builder.ensureParagraphBreak();
      builder.appendBlockquote(false, (inner) => {
        inner.appendWithEntity(`📍 ${sceneBanner}`, "bold");
      });
    } else if (/^---+$/.test(trimmed)) {
      builder.ensureParagraphBreak();
      builder.appendWithEntity("─── ✦ ───", "italic");
    } else {
      builder.append(rawLine);
    }

    if (index < lines.length - 1) {
      builder.append("\n");
    }
  }
}

function appendSummaryBodyWithHighlights(inner: RichTextBuilder, rawSummary: string): void {
  const normalized = rawSummary
    .split("\n")
    .map((line) => line.replace(/^\s*-\s+/, "• "))
    .join("\n");
  const tagPattern = /【[^】\n]{2,18}】/g;
  let cursor = 0;
  for (const match of normalized.matchAll(tagPattern)) {
    const idx = match.index ?? 0;
    inner.append(normalized.slice(cursor, idx));
    inner.appendWithEntity(match[0], "bold");
    cursor = idx + match[0].length;
  }
  inner.append(normalized.slice(cursor));
}

function parseBranchChoices(branchBody: string): TelegramBranchChoice[] {
  const plainBody = branchBody
    .replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/gi, "")
    .replace(/<\/?details\b[^>]*>/gi, "")
    .trim();
  const choices: TelegramBranchChoice[] = [];

  for (const rawLine of plainBody.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const match = line.match(/^([A-Z]|\d{1,2})[.)、:：]\s*(.+)$/i);
    if (match) {
      choices.push({
        label: match[1].toUpperCase(),
        text: match[2].trim(),
      });
      continue;
    }

    const current = choices.at(-1);
    if (current) {
      current.text = `${current.text}\n${line}`;
    }
  }

  return choices.slice(0, 20);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pointerPath(parts: string[]): string {
  return `/${parts.map((part) => part.replaceAll("~", "~0").replaceAll("/", "~1")).join("/")}`;
}

function compactMvuValue(value: unknown, maxLength = 180): string {
  let text: string;
  if (typeof value === "boolean") {
    text = value ? "✅ 是" : "❌ 否";
  } else if (value === null) {
    text = "空";
  } else if (Array.isArray(value)) {
    text = value.every((item) => ["string", "number", "boolean"].includes(typeof item))
      ? value.join("、")
      : JSON.stringify(value);
  } else {
    text = String(value);
  }
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > maxLength ? `${compact.slice(0, maxLength - 1)}…` : compact;
}

function resolveRangeHint(
  path: string,
  label: string,
  value: number,
  hints: Record<string, MvuRangeHint>,
): MvuRangeHint | null {
  const explicit = hints[path];
  if (explicit) return explicit;
  if (/值$|进度$|百分比$|好感度$|怀疑度$/.test(label) && value >= 0 && value <= 100) {
    return { min: 0, max: 100 };
  }
  return null;
}

function renderMvuNumber(label: string, value: number, path: string, hints: Record<string, MvuRangeHint>): string {
  const range = resolveRangeHint(path, label, value, hints);
  if (!range) return `${label}：${value}`;
  const ratio = Math.min(1, Math.max(0, (value - range.min) / (range.max - range.min)));
  const filled = Math.round(ratio * 10);
  const bar = `${"█".repeat(filled)}${"░".repeat(10 - filled)}`;
  return `${label}：${bar} ${value}/${range.max}`;
}

export function renderMvuStatus(status: MvuStatusSnapshot, maxLength = 2600): string {
  const lines: string[] = [];
  let usedLength = 0;
  let truncated = false;
  const append = (line: string): boolean => {
    const cost = line.length + (lines.length > 0 ? 1 : 0);
    if (usedLength + cost > maxLength) {
      truncated = true;
      return false;
    }
    lines.push(line);
    usedLength += cost;
    return true;
  };

  const renderFields = (value: Record<string, unknown>, pathParts: string[], depth: number): void => {
    for (const [key, child] of Object.entries(value)) {
      if (key.startsWith("_")) continue;
      const nextPath = [...pathParts, key];
      if (isRecord(child)) {
        if (!append(`${"  ".repeat(depth)}▸ ${key}`)) return;
        renderFields(child, nextPath, depth + 1);
      } else if (typeof child === "number") {
        if (!append(`${"  ".repeat(depth)}${renderMvuNumber(key, child, pointerPath(nextPath), status.rangeHints)}`)) return;
      } else if (!append(`${"  ".repeat(depth)}${key}：${compactMvuValue(child)}`)) {
        return;
      }
    }
  };

  const rootEntries = Object.entries(status.statData).filter(([key]) => !key.startsWith("_"));
  const rootScalars = rootEntries.filter(([, value]) => !isRecord(value));
  const rootObjects = rootEntries.filter(([, value]) => isRecord(value));
  if (rootScalars.length > 0) {
    append("🌐 当前状态");
    renderFields(Object.fromEntries(rootScalars), [], 0);
  }
  for (const [key, value] of rootObjects) {
    if (!append(`${lines.length > 0 ? "\n" : ""}${/世界|时间|地点/.test(key) ? "🌍" : /选项|事件/.test(key) ? "🎯" : "👤"} ${key}`)) break;
    renderFields(value as Record<string, unknown>, [key], 0);
  }
  if (truncated) append("…状态内容过长，已省略其余字段");
  return lines.join("\n").trim();
}

function resolveOptionCallbackTarget(options: TelegramResponseRenderOptions): CatOptionCallbackTarget {
  if (options.optionCallbackTarget) {
    return options.optionCallbackTarget;
  }
  const xqId = options.xuanxiangCallbackId?.trim() ?? "";
  if (/^\d+$/.test(xqId) && Number(xqId) > 0) {
    return { kind: "turn", recordId: xqId };
  }
  return { kind: "tail" };
}

/**
 * Cleans live streaming delta text so raw XML wrappers (`<game>`, `<think_nya>`, `<options>`, `<summary>`)
 * do not clutter the in-progress Telegram message before `onDone` renders the final interactive cards.
 */
export function formatStreamingPreview(rawText: string): string {
  let text = rawText
    .replace(/\\(?=<!--|<\/?(?:content|game|branches|options|option|details|summary|comment|background|think|thinking|think_nya|report_nya|thought|os|xuanxiang)\b)/gi, "")
    .replace(/<!--\s*begin_of_(?:Subtext_)?think\s*-->[\s\S]*?<!--\s*end_of_(?:Subtext_)?think\s*-->/gi, "💭 已完成前置思考\n\n")
    .replace(/<(?:think_nya|report_nya)~?\b[^>]*>[\s\S]*?<\/(?:think_nya|report_nya)~?>/gi, "🐾 已完成小猫思考\n\n")
    .replace(/<(?:think|thinking)\b[^>]*>[\s\S]*?<\/(?:think|thinking)>/gi, "💭 已完成前置思考\n\n");

  const unclosedThought = text.match(/<(think_nya|report_nya|think|thinking)~?\b[^>]*>([\s\S]*)$/i);
  if (unclosedThought && typeof unclosedThought.index === "number") {
    const prefix = text.slice(0, unclosedThought.index).trim();
    const isCat = /nya/i.test(unclosedThought[1] ?? "");
    const thoughtTail = unescapeCatThoughtEntities(unclosedThought[2] ?? "").trim();
    const tailPreview = Array.from(thoughtTail).slice(-500).join("");
    const header = isCat ? "🐾 小猫正在思考构思中…" : "💭 正在思考构思中…";
    return [prefix, header, tailPreview].filter(Boolean).join("\n\n").trim();
  }

  text = text
    .replace(/<UpdateVariable(?:variable)?\b[^>]*>[\s\S]*?(?:<\/UpdateVariable(?:variable)?>|$)/gi, "")
    .replace(/<status_current_variables\b[^>]*>[\s\S]*?(?:<\/status_current_variables>|$)/gi, "")
    .replace(/<StatusPlaceHolderImpl\s*\/?>/gi, "")
    .replace(/<(?:send_message|add_friend)\b[^>]*>[\s\S]*?(?:<\/(?:send_message|add_friend)>|$)/gi, "")
    .replace(/```(?:html|htm)?\s*\n([\s\S]*?)```/gi, (fullMatch, body: string) =>
      looksLikeHtmlWidget(body) ? "\n\n📱 已生成互动界面卡片（完成后自动整理）\n\n" : fullMatch,
    )
    .replace(/```(?:html|htm)?\s*\n([\s\S]*)$/i, (fullMatch, body: string) =>
      looksLikeHtmlWidget(body) || /^```(?:html|htm)\b/i.test(fullMatch)
        ? "\n\n📱 正在生成互动界面卡片…"
        : fullMatch,
    );

  let hasTrailingPanel = false;
  const panelStart = text.search(/<(?:options|xuanxiang|branches|comment|small)\b|(?<!<details\b[^>]*>\s*)<summary\b/i);
  if (panelStart >= 0) {
    text = text.slice(0, panelStart);
    hasTrailingPanel = true;
  }

  text = text
    .replace(/<\/?(?:game|content|details|summary|thought|os|background)\b[^>]*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^\s*#{1,6}\s*(?:正文|content)\s*$/gim, "")
    .replace(/<\/?[a-zA-Z_][^>\n]{0,40}$/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      const banner = isSceneBannerLine(line.trim());
      return banner ? `📍 ${banner}` : line;
    })
    .join("\n")
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n")
    .trim();

  if (hasTrailingPanel) {
    text = text
      ? `${text}\n\n✨ 正在整理神谕手札与行动选项…`
      : "✨ 正在整理神谕手札与行动选项…";
  }

  return text || "✍️ 正在生成正文…";
}

/** Converts SillyTavern & Meowssiah ("小猫之神") markup into native Telegram rich cards and interactive buttons. */
export function renderTelegramResponse(
  rawText: string,
  mvuStatus: MvuStatusSnapshot | null = null,
  options: TelegramResponseRenderOptions = {},
): TelegramResponseRender {
  const inlineBlocks: InlineStashBlock[] = [];
  const stashBlock = (block: InlineStashBlock): string => {
    const idx = inlineBlocks.push(block) - 1;
    return `\n\n\u0000ST_BLOCK_${idx}\u0000\n\n`;
  };

  let text = rawText
    .replace(/\\(?=<!--|<\/?(?:content|game|branches|options|option|details|summary|comment|background|think|thinking|think_nya|report_nya|thought|os|xuanxiang)\b)/gi, "")
    .replace(/^\\(?=#{1,6}\s*(?:正文|content)\s*$)/gim, "");

  // Stash thinking blocks BEFORE stripping <UpdateVariable> / <options> / MVU tags so literal tag names
  // discussed inside model reasoning (e.g. "需要输出 <options> 和 <UpdateVariable>") never swallow <game> prose.
  text = text.replace(
    /<!--\s*begin_of_(?:Subtext_)?think\s*-->([\s\S]*?)<!--\s*end_of_(?:Subtext_)?think\s*-->/gi,
    (_match, content: string) => {
      const cleaned = content.trim();
      return cleaned ? stashBlock({ type: "think", body: cleaned }) : "";
    },
  );
  text = text.replace(
    /<(think|thinking)\b[^>]*>([\s\S]*?)<\/\1>/gi,
    (_match, _tag: string, content: string) => {
      const cleaned = content.trim();
      return cleaned ? stashBlock({ type: "think", body: cleaned }) : "";
    },
  );
  text = text.replace(
    /<(think_nya|report_nya)~?\b[^>]*>([\s\S]*?)<\/(?:think_nya|report_nya)~?>/gi,
    (_match, tag: string, content: string) => {
      const cleaned = unescapeCatThoughtEntities(content).trim();
      if (!cleaned) return "";
      const blockType = tag.toLowerCase().startsWith("report") ? "report_nya" : "think_nya";
      return stashBlock({ type: blockType, body: cleaned });
    },
  );
  text = text
    .replace(/<\/?(?:think|thinking|think_nya|report_nya)~?\b[^>]*>/gi, "")
    .replace(/<UpdateVariable(?:variable)?\b[^>]*>[\s\S]*?<\/UpdateVariable(?:variable)?>/gi, "")
    .replace(/<UpdateVariable(?:variable)?\b[^>]*>[\s\S]*$/gi, "")
    .replace(/<status_current_variables\b[^>]*>[\s\S]*?<\/status_current_variables>/gi, "")
    .replace(/<StatusPlaceHolderImpl\s*\/?>/gi, "")
    .replace(/<(?:send_message|add_friend)\b[^>]*>[\s\S]*?<\/(?:send_message|add_friend)>/gi, "");

  const xuanxiangExtraction = extractXuanxiang(text);
  text = xuanxiangExtraction.text;

  const branchPattern = /<branches\b[^>]*>([\s\S]*?)<\/branches>/i;
  const branchMatch = branchPattern.exec(text);
  let branchKeyboard: InlineKeyboard | null = null;

  if (branchMatch) {
    const choices = parseBranchChoices(branchMatch[1]);
    if (choices.length === 0) {
      text = `${text.slice(0, branchMatch.index)}${text.slice(branchMatch.index + branchMatch[0].length)}`.trim();
    } else {
      const renderedChoices = [
        "请选择：",
        "",
        ...choices.map((choice) => `${choice.label}. ${choice.text}`),
      ].join("\n");
      text = `${text.slice(0, branchMatch.index)}${renderedChoices}${text.slice(branchMatch.index + branchMatch[0].length)}`.trim();
      branchKeyboard = new InlineKeyboard();
      choices.forEach((choice, index) => {
        branchKeyboard!.text(choice.label, `branch:${choice.label}`);
        if ((index + 1) % 5 === 0 || index === choices.length - 1) {
          branchKeyboard!.row();
        }
      });
    }
  }

  // Inline interactive HTML frontend widgets (e.g. Ny-Gemini `⚜️自由创建前端`) -> clean collapsible text card
  text = text.replace(
    /```(?:html|htm)?\s*\n([\s\S]*?)```/gi,
    (fullMatch, htmlBody: string) => {
      const card = extractHtmlWidgetCard(htmlBody);
      if (!card) return fullMatch;
      return stashBlock({ type: "html_widget", title: card.title, body: card.body });
    },
  );

  // Inline background / details / thought blocks
  text = text.replace(
    /<background\b[^>]*>([\s\S]*?)<\/background>/gi,
    (_match, content: string) => {
      const cleaned = cleanPanelBlockText(content);
      return cleaned ? stashBlock({ type: "background", body: cleaned }) : "";
    },
  );
  text = text.replace(
    /<details\b[^>]*>\s*(?:<summary\b[^>]*>([\s\S]*?)<\/summary>\s*)?([\s\S]*?)<\/details>/gi,
    (_match, rawTitle: string | undefined, content: string) => {
      const title = cleanPanelBlockText(rawTitle ?? "").replace(/\s+/g, " ").trim() || "内心活动";
      const cleaned = cleanPanelBlockText(content);
      return cleaned ? stashBlock({ type: "details", title, body: cleaned }) : "";
    },
  );
  text = text.replace(
    /<(thought|os)\b[^>]*>([\s\S]*?)<\/(?:thought|os)>/gi,
    (_match, _tag: string, content: string) => {
      const cleaned = cleanPanelBlockText(content);
      return cleaned ? stashBlock({ type: "inner_thought", body: cleaned }) : "";
    },
  );

  // Bottom panel blocks: <options> / <small> options, <comment>, standalone <summary>
  const catOptionsExtraction = extractCatOptions(text);
  text = catOptionsExtraction.text;
  const catOptions = catOptionsExtraction.options;
  const optionTips = catOptionsExtraction.tips ?? [];

  const comments: string[] = [];
  text = text.replace(/<comment\b[^>]*>([\s\S]*?)<\/comment>/gi, (_match, content: string) => {
    const cleaned = cleanPanelBlockText(content);
    if (cleaned) comments.push(cleaned);
    return "";
  });

  const summaries: string[] = [];
  text = text.replace(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi, (_match, content: string) => {
    const cleaned = cleanPanelBlockText(content);
    if (cleaned) summaries.push(cleaned);
    return "";
  });

  text = text
    .replace(/<\/?(?:game|content|branches|options|option|details|summary|comment|background|thought|os)\b[^>]*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^\s*#{1,6}\s*(?:正文|content)\s*$/gim, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n*\s*---+\s*\n+(?=\s*『[^』\n]{6,140}』\s*(?:\n|$))/g, "\n\n")
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n")
    .trim();

  const proseBuilder = new RichTextBuilder();
  const blockTokenPattern = /\u0000ST_BLOCK_(\d+)\u0000/g;
  let cursor = 0;

  for (const tokenMatch of text.matchAll(blockTokenPattern)) {
    const tokenIndex = tokenMatch.index ?? 0;
    appendPlainProseWithSceneStyling(proseBuilder, text.slice(cursor, tokenIndex));
    const block = inlineBlocks[Number(tokenMatch[1])];
    if (block) {
      if (block.type === "think") {
        // Keep exact header format pinned by existing thinking tests
        proseBuilder.append("💭 思考过程（点击展开）\n");
        proseBuilder.appendWithEntity(block.body, "expandable_blockquote");
      } else if (block.type === "think_nya") {
        proseBuilder.appendWithEntity("🐾 小猫思考（点击展开）", "bold");
        proseBuilder.append("\n");
        proseBuilder.appendWithEntity(block.body, "expandable_blockquote");
      } else if (block.type === "report_nya") {
        proseBuilder.appendWithEntity("📋 小猫报告（点击展开）", "bold");
        proseBuilder.append("\n");
        proseBuilder.appendWithEntity(block.body, "expandable_blockquote");
      } else if (block.type === "background") {
        proseBuilder.appendWithEntity("🎬 幕后剧情（点击展开）", "bold");
        proseBuilder.append("\n");
        proseBuilder.appendWithEntity(block.body, "expandable_blockquote");
      } else if (block.type === "details") {
        proseBuilder.appendWithEntity(`💭 ${block.title}（点击展开）`, "bold");
        proseBuilder.append("\n");
        proseBuilder.appendWithEntity(block.body, "expandable_blockquote");
      } else if (block.type === "inner_thought") {
        proseBuilder.appendWithEntity("💭 内心独白", "bold");
        proseBuilder.append("\n");
        proseBuilder.appendWithEntity(
          block.body,
          block.body.length > 140 ? "expandable_blockquote" : "blockquote",
        );
      } else if (block.type === "html_widget") {
        proseBuilder.appendWithEntity(`${block.title}（点击展开）`, "bold");
        proseBuilder.append("\n");
        proseBuilder.appendWithEntity(block.body, "expandable_blockquote");
      }
    }
    cursor = tokenIndex + tokenMatch[0].length;
  }
  appendPlainProseWithSceneStyling(proseBuilder, text.slice(cursor));

  const builtProse = proseBuilder.build(true);

  const mvuBody = mvuStatus ? renderMvuStatus(mvuStatus) : "";
  const hasFooterPanel = comments.length > 0
    || optionTips.length > 0
    || summaries.length > 0
    || Boolean(mvuBody)
    || Boolean(catOptions?.length);

  const finalBuilder = new RichTextBuilder();
  finalBuilder.appendRendered(builtProse);

  let panelStartOffset: number | null = null;
  if (hasFooterPanel) {
    if (!finalBuilder.isEmpty) {
      finalBuilder.ensureParagraphBreak();
      panelStartOffset = finalBuilder.length;
    }

    if (comments.length > 0) {
      finalBuilder.ensureParagraphBreak();
      finalBuilder.appendWithEntity("🐾 小猫悄悄话（点击展开）", "bold");
      finalBuilder.append("\n");
      finalBuilder.appendWithEntity(comments.join("\n\n"), "expandable_blockquote");
    }

    if (optionTips.length > 0) {
      finalBuilder.ensureParagraphBreak();
      finalBuilder.appendWithEntity("💡 旁白小贴士（点击展开）", "bold");
      finalBuilder.append("\n");
      finalBuilder.appendWithEntity(optionTips.join("\n\n"), "expandable_blockquote");
    }

    if (summaries.length > 0) {
      finalBuilder.ensureParagraphBreak();
      finalBuilder.appendWithEntity("📖 剧情场记卡（点击展开）", "bold");
      finalBuilder.append("\n");
      finalBuilder.appendBlockquote(true, (inner) => {
        appendSummaryBodyWithHighlights(inner, summaries.join("\n\n"));
      });
    }

    if (mvuBody) {
      finalBuilder.ensureParagraphBreak();
      finalBuilder.append("📊 MVU 状态（点击展开）\n");
      finalBuilder.appendWithEntity(mvuBody, "expandable_blockquote");
    }

    if (catOptions && catOptions.length > 0) {
      finalBuilder.ensureParagraphBreak();
      finalBuilder.appendWithEntity("🎯 请选择行动回应", "bold");
      finalBuilder.append("\n\n");
      catOptions.forEach((optionText, index) => {
        if (index > 0) {
          finalBuilder.append("\n\n");
        }
        finalBuilder.appendBlockquote(false, (inner) => {
          inner.appendWithEntity(formatOptionBadge(index), "bold");
          inner.append(` ${optionText}`);
        });
      });
    }
  }

  const finalBuilt = finalBuilder.build(true);
  const optionTarget = resolveOptionCallbackTarget(options);
  const catKeyboard = catOptions && catOptions.length > 0
    ? renderCatOptionsKeyboard(catOptions, optionTarget)
    : null;
  const combinedMarkup = combineInlineKeyboards(branchKeyboard, catKeyboard);
  let keyboard: InlineKeyboard | null = null;
  if (combinedMarkup) {
    keyboard = new InlineKeyboard(combinedMarkup.inline_keyboard as never);
  }

  const xuanxiang = xuanxiangExtraction.options
    ? {
      ...renderXuanxiangPanel(
        xuanxiangExtraction.options,
        options.xuanxiangState ?? createXuanxiangState(),
        options.xuanxiangCallbackId ?? null,
      ),
      options: xuanxiangExtraction.options,
    }
    : null;

  return {
    text: finalBuilt.text,
    entities: finalBuilt.entities,
    keyboard,
    xuanxiang,
    catOptions,
    panelStartOffset: panelStartOffset !== null && panelStartOffset < finalBuilt.text.length
      ? panelStartOffset
      : null,
  };
}

function buildPanelAwareTextParts(rendered: TelegramResponseRender, maxLength: number): string[] {
  if (rendered.text.length <= maxLength) {
    return rendered.text ? [rendered.text] : [];
  }

  const panelOffset = rendered.panelStartOffset;
  if (typeof panelOffset === "number" && panelOffset > 0 && panelOffset < rendered.text.length) {
    const prose = rendered.text.slice(0, panelOffset).trimEnd();
    const panel = rendered.text.slice(panelOffset).trimStart();
    if (prose && panel && panel.length <= maxLength) {
      const proseParts = splitTelegramText(prose, maxLength);
      const lastProse = proseParts.at(-1);
      if (lastProse && lastProse.length + 2 + panel.length <= maxLength) {
        return [...proseParts.slice(0, -1), `${lastProse}\n\n${panel}`];
      }
      return [...proseParts, panel];
    }
  }

  return splitTelegramText(rendered.text, maxLength);
}

export function splitTelegramResponse(rendered: TelegramResponseRender, maxLength = 3500): TelegramMessagePart[] {
  const textParts = buildPanelAwareTextParts(rendered, maxLength);
  let searchOffset = 0;

  return textParts.map((text) => {
    const sourceOffset = rendered.text.indexOf(text, searchOffset);
    const sourceEnd = sourceOffset + text.length;
    searchOffset = sourceEnd;

    const entities = sortTelegramEntities(
      rendered.entities.flatMap((entity): MessageEntity[] => {
        const entityStart = entity.offset;
        const entityEnd = entity.offset + entity.length;
        const clippedStart = Math.max(entityStart, sourceOffset);
        const clippedEnd = Math.min(entityEnd, sourceEnd);
        if (clippedStart >= clippedEnd) return [];
        return [{
          ...entity,
          offset: clippedStart - sourceOffset,
          length: clippedEnd - clippedStart,
        }];
      }),
    );

    return {
      text,
      ...(entities.length > 0 ? { entities } : {}),
    };
  });
}

export function renderHelp(): string {
  return [
    "可用命令：",
    "/start - 开始使用",
    "/sync - 一键同步酒馆最新 API/预设配置与当前对话",
    "/chars - 选择角色",
    "/hist - 查看历史会话",
    "/new - 基于当前角色新建会话",
    "/fork [备注] - 克隆当前进度为平行分支（多选项试玩不丢原档）",
    "/now - 查看当前会话与真实运行配置",
    "/last - 查看最后一轮",
    "/stop - 停止正在生成的回复（也可点进度消息上的“停止生成”）",
    "/redo - 重新生成当前回复",
    "/undo [数量] - 删除最近一轮或多轮（最多 10 轮）",
    "/revoke - 撤回上一轮（TG + ST）",
    "/recent - 查看酒馆与 TG 最近会话",
    "/health - 查看数据库、Bot 与网页中继状态",
    "/relay [status|refresh|start|stop|restart] - 查看或控制无头网页中继",
    "/api - 查看并切换酒馆全局 Connection Manager 配置",
    "/preset - 切换酒馆全局聊天预设，并管理预设内部选项",
    "/model - 查看并切换酒馆全局模型",
    "/settingsundo - 撤销上一次 API、预设、模型或预设选项修改",
    "/cmodel - 查看并切换压缩专用模型",
    "/prompt - 查看或切换提示词模式",
    "/worldbook - 浏览和编辑独立世界书；加 now 打开当前角色所绑定的世界书",
    "/wbfind - 搜索当前世界书条目",
    "/wbcancel - 退出世界书编辑",
    "/compress - 压缩当前会话历史（保留最近 15 条）",
    "/help - 查看帮助",
    "",
    "/chars [关键词] - 按角色名或头像搜索角色卡",
    "选中角色后可查看历史会话，或直接选择开场白开始新会话。",
    "角色回复下方可按需重新生成、添加备选，并用左右按钮切换。",
    "编辑最新一条 Telegram 用户消息会同步到 ST，但不会自动生成；随后再点回复下方按钮。",
    "使用 /prompt enhanced 可读取角色卡额外提示词、Persona 与文本世界书。",
    "使用 /prompt web 可让在线的酒馆网页执行完整前端生成流程。",
    "API、预设、模型和预设内部选项与酒馆网页共用同一全局状态，对所有聊天生效。",
    "每次全局修改都会保留一次撤销快照；网页中继离线或酒馆正在生成时不会修改。",
    "世界书修改会先显示预览，确认后自动备份；不支持删除条目或覆盖整本世界书。",
    "",
    "兼容长命令：/characters /history /current。",
  ].join("\n");
}

export function renderLastTurn(details: LastTurnDetails | LastTurnView): string {
  const view = details as Partial<LastTurnView>;
  const tail: LastTurnTail = view.tail
    ?? (details.assistantMessage ? "completed" : details.userMessage ? "awaiting_reply" : "empty");
  const lines = ["最后一轮：", ""];

  const pushTurn = (turn: LastTurnDetails, labelEmptyReply: string | null) => {
    if (turn.userMessage) {
      lines.push(`用户 ${turn.userMessage.speaker}：`, turn.userMessage.text, "");
    }
    if (turn.assistantMessage) {
      lines.push(`角色 ${turn.assistantMessage.speaker}：`, turn.assistantMessage.text);
    } else if (labelEmptyReply) {
      lines.push(labelEmptyReply);
    }
  };

  switch (tail) {
    case "empty":
      lines.push("当前会话还没有可查看的尾部对话。");
      break;
    case "completed":
      lines.push("状态：✅ 已完成", "");
      pushTurn(details, null);
      break;
    case "awaiting_reply":
      lines.push("状态：⏳ 用户消息还没有角色回复（没有结果可显示）", "");
      pushTurn(details, "角色：（还没有回复）");
      break;
    case "blank_reply":
    case "blank_user": {
      const what = tail === "blank_reply" ? "一条空的角色消息（这次生成没有可用回复）" : "一条空的用户消息";
      lines.push(`状态：⚠️ 尾部是${what}，不是有效结果。`, "");
      if (details.userMessage) {
        pushTurn(details, "角色：（空，没有可用回复）");
      } else if (view.earlierTurn && (view.earlierTurn.userMessage || view.earlierTurn.assistantMessage)) {
        lines.push("下面是更早的一轮，不是这次的结果：", "");
        pushTurn(view.earlierTurn, null);
      } else {
        lines.push("更早没有可显示的对话。");
      }
      break;
    }
  }

  return lines.join("\n").trim();
}

function appendFormattedDialogueRecord(
  builder: RichTextBuilder,
  record: LatestDialogueRecord,
  allowInteractiveButtons: boolean,
): { keyboard: InlineKeyboard | null; xuanxiang: TelegramResponseRender["xuanxiang"]; panelStartOffset: number | null } {
  builder.ensureParagraphBreak();
  if (record.isUser) {
    builder.appendWithEntity(`🧑 用户 ${record.speaker}：`, "bold");
    builder.append("\n");
    builder.appendWithEntity(record.text, "blockquote");
    return { keyboard: null, xuanxiang: null, panelStartOffset: null };
  }

  builder.appendWithEntity(`💬 角色 ${record.speaker}：`, "bold");
  builder.append("\n\n");
  const rendered = renderTelegramResponse(record.text, null, {
    optionCallbackTarget: allowInteractiveButtons
      ? { kind: "msg", messageHash: record.messageId.slice(0, 10) }
      : undefined,
  });
  const baseOffset = builder.length;
  builder.appendRendered(rendered);
  const panelStartOffset = typeof rendered.panelStartOffset === "number"
    ? baseOffset + rendered.panelStartOffset
    : null;
  return {
    keyboard: allowInteractiveButtons ? rendered.keyboard : null,
    xuanxiang: allowInteractiveButtons ? rendered.xuanxiang : null,
    panelStartOffset,
  };
}

export function renderLatestDialogueRich(
  characterName: string,
  chatFile: string,
  record: LatestDialogueRecord | null,
): TelegramResponseRender {
  const builder = new RichTextBuilder();
  builder.appendBlockquote(false, (inner) => {
    inner.appendWithEntity("📂 已切换会话", "bold");
    inner.append(`\n角色：${characterName}\n会话：${normalizeChatFileName(chatFile)}`);
  });

  if (!record) {
    builder.ensureParagraphBreak();
    builder.append("上一条记录：\n未找到可用的对话记录。");
    const built = builder.build(true);
    return { text: built.text, entities: built.entities, keyboard: null, xuanxiang: null };
  }

  const tail = appendFormattedDialogueRecord(builder, record, true);
  const built = builder.build(true);
  return {
    text: built.text,
    entities: built.entities,
    keyboard: tail.keyboard,
    xuanxiang: tail.xuanxiang,
    panelStartOffset: tail.panelStartOffset,
  };
}

export function renderCurrentStateRich(
  state: ActiveSession | null,
  latestRecord: LatestDialogueRecord | null,
  runtime?: CurrentRuntimeDisplayInfo,
  bannerTitle?: string | null,
): TelegramResponseRender {
  if (!state || !state.activeCharacterAvatar || !state.activeCharacterName || !state.activeChatFile) {
    return {
      text: "当前还没有绑定角色和会话。请使用 /sync 一键同步酒馆当前对话，或使用 /chars 选择角色。",
      entities: [],
      keyboard: null,
      xuanxiang: null,
    };
  }

  const characterName = state.activeCharacterName;
  const chatFile = state.activeChatFile;
  const builder = new RichTextBuilder();
  builder.appendBlockquote(false, (inner) => {
    inner.appendWithEntity(bannerTitle || "📌 当前会话状态", "bold");
    inner.append(`\n角色：${characterName}`);
    inner.append(`\n会话：${normalizeChatFileName(chatFile)}`);
    if (runtime?.promptMode) {
      inner.append(`\n提示词模式：${formatPromptModeLabel(runtime.promptMode, runtime.relayOnline)}`);
    }
    if (runtime?.connectionProfile) {
      inner.append(`\n连接配置：${runtime.connectionProfile}`);
    }
    if (runtime?.presetName) {
      inner.append(`\n当前预设：${runtime.presetName}`);
    }
    const effectiveModel = state.activeModelOverride
      ? `${state.activeModelOverride}（会话覆盖）`
      : (runtime?.model ?? "ST 默认");
    inner.append(`\n当前模型：${effectiveModel}`);
  });

  if (!latestRecord) {
    builder.ensureParagraphBreak();
    builder.append("上一条记录：\n未找到可用的对话记录。");
    const built = builder.build(true);
    return { text: built.text, entities: built.entities, keyboard: null, xuanxiang: null };
  }

  const tail = appendFormattedDialogueRecord(builder, latestRecord, true);
  const built = builder.build(true);
  return {
    text: built.text,
    entities: built.entities,
    keyboard: tail.keyboard,
    xuanxiang: tail.xuanxiang,
    panelStartOffset: tail.panelStartOffset,
  };
}

export function renderLastTurnRich(details: LastTurnDetails | LastTurnView): TelegramResponseRender {
  const view = details as Partial<LastTurnView>;
  const tail: LastTurnTail = view.tail
    ?? (details.assistantMessage ? "completed" : details.userMessage ? "awaiting_reply" : "empty");

  const builder = new RichTextBuilder();
  builder.appendWithEntity("📌 最后一轮", "bold");
  builder.append("\n\n");

  let keyboard: InlineKeyboard | null = null;
  let xuanxiang: TelegramResponseRender["xuanxiang"] = null;
  let panelStartOffset: number | null = null;

  const appendTurnRich = (
    turn: LastTurnDetails,
    labelEmptyReply: string | null,
    allowInteractiveButtons: boolean,
  ) => {
    if (turn.userMessage) {
      builder.ensureParagraphBreak();
      builder.appendWithEntity(`🧑 用户 ${turn.userMessage.speaker}：`, "bold");
      builder.append("\n");
      builder.appendWithEntity(turn.userMessage.text, "blockquote");
    }
    if (turn.assistantMessage) {
      const assistantTail = appendFormattedDialogueRecord(builder, turn.assistantMessage, allowInteractiveButtons);
      keyboard = assistantTail.keyboard;
      xuanxiang = assistantTail.xuanxiang;
      panelStartOffset = assistantTail.panelStartOffset;
    } else if (labelEmptyReply) {
      builder.ensureParagraphBreak();
      builder.append(labelEmptyReply);
    }
  };

  switch (tail) {
    case "empty":
      builder.append("当前会话还没有可查看的尾部对话。");
      break;
    case "completed":
      builder.appendWithEntity("状态：✅ 已完成", "bold");
      appendTurnRich(details, null, true);
      break;
    case "awaiting_reply":
      builder.appendWithEntity("状态：⏳ 用户消息还没有角色回复（没有结果可显示）", "bold");
      appendTurnRich(details, "角色：（还没有回复）", false);
      break;
    case "blank_reply":
    case "blank_user": {
      const what = tail === "blank_reply" ? "一条空的角色消息（这次生成没有可用回复）" : "一条空的用户消息";
      builder.appendWithEntity(`状态：⚠️ 尾部是${what}，不是有效结果。`, "bold");
      if (details.userMessage) {
        appendTurnRich(details, "角色：（空，没有可用回复）", false);
      } else if (view.earlierTurn && (view.earlierTurn.userMessage || view.earlierTurn.assistantMessage)) {
        builder.ensureParagraphBreak();
        builder.append("下面是更早的一轮，不是这次的结果：");
        appendTurnRich(view.earlierTurn, null, false);
      } else {
        builder.ensureParagraphBreak();
        builder.append("更早没有可显示的对话。");
      }
      break;
    }
  }

  const built = builder.build(true);
  return {
    text: built.text,
    entities: built.entities,
    keyboard,
    xuanxiang,
    panelStartOffset,
  };
}

export function renderUndoResult(details: LastTurnDetails): string {
  const lines = ["已删除最后一轮：", ""];

  if (details.userMessage) {
    lines.push(`用户 ${details.userMessage.speaker}：`);
    lines.push(details.userMessage.text);
    lines.push("");
  }

  if (details.assistantMessage) {
    lines.push(`角色 ${details.assistantMessage.speaker}：`);
    lines.push(details.assistantMessage.text);
  }

  return lines.join("\n").trim();
}

export function renderUndoResults(items: LastTurnDetails[]): string {
  if (items.length === 1) return renderUndoResult(items[0]);
  const lines = [`已删除最近 ${items.length} 轮：`, ""];
  items.forEach((details, index) => {
    const parts = [
      details.userMessage ? `用户：${truncatePreview(details.userMessage.text, 120)}` : "",
      details.assistantMessage ? `角色：${truncatePreview(details.assistantMessage.text, 120)}` : "",
    ].filter(Boolean);
    lines.push(`${index + 1}. ${parts.join(" / ")}`);
  });
  return lines.join("\n").trim();
}

export interface ProviderGroup {
  provider: string;
  models: ModelSummary[];
}

export function groupModelsByProvider(models: ModelSummary[]): ProviderGroup[] {
  const buckets = new Map<string, ModelSummary[]>();
  for (const model of models) {
    const key = (model.ownedBy ?? "").trim() || "未知";
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(model);
    } else {
      buckets.set(key, [model]);
    }
  }

  return [...buckets.entries()]
    .sort(([left], [right]) => {
      if (left === "未知" && right !== "未知") return 1;
      if (right === "未知" && left !== "未知") return -1;
      return left.localeCompare(right, "en");
    })
    .map(([provider, items]) => ({ provider, models: items }));
}

export interface ModelCallbackPrefix {
  providers: string;
  provider: string;
  pmodels: string;
  pmodel: string;
  reset?: string;
}

export const DEFAULT_MODEL_CALLBACK_PREFIX: ModelCallbackPrefix = {
  providers: "providers",
  provider: "provider",
  pmodels: "pmodels",
  pmodel: "pmodel",
};

export const COMPRESSION_MODEL_CALLBACK_PREFIX: ModelCallbackPrefix = {
  providers: "cproviders",
  provider: "cprovider",
  pmodels: "cpmodels",
  pmodel: "cpmodel",
  reset: "cmodel:reset",
};

export function renderProviderPage(
  groups: ProviderGroup[],
  currentModel: string,
  page: number,
  pageSize: number,
  callbackPrefix: ModelCallbackPrefix = DEFAULT_MODEL_CALLBACK_PREFIX,
): { text: string; keyboard: InlineKeyboard } {
  const totalPages = Math.max(1, Math.ceil(groups.length / pageSize));
  const safePage = Math.min(Math.max(page, 0), totalPages - 1);
  const offset = safePage * pageSize;
  const pageItems = groups.slice(offset, offset + pageSize);

  const currentProvider = groups.find((group) => group.models.some((model) => model.id === currentModel))?.provider ?? null;

  const lines = [`当前模型：${currentModel}`, "请选择模型供应商：", ""];
  pageItems.forEach((group, index) => {
    const number = offset + index + 1;
    const marker = group.provider === currentProvider ? " [当前]" : "";
    lines.push(`${number}. ${group.provider} (${group.models.length} 个)${marker}`);
  });
  lines.push("");
  lines.push(`第 ${safePage + 1} / ${totalPages} 页`);

  const keyboard = new InlineKeyboard();
  for (let index = 0; index < pageItems.length; index += 1) {
    const globalIdx = offset + index;
    keyboard.text(String(offset + index + 1), `${callbackPrefix.provider}:${globalIdx}`);
    if ((index + 1) % 4 === 0 || index === pageItems.length - 1) {
      keyboard.row();
    }
  }

  if (callbackPrefix.reset) keyboard.text("使用聊天模型", callbackPrefix.reset).row();

  if (safePage > 0) {
    keyboard.text("上一页", `${callbackPrefix.providers}:${safePage - 1}`);
  }
  if (safePage < totalPages - 1) {
    keyboard.text("下一页", `${callbackPrefix.providers}:${safePage + 1}`);
  }

  return {
    text: lines.join("\n").trim(),
    keyboard,
  };
}

export function renderProviderModelPage(
  group: ProviderGroup,
  providerIdx: number,
  currentModel: string,
  page: number,
  pageSize: number,
  callbackPrefix: ModelCallbackPrefix = DEFAULT_MODEL_CALLBACK_PREFIX,
): { text: string; keyboard: InlineKeyboard } {
  const totalPages = Math.max(1, Math.ceil(group.models.length / pageSize));
  const safePage = Math.min(Math.max(page, 0), totalPages - 1);
  const offset = safePage * pageSize;
  const pageItems = group.models.slice(offset, offset + pageSize);

  const lines = [
    `供应商：${group.provider}`,
    `当前模型：${currentModel}`,
    "请选择要切换的模型：",
    "",
  ];

  pageItems.forEach((item, index) => {
    const number = offset + index + 1;
    const marker = item.id === currentModel ? " [当前]" : "";
    lines.push(`${number}. ${item.id}${marker}`);
  });
  lines.push("");
  lines.push(`第 ${safePage + 1} / ${totalPages} 页`);

  const keyboard = new InlineKeyboard();
  for (let index = 0; index < pageItems.length; index += 1) {
    keyboard.text(String(offset + index + 1), `${callbackPrefix.pmodel}:${providerIdx}:${safePage}:${index}`);
    if ((index + 1) % 4 === 0 || index === pageItems.length - 1) {
      keyboard.row();
    }
  }

  keyboard.text("返回供应商", `${callbackPrefix.providers}:0`);
  if (safePage > 0) {
    keyboard.text("上一页", `${callbackPrefix.pmodels}:${providerIdx}:${safePage - 1}`);
  }
  if (safePage < totalPages - 1) {
    keyboard.text("下一页", `${callbackPrefix.pmodels}:${providerIdx}:${safePage + 1}`);
  }

  return {
    text: lines.join("\n").trim(),
    keyboard,
  };
}

export function renderModelPage(models: ModelSummary[], currentModel: string, page: number, pageSize: number): { text: string; keyboard: InlineKeyboard } {
  const totalPages = Math.max(1, Math.ceil(models.length / pageSize));
  const safePage = Math.min(Math.max(page, 0), totalPages - 1);
  const offset = safePage * pageSize;
  const pageItems = models.slice(offset, offset + pageSize);
  const lines = [`当前模型：${currentModel}`, "请选择要切换的模型：", ""];

  pageItems.forEach((item, index) => {
    const number = offset + index + 1;
    const marker = item.id === currentModel ? " [当前]" : "";
    lines.push(`${number}. ${item.id}${marker}`);
    if (item.ownedBy) {
      lines.push(`   provider: ${item.ownedBy}`);
    }
    lines.push("");
  });

  lines.push(`第 ${safePage + 1} / ${totalPages} 页`);

  const keyboard = new InlineKeyboard();
  for (let index = 0; index < pageItems.length; index += 1) {
    keyboard.text(String(offset + index + 1), `model:${safePage}:${index}`);
    if ((index + 1) % 4 === 0 || index === pageItems.length - 1) {
      keyboard.row();
    }
  }

  keyboard.text("使用 ST 默认", "model:reset").row();

  if (safePage > 0) {
    keyboard.text("上一页", `models:${safePage - 1}`);
  }
  if (safePage < totalPages - 1) {
    keyboard.text("下一页", `models:${safePage + 1}`);
  }

  return {
    text: lines.join("\n").trim(),
    keyboard,
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function renderCompressProgress(completed: number, total: number): string {
  if (total <= 0) {
    return "压缩中… 没有需要压缩的消息。";
  }
  const percent = Math.floor((completed / total) * 100);
  return `正在压缩当前会话…\n进度：${completed} / ${total}（${percent}%）`;
}

export function renderCompressResult(params: {
  compressedCount: number;
  skippedCount: number;
  originalBytes: number;
  compressedBytes: number;
  backupFile: string;
}): string {
  const total = params.compressedCount + params.skippedCount;
  if (total === 0 && params.backupFile === "") {
    return "压缩完成：当前会话没有需要压缩的旧消息（已保留最近若干条）。";
  }

  const saved = Math.max(0, params.originalBytes - params.compressedBytes);
  const ratio = params.originalBytes > 0 ? Math.floor((saved / params.originalBytes) * 100) : 0;

  const lines = [
    "压缩完成。",
    `成功：${params.compressedCount} 条`,
    `跳过：${params.skippedCount} 条（结果不短于原文或调用失败）`,
    `文件大小：${formatBytes(params.originalBytes)} → ${formatBytes(params.compressedBytes)}（节省 ${ratio}%）`,
  ];
  if (params.backupFile) {
    lines.push(`备份文件：${params.backupFile}`);
  }
  return lines.join("\n");
}
