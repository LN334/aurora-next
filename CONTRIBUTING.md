# 参与开发

**简体中文** · [English](CONTRIBUTING.en.md)

## 环境

Windows 10 / 11，Node.js 24 或更新版本（CI 用 24；Node 22 自带的 npm 10 读不了现有 lock）。国内网络建议在项目根目录建 `.npmrc`：

```ini
registry=https://registry.npmmirror.com
electron_mirror=https://npmmirror.com/mirrors/electron/
```

## 常用命令

```bash
npm ci             # 按 lock 装依赖，postinstall 跑 patch-package 并补齐 vendor/ 的酷狗依赖
npm install        # 增删依赖后重装；Node 24 自带的 npm 11 会改写 package-lock，改用 npx npm@10 install
npm run dev        # Vite 热更新 + Electron 窗口
npm run typecheck  # 主进程与渲染层两份 tsconfig 的类型检查
npm test           # node --test
npm run vendor:deps # 单独补齐 vendor/KuGouMusicApi 的运行时依赖（打包要用）
npm run dist       # 打 Windows 安装包到 release/
```

提交前 `npm run typecheck` 与 `npm test` 必须全绿。

## 目录

| 路径 | 职责 |
| --- | --- |
| `electron/` | 主进程：窗口、协议、平台接入、下载、更新、SMTC |
| `src/` | 渲染层：页面、组件、状态、样式 |
| `src/library/` | 本地曲库与音源抽象 |
| `native/smtc/` | 系统媒体控件宿主（.NET） |
| `vendor/` | 随包分发的第三方服务（酷狗接口） |
| `scripts/` | 构建与打包脚本 |
| `docs/COPY.md` | 界面文案规范，改文案前先读 |

## 代码约定

- 界面文案照 `docs/COPY.md`。中文全角标点，按钮与标签不带句号。
- 本地曲库与在线音源分开：在线歌不进 `library` store。
- 平台差异收在 `electron/<平台>/` 内部，不让上层知道上游细节。
- 新增平台按 `src/library/source.ts` 与 `src/player/driver.ts` 两处接缝接入。
- 不引入需要原生编译的新依赖；已有的 `native/smtc` 是唯一例外。

## AI 辅助开发

允许使用 AI 工具参与编程，包括代码生成、补全、重构与文档撰写。工具的使用不改变责任归属：以自己的名义提交的代码，无论由谁书写，均由提交者承担与手写代码相同的审查、测试与维护责任。

使用 AI 工具时须满足以下条件：

1. **可运行。** 提交前在本地完成 `npm run typecheck`、`npm test` 与 `npm run build`；改动涉及界面或播放链路的，实际启动应用确认行为。不接受生成后未经运行的代码。
2. **可解释。** 提交者能说明改动的原因、影响范围以及出问题时的回退方式。无法解释的生成代码不合并。
3. **无抄袭。** 不得在未注明出处与许可证的情况下粘贴其他项目的代码；不得引入与本项目（MIT）许可证不兼容的实现；不得将他人代码作为原创提交。参考外部实现时，在提交信息或注释中标明来源。
4. **无伪造。** 不得编造测试结果、复现步骤、依赖版本或上游接口行为。未经验证的部分应在 PR 描述中标明为未验证，而不是以确定语气陈述。
5. **有披露。** 在 PR 描述中说明 AI 参与的范围，例如生成初稿、辅助重构或仅做补全。披露本身不影响评审标准。

以上条件同样适用于文档、配置与构建脚本的改动。

## 提交

- 一次提交只做一件事；提交信息用 `feat:` / `fix:` / `chore:` / `docs:` 前缀，正文说清为什么。
- 不要提交 `dist/`、`release/`、`node_modules/` 与日志。

## 发布

推标签即出包，`release.yml` 会构建安装包，并把 `CHANGELOG.md` 里对应版本的段落写进 Release 正文：

```bash
# 1. 改 package.json 的 version，在 CHANGELOG.md 顶部补该版本的段落
# 2. 提交后打标签
git tag v0.17.0
git push origin v0.17.0
```

标签必须与 `package.json` 的 `version` 一致，对不上工作流会直接失败。补发旧版本可以在 Actions 里手动跑 Release 工作流并填标签。

## 安全

漏洞请按 [SECURITY.md](SECURITY.md) 的渠道报告，不要在公开 issue 中贴可利用细节。

参与讨论与提交请遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
