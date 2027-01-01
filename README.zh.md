<p align="center">
  <img src="assets/banner.svg" alt="OpenCode Free Unlimited" width="100%">
</p>

<p align="center">
  <a href="README.md"><img alt="English" src="https://img.shields.io/badge/English-555?style=flat-square"></a>
  <a href="README.ru.md"><img alt="Русский" src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-555?style=flat-square"></a>
  <a href="README.de.md"><img alt="Deutsch" src="https://img.shields.io/badge/Deutsch-555?style=flat-square"></a>
  <a href="README.es.md"><img alt="Español" src="https://img.shields.io/badge/Espa%C3%B1ol-555?style=flat-square"></a>
  <a href="README.zh.md"><img alt="中文" src="https://img.shields.io/badge/%E4%B8%AD%E6%96%87-2f81f7?style=flat-square"></a>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-2.8.0-orange">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-green">
  <img alt="OpenCode Desktop" src="https://img.shields.io/badge/OpenCode-Desktop-6c5ce7">
  <img alt="plugin API" src="https://img.shields.io/badge/plugin%20API-1.22-blue">
  <img alt="platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey">
</p>

**OpenCode Free Unlimited** 是一个用于 [OpenCode Desktop](https://opencode.ai) 的本地插件，让免费模型用起来像无限一样：当当前 OpenCode 账户的免费额度用完时，插件会切换到下一个已登录的账户，并**在同一个聊天中继续**；如果关闭了单聊天模式，则会在带紧凑摘要的新聊天中继续。可一键操作，也可全自动。

> 一个插件文件夹，不使用代理、外部服务器或遥测。一切都在 OpenCode 内使用你自己的已登录账户运行。

---

## 功能

- **单聊天模式（默认）** — 遇到免费额度限制时切换账户，为该聊天分配新的原生会话亲和标识，并重试同一个请求：同一个聊天、同一条消息、同一段历史。
- **智能冷却跟踪** — 冷却结束时间取自最可靠的来源：错误中的重置时间（`resetsAt` 或类似 “They reset at 21:00” 的文本）、学到的每日重置时间、账户的实际恢复历史，或配置的备用估算。`retryAfter` 故意不使用（网关会随机抖动它）。
- **“所有账户都在冷却”对话框** — 单聊天模式下绝不会自动打开新聊天。没有可用账户时，会显示窗口说明冷却中的账户数量、最近的重置时间及账户，并提供 **添加账户…**；重试次数用完后还会出现 **重试**。
- **添加账户与重复检查** — 使用官方 OpenCode 设备码登录。如果账户已在列表中，会恢复之前的当前账户并删除重复的凭据。
- **上下文指示器** — 输入框上方的按钮显示上下文使用率（`OpenCode Free · 50%`）。
- **界面语言** — 可在插件设置中选择：自动（跟随 OpenCode）、English、Русский、Deutsch、Español、中文。
- **状态摘要与通知** — 设置中显示“可用 / 冷却中 / 最近重置”；系统通知可关闭。
- **备用摘要**（仅 `singleChat: false`）— 新聊天会收到紧凑摘要（目标、状态、最近轮次、文件、git），而不是全部历史记录。
- **本地且透明** — 可读的 TypeScript 源码、纯文本 `reset-limit.log`，除正常的 OpenCode 请求外不会向外发送数据。

## 工作原理

1. 遇到 `provider.free-limit` 时，当前账户会被标记为冷却中；重置时间来自错误、每日时间、恢复历史或备用估算。
2. 插件按 `settings.json` 中的顺序选择下一个首选账户，激活后等待模型目录刷新。
3. **单聊天路径：** 插件生成新的原生会话亲和 ID 并保存到 `state.json`，`model.request` 钩子会为该聊天的所有请求改写四个亲和请求头；`retry` 钩子让 OpenCode 重试同一个调用——不新建聊天。
4. 如果所有账户都在冷却，不会打开新聊天：界面会显示提示窗口，包含 **添加账户…**（重试次数用完后还有 **重试**）。
5. **备用流程**（`singleChat: false` 或手动切回旧模式）：创建带紧凑摘要的新聊天，副本保存到 `last-handoff.md`。
6. 成功响应后会清除冷却和重试计数，并学习实际恢复间隔。

## 环境要求

- 支持 GUI 插件 API **contract 1.22** 的 OpenCode **Desktop**（在 Desktop 2.x / CLI 2.7.0 上测试）。终端部分（`tui.tsx`）需要支持 `@opencode/plugin/tui` 的 CLI（2.7.0+）。
- 至少一个已登录的 OpenCode 账户；为了不间断切换，建议 3–5 个账户。

## 安装

1. 将插件文件夹放到 `~/.config/opencode/plugins/opencode-free-limit`（Windows：`%USERPROFILE%\.config\opencode\plugins\opencode-free-limit`）。文件夹必须包含 `plugin.toml`、`index.ts`、`init.ts` 和 `i18n.ts`；`tui.tsx` 与 `locales/` 会自动加载。
2. 也可以在 `opencode.json` 中声明：

```json
{
  "plugins": ["file:///C:/Users/you/.config/opencode/plugins/opencode-free-limit/plugin.toml"]
}
```

3. Windows 上可运行 `.\scripts\install.ps1` 辅助复制。
4. 重启 OpenCode Desktop 并确认信任提示。

## 设置（`settings.json`）

`settings.json` 是可选的；没有该文件时使用默认值。在界面中修改设置会自动写入该文件。

| 键 | 类型 | 说明 |
| --- | --- | --- |
| `accountOrder` | `string[]` | 首选轮换顺序（账户标签/邮箱）。 |
| `skipCredentials` | `string[]` | 要忽略的凭据 ID。 |
| `singleChat` | `boolean` | 在同一聊天中继续（默认 `true`）。`false` = 带摘要的新聊天。 |
| `notifyOnReset` | `boolean` | 重置后显示系统通知（默认 `true`）。 |
| `language` | `string` | 插件界面语言：`auto`、`en`、`ru`、`de`、`es`、`zh`。默认 `auto`。 |
| `cooldownMode` | `"smart" \| "learned" \| "estimate" \| "off"` | 冷却时间的确定方式。 |
| `cooldownMinutes` | `number` | 备用估算分钟数（默认 `480`，`0` = 不估算）。 |
| `handoffBudgetChars` | `number` | 摘要最大字符数（默认 `24000`）。 |
| `includeGitStatus` | `boolean` | 在摘要中包含 `git status` / `git diff --stat`。 |
| `maxAutoResetChain` | `number` | 自动连续重试上限。 |

## 使用

| 位置 | 操作 |
| --- | --- |
| 按钮 **OpenCode Free · NN%** | 上下文使用率 · *重置额度并继续* · *切换账户* · *账户 (N)* · *添加账户…* · *自动重置：开/关* · *设置与账户…* |
| 斜杠命令（GUI） | `/reset-limit [文本]` · `/rotate-account` · `/accounts` · `/add-account` · `/auto-reset on\|off` |
| TUI（`tui.tsx`） | `/rotate-account` · `/accounts` · `/auto-reset [on\|off]` · `/limit-status` · 底部上下文指示器 |
| 设置 | **设置 → OpenCode Free**：状态、摘要、账户、单聊天模式、冷却、语言、通知、完全禁用 |
| 自动重置 | 遇到 `provider.free-limit` 时切换账户并在同一聊天重试；所有账户都在冷却时显示提示窗口 |

## 文件

| 文件 | 用途 |
| --- | --- |
| `index.ts` | 服务器部分：`/reset-limit`、RPC、钩子、冷却、提示、账户轮换、重复检查。 |
| `usage.ts` | 从本地 OpenCode 数据库只读统计每个账号的消息、Token、缓存、限额、最近活动和 24 小时 / 5 小时用量。供 RPC `usage` 和 `/usage` 使用。 |
| `cooldown.ts` | 纯冷却逻辑（重置时间解析、模式）；测试见 `scripts/test-cooldown.ts`。 |
| `init.ts` | Desktop GUI：按钮、设置页、对话框、语言选择、toast。 |
| `i18n.ts` | 语言选择使用的内置语言目录（由 `locales/*.json` 生成）。 |
| `tui.tsx` | 终端界面。 |
| `locales/*.json` | 翻译（en、ru、de、es、zh）；修改后运行 `node scripts/build-i18n.mjs` 更新 `i18n.ts`。 |
| `plugin.toml` | GUI 清单（contract 1.22，store `auto-reset`）。 |
| `settings.example.json` | `settings.json` 示例。 |

## 故障排除

- **切换后聊天仍显示额度限制：** 单聊天模式下点击 *重置额度并继续* 或发送 `/reset-limit`。关闭单聊天模式时，请在续接聊天中继续。
- **账户被跳过：** 它正在冷却；账户列表会显示剩余时间和来源。可在冷却模式中选择 *仅估算* 并使用更小数值，或选择 *关闭*。
- **所有账户都在冷却：** 对话框会显示最近的重置时间；添加新账户后重新发送消息即可。
- **看不到插件：** 检查插件文件夹中是否有 `plugin.toml`、`index.ts`、`init.ts`、`i18n.ts`，并确认 `opencode.json` 中没有 `"-opencode-free-limit"`，然后重启 Desktop。
- **其他提供商需要代理：** 插件不会清除代理环境变量；设置 `HTTPS_PROXY`/`HTTP_PROXY` 和 `NO_PROXY=127.0.0.1,localhost,::1` 后完全重启 OpenCode 即可。

完整文档：[English](README.md) · [Русский](README.ru.md)。

## 许可证

MIT
