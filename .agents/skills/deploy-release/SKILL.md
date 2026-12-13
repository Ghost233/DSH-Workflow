---
name: deploy-release
description: 发布 Ghost DSH Station 正式版，核验手动版本与 Ghost233 身份，推送 tag，并跟踪 GitHub Actions 编译、打包和上传 Release。仅在用户明确要求正式发布时使用；编辑此流程不触发发布。
disable-model-invocation: true
---

# deploy-release

正式发布由 `scripts/release.sh` 推送 `macos-vX.Y.Z` 附注 tag，触发 `.github/workflows/macos-app.yml`。Actions 在 macOS ARM64 runner 编译、签名、打包并上传 Release 草稿；本地验收通过后再公开。发布流程只构建产物，版本、签名、包结构、插件本体和哈希核对属于打包门禁。

## 发布步骤

1. 确认仓库为 Ghost233/DSH-Workflow，且用户已明确要求正式发布。编辑技能、脚本或 workflow 只完成编辑与本地验证，不据此发布。
2. 由人按下方规则确定版本，同步启动器 package.json、package-lock.json 和 Flutter pubspec.yaml。审查变更并提交到 main，保留用户未提交文件；核对本地 main、origin/main 和实际远端 main 指向同一完整提交，只允许 fast-forward 同步。
3. 运行 `scripts/release.sh --dry-run`，展示版本、tag 与完整提交。通过后在已有发布授权内运行 `scripts/release.sh` 推送 tag；它不自动 bump、提交或推送 main。
4. 按 tag 和完整提交定位 `macos-app.yml`，按下方“按变更验收”复核证据，只补缺失的相关检查。记录命令、提交、运行环境、结果与未覆盖范围。
5. Actions 构建并校验发布资产，上传草稿。必需检查失败时保留证据与草稿，按失败恢复处理。先区分构建错误、测试环境受限和产品缺陷。不要把权限拒绝记作通过，也不要因无关检查受阻重跑全部流程。
6. 用户要求转正时，核对发布 tag、Actions 源提交、草稿资产及相关验收。通过后以 Ghost233 执行 `gh release edit <tag> -R Ghost233/DSH-Workflow --draft=false`，回读正式状态和资产。若仅要求打包则保留草稿。

## 按变更验收

- 以最近正式版至目标 tag 的差异确定范围。复用相同源码、依赖、工具链和测试条件下已有的有效结果。复用时注明来源。后续提交的结果不能替代原 tag 的验收。
- 改动网关、认证、端口或启停时，检查修改的界面和实际服务链路，包括端口冲突、认证隔离、重启及停止释放。涉及进程管理时检查受管子进程退出和无关进程存活。仅当改动涉及终端、插件交付或其公共依赖时补相应用例。
- 仅改文档或发版工具时检查对应文档、脚本和模拟发布流程。运行时大版本升级或公共架构变动影响多个模块时，说明扩大范围的依据，按仓库规则获得授权后运行完整回归。
- 转正默认复核 Actions 的签名、打包及哈希记录，不重复本地制作 DMG。需要本机 Apple 构建时，先从 Home Repo 定位 `scripts/with-flutter-xcode.sh`，在普通工作区权限下按[构建说明](../../../macos-launcher/README.md#本机-swiftpm-沙箱兼容)包住原命令。缺少入口时先核对工程位置。
- 进程验收优先使用子进程句柄、服务记录和目标端口，只核对本次实例的进程。遇到沙箱拒绝时先检查入口、依赖和必要性，避免全机扫描或为无关步骤申请完整权限。

Actions 不运行 CI、单元、集成、smoke、运行时验收或独立类型检查任务，也不启动 Host。构建脚本按锁文件装配官方 npm Web 运行时，并验证和装配同版本的官方 ARM64 Desktop。Desktop 和 Web 共用 Station 管理的 Host。仓库保留发布工作流，普通 push 和 PR 不触发测试。

## 身份与执行边界

在 DSH-Workflow 仓库目录执行，沿用 Station 注入的 `GH_CONFIG_DIR`。先在普通沙箱运行 `gh api --hostname github.com user --jq .login`。

- 返回 `Ghost233` 时直接执行任务。同一仓库、同一认证环境下的连续查询复用核验结果，切换环境或执行发布写操作前重新核验。
- 仅当查询成功且明确返回其他账号时，先检查 `GH_TOKEN`、`GITHUB_TOKEN` 是否覆盖身份（只检查是否设置）。有覆盖时停止并报告冲突。无覆盖时才在该仓库的独立 `GH_CONFIG_DIR` 下执行一次 `gh auth switch --hostname github.com --user Ghost233`，再核验。缺少独立配置目录或仍不匹配时停止，避免切换全局账号。
- 请求超时、TLS 错误或服务端临时故障时，在原权限下有限重试同一查询。身份未知时停止后续操作，不切号。

### 只读命令白名单

以下查询在普通沙箱直接执行，不预先申请提权，不拼接切号或写操作。仅在实际遇到沙箱拒绝时，针对被拒绝的操作按需申请权限。

- 身份核验使用上面的 `gh api` 命令。
- Actions 使用 `gh run list`、`gh run view`、`gh run watch`，Release 使用 `gh release list`、`gh release view`。显式指定 `-R Ghost233/DSH-Workflow`。
- REST 查询仅限 `gh api` 对 `repos/Ghost233/DSH-Workflow/actions/runs`、`actions/jobs`、`releases` 及其子路径的 GET 请求。禁止附带请求体或使用会隐式改为 POST 的参数。

账号切换、推送、取消或重跑任务、编辑和公开 Release 均不在只读白名单内，按已有授权范围执行。Git 远端操作使用已核验的 gh credential helper，单独确认实际 Git 凭据属于 Ghost233，origin 必须是本仓库 HTTPS 地址。

Actions 使用本仓库内置 `GITHUB_TOKEN` 和 `contents: write` 权限上传，不切换本机 gh 账号，不注入个人凭据。工作流只接受发布 tag，核对仓库、ARM64、checkout 提交和版本，再构建该提交。

发布不安装或运行本机应用，不切换现有服务。发布后的资产下载、重新计算哈希、安装和运行，均需用户另行明确要求。

## 失败恢复

| 失败点 | 保留状态与下一动作 |
| --- | --- |
| 分支、工作树、身份、版本或同步检查 | 修复原错误；不创建 tag，不 stash 或覆盖用户文件。 |
| tag push 失败 | 保留本地 tag。核对远端没有该 tag 后，用 `scripts/release.sh --retry-tag` 重推同一 tag，不移动 tag。 |
| tag 已在远端 | 跟踪同一提交的既有 Actions run，不重推 tag。 |
| 本地验收失败或 Actions 编译、打包失败，尚无正式资产 | 取消仍在运行的另一侧并等待退出，核对草稿和远端状态并保留原始失败。输入未变的临时环境故障可重跑原 run；源码修复使用下一个人工确定的版本，不移动 tag。 |
| Release 创建失败或资产不完整 | 先核对远端；不覆盖同版本 DMG。按下方回滚规则撤回并作废该版本，以人工确定的下一个版本重新发布。 |

## 完成验证

按 tag 对应的完整提交定位运行：

```sh
gh run list -R Ghost233/DSH-Workflow --workflow macos-app.yml --commit <发布提交>
gh run watch <run-id> -R Ghost233/DSH-Workflow --exit-status
gh release view macos-vX.Y.Z -R Ghost233/DSH-Workflow --json tagName,isDraft,isPrerelease,tagCommitish,assets,url
git ls-remote origin 'refs/tags/macos-vX.Y.Z^{}' refs/heads/main
```

完成条件：

- Actions 对应发布 tag 和完整提交，结论为 success；运行日志只含编译、签名、打包和上传。
- Release 非草稿、非预发布；tag 与发布提交中的启动器版本一致。
- 远端含该版本 ARM64 DMG、manifest.json 和 SHA256SUMS，大小均大于零。
- Actions 日志中的 manifest 绑定相同 tag、版本和 sourceCommit。`pluginPayload` 覆盖随包交付的 `startup: true` 插件，版本和 Git 提交一致，交付摘要及打包哈希校验通过。
- 发布清单中的 `desktopPayload` 包含同版本的 Desktop、官方安装包来源和 SHA-512，以及适配后的 ASAR SHA-256。
- 推送前按步骤 2 核对 main。转正时核对本地 tag、远端 tag、Actions 和清单指向同一提交，验证该提交仍在发布分支历史上。保留后续提交，不移动 tag。

缺少证据时保持未完成。读取遇到瞬态网络错误时重试同一读取，不创建第二次发布。发布后默认仅读取远端状态、日志和资产元数据。

本地流程回归：`python3 -B scripts/test_release.py` 使用临时仓库和模拟 CLI，不访问 GitHub。Shell 检查为 `bash -n scripts/release.sh scripts/build-release.sh scripts/build-local-release.sh scripts/publish-release.sh`。这些本地检查不放入 Actions。真实包预检可用 `scripts/build-release.sh --app-path <本次已构建的.app> --output-dir <空目录>`，保留既有产物。

## 插件随包交付

`project-plugins.json` 和生成的锁文件确定随包组件的版本。构建交付这些组件的本体、生产依赖和内容摘要。DSH profile 管理的插件只随包交付默认检查名单 `default-startup-plugins.json`。验证固定组件的本体和摘要，并核对默认名单已打入应用。

标准 App 构建调用 `macos-launcher/bundle-plugins.mjs`。`scripts/build-release.sh` 在创建 DMG 前重新验证全部文件、插件入口和来源，`scripts/publish-release.sh` 再核对发布 manifest 的完整插件记录。已有 App 只有清单、缺少本体或摘要时，同样不能通过打包门禁。

涉及随包交付或运行时装配变更时，在独立目录复制 `macos-launcher/package.json` 与 `package-lock.json`，执行 `npm ci --include=dev --ignore-scripts` 准备与候选版本一致的测试工具。使用候选资源和该目录按影响选择交付回归，以下为完整命令：

```sh
export DSH_TEST_RUNTIME_ROOT="/绝对路径/隔离测试依赖目录"
NODE_PATH="$DSH_TEST_RUNTIME_ROOT/node_modules" \
DSH_SERVICE_TEST_RESOURCES="/绝对路径/候选.app/Contents/Resources" \
node scripts/run-project-tests.mjs macos-launcher/runtime/plugin-build.test.mjs macos-launcher/runtime/plugin-payload.test.mjs macos-launcher/runtime/desktop-profile.test.mjs macos-launcher/runtime/startup-plugins.test.mjs macos-launcher/runtime/web-host.test.mjs macos-launcher/runtime/web-service-integration.test.mjs macos-launcher/runtime/web-packaged-host.test.mjs
python3 -B scripts/test_release.py
```

完整回归获准后，用候选资源执行下列 Flutter 验收。定向验证选用相关测试文件。`DSH_TEST_NODE` 与 `DSH_TEST_NODE24` 指向本次同版本的独立 Node 文件，路径不得含空格；`DSH_LAUNCHER_TEST_PORT=0` 使真实 Web 验收分配临时端口，避免占用现有服务端口。 Web 停止确认与终端输入恢复是独立场景。仅验收 Web 时选 `Web keeps its authenticated instance`，涉及终端时同时运行 `Terminal stream through Web`，单独报告结果。

```sh
candidate_resources="/绝对路径/候选.app/Contents/Resources"
candidate_node="/绝对路径/无空格目录/node"
(cd macos-launcher/flutter && \
  DSH_SERVICE_TEST_RESOURCES="$candidate_resources" \
  DSH_TEST_NODE="$candidate_node" DSH_TEST_NODE24="$candidate_node" \
  DSH_LAUNCHER_TEST_PORT=0 \
  "${FLUTTER_BIN:-flutter}" test --no-pub --concurrency=1)
```

涉及插件交付变更时，验收覆盖全新 profile、旧测试链接升级、应用目录迁移和用户主动停用。真实 Host 必须报告固定插件为 `loaded`，实际版本和解析路径来自随包目录；只看到清单、依赖声明或文件存在均不足以验收。插件的界面验收还须打开对应侧边栏和设置入口，保留观察结果；已主动停用的插件保持停用。

运行端从已验证的应用目录部署插件，备份旧包和 profile 声明，保留配置与凭据。部署不下载依赖、不执行包管理器。发布本身仍不安装应用或切换现有服务；真实应用安装及运行需要已有的明确授权。上述本地回归和运行验收不放入 Actions。

## 发布版本号规则

本节是 Ghost DSH Station 版本发布纪律的权威来源。

### 版本权威

- 版本号的唯一权威来源是 `macos-launcher/package.json` 的 `version` 字段，使用纯 `x.y.z`。`macos-launcher/package-lock.json` 的顶层与根包版本，以及 `macos-launcher/flutter/pubspec.yaml` 的 `version` 字段必须完全一致。构建号（`CFBundleVersion`）由打包流程使用同一应用版本注入。`dsh-runtime.json` 的 DSH 固定版本与应用版本独立。
- 版本号由**人**在每个发布工单的实施中手动递增；禁止 CI 或脚本自动推导、自动 bump。
- 应用内读取当前版本必须来自打包信息（Info.plist / package_info_plus 等派生值），不得硬编码。

### 递增规则

每次正式发布以最近一次正式版本为基准，先将 `patch` 加 1，再从右向左连续按十进制进位。`patch` 和 `minor` 每满 10 向左进 1，各自保留个位。`major` 可以是多位数。典型例子为 `0.4.9 → 0.5.0`、`0.9.9 → 1.0.0`。

旧版本的 `minor` 或 `patch` 已超过 9 时，同样先加 1 再连续进位，例如 `0.9.10 → 1.0.1`。

检查更新时使用标准 SemVer 比较，包括以前发布的版本。

### tag 规则

- tag 格式为 `macos-v<x.y.z>`（例如 `macos-v0.1.0`）。
- tag 与 `macos-launcher/package.json` 必须**严格相等**；`scripts/release.py` 校验 `macos-v` + 版本，`scripts/build-local-release.sh` 与 `scripts/publish-release.sh` 再次核对版本与 manifest，不一致即失败，不允许人工绕过。

### 回滚规则

- **版本号绝不重用。** 同一版本号不得对应两个不同的 DMG（保护 sha256 校验信任链）。
- 错误发布的撤回流程：
  1. 删除对应的 GitHub Release；
  2. 删除对应 tag（`git push origin :refs/tags/macos-v<x.y.z>` 及本地删除）；
  3. 该版本号作废，永不再用；
  4. 修复问题后，按递增规则以**下一个版本号**重新发布。
