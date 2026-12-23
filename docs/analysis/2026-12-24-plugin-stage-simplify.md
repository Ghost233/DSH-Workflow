# Station 插件暂存切换简化：原生 DSH 安装、来源持久化与待重启结果

日期：2026-12-24。分支：`feat/plugin-stage-simplify`，基线 `d51777c`（Station 1.2.4）。本文覆盖在 1.2.4 暂存切换基础上的简化，早先的数据流背景见[插件暂存与单插件切换记录](2026-12-24-plugin-stage-switch.md)。

## 结论

Station 不再手写 profile 的依赖规格或 `pnpm-lock.yaml`：删除 `station-plugin-bridge.mjs` 中的 `normalizeDependency` 及文件锁、YAML 改写逻辑，安装与回滚全部交给 DSH Host `pluginManager`，由 pnpm 生成与安装来源相符的依赖声明及锁文件。

- npm Registry 更新使用 DSH 原生 `updateBundle(name, version, { registry })`；不把 npm 包改成本地 `file:` 归档来绕过 registry 发布年龄或策略校验，允许 Host 重新联网解析。
- GitHub Release 已由 Station 校验的归档仍通过 `installBundle(archivePath, { enabled: false, expected: { name, version } })` 安装，pnpm 保存真实 `file:` 规格。
- 历史 Station 备份的 npm 回滚使用 DSH 原生安装的 `name@version`；只有已弃用原 npm 来源时才使用备份归档。GitHub 回滚安装备份归档。
- 失败时若移除尚未发生，不再二次 `removeBundle`，只恢复原启用选择；错误携带脱敏后的 `packageResult.kind/output`，指出具体阻塞依赖或策略，不修改 Host 策略、不加豁免。
- 下载进度、取消、超时清理、重试、开启、热切换、关闭与开启入口保留；仍不启动或重启 DSH。

## 暂存记录与来源

`plugin-staging.mjs` 的 `index.json` 继续保存已验证 npm/GitHub 暂存记录。成功切换后不再删除记录和归档，而是写回 `installedAt`，使该记录的 `source`、`version`、`archive` 成为已安装版本的长期来源；失败保留 pending（没有 `installedAt`），归档和回滚备份均保留。

`stationProvenance` 不要求 `record.archive` 等于当前 `package.json` 的声明：它只接受指向 `dataRoot/plugin-staging` 下真实 `.tgz` 文件（归档或回滚备份）的 `file:` 依赖，再用同一覆盖记录的 source 判定 npm Registry 或已登记 GitHub repository。因此首次升级后 manifest 虽为 `file:`，`plugin-versions.mjs` 与 `plugin-center.mjs` 仍能显示原来源、查询最新版本、给出 updatable 与 action，并可继续下载下一版。

## 切换与回滚顺序

1. 检查当前 Host 安装版本与启用态。归档切换及历史备份迁移才备份旧安装目录。
2. npm 来源调用 Host `updateBundle(name, version, { registry })`；GitHub 来源在需要时关闭旧插件、`removeBundle`、再 `installBundle` 已校验归档。安装后按目标启用态调用 `setBundleEnabled`。
3. `application === 'restart-required'` 是合法已保存结果：保留 `application`、`restartReason`（`no-hmr`/`package-moved`/`host-module`/`unmanaged-plugin`/`module-comparison` 等）与 `restartRequired: true`，不因非 `applied` 抛出 Bad state，也不回滚已保存的选择。此时不检查运行 inventory，不伪报已加载新版或已开启；中心和 Flutter 明确显示“已保存，需重启 DSH 生效”，普通热更新 pending 仍走单插件热切换。关闭操作返回待重启同样视为成功。
4. 成功后写 `installedAt` 保留来源记录与归档；删除只用于回滚的备份 tar。
5. 失败时，若已经移除/替换才恢复旧包和原启用态；移除被 Host 拒绝时仅恢复原开关并报告实际 pnpm 原因。回滚结果保留 `rollbackAttempted`/`restored`/`rollbackError`，回滚自身失败不会谎报成功。

## 验证证据

全部在隔离临时目录运行，未写日常 profile，未发版、未提交、未推送。真实 Host 为随包 DSH `0.3.0-rc.5`；实际随包 pnpm 为 `11.28.5`（不是任务文字估计的 v9），未另行安装或降级。

| 命令（工作分支根） | 结果 |
|---|---|
| `node --test macos-launcher/runtime/station-plugin-bridge.test.mjs` | 退出 0，3/3：npm 原生 `updateBundle` 不降级为 file 安装且保留 restart-required；remove 拒绝只恢复原开关、不重复 remove、错误包含脱敏的 pnpm 阻塞原因；npm 回滚使用原生 name@version。 |
| `node --test macos-launcher/runtime/plugin-host-stage.test.mjs` | 退出 0，1/1（约 34 秒）：真实隔离 rc.5 Host 同一 PID 连续升级/关闭/开启/GitHub file 归档同路径；关闭态保持；坏包恢复旧版、备份路径与状态；peerDependency 使 pnpm 锁带 peer 后缀仍可升级，manifest `file:` 指向存在的归档/备份且 pnpm 锁自洽；中心来源与 pending/installed 迁移。 |
| `node --test macos-launcher/runtime/plugin-center.test.mjs macos-launcher/runtime/plugin-versions.test.mjs macos-launcher/runtime/plugin-download.test.mjs macos-launcher/runtime/github-release-plugins.test.mjs` | 退出 0（并入上两项共 28/28）：中心下载/取消重试/动作互斥、版本只读盘点与原 npm 来源 file 归档持续显示最新/updatable、下载安全和 GitHub Release 定向回归全部通过。 |
| `dart analyze lib/launcher_controller.dart lib/main.dart`（`macos-launcher/flutter`） | 退出 0，No issues found。 |
| `flutter test --no-pub test/plugin_stage_switch_test.dart` | 退出 0，6/6。 |
| `flutter test --no-pub test/launcher_controller_test.dart --plain-name 'plugin'` | 退出 0，4/4。 |

## 集成复验

补测发现原生 npm 更新会沿用关闭状态。用户点开启时，更新完成后再开启并核验。旧版遗留的 Station npm 备份通过包名和精确版本重新安装，保留注册表策略。GitHub 切换前复核绑定及归档摘要。

最终 6 个运行时测试文件共 31 项通过，Flutter 插件操作 10 项和最小窗口布局 1 项通过，静态分析无错误。没有运行中的调试实例可做 Flutter 热重载。

Hive 独立安装仅完成隔离实验。当前实现仍通过共享 profile 安装，可能因其他锁定条目未达到最低发布时间而拒绝更新。未加豁免。

## 未验证与已知限制

- 未对日常 profile 执行安装/切换（只读核对），未访问公网 npm/GitHub 发布新版本；真实 Host 使用合成 Bundle 和本地归档，npm 原生路径用 Host 方法契约单元测试验证，未让真实 Host 对公网 registry 完成一次 npm 升级。
- 随包 pnpm 实际 11.28.5；未在 pnpm v9 上复跑。peer 后缀覆盖真实 pnpm 生成的 `(peer-probe@file:...)` 锁键。
- 未运行完整 Flutter/macOS 原生窗口套件或手工视觉验收，只运行上述插件定向用例。
- 已安装/待生效归档继续保留在私有暂存目录，无后台自动回收；回滚备份成功时删除，失败保留作证据。
- 依赖 Host 持续可达完成操作；Host 中途退出或回滚失败会明确报告并保留备份路径。
