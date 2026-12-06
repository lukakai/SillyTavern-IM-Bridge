# SillyTavern-IM-Bridge

SillyTavern server plugin: bridge ST chats to instant messaging channels (currently Telegram).

> 配套 UI 扩展：[SillyTavern-IM-Bridge-UI](https://github.com/lukakai/SillyTavern-IM-Bridge-UI)
> 完整交接文档：本仓库 `PROJECT_HANDOVER.md`

## 本 Fork 增强

- 支持 SillyTavern 开启 Basic Auth 时的内部 API 调用，避免 `/csrf-token` 返回 401。
- 自动把角色回复里的 `<branches>` A–J 选项渲染成 Telegram 内联按钮；点击按钮会把所选字母作为下一条用户消息发送到当前会话。
- 自动识别 Subtext think、`<think>` 和 `<thinking>` 思考区，在 Telegram 中显示为默认折叠、点击可展开的引用；同时清理残留的思考标签和内部 HTML 注释。
- 自动识别使用 `stat_data` 与 `<UpdateVariable>/<JSONPatch>` 的 MVU 角色卡：读取当前 swipe 的变量快照，在服务端安全应用 `replace`、`delta`、`insert`、`remove`、`move`，写回聊天记录，并在 Telegram 中显示通用折叠状态卡。普通角色卡自动跳过，不执行卡内 JavaScript。
- 支持角色回复中的 `<xuanxiang>` 特殊选项栏：将 `normal`、`deleted`、`modified`、`hidden`、`forced`、`blink`、`urgent`、`mystery` 转成 Telegram 多阶段按钮，并发送角色卡要求的完整选择标记。`urgent` 仅显示原倒计时秒数，不会自动代选；解锁、揭晓和选择状态持久化在 `turn_records` 中。仅对含有效标签的回复启用，其他角色卡不受影响。
- 对使用 EJS 动态注入选项规则的角色卡，只解析明确的 `选项栏输出规范` 引用、MVU 状态路径和数值门槛；不会执行角色卡中的 EJS/JavaScript。当前状态未达到门槛时不会注入相关规则。
- 每条 Telegram 角色回复提供 SillyTavern Swipe 控件：可按需重新生成当前回复、追加最多 20 条备选，并用左右按钮切换；正文、生成元数据、MVU 快照和 `<xuanxiang>` 交互状态会随所选 Swipe 一起同步回酒馆。普通角色卡同样可用。
- 支持编辑当前会话最新一轮的 Telegram 用户消息。编辑只同步到 SillyTavern 并保留当前回复，不会立即调用模型；随后点击“重新生成”或“生成备选”时，模型会使用编辑后的内容。更早的 Telegram 消息会被拒绝，避免历史定位和状态错位。
- `/undo` 删除最后一轮，`/undo 2` 至 `/undo 10` 可一次回退多轮；批量操作会先验证历史数量，再一次写回聊天，数量不足时不会删除任何内容。
- `/sync` 一键刷新网页中继配置，并自动读取酒馆当前激活角色（`active_character`）的最新对话切换过去；`/recent` 自动合并酒馆全局最新会话与 TG 历史会话（不再局限于曾在 TG 打开过的老档）；`/now` 实时展示当前提示词模式、连接配置、预设与模型。
- `/recent` 在一键切换按钮之外显示会话消息数、最后更新时间和最后消息预览；单个角色的会话摘要只请求一次，某个角色读取失败时会保留基础列表。
- `/health` 显示数据库、Telegram Bot 和网页中继状态；HTTP `GET /api/plugins/st-im-bridge/health` 提供相同的聚合状态，数据库不可用时返回 503，Bot 终止性错误返回 200 + `degraded`，避免无效重启循环。Bot 长轮询彻底退出时还会尽力向已授权用户发送一次告警；Token 失效或网络完全不可达时可能无法送达。
- 新增 `/prompt web` 网页完整模式：Telegram 只提交生成任务，由一个已登录的 SillyTavern 浏览器页面调用原生 `Generate()`。因此会使用该页面当前的预设、世界书、Persona、Regex、生成拦截器及 MVU 等前端扩展；中继离线时明确报错，不会静默退回简化模式。
- 新增酒馆全局设置控制：管理员可在 Telegram 使用 `/api` 切换 Connection Manager 配置、`/preset` 切换聊天预设及预设内部开关、`/model` 切换酒馆全局模型；修改与网页共用同一状态并对所有角色和聊天生效。网页中继离线或正在生成时拒绝修改，不会把 API 地址、密钥或 Secret ID 发到 Telegram。
- 每次全局设置修改前由专用网页中继在浏览器 `localStorage` 保存一层完整撤销快照，使用 `/settingsundo` 恢复；再次撤销可在恢复前后的状态间切换。为保证连接配置可完整恢复，当前未选中已保存 Connection Manager 配置时会拒绝从 Telegram 切换连接配置。
- 新增独立世界书管理：`/worldbook` 浏览或搜索世界书和条目，可修改条目正文、启用或禁用条目；所有写入都要二次确认、检查并发修改，并先生成可直接导入 SillyTavern 的 JSON 备份。不提供删除条目或整本覆盖。

## 安装

1. 在 SillyTavern 的 `config.yaml` 设置 `enableServerPlugins: true`（**默认值是 `false`**，必须显式打开）。
2. 进入 SillyTavern 的 `plugins/` 目录：
   ```sh
   cd plugins
   git clone https://github.com/lukakai/SillyTavern-IM-Bridge.git st-im-bridge
   ```
   仓库已包含构建好的 `dist/index.js`，**最终用户无需 `npm install`**（仅二次开发者需要）。

   ⚠️ 目录名必须叫 `st-im-bridge`，与 `package.json` 内的 plugin id 一致；ST plugin loader 用目录名做 id 校验（`^[a-z0-9_-]+$`）。
3. 重启 SillyTavern。
4. 安装配套 UI 扩展（任选一种方式）：
   - **网页方式**：SillyTavern 网页 → Extensions → Install Extension → 粘贴 `https://github.com/lukakai/SillyTavern-IM-Bridge-UI.git`。该方式装到当前登录 handle 的 `data/<handle>/extensions/`。
   - **服务端方式**：直接 `git clone` 到 `<ST 数据目录>/<handle>/extensions/SillyTavern-IM-Bridge-UI/`，多个 handle 各自一份。

## Telegram 角色与新会话

- `/chars` 显示角色卡；也可以直接输入 `/chars 关键词`，按角色名或头像搜索。
- 点选角色后选择「查看历史会话」或「直接开始新会话」。
- 直接新建时，如果角色卡包含多个 `alternate_greetings`，Telegram 会逐条显示开场白，使用左右按钮查看，点击「使用这个开头」后才创建会话；单开头角色卡会直接创建。
- `/new` 仍可在已选角色上重复打开开场白选择。选择开场白不会修改角色卡原文件。

## 提示词模式

- `/prompt` 查看当前模式及网页中继状态；`/prompt compact` 使用原有简化提示词（默认），`/prompt enhanced` 启用安全增强模式，`/prompt web` 启用网页完整模式。模式按账号保存，重启后仍然有效。
- 增强模式会读取角色卡的 `system_prompt`、`post_history_instructions`、depth prompt、当前 Persona，以及角色卡内嵌世界书的常驻和关键词条目，并把对话窗口从 24 条提高到 48 条。
- 世界书支持主/次关键词、匹配大小写与完整单词、扫描深度、概率、互斥分组、有限递归、插入顺序和字符预算。为保证 Unraid 后台运行安全稳定，不执行 EJS/JavaScript；含动态代码的条目会跳过。因此增强模式接近文本卡的网页体验，但不宣称与 SillyTavern 前端完全一致。

## 酒馆全局设置

- `/api`（兼容 `/profile`）分页列出 Connection Manager 已保存配置，只显示配置名称；切换前必须有一个已选中的保存配置，以便 `/settingsundo` 完整恢复。
- `/preset` 分页切换聊天预设，并可进入预设内部选项。检测到带网页控制面板的预设时，会同步显示面板自己的模型方案和分类布局；普通预设继续使用“分类 → 分组 → 选项”自动分组。单项与整组启用/禁用都需二次确认，空标题和 marker 不作为可修改选项。
- `/model` 使用酒馆前端官方模型命令修改当前全局模型，不再创建 Telegram 当前会话专用覆盖。切换 API、模型或执行撤销时会清理旧版遗留的会话级模型覆盖。
- `/settingsundo` 恢复上一次全局连接配置、预设、预设内模型方案、酒馆模型和该预设各 prompt 开关；每次成功恢复前会保存当前状态，因此可作为一层 undo/redo 使用。
- 上述命令只对 SillyTavern 管理员账号所属 Bot 开放。所有读取和修改均需在线的专用网页中继；酒馆网页正在生成或处理中时立即拒绝，避免修改生成中的全局状态。

## Telegram 世界书管理

- 世界书管理命令只对 SillyTavern 管理员账号所属的 Bot 开放，Telegram 用户仍须在该 Bot 的绑定白名单中。
- `/worldbook` 查看独立世界书；`/worldbook 关键词` 按名称搜索；`/worldbook now` 直接打开 Telegram 当前会话角色在 SillyTavern 中绑定的独立世界书。
- `now` 只解析角色的独立世界书绑定，不会把同名的角色卡内嵌世界书当成可写目标。保存后，下一次网页完整模式生成会重新读取世界书；已有回复不会被追溯修改。
- 选择世界书后使用 `/wbfind 关键词` 搜索条目名称、关键词和正文。
- 条目详情提供「编辑正文」「启用/禁用」和「绿灯（关键词触发）/蓝灯（常驻触发）」切换，二者相互独立；修改后都需点「确认保存」。列表用 🟢/🔵 表示启用条目的触发模式，⚪ 表示禁用。编辑正文时必须回复 Bot 指定的提示消息，随后再点「确认保存」。切换到绿灯但没有主关键词时，条目通常不会触发，Telegram 会先提示风险。
- `/wbcancel` 随时退出编辑，未确认的草稿只保存在内存中，不会写入 SillyTavern。
- 世界书 Bot 菜单消息在最后一次操作后闲置 15 分钟会自动清理；正文编辑、启用/禁用或绿灯/蓝灯修改待确认期间暂停自动清理，保存或取消后重新计时。只清理本功能发出的 Bot 消息，不删除用户消息、普通角色对话或世界书数据。
- 保存前会重新读取世界书并比较 SHA-256 修订号；若网页端已修改，Telegram 保存会被拒绝，避免覆盖较新的内容。
- 每本世界书保留最近 20 个备份，位于 `data/world-book-backups/`。备份保持标准世界书 JSON 结构，可以直接从 SillyTavern 导入。
- 当前只管理独立世界书，不修改角色卡内嵌世界书，不支持删除条目、批量覆盖、关键词和高级触发参数编辑。

### 网页完整模式

网页完整模式需要同时更新 server plugin 和配套 UI 扩展，并在一个专用的 Chromium/Chrome 配置中登录 SillyTavern：

1. 打开 SillyTavern → Extensions → IM Bridge →「网页完整模式中继」。
2. 点击「在此浏览器启用网页中继」，保持这个页面打开。
3. 在 Telegram 发送 `/prompt`，确认显示「网页中继：🟢 在线」。
4. 发送 `/prompt web`。后续普通回复、重新生成和新增/替换备选都会由网页端生成。

中继按 SillyTavern 登录账号隔离，并通过同源登录态和 CSRF 保护；不需要把 Telegram Token 或酒馆密码交给 Mac 上的额外程序。一次只有一个浏览器标签页会领任务。生成前会自动切换到 Telegram 当前选择的角色和会话，因此不要在日常使用的浏览器配置中启用，建议使用专用 Chrome 配置。失败、停止或失联时的聊天记录处理见下文「停止生成、结果一致性与重发」；浏览器离线不会自动降级到其他提示词模式。

首次配置 Mac 专用浏览器可运行（把地址替换成你的 Unraid SillyTavern 地址）：

```sh
open -na "Google Chrome" --args \
  --user-data-dir="$HOME/Library/Application Support/SillyTavern-IM-Bridge" \
  --app="http://UNRAID-IP:8567/"
```

在这个独立窗口中完成 Basic Auth／SillyTavern 登录并启用中继。配套 UI 仓库的 `relay-runner/` 还提供了使用系统 Chrome、macOS 钥匙串和独立 profile 的无头启动器；详见 [UI 扩展说明](https://github.com/lukakai/SillyTavern-IM-Bridge-UI#mac-mini-无头运行)。首次登录和排错阶段仍建议先使用可见窗口。

可选超时环境变量：`WEB_RELAY_JOB_TIMEOUT_MS`（默认 15 分钟）、`WEB_RELAY_PRESENCE_TIMEOUT_MS` 和 `WEB_RELAY_LEASE_TIMEOUT_MS`（默认均为 2 分钟）。

## 停止生成、结果一致性与重发

**`/stop` 与「⏹ 停止生成」按钮**

- 生成在后台运行，不再占用 Telegram 轮询循环，因此生成期间 `/stop`、按钮、`/health`、`/relay status` 等命令立即响应。
- `/stop` 停止当前 Telegram 对话里本账号的所有生成（含排队中的消息）；进度消息上的按钮只停止它自己那一次。只对本账号、本 Telegram 对话、该次生成有效，其他账号或对话的按钮会被拒绝。
- 网页完整模式：停止请求通过心跳（生成期间约每 2 秒一次）推给中继页面，页面调用 SillyTavern 自己的 `stopGeneration()`，等 ST 真正空闲后才向服务器确认。**服务器在页面确认之前不会清理状态，也不会改动聊天记录。**
- 简化/增强模式：中止对 ST 生成接口的请求；此时尚未写入任何聊天内容，因此停止后不保存任何东西。
- 停止后的聊天内容：网页模式下 ST 已保存的部分回复**保留**（作为一轮正常记录，可继续 /revoke）；若 ST 停止前还没有任何回复，只移除本次桥接刚写入的那条用户消息，之后可直接重发；其他已保存历史永不删除。
- 排队：生成期间再发的消息会排在后面（每个会话最多 4 个），`/stop` 会一起取消。生成/排队期间 `/revoke`、`/undo`、编辑同步、`/redo`、切换备选都会被拒绝并提示先 `/stop` 或等待完成。
- 中继页面版本低于 1.4.0 时无法停止正在进行的网页生成：`/stop` 会明确提示并让生成继续，不会假装已停止。
- 中继页面版本低于 1.4.1（没有 `job-proof` 能力）时，网页完整模式会在**生成开始前**直接拒绝（`WEB_RELAY_OUTDATED`），因为之后无法证明聊天改动属于本次生成；请更新 UI 扩展并刷新中继页面。

**网页完整模式的结果一致性**

- **归属证明（1.4.1）**：不再仅凭「末尾形状/文字相同」判断消息是不是本次生成写的。中继页面从自己的内存记录：开始时的聊天指纹、最后一次保存的聊天指纹，并把本次任务 id 写进它产生的每条消息的 `extra.imBridgeJob`。服务器只有在同时满足下列条件时才回滚或采用：① 页面起点与桥接生成前的备份完全一致；② 酒馆聊天文件与页面最后一次保存的内容完全一致（之后没有任何人写过）；③ 归属区之前的历史与备份逐条一致；④ 归属区每条消息都带本次任务 id；⑤ 归属区形状符合该操作。任何一条不满足 → 结果记为「无法确认」，**不写入、不采用**。所以：另一个酒馆标签页在中间追加/编辑的消息、被改写的本轮用户消息、文字日期都相同但不是本次任务写入的消息，都不会被删除或当作本次结果。
- 清理只从**当前**聊天里移除已证明属于本次任务的消息；聊天头部与元数据（变量等）和其他所有消息保持酒馆现状，不会用生成前的整份备份覆盖。重新生成备选后，原回复从备份放回当前聊天。
- 比对的是酒馆**实际保存**的文字（角色、名字、正文、日期），不是你发送的原文，因此宏、正则、提示词转换不会造成误判。
- 页面报告完成后，服务器还会读回聊天文件，核对上面的归属证明、回复位置和回复哈希，确认 ST 已保存后才向 Telegram 报告成功；仅「文件与页面最后保存不一致」（保存延迟）会短暂重试。
- 浏览器失联（心跳租约过期）、生成超时且页面无法确认停止、或服务端关闭时，结果记为「**无法确认**」：不回滚、不采用、不自动重试，也不提供重试按钮；Telegram 会提示用 `/last` 或酒馆页面核对。迟到的完成/失败报告会被识别并忽略，不会重复应用。
- 生成超时计时从中继页面领取任务时开始，而不是入队时；超时会先请求页面停止，页面确认后才处理聊天。
- 桥接**不会自动重试**失败的生成（旧文档里「自动刷新并重试」已不再适用）。仅在页面确认失败、且能证明聊天里多出的只有本次任务写入的用户消息时才会移除这条消息，随后可点「重试生成」，不会产生重复回合；证明不了时给出「无法确认」，不删除也不重试。

**空回复 / 没有可用回复（不会再用上一轮的回复顶替）**

- 现象与原因：SillyTavern 1.18.0 在**流式**生成开始时就把一条空的角色消息推进聊天，回复为空时这条空消息会一直留着。旧版本（页面 1.3.0 + 旧服务端）在生成后「向前找最近一条**非空**的角色消息」，于是把**上一轮的回复**当作本轮结果发给 Telegram（也包括重新生成时更早一轮的回复）。这一点已在隔离环境里用旧版代码复现。
- 现在：结果只看**本次任务自己产生的消息**（按位置和归属标记，不比较文字）。空白、仅空白字符、完全没有角色消息、ST 什么都没做（包括重新生成时原回复原封不动）都会报告「本次生成没有返回可用的回复」，**不使用上一轮的回复**，也不把旧回复记录成新一轮（不带新的 turn / swipe 标记）。
- 清理：只有在已证明归属时才删除本次任务自己写入的消息（用户消息 + 空的角色消息），聊天恢复到发送前，此时才提供「重试生成」；备选/重新生成时原回复（包括它的备选和选中项）从备份放回。证明不了（例如另一个标签页在中间写过聊天）则保持「无法确认」，不删除、不重试。
- 回复在 ST 里不是空白、但规范化后没有可显示的正文（例如只有「角色名：」前缀）：保留在酒馆里，不删除，轮次记录指向**这条新消息**，并明确告知「没有可显示的正文」。
- 与旧文字完全相同的**真正新回复**仍然成功（判断依据是归属与位置，不是文字是否不同）。
- 停止（/stop）在第一个 token 之前：ST 会留下一条空的角色消息，现在算作干净的「已停止」并清理自己写入的消息，而不是「无法确认」。
- `/last` 只读显示，并明确区分三种尾部：✅ 已完成（尾部是正常回复）、⏳ 用户消息还没有角色回复、⚠️ 尾部是一条空的（或只有空白的）角色消息（这次生成没有可用回复）。空尾部不会把更早的回复当作「当前结果」；如果它前面没有对应的用户消息，更早的一轮只会出现在「下面是更早的一轮，不是这次的结果」标签之下。撤销 / 撤回 / 编辑同步 / 重新生成仍使用原来的共享分析，语义不变。
- 简化/增强模式：模型返回空内容同样报告为没有可用回复（此前也不会保存，也不会用旧回复）。
- 服务端单独更新即可挡住「用上一轮回复顶替」；中继页面 1.4.2 额外能把「ST 没有改动原回复」的重新生成识别为无变化（旧页面 1.4.1 下这种情况会显示为「无法确认」，仍不会使用旧回复）。

**重发与重启**

- Telegram 重复投递同一条消息（按 账号 + Telegram 对话 + 消息 id 判定）不会再次生成；主动点「重试生成」、`/redo` 或重新发送一条新消息不受影响。
- 插件启动时，上次进程遗留的「进行中」回合会被标记为 `interrupted`（重发更新时提示结果无法确认，不会自动重新生成）；遗留的重新生成回合恢复为已完成。

**撤回与编辑前的末尾校验**

- `/revoke` 与编辑同步在会话锁内核对：酒馆当前聊天末尾仍必须是记录下来的那一轮（回复指纹一致），否则不改任何内容，并提示冲突。酒馆网页或其他设备上继续/修改过聊天后，请用显式的 `/undo` 删除最后一轮。
- `/undo [n]` 语义不变（删除酒馆最后 n 轮），但只会把「末尾确实被删除」的桥接记录标记为已撤回。

**验证与已知限制**

- 自动化测试覆盖服务端、路由和真实的 `web-relay.js`（以 ES 模块方式加载，对着模拟的 ST 页面运行，模拟行为按已安装的 SillyTavern 1.18.0 源码：流式空回复保留为空消息、重新生成先移除上一条回复），包括「另一标签页在中间追加/编辑消息」「文字相同但不是本次任务写入」「重新生成备选」等归属场景。但模拟的 ST 行为依据 SillyTavern 1.15.0 源码（`stopGeneration`、流式停止保留已生成部分、发送时先保存用户消息），**不等同于真实浏览器 + 真实 ST**。部署后请按下方清单在真实环境验证一次。
- 校验 UI 扩展语法请把 `web-relay.js` 复制成 `.mjs` 再 `node --check`，或直接跑模拟测试：对带 `import` 的 `.js` 文件直接 `node --check` 曾放过一处会破坏浏览器加载的注释错误。
- 真实环境验证清单：① 发一条长回复，生成中点按钮或发 `/stop`，确认 ST 页面真的停止、聊天保留部分回复；② 在回复开始前立刻 `/stop`，确认聊天里没有残留的用户消息；③ 生成中关掉中继页面，确认 Telegram 提示「无法确认」且不会重复生成；④ 停止后在酒馆里确认部分回复可正常继续。
- **读后写并非原子**：酒馆保存接口没有比较并交换。桥接清理前会读取当前聊天并完成全部校验，但在「读取」到「保存」之间的几毫秒里，如果另一个标签页恰好保存，仍可能被覆盖；归属证明（页面空闲、文件必须等于页面最后保存）只是把这个窗口变得很小，不能说完全消除。酒馆自身的保存同样会用页面内存整份覆盖聊天文件，这是酒馆固有行为。
- 简化/增强模式生成结束时仍用生成前读取的聊天快照写入（此前就是这样，未改动，不在网页中继工作流内）；备选/重新生成的写入已改为重新读取并校验聊天未变化。
- 生成期间的 `/compress`、设置类命令仍在更新循环内等待完成（未改动）。

## 路径与端口

- 路由前缀：`/api/plugins/st-im-bridge/*`
- `GET /probe` 仅确认插件路由存活；`GET /health` 返回数据库、Bot 和网页中继的聚合健康状态，不包含 token、账号名或错误详情。
- 默认 ST 内部回调地址：`http://127.0.0.1:8000`。如 ST 端口不是 8000，启动 ST 前导出环境变量：
  ```sh
  export SILLYTAVERN_INTERNAL_BASE_URL=http://127.0.0.1:<port>
  ```
- 如果 SillyTavern 开启了 `basicAuthMode`，请给 SillyTavern 容器设置与 `config.yaml` 中 `basicAuthUser` 一致的环境变量：
  ```sh
  SILLYTAVERN_BASIC_AUTH_USERNAME=<用户名>
  SILLYTAVERN_BASIC_AUTH_PASSWORD=<密码>
  ```
  插件只在内存中生成内部请求所需的 Basic Auth 请求头，不会把这两个值写入插件数据库。

## 多账号

每个 SillyTavern 用户（`req.user.profile.handle`）对应独立的 bridge 账号、独立的 bot token、独立的会话状态与压缩配置。管理员可以查看/启停他人账号的 bot。

## 鉴权

复用 SillyTavern 自身的登录态：所有路由位于 ST `requireLoginMiddleware` 之后。

写操作（非 `GET`/`HEAD`）必须带 `x-csrf-token` 头 —— ST 的 `csrfSynchronisedProtection` 中间件对 plugin 路由也生效，**无法 opt out**。前端可先 `GET /csrf-token` 获取并缓存，403 时清缓存重试一次（UI 扩展已经实现了这套逻辑）。

## 端到端验证

1. 启用 plugin，重启 ST，确认日志出现 `[st-im-bridge] init complete`。
2. `curl --cookie <ST 会话 cookie> http://localhost:8000/api/plugins/st-im-bridge/probe` 返回 204；访问同前缀的 `/health` 应返回 `healthy` 或可解释的 `degraded` 状态。
   > 提示：cookie 含登录态，避免直接粘贴到 shell 命令行（会进 history）。建议把 cookie 写入受限权限的文件用 `--cookie @cookies.txt` 读入，或先 `read -s COOKIE` 再 `curl --cookie "$COOKIE" ...`。
3. 安装 UI 扩展，打开抽屉，填入 Telegram bot token，点击「保存 Token」「启动」。
4. 在 UI 内点「生成绑定码」，到 Telegram 私聊 bot 发送 `/bind <code>`；绑定成功后该 TG 账号即可使用 `/help`、`/chars`、`/now`、`/compress`、`/cmodel` 等命令（配对码 5 分钟有效，单次使用，详见 `PROJECT_HANDOVER.md`）。

## 数据

SQLite 数据文件位于 `<plugin 根目录>/data/app.db`（启用 WAL，运行后会附带 `app.db-wal` / `app.db-shm`，备份时三个一起复制）。表结构包含 `accounts`、`account_configs`、`bind_codes`、`active_sessions`、`recent_sessions`、`turn_records`、`history_sync_*`、`external_identities`、`app_metadata` 等，由 `ensureCurrentSchema(db)` 幂等 `CREATE IF NOT EXISTS` + `ALTER` 维护。

### Mac mini 无头中继远程控制

Telegram 管理员可用 `/relay status`、`/relay refresh`、`/relay start`、`/relay stop` 和 `/relay restart` 管理专用无头浏览器。`refresh` 在未配置控制器时也能刷新当前在线页面；其余操作需要在 Mac mini 的 UI 扩展仓库 `relay-runner/` 部署控制器。

Tower 的 SillyTavern 容器需要以下环境变量，Token 必须与 Mac mini 钥匙串中控制器 Token 相同：

```text
RELAY_SUPERVISOR_URL=http://MAC-MINI-LAN-IP:38712
RELAY_SUPERVISOR_TOKEN=你的随机控制器Token
```

控制器只接收固定操作，不接收任意 shell 命令。生成失败时桥接不会自动重试，也不会在浏览器仍可能生成时改动聊天记录，详见「停止生成、结果一致性与重发」。

升级说明：`turn_records` 新增状态 `cancelled` / `interrupted` / `uncertain`（仅新增取值，无需迁移）和一个索引 `idx_turn_records_client_turn`（`CREATE INDEX IF NOT EXISTS`，向后兼容）。降级回旧版本后，这些新状态的记录会被旧版本当作普通记录读取，不影响聊天数据。

⚠️ **Telegram bot token 存储安全**：默认情况下 `account_configs.telegram_bot_token` 以明文存储；若在 SillyTavern 环境变量中配置 `IM_BRIDGE_TOKEN_SECRET=<随机密钥>`，插件会使用 `AES-256-GCM` 对新增与既有明文 Token 自动透明加密落盘（`enc:v1:...`）。仍建议将 `data/` 目录权限收紧（`chmod 700`），勿将整个 plugin 目录直接打包外传。

## 许可

MIT
