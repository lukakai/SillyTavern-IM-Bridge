export interface CharacterSummary {
  avatar: string;
  name: string;
  dateLastChat: number | null;
  chatSize: number | null;
  dataSize: number | null;
}

export interface ChatSearchResult {
  fileId: string;
  fileName: string;
  fileSize: string;
  messageCount: number;
  lastMessageAt: string | number | null;
  previewMessage: string;
}

export interface StoredChatSession extends ChatSearchResult {
  avatar: string;
  characterName: string;
}

export interface ChatMessage {
  name?: string;
  mes?: string;
  send_date?: string;
  is_user?: boolean;
  is_system?: boolean;
  extra?: {
    display_text?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface MvuRangeHint {
  min: number;
  max: number;
}

export interface MvuCardConfig {
  initialStateText: string | null;
  updatePrompt: string;
  rangeHints: Record<string, MvuRangeHint>;
}

export interface MvuStatusSnapshot {
  statData: Record<string, unknown>;
  rangeHints: Record<string, MvuRangeHint>;
}

export interface XuanxiangCardConfig {
  promptText: string;
  activationPath: string[] | null;
  activationMin: number | null;
}

export interface WorldBookEntry {
  id: number | string | null;
  comment: string;
  content: string;
  keys: string[];
  secondaryKeys: string[];
  enabled: boolean;
  constant: boolean;
  selective: boolean;
  insertionOrder: number;
  position: string;
  probability: number;
  useProbability: boolean;
  selectiveLogic: number;
  caseSensitive: boolean;
  matchWholeWords: boolean;
  scanDepth: number | null;
  preventRecursion: boolean;
  excludeRecursion: boolean;
  group: string;
  groupWeight: number;
  ignoreBudget: boolean;
  matchPersonaDescription: boolean;
  matchCharacterDescription: boolean;
  matchCharacterPersonality: boolean;
  matchScenario: boolean;
  matchCreatorNotes: boolean;
  matchCharacterDepthPrompt: boolean;
}

export interface CharacterDepthPrompt {
  prompt: string;
  depth: number;
  role: number;
}

export interface LatestDialogueRecord {
  messageId: string;
  turnId: string | null;
  speaker: string;
  text: string;
  sendDate: string | null;
  isUser: boolean;
}

export interface HistorySyncRecord extends LatestDialogueRecord {
  sortIndex: number;
}

export type HistorySyncMode = "unchanged" | "delta" | "full";

export interface HistorySyncResult {
  sessionKey: string;
  historyRevision: number;
  mode: HistorySyncMode;
  baseSortIndex: number;
  latestSortIndex: number;
  items: HistorySyncRecord[];
}

export interface LastTurnDetails {
  userMessage: LatestDialogueRecord | null;
  assistantMessage: LatestDialogueRecord | null;
}

/**
 * What the very end of the chat looks like, for DISPLAY only (/last). Unlike the shared mutation analysis, which
 * ignores blank messages, this sees a blank message at the tail so an older reply is never presented as the current one.
 *  - completed       : the tail is a normal assistant reply
 *  - awaiting_reply  : the tail is a user message nothing has answered
 *  - blank_reply     : the tail is an empty / whitespace-only assistant message (no usable reply)
 *  - blank_user      : the tail is an empty / whitespace-only user message
 *  - empty           : nothing to show
 */
export type LastTurnTail = "completed" | "awaiting_reply" | "blank_reply" | "blank_user" | "empty";

export interface LastTurnView extends LastTurnDetails {
  tail: LastTurnTail;
  /** For a blank tail that does not follow a user message: the most recent real turn before it (NOT the current result). */
  earlierTurn: LastTurnDetails | null;
}

export interface CharacterCardDetails {
  avatar: string;
  name: string;
  description: string;
  personality: string;
  scenario: string;
  firstMes: string;
  alternateGreetings: string[];
  mesExample: string;
  systemPrompt?: string;
  creatorNotes?: string;
  postHistoryInstructions?: string;
  depthPrompt?: CharacterDepthPrompt | null;
  /** Active chat file name recorded on the character card in SillyTavern. */
  activeChat?: string | null;
  /** Standalone world book selected for this character in SillyTavern. */
  linkedWorldBook?: string | null;
  /** Informational only: the embedded lorebook remains part of the card file. */
  embeddedWorldBookName?: string | null;
  worldBookEntries?: WorldBookEntry[];
  mvu: MvuCardConfig | null;
  xuanxiang: XuanxiangCardConfig | null;
}

export interface StWorkspaceStatus {
  activeCharacterAvatar: string | null;
  connectionProfile: string | null;
  presetName: string | null;
  chatCompletionSource: string | null;
  model: string | null;
  settingsRev: string;
}
