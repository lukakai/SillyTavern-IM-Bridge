import { describe, expect, it } from "vitest";
import type { GlobalPromptEntry, GlobalSettingsSnapshot } from "../src/core/services/web-relay-service";
import {
  groupGlobalPrompts,
  renderGlobalPresetPage,
  renderGlobalProfilePage,
  renderPromptBulkPreview,
  renderPromptChangePreview,
  renderPromptGroups,
  renderPromptOptions,
  renderPromptSections,
} from "../src/delivery/telegram/global-settings";

function prompt(
  identifier: string,
  name: string,
  enabled: boolean,
  options: Partial<Pick<GlobalPromptEntry, "toggleable" | "empty">> = {},
): GlobalPromptEntry {
  return {
    identifier,
    name,
    enabled,
    toggleable: options.toggleable ?? true,
    empty: options.empty ?? false,
  };
}

const snapshot: GlobalSettingsSnapshot = {
  currentProfile: "连接二",
  profiles: ["连接一", "连接二", "连接三"],
  currentPreset: "剧情预设",
  presets: ["简洁预设", "剧情预设", "长篇预设"],
  currentModel: "model-a",
  presetProfiles: [],
  promptLayout: [],
  prompts: [
    prompt("heading-story", "━━━━ 剧情控制 ━━━━", true, { toggleable: false, empty: true }),
    prompt("group-style", "文风", true, { toggleable: false, empty: true }),
    prompt("style-a", "细腻叙事", true),
    prompt("style-b", "快速推进", false),
    prompt("marker", "系统 Marker", true, { toggleable: false }),
    prompt("group-format", "格式", true, { toggleable: false, empty: true }),
    prompt("format-a", "使用章节标题", true),
    prompt("heading-extra", "━━━━ 额外功能 ━━━━", true, { toggleable: false, empty: true }),
    prompt("group-extra", "实验项", true, { toggleable: false, empty: true }),
    prompt("extra-a", "实验开关", false),
  ],
  undoAvailable: true,
  undoSavedAt: "2026-09-12T00:00:00.000Z",
};

