# 项目插件清单

以下信息来自当前工作区的包元数据及启动装配代码，版本表示本地引用版本。

## 当前维护的自研 DSH 插件

| 插件 | 版本 | 作用 | 源码 |
|---|---|---|---|
| `dsh-station-bridge` | 0.1.1 | 发布 DSH Web Host 的私有就绪记录，提供停机检查和模型授权 | [桥接源码](../macos-launcher/runtime/station-bridge.mjs) |

## 自有技能与项目集成组件

| 名称 | 类型 / 版本 | 作用与状态 | 位置 |
|---|---|---|---|
| `mattpocock-skills-zh` | 中文技能插件 / 0.1.8+codex.20261027155632 | Ghost233 维护的 Matt 技能中文翻译；DSH 通过原生技能文件服务加载，包含 `pr` 与需用户明确调用的 `retro` | [中文技能包](../vendor/mattpocock-skills-zh/.codex-plugin/plugin.json) |

## 第三方插件

| 名称 | 版本 | 来源与用途 |
|---|---|---|
| `dshmarket` | 1.73.19 | DSH 插件市场 |
| `dsh-context` | 0.84.1 | 上下文查看插件 |
| `dsh-cost-meter` | 1.9.64 | 费用统计插件 |
| `@nagi-ovo/dsh-visualize` | 0.1.9 | 可视化插件 |
| `dsh-better-sidebar` | 0.32.1 | 侧边栏插件 |
| `ghost-agent-sentinel` | 由 DSH profile 决定 | 通过 GitHub Release 资产安装的代理状态插件，Station 可更新已登记来源的安装包 |
| `dsh-streamfold` | 0.7.14 | 流式内容折叠插件 |
| `@michengai/dsh-archive-manager` | 1.3.5 | 会话归档管理插件 |
| `dsh-mermaid` | 0.4.5 | Mermaid 插件 |
| `dsh-live-compact` | 由 DSH profile 决定 | 通过 npm 安装和更新的压缩插件 |
| `@deepseek-ai/dsh-subagent-codex` | 与内置 DSH 一致 | 在 DSH profile 安装和管理的 Codex 子代理插件 |

表中的 npm 版本是仓库记录的参考版本。应用只携带[默认启动检查名单](../default-startup-plugins.json)，首次启动时将它复制到本机。你可以在 Station 的“插件 → 编辑启动检查名单”增删包名，也可以设为 `[]`。应用升级会保留本地名单。

Station 启动时检查本地名单中的包是否已安装，接受 DSH profile 中的任意版本。缺包时会列出补装命令。“插件”页显示当前版本与最新版本，并管理当前 DSH profile 中自研 npm 插件和已登记 GitHub Release Bundle 的更新。更新先独立下载、校验并暂存，不覆盖运行中的包，也不为更新停止或重启 DSH；下载显示阶段与实时进度，可取消、超时清理半包并重试。未开启项显示「开启」，已开启且有待生效新版显示「重启」，已开启且无待生效新版显示「关闭」；支持批量重启待生效的已开启插件。切换由 Host 自带整包关闭、安装、再开启并在失败时恢复原包、禁用状态和配置；宿主的其他配置和插件数据不改动。详见[插件暂存切换简化：原生 DSH 安装、来源持久化与待重启结果](analysis/2026-12-24-plugin-stage-simplify.md)，以及[早期暂存与单插件切换记录](analysis/2026-12-24-plugin-stage-switch.md)。

随包交付的 Git 和源码制品使用固定版本。

## 引用的自有 Codex 插件市场

Matt 技能只引用 `Ghost233/ghost-agent-market` 的中文插件目录，原样快照保存在 `vendor/mattpocock-skills-zh`，来源、完整提交和版本见 [来源记录](../vendor/mattpocock-skills-zh.upstream.json)。中文技能更新时从目标提交重新导入该目录并保留许可证，再验证技能在 DSH 中可发现。
