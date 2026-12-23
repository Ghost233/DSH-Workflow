# Station 插件暂存、单插件切换与取消下载

> 后续在分支 `feat/plugin-stage-simplify` 已移除手写锁文件改写，npm 使用 DSH 原生 `updateBundle`，来源记录与 restart-required 结果见[简化记录](2026-12-24-plugin-stage-simplify.md)。

日期：2026-12-24。分支：`feat/plugin-stage-switch`。

## 结论

Station 的插件更新改为“先独立下载校验暂存，再按用户操作只切换目标插件”。下载和状态检查不停止或重启 DSH；未开启的插件显示「开启」，已开启且有更新暂存的插件显示「重启」，已开启且没有待生效新版的插件显示「关闭」。批量重启只处理已开启且待生效的插件。插件仍通过自研 npm 与 GitHub Release 两种来源发现更新。

## 数据流与职责

1. `plugin-versions.mjs` 只读盘点已安装版本和可用最新版；GitHub Release 必须有有效大小和 SHA-256 才标记可更新。
2. `plugin-center.mjs` 在 Station 管理进程中维护待生效索引、下载任务和当前操作。下载只写入 `dataRoot/plugin-staging`，不改 profile 和 Host。
3. `plugin-download.mjs` 将响应流式写入私有 `.part` 文件，按已收字节更新进度；已知总长时给百分比，未知总长只报告已收字节。每收到有效数据重置无进展计时器；取消或超时立即中止请求，关闭文件并删除半包。完整下载后才校验大小、摘要（npm SRI / GitHub sha256）和 tar 中 `package/package.json` 的包名、版本、`dsh.bundle`。只跟随允许的 HTTPS 主机，拒绝明文或非默认端口跳转。
4. `plugin-staging.mjs` 用串行化、原子替换的 `index.json` 保存已验证记录；记录只引用私有暂存目录内的归档。移除记录不复用其字节安装；保留归档用于本地 file 依赖，残留归档不会自动回收。启动时清理 `.part` 与未完成索引临时文件。
5. `station-plugin-bridge.mjs` 在 DSH Host 内运行，只通过 Host `pluginManager` 操作。`station-bridge.mjs` 注入该模块并复用 Host 实例身份。

## 切换与恢复顺序

Station 只对当前 profile 内、声明为 npm Registry 或已登记 GitHub Release 的托管 Bundle 执行切换；不会安装任意 URL、修改 DSH 上游或操作日常 profile（验证用隔离 profile）。

1. 检查磁盘上的旧安装目录仍匹配 Host 当前版本，并将旧包备份为私有 tar。
2. 在 profile 文件锁内把 `package.json` 与 `pnpm-lock.yaml` 指向已验证的备份归档，避免 Host 的 pnpm remove/install 在策略检查时访问 registry。
3. 已开启时调用 `setBundleEnabled(name, false)` 并验证停止；随后 `removeBundle(name)`，再 `installBundle(archivePath, { enabled: false, expected: { name, version } })` 并验证安装版本和关闭态。
4. 目标应开启（原本已开启，或用户对已关闭且有待生效新版点击「开启」）时调用 `setBundleEnabled(name, true)`，要求 `application === 'applied'` 并验证版本、启用态；若 Host 提供 inventory，再检查匹配模块无失败、诊断或 disposed。原本关闭的普通暂存更新保持关闭，等待用户点击开启。
5. 成功后才把依赖声明和 pnpm 锁文件原子同步为持久规格：npm 使用精确版本并移除锁内本地 tar 引用；GitHub 使用规范 Release URL；本地 file 绑定保留暂存归档。随后删除备份和待生效记录。
6. 失败且已经改动安装时，恢复旧包、原依赖规格、锁文件和原启用状态；失败结果带 `rollbackAttempted`、`restored`、`rollbackError`。回滚本身失败不会谎报成功，保留备份证据。整个切换不触碰插件业务数据。

仓库旧 `profile-plugin-update.mjs` 仍保留为历史模块，但管理器不再调用；`update-plugins` 不再触发停顿确认、整机停止或退出后自动重启。

## 管理器命令与界面状态

`SERVICE_MANAGER_GENERATION = 12`。新增命令：`plugin-status`、`start-plugin-download`（参数 `targets[{name,version,source:'npm'|'github'}]`）、`cancel-plugin-download{name}`、`plugin-action{name,action:'enable'|'restart'|'disable'}`、`restart-pending-plugins`。动作失败经命令错误返回，Flutter 显示失败原因。

服务快照增加 `plugins`：`rows`、`busy`、`applying`、`operation`、`hostAvailable`、`checkedAt` 等。托管行包含 `managed`、`enabled`、`pending`、`stagedVersion`、`stagedSource`、`action`、`downloadAvailable`、`download`；下载对象包含 `phase`（`preparing`/`downloading`/`verifying`/`ready`/`cancelled`/`failed`）、`received`、`total`、`percent`、`error`、`code`、`version`、`source`。管理端同步校验整批目标后才一次性登记任务；取消立即标记取消并释放同名重试名额；动作和批量重启在任何等待前占用互斥状态，返回快照前先清除 busy。

