---
status: accepted
date: 2026-10-19
implementation: implemented
---

# 用仓库内声明与运行时注入承载按仓库的 Git/GitHub 账号

用户需要同时访问多个仓库，且不同仓库使用不同的 Git/GitHub 账号，不能依赖全局登录态。方案把账号归属收敛到仓库自身：仓库内一份被 Git 忽略、可选、单行的 `.ghswitch` 记录该仓库使用的 GitHub 登录名；账号目录沿用 `${XDG_CONFIG_HOME:-$HOME/.config}/gh-profiles/<登录名>`。声明由 `configure-gh-account` skill 写入，独立插件从会话仓库读取声明。

提交身份与 HTTPS 推认证由仓库本地 Git 配置承担。Codex 使用项目的 `.codex/config.toml`。Station 的账号解析读取会话创建时的工作目录，直接读取该目录的 `.ghswitch`，不执行 Git、不校验忽略状态。配置时仍应将声明加入忽略规则。原生 Bash 每次调用、侧栏终端创建以及 Home Repo 的 Issue 查询和创建共享该规则，通过子进程的 `GH_CONFIG_DIR` 选择账号目录，并清除会优先用于 GitHub.com 的 `GH_TOKEN` 与 `GITHUB_TOKEN`。单次命令的 `workdir` 和 `cd` 决定命令在哪运行。标准链接 worktree 缺少声明时从 `.git` 文件定位主工作区并沿用其声明。没有有效声明时沿用继承的环境。有效声明始终决定账号目录，目录缺失或凭据无效时由原命令报告认证错误。

`dsh-station-github-account` 从 0.1.1 起独立提供账号解析，在启用期间为 Bash 和新建终端注入会话账号。Station 不再强制替换执行器，未启用插件时沿用原环境。旧版 Station 已提供同名服务时插件仅替换其解析方法。Home Repo 插件通过可选的 `stationGitHubAccount` 服务复用解析。环境只作用于对应的子进程。官方 Forge 侧栏使用服务端的 GitHub CLI 配置。早期设计在 Deck 中用 `BASH_ENV` 做注入，历史取舍见[原始规格](../specs/repo-git-account/spec.md)。配置与验证流程以[随包技能](../../skills/configure-gh-account/SKILL.md)为准。