describe("Telegram global settings menus", () => {
  it("groups ordered prompt entries into section, group, and toggleable options", () => {
    const sections = groupGlobalPrompts(snapshot.prompts);
    expect(sections.map(section => section.name)).toEqual(["剧情控制", "额外功能"]);
    expect(sections[0].groups.map(group => group.name)).toEqual(["文风", "格式"]);
    expect(sections[0].groups[0].entries.map(entry => entry.identifier)).toEqual(["style-a", "style-b"]);
    expect(sections.flatMap(section => section.groups).flatMap(group => group.entries))
      .not.toContainEqual(expect.objectContaining({ identifier: "marker" }));
  });

  it("uses a preset panel layout and renders its model profiles above all web categories", () => {
    const panelSnapshot: GlobalSettingsSnapshot = {
      ...snapshot,
      presetProfiles: [
        { id: "hakimi", label: "哈基米", active: false },
        { id: "claude46", label: "克4.6", active: true },
      ],
      promptLayout: [{
        name: "高频",
        groups: [
          { name: "文风", identifiers: ["style-a", "style-b"] },
          { name: "情感基调", identifiers: ["extra-a"] },
        ],
      }, {
        name: "修正",
        groups: [{ name: "正文纠偏", identifiers: ["format-a"] }],
      }],
    };

    const grouped = groupGlobalPrompts(panelSnapshot.prompts, panelSnapshot.promptLayout);
    expect(grouped.map(section => section.name)).toEqual(["高频", "修正"]);
    expect(grouped[0].groups.map(group => group.name)).toEqual(["文风", "情感基调"]);

    const categories = renderPromptSections(panelSnapshot, 0, 8);
    expect(categories.text).toContain("预设内模型方案：克4.6");
    expect(categories.text).toContain("高频 · 文风 (1/2)");
    expect(categories.text).toContain("修正 · 正文纠偏 (1/1)");
    expect(categories.keyboard.inline_keyboard.flat()).toContainEqual({ text: "哈基米", callback_data: "gpmode:s:0" });
    expect(categories.keyboard.inline_keyboard.flat()).toContainEqual({ text: "✅ 克4.6", callback_data: "gpmode:s:1" });
    expect(categories.keyboard.inline_keyboard.flat()).toContainEqual({ text: "1", callback_data: "gprompt:group:0:0:0" });

    const options = renderPromptOptions(panelSnapshot, 0, 0, 0, 8)!;
    expect(options.keyboard.inline_keyboard.flat()).toContainEqual({ text: "⬅️ 返回分类", callback_data: "gprompt:sections:0" });
  });

  it("renders paged profile and preset selectors using compact index callbacks", () => {
    const profiles = renderGlobalProfilePage(snapshot, 1, 2);
    expect(profiles.text).toContain("连接三");
    expect(profiles.keyboard.inline_keyboard.flat()).toContainEqual({ text: "3", callback_data: "gapi:s:1:0" });
    expect(profiles.keyboard.inline_keyboard.flat()).toContainEqual({ text: "上一页", callback_data: "gapi:p:0" });

    const presets = renderGlobalPresetPage(snapshot, 0, 2);
    expect(presets.text).toContain("剧情预设 [当前]");
    expect(presets.keyboard.inline_keyboard.flat()).toContainEqual({ text: "🧩 调整当前预设内部选项", callback_data: "gprompt:sections:0" });
    expect(presets.keyboard.inline_keyboard.flat()).toContainEqual({ text: "下一页", callback_data: "gpreset:p:1" });
  });

  it("renders all three prompt menu levels and confirmation screens", () => {
    const sections = renderPromptSections(snapshot, 0, 1);
    expect(sections.text).toContain("剧情控制 (2/3)");
    expect(sections.keyboard.inline_keyboard.flat()).toContainEqual({ text: "1", callback_data: "gprompt:section:0:0" });

    const groups = renderPromptGroups(snapshot, 0, 0, 1)!;
    expect(groups.text).toContain("文风 (1/2)");
    expect(groups.keyboard.inline_keyboard.flat()).toContainEqual({ text: "1", callback_data: "gprompt:group:0:0:0" });

    const options = renderPromptOptions(snapshot, 0, 0, 0, 1)!;
    expect(options.text).toContain("✅ 细腻叙事");
    expect(options.keyboard.inline_keyboard.flat()).toContainEqual({ text: "✅ 1", callback_data: "gprompt:q:0:0:0:0" });
    expect(options.keyboard.inline_keyboard.flat().every(button => (button.callback_data?.length ?? 0) <= 64)).toBe(true);

    const single = renderPromptChangePreview(snapshot, 0, 0, 0, 1)!;
    expect(single.text).toContain("快速推进");
    expect(single.text).toContain("禁用 → 启用");
    expect(single.keyboard.inline_keyboard.flat()).toContainEqual({ text: "✅ 确认启用", callback_data: "gprompt:a:0:0:0:1:1" });

    const bulk = renderPromptBulkPreview(snapshot, 0, 0, 0, false)!;
    expect(bulk.text).toContain("全部禁用（2 项）");
    expect(bulk.keyboard.inline_keyboard.flat()).toContainEqual({ text: "✅ 确认全部禁用", callback_data: "gprompt:ba:0:0:0:0" });
  });

  it("groups Meowssiah (小猫之神) divider-banner prompts into 1-click categories and isolates protected core prompts", () => {
    const meowSnapshot: GlobalSettingsSnapshot = {
      ...snapshot,
      currentPreset: "Meowssiah-2.0.0",
      promptLayout: [],
      prompts: [
        prompt("init", "（不要关）token重定义+初始化", true),
        prompt("role", "用户角色", true),
        prompt("char-open", "char", true),
        prompt("div-role", "----角色控制----", true, { toggleable: false }),
        prompt("calm", "😸情绪别太激烈", true),
        prompt("alive", "😸活人感加强", true),
        prompt("div-style", "----文风要求----", true, { toggleable: false }),
        prompt("style-s", "📝文风（选一）丨s喵特调一", true),
        prompt("word-count", "📝字数要求", true),
        prompt("div-fmt", "----格式要求----", true, { toggleable: false }),
        prompt("game-tag", "📏<game>标签（别关）", true),
        prompt("cat-opt", "📏行动选项", true),
        prompt("cat-sum", "📏小总结", true),
        prompt("tail-lock", "【别关】", true),
      ],
    };

    const grouped = groupGlobalPrompts(meowSnapshot.prompts);
    expect(grouped.map(s => s.name)).toEqual(["常用模块", "基础与底层"]);
    expect(grouped[0].groups.map(g => g.name)).toEqual(["😸 角色控制", "📝 文风要求", "📏 格式要求"]);
    expect(grouped[0].groups[2].entries.map(e => e.identifier)).toEqual(["cat-opt", "cat-sum"]);
    expect(grouped[1].groups.map(g => g.name)).toEqual(["🧩 基础设定", "🔒 核心底层（勿关）"]);
    expect(grouped[1].groups[1].entries.map(e => e.identifier)).toEqual(["init", "char-open", "game-tag", "tail-lock"]);

    const flatMenu = renderPromptSections(meowSnapshot, 0, 8);
    expect(flatMenu.text).toContain("常用模块 · 😸 角色控制 (2/2)");
    expect(flatMenu.text).toContain("常用模块 · 📝 文风要求 (2/2)");
    expect(flatMenu.text).toContain("常用模块 · 📏 格式要求 (2/2)");
    expect(flatMenu.text).toContain("基础与底层 · 🔒 核心底层（勿关） (4/4)");
    expect(flatMenu.keyboard.inline_keyboard.flat()).toContainEqual({ text: "1", callback_data: "gprompt:group:0:0:0" });
  });
});