Flutter 管理窗口用同一状态渲染下载阶段、已收字节/百分比、取消/重试、单项动作和批量待重启入口，不再使用旧“更新并重启 DSH”流程。

## 验证证据

以下均在隔离临时目录运行，未修改日常 profile，未发版、未推送、未提交。运行时测试用当前安装的随包 DSH `0.3.0-rc.5` 模块启动真实 Host；下载/来源测试用本机回环 HTTP 适配器模拟分段慢速、挂起和 registry/Release 元数据，没有访问生产插件或发布新版本。

| 命令（工作目录为分支根） | 结果 |
|---|---|
| `node --test macos-launcher/runtime/plugin-download.test.mjs` | 退出 0，6/6：慢速持续前进超过无进展阈值仍成功且未知总长显示已收字节；完全挂起超时清理；慢速/等响应头时取消及时清理；摘要/身份错误清理；非法跳转拒绝。 |
| `node --test macos-launcher/runtime/plugin-center.test.mjs` | 退出 0，4/4：同一中心实际回环下载 npm+GitHub、进度与索引；无效批次不启动前项；取消慢任务后立即重试；并发同名只登记一次与超时；动作互斥及成功快照 busy=false。 |
| `node --test macos-launcher/runtime/plugin-host-stage.test.mjs` | 退出 0，1/1（约 47 秒）：同一 Host PID 热更新 npm 1.0→2.0→3.0；锁文件与 manifest 一致；关闭态保持关闭再开启；坏包失败回滚；中心对已关闭待生效新版一键开启成功及失败后恢复原关闭态；GitHub URL 来源经同一 Host 加载且锁文件同步。 |
| `node --test macos-launcher/runtime/plugin-versions.test.mjs macos-launcher/runtime/github-release-plugins.test.mjs macos-launcher/runtime/github-plugin-bindings.test.mjs` | 退出 0，16 通过、1 既有需隔离 pnpm 环境的用例跳过。 |
| `NODE_PATH='<App Resources>/node_modules' DSH_SERVICE_TEST_RESOURCES='<App Resources>' '<App Resources>/node' --test macos-launcher/runtime/web-service-integration.test.mjs` | 退出 0（约 40 秒）：新 `plugin-status` 不改变运行实例，非法下载与空取消命令正常返回，停止流程仍工作。 |
| 同一随包 Node/NODE_PATH 运行 `control-recovery.test.mjs manager-websocket.test.mjs service-startup-health.test.mjs` | 退出 0，33/33；代际兼容测试改用 `plugin-status`。 |

Flutter 本机（`macos-launcher/flutter`，Flutter SDK `/Users/ghost233/flutter/bin`）：

- `dart analyze lib/launcher_controller.dart lib/main.dart test/launcher_controller_test.dart test/plugin_stage_switch_test.dart test/launcher_ui_test.dart`：退出 0，`No issues found!`。
- `flutter test --no-pub test/plugin_stage_switch_test.dart`：退出 0，6 通过（生命周期动作决策、待重启计数、已知/未知总长进度、重试条件、来源标签到 `npm`/`github` 协议映射）。
- `flutter test --no-pub test/launcher_controller_test.dart --plain-name 'plugin'`：退出 0，4 通过（不停止 DSH 的暂存/生命周期、合并与批量重启、GitHub 来源下载取消重试、manager 拒绝的动作显示错误并清忙态）。
- `flutter test --no-pub test/launcher_ui_test.dart --plain-name 'management, plugin and log pages fit the minimum native window'`：退出 0，1 通过；已移除对旧“更新插件并重启 DSH”“一键更新”按钮的断言，检查新插件列在最小原生窗口下可渲染。

## 未验证与已知限制

- 未对日常 profile 执行真实插件替换；真实 Host 验收使用隔离 profile 和合成 Bundle 归档，覆盖同一 Host 的 npm/GitHub 路径、失败回滚和锁文件。未真的从公网 npm/GitHub 发布新插件版本。
- macOS 原生窗口的手工视觉验收和完整 Flutter 套件未运行：完整 `launcher_controller_test.dart` 的既有 Web 用例需要候选 runtime 依赖环境；本轮只运行插件相关定向用例及一个最小窗口布局用例，未宣称全量 Flutter 门禁通过。
- 已应用或已放弃的暂存归档保留在私有目录，没有后台自动垃圾回收；只自动清理下载半包和中断索引临时文件。
- 回滚依赖 Host 仍能操作插件；若 Host 在切换中退出或回滚自身失败，结果会明确报告未恢复状态并保留备份路径，需刷新状态后处理。