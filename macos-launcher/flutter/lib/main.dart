import 'dart:async';
import 'dart:developer' as developer;
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';

import 'package:flutter/material.dart';
import 'package:maclauncher_sdk/maclauncher_sdk.dart';

import 'application_probe.dart';
import 'dot_guided_setup_dialog.dart';
import 'launcher_controller.dart';
import 'lifecycle_probe_process.dart';
import 'maclauncher_integration.dart';
import 'native_bridge.dart';
import 'service_stop.dart';
import 'v8_settings.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final native = NativeBridge();
  late final LauncherController model;
  model = LauncherController(
    native,
    startProcess: kDebugMode
        ? (executable, arguments, {workingDirectory, environment}) =>
              startLifecycleProbeProcess(
                executable,
                arguments,
                workingDirectory: workingDirectory,
                environment: environment,
                isolated: model.environment.testSocket != null,
                dataRoot: model.environment.dataRoot,
              )
        : null,
  );
  await model.initialize();
  final integration = MacLauncherIntegration(
    model,
    socketPath: kDebugMode ? model.environment.testSocket : null,
  );
  if (kDebugMode) {
    developer.registerExtension('ext.dshlauncher.nativeState', (_, _) async {
      final state = await native.channel.invokeMapMethod<String, Object?>(
        'debugState',
      );
      return developer.ServiceExtensionResponse.result(jsonEncode(state));
    });
  }
  integration.onConnectionChanged = (status) => model.setSdkMessage(
    status.reason == null
        ? status.state.name
        : '${status.state.name}：${status.reason}',
  );
  late final Future<void> serviceStartup;
  native.channel.setMethodCallHandler((call) async {
    switch (call.method) {
      case 'quitRequested':
        final traceEnabled =
            kDebugMode &&
            (Platform.environment['GITHUB_ACTIONS'] == 'true' ||
                Platform.environment['DSH_LAUNCHER_LOCAL_ACCEPTANCE_ROOT'] !=
                    null) &&
            model.environment.testSocket != null &&
            call.arguments is Map &&
            (call.arguments as Map)['ownQuitTraceEnabled'] == true;
        if (traceEnabled) {
          stderr.writeln('OWN_QUIT_TRACE phase=dart-received');
        }
        model.beginQuit();
        var stage = 'integration-close';
        try {
          await integration.close();
          if (traceEnabled) {
            stderr.writeln('OWN_QUIT_TRACE phase=integration-done');
          }
          stage = 'model-close';
          await model.close();
          if (traceEnabled) {
            stderr.writeln('OWN_QUIT_TRACE phase=model-done');
          }
          stage = 'finish-quit';
          if (traceEnabled) {
            stderr.writeln('OWN_QUIT_TRACE phase=finish-called');
          }
        } catch (error) {
          if (traceEnabled) {
            stderr.writeln(
              'OWN_QUIT_ERROR stage=$stage errorType=${error.runtimeType}',
            );
          }
          model.reportError(error);
        } finally {
          await native.finishQuit();
        }
      case 'openGlobal':
        await serviceStartup;
        await model.startWeb();
      case 'windowShown':
        await model.refreshWindowStatus();
    }
  });
  if (kDebugMode && model.environment.testSocket != null) {
    registerApplicationProbe(native);
  }
  runApp(LauncherApp(controller: model));
  serviceStartup = model.startService().catchError(model.reportError);
  unawaited(model.checkUpdates());
}

class LauncherApp extends StatelessWidget {
  const LauncherApp({super.key, required this.controller});
  final LauncherController controller;
  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'Ghost DSH Station',
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      useMaterial3: true,
      colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xff475569)),
    ),
    darkTheme: ThemeData(
      useMaterial3: true,
      colorScheme: ColorScheme.fromSeed(
        seedColor: const Color(0xff94a3b8),
        brightness: Brightness.dark,
      ),
    ),
    home: LauncherPage(controller: controller),
  );
}

class LauncherPage extends StatefulWidget {
  const LauncherPage({super.key, required this.controller});
  final LauncherController controller;
  @override
  State<LauncherPage> createState() => _LauncherPageState();
}

class _LauncherPageState extends State<LauncherPage> {
  int _page = 0;
  final _password = TextEditingController();
  late final _botsPort = TextEditingController(text: model.botsPort.toString());
  late final AppLifecycleListener _lifecycle;
  LauncherController get model => widget.controller;
  @override
  void initState() {
    super.initState();
    model.confirmServiceStop = _confirmServiceStop;
    _lifecycle = AppLifecycleListener(onStateChange: _windowStateChanged);
    final state = WidgetsBinding.instance.lifecycleState;
    if (state != null) _windowStateChanged(state);
  }

  void _windowStateChanged(AppLifecycleState state) => model.setWindowVisible(
    state == AppLifecycleState.resumed || state == AppLifecycleState.inactive,
  );

  Future<bool> _confirmServiceStop(
    ServiceStopInspection inspection, {
    bool bots = false,
  }) async {
    await model.showWindow();
    if (!mounted) return false;
    final verb = inspection.action == 'restart' ? '重启' : '停止';
    final updating = !bots && model.updatingPlugins;
    return await showDialog<bool>(
          context: context,
          barrierDismissible: false,
          builder: (context) => AlertDialog(
            title: Text(
              updating ? '更新插件并重启 DSH' : '$verb ${bots ? 'bots' : 'DSH 服务'}',
            ),
            content: Text(
              inspection.unknown
                  ? '任务状态未知，$verb可能中断未完成的工作。'
                  : '$verb会中断未完成的工作。',
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context, false),
                child: const Text('取消'),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(context, true),
                child: Text(updating ? '确认更新' : '确认$verb'),
              ),
            ],
          ),
        ) ??
        false;
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    model.setWindowVisible(false);
    if (model.confirmServiceStop == _confirmServiceStop) {
      model.confirmServiceStop = null;
    }
    _password.dispose();
    _botsPort.dispose();
    super.dispose();
  }

  Future<void> _act(Future<void> Function() action) async {
    model.clearError();
    try {
      await action();
    } catch (failure) {
      model.reportError(failure);
    }
  }

  Widget _button(
    String title,
    Future<void> Function() action, {
    bool enabled = true,
  }) => OutlinedButton(
    onPressed: enabled ? () => unawaited(_act(action)) : null,
    child: Text(title),
  );
  Widget _section(String title, List<Widget> children) => Card(
    child: Padding(
      padding: const EdgeInsets.all(20),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(title, style: Theme.of(context).textTheme.titleLarge),
          const SizedBox(height: 12),
          ...children.map(
            (item) => Padding(
              padding: const EdgeInsets.symmetric(vertical: 5),
              child: item,
            ),
          ),
        ],
      ),
    ),
  );

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: model,
    builder: (context, _) => Scaffold(
      appBar: AppBar(
        title: const Text('Ghost DSH Station'),
        actions: [
          Padding(
            padding: const EdgeInsets.all(16),
            child: Tooltip(
              message: 'MacLauncher：${model.sdkMessage}',
              child: SizedBox(
                width: 300,
                child: Text(
                  'MacLauncher：${model.sdkMessage}',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  textAlign: TextAlign.end,
                ),
              ),
            ),
          ),
        ],
      ),
      body: AbsorbPointer(
        absorbing: model.exiting,
        child: Row(
          children: [
            NavigationRail(
              selectedIndex: _page,
              labelType: NavigationRailLabelType.all,
              onDestinationSelected: (value) {
                setState(() => _page = value);
                if (value == 1 && model.plugins.isEmpty) {
                  unawaited(model.checkPlugins());
                }
              },
              destinations: const [
                NavigationRailDestination(
                  icon: Icon(Icons.dashboard_outlined),
                  label: Text('管理'),
                ),
                NavigationRailDestination(
                  icon: Icon(Icons.extension_outlined),
                  label: Text('插件'),
                ),
                NavigationRailDestination(
                  icon: Icon(Icons.receipt_long),
                  label: Text('日志'),
                ),
                NavigationRailDestination(
                  icon: Icon(Icons.link),
                  label: Text('Dot 配置'),
                ),
                NavigationRailDestination(
                  icon: Icon(Icons.tune),
                  label: Text('V8 参数'),
                ),
              ],
            ),
            const VerticalDivider(width: 1),
            Expanded(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: switch (_page) {
                  1 => _plugins(),
                  2 => _logs(),
                  3 => _dotConfiguration(),
                  4 => _v8Settings(),
                  _ => _overview(),
                },
              ),
            ),
          ],
        ),
      ),
      bottomNavigationBar: model.error.isEmpty && model.exitMessage.isEmpty
          ? null
          : Material(
              color: Theme.of(context).colorScheme.errorContainer,
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: SelectableText(
                  model.error.isEmpty ? model.exitMessage : model.error,
                ),
              ),
            ),
    ),
  );

  Future<void> _openDotConfiguration() async {
    final pairing = await showDialog<Map<String, Object?>>(
      context: context,
      builder: (_) =>
          DotGuidedSetupDialog(native: model.native, load: model.loadDotSetup),
    );
    if (pairing != null && mounted) await model.configureDotTunnel(pairing);
  }

  Widget _dotConfiguration() => ListView(
    children: [
      _section('Station 隧道', [
        Text('状态：${model.dotTunnelMessage}'),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            _button(
              '配置连接',
              _openDotConfiguration,
              enabled:
                  !model.changingDotTunnel &&
                  model.serviceSnapshot.ready == true &&
                  !const {
                    'client_running',
                    'checking_mcp',
                    'stop_failed',
                  }.contains(model.dotTunnelState),
            ),
            _button(
              '启动隧道',
              () => model.setDotTunnelEnabled(true),
              enabled:
                  !model.changingDotTunnel &&
                  (!model.dotTunnelEnabled ||
                      model.dotTunnelState == 'configured'),
            ),
            _button(
              '关闭隧道',
              () => model.setDotTunnelEnabled(false),
              enabled: !model.changingDotTunnel && model.dotTunnelEnabled,
            ),
            _button(
              '重启隧道',
              model.restartDotTunnel,
              enabled:
                  !model.changingDotTunnel &&
                  model.dotTunnelEnabled &&
                  model.dotTunnelState != 'configured' &&
                  model.serviceSnapshot.ready == true,
            ),
          ],
        ),
      ]),
    ],
  );

  Widget _v8Settings() => ListView(
    children: [
      _section('V8 参数', [
        V8SettingsTable(
          dataRoot: model.environment.dataRoot,
          hostRunning: _v8Running(model.serviceSnapshot.state),
          botsRunning: _v8Running(model.botsSnapshot.state),
          hostV8: model.hostV8,
          botsV8: model.botsV8,
        ),
      ]),
    ],
  );

  bool? _v8Running(ServiceState state) => switch (state) {
    ServiceState.running => true,
    ServiceState.unknown => null,
    _ => false,
  };

  Widget _overview() => ListView(
    children: [
      _section('Web', [
        Text('状态：${_stateName(model.snapshot.state)}'),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            FilledButton(
              onPressed: model.webUrl == null
                  ? null
                  : () => unawaited(
                      _act(() => model.native.openUrl(model.webUrl.toString())),
                    ),
              child: const Text('打开 Web'),
            ),
            _button('启动 Web', model.startWeb, enabled: !model.isActive),
            _button('停止 Web', model.stopWeb, enabled: model.isActive),
            _button('重连 Web', model.restartWeb, enabled: model.isActive),
          ],
        ),
      ]),
      _section('DSH 服务', [
        Text(
          'DSH 服务：${model.serviceSnapshot.state == ServiceState.running && model.serviceSnapshot.ready != true ? '运行中，尚未就绪' : _stateName(model.serviceSnapshot.state)}',
        ),
        Text('服务实例：${model.serviceSnapshot.instanceId ?? '尚未启动'}'),
        if (model.serviceActionMessage case final message?) Text(message),
        if (model.serviceSnapshot.message?.isNotEmpty == true)
          SelectableText(model.serviceSnapshot.message!),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            _button(
              '启动 DSH 服务',
              model.startService,
              enabled:
                  model.serviceActionMessage == null &&
                  model.serviceSnapshot.state != ServiceState.starting,
            ),
            _button(
              '停止 DSH 服务',
              model.stopService,
              enabled: model.serviceActionMessage == null,
            ),
            _button(
              '重启 DSH 服务',
              model.restartService,
              enabled: model.serviceActionMessage == null,
            ),
            _button('刷新服务状态', () async {
              await model.serviceStatus();
            }),
          ],
        ),
        const Text('关闭窗口后服务继续运行；退出 Station 会停止全部服务。'),
        SelectableText(model.notificationMessage),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            _button(
              '启用故障通知',
              model.authorizeServiceNotifications,
              enabled: !model.requestingNotificationAuthorization,
            ),
            _button('刷新通知状态', model.refreshServiceNotificationStatus),
          ],
        ),
      ]),
      _section('bots', [
        Text(
          '状态：${model.changingBots ? '正在处理' : _stateName(model.botsSnapshot.state)}',
        ),
        if (model.botsSnapshot.message case final message?
            when message.isNotEmpty)
          SelectableText(message),
        if (model.activeBotsPort case final port?) ...[
          TextButton(
            onPressed: model.botsSnapshot.ready == true && !model.changingBots
                ? () => unawaited(
                    _act(() => model.native.openUrl('http://127.0.0.1:$port/')),
                  )
                : null,
            child: Text('打开 bots · http://127.0.0.1:$port/'),
          ),
          if (!model.botsLan) const Text('仅本机访问。设置内网密码并重启 bots 后可从内网访问。'),
        ],
        Text(
          '启动端口 ${model.botsPort} · 在「访问与权限」修改${model.activeBotsPort != null && model.activeBotsPort != model.botsPort ? '，重启 bots 后生效' : ''}',
        ),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            _button(
              '启动 bots',
              model.startBots,
              enabled:
                  !model.changingBots &&
                  !model.exiting &&
                  ![
                    ServiceState.running,
                    ServiceState.starting,
                  ].contains(model.botsSnapshot.state),
            ),
            for (final restart in [false, true])
              _button(
                restart ? '重启 bots' : '停止 bots',
                () => model.stopBots(
                  (inspection) => _confirmServiceStop(inspection, bots: true),
                  restart: restart,
                ),
                enabled:
                    !model.changingBots &&
                    !model.exiting &&
                    model.botsSnapshot.state == ServiceState.running,
              ),
            _button(
              '刷新 bots 状态',
              model.refreshBots,
              enabled: !model.changingBots && !model.exiting,
            ),
          ],
        ),
      ]),
      _section('客户端入口', [
        Text('应用版本 ${model.environment.appVersion}'),
        const Text('项目目录在 DSH 内选择。'),
        if (model.environment.desktopAvailable)
          _button(
            '打开桌面版',
            model.openDesktop,
            enabled: model.serviceSnapshot.ready == true,
          ),
      ]),
      _section('访问与权限', [
        SwitchListTile(
          contentPadding: EdgeInsets.zero,
          title: const Text('DSH 工具使用完整访问权限'),
          subtitle: const Text('下次启动 DSH 服务时生效。'),
          value: model.fullAccess,
          onChanged: (value) => unawaited(
            _act(() => model.savePreferences(value, model.allowLanSettings)),
          ),
        ),
        SwitchListTile(
          contentPadding: EdgeInsets.zero,
          title: const Text('允许局域网修改 DSH 设置'),
          subtitle: const Text('已认证客户端可修改模型 API Key 等设置；重连 Web 或重启 bots 后生效。'),
          value: model.allowLanSettings,
          onChanged: (value) => unawaited(
            _act(() => model.savePreferences(model.fullAccess, value)),
          ),
        ),
        Row(
          children: [
            Expanded(
              child: TextField(
                controller: _password,
                obscureText: true,
                decoration: const InputDecoration(
                  labelText: '内网访问密码',
                  border: OutlineInputBorder(),
                ),
              ),
            ),
            const SizedBox(width: 12),
            _button(model.hasPassword ? '修改密码' : '设置密码', () async {
              await model.savePassword(_password.text);
              _password.clear();
            }),
          ],
        ),
        const Text('主 Web 监听所有 IPv4 网卡，端口 33080。'),
        Row(
          children: [
            Expanded(
              child: TextField(
                controller: _botsPort,
                keyboardType: TextInputType.number,
                decoration: const InputDecoration(
                  labelText: 'bots 启动端口',
                  helperText: '默认 33081，保存后下次启动 bots 生效',
                  border: OutlineInputBorder(),
                ),
              ),
            ),
            const SizedBox(width: 12),
            _button('保存端口', () async {
              await model.saveBotsPort(_botsPort.text);
              if (!mounted) return;
              _botsPort.text = model.botsPort.toString();
              ScaffoldMessenger.of(context)
                  .showSnackBar(const SnackBar(content: Text('bots 端口已保存')));
            }),
          ],
        ),
        if (model.webUrl != null) SelectableText('本机入口：${model.webUrl}'),
        for (final url in model.lanUrls) SelectableText('内网入口：$url'),
      ]),
      _section('通用', [
        SwitchListTile(
          contentPadding: EdgeInsets.zero,
          title: const Text('登录后启动应用'),
          subtitle: Text(switch (model.loginStatus) {
            'notRegistered' => '登录启动：未注册',
            'enabled' => '登录启动：已启用',
            'requiresApproval' => '登录启动：需要系统批准。请在系统设置的登录项中允许启动。',
            'notFound' => '登录启动：系统未找到此应用',
            'unsupported' => '登录启动：系统不支持（需要 macOS 13 或更新版本）',
            'unavailableInTest' => '登录启动：测试环境不访问系统登录项',
            _ => '登录启动：无法确认系统状态',
          }),
          value:
              model.loginStatus == 'enabled' ||
              model.loginStatus == 'requiresApproval',
          onChanged: (value) =>
              unawaited(_act(() => model.setLoginEnabled(value))),
        ),
        _button('刷新登录项状态', model.refreshLoginStatus),
        Text(model.updateMessage),
        Wrap(
          spacing: 8,
          children: [
            _button(
              '检查更新',
              model.checkUpdates,
              enabled: !model.checkingUpdates,
            ),
            if (model.update != null)
              _button(
                '查看新版本',
                () => model.native.openUrl(model.update!.page.toString()),
              ),
          ],
        ),
      ]),
    ],
  );

  Widget _plugins() => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Wrap(
        spacing: 8,
        children: [
          _button(
            '检查插件版本',
            model.checkPlugins,
            enabled: !model.checkingPlugins && !model.updatingPlugins,
          ),
          _button(
            '一键更新',
            model.updatePlugins,
            enabled:
                !model.checkingPlugins &&
                !model.updatingPlugins &&
                model.plugins.any((row) => row.updatable),
          ),
          _button('编辑启动检查名单', model.openStartupChecklist),
          if (model.pluginUpdateResults.isNotEmpty)
            _button('查看更新结果', _showPluginUpdateResults),
        ],
      ),
      const SizedBox(height: 12),
      Text(model.updatingPlugins ? '正在更新插件…' : model.pluginMessage),
      const Text('更新插件会重启正在运行的 DSH。插件的启停和卸载在 DSH 内操作。'),
      const SizedBox(height: 12),
      Expanded(
        child: SingleChildScrollView(
          child: SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: DataTable(
              columns: const [
                DataColumn(label: Text('插件 / 来源')),
                DataColumn(label: Text('当前版本')),
                DataColumn(label: Text('最新版本')),
                DataColumn(label: Text('要求版本')),
                DataColumn(label: Text('DSH 兼容声明')),
                DataColumn(label: Text('状态')),
              ],
              rows: model.plugins
                  .map(
                    (row) => DataRow(
                      cells: [
                        DataCell(
                          Column(
                            mainAxisAlignment: MainAxisAlignment.center,
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Text(row.name),
                                  for (final profile in row.profiles)
                                    Padding(
                                      padding: const EdgeInsets.only(left: 6),
                                      child: _profileTag(profile),
                                    ),
                                ],
                              ),
                              Text(
                                row.source,
                                style: Theme.of(context).textTheme.bodySmall,
                              ),
                            ],
                          ),
                        ),
                        DataCell(Text(row.current ?? '未知')),
                        DataCell(
                          Text(
                            row.latest ??
                                (row.latestUnavailable ? '查询失败' : '—'),
                          ),
                        ),
                        DataCell(Text(row.expected ?? '—')),
                        DataCell(
                          Text(
                            '${row.supportedDsh ?? '未声明'}\n最新支持：${row.latestSupportedDsh ?? '未声明'}',
                          ),
                        ),
                        DataCell(
                          Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              if (row.updatable)
                                TextButton(
                                  onPressed:
                                      model.updatingPlugins ||
                                          model.checkingPlugins
                                      ? null
                                      : () => _act(
                                          () => model.updatePlugins(
                                            name: row.name,
                                          ),
                                        ),
                                  child: const Text('更新'),
                                )
                              else
                                Tooltip(
                                  message: row.note ?? '',
                                  child: Text(_pluginState(row.status)),
                                ),
                              if (row.githubBindable)
                                TextButton(
                                  onPressed:
                                      model.updatingPlugins ||
                                          model.checkingPlugins
                                      ? null
                                      : () => _editGithubBinding(row),
                                  child: Text(
                                    row.githubRepository == null
                                        ? '绑定 GitHub'
                                        : '编辑 GitHub',
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  )
                  .toList(),
            ),
          ),
        ),
      ),
    ],
  );

  Future<void> _editGithubBinding(PluginRow row) async {
    var repository = row.githubRepository ?? '';
    var standardTag = row.githubTagPrefix == 'v';
    final saved = await showDialog<(String, bool)>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: Text('GitHub 更新源：${row.name}'),
          content: SizedBox(
            width: 440,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextFormField(
                  initialValue: repository,
                  autofocus: true,
                  decoration: const InputDecoration(
                    labelText: 'GitHub owner/repo',
                  ),
                  onChanged: (value) =>
                      setDialogState(() => repository = value),
                ),
                CheckboxListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('单插件仓库：使用 v版本 标签'),
                  value: standardTag,
                  onChanged: (value) =>
                      setDialogState(() => standardTag = value ?? false),
                ),
                const Text(
                  '默认使用 包名-v版本 标签。请上传 包名-版本.tgz 到公开稳定 Release。保存绑定不会安装插件或重启 DSH。',
                ),
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(),
              child: const Text('取消'),
            ),
            if (row.githubRepository != null)
              TextButton(
                onPressed: () => Navigator.of(dialogContext).pop(('', false)),
                child: const Text('解除绑定'),
              ),
            FilledButton(
              onPressed: repository.trim().isEmpty
                  ? null
                  : () =>
                        Navigator.of(dialogContext)
                            .pop((repository.trim(), standardTag)),
              child: const Text('保存绑定'),
            ),
          ],
        ),
      ),
    );
    if (saved != null && mounted) {
      await _act(
        () => model.bindGithubPlugin(row.name, saved.$1, standardTag: saved.$2),
      );
    }
  }

  Widget _profileTag(String profile) {
    final theme = Theme.of(context);
    final bots = profile == 'bots';
    return Semantics(
      label: 'Profile $profile',
      excludeSemantics: true,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
        decoration: BoxDecoration(
          color: bots
              ? theme.colorScheme.tertiaryContainer
              : theme.colorScheme.secondaryContainer,
          borderRadius: BorderRadius.circular(4),
        ),
        child: Text(
          profile,
          style: theme.textTheme.labelSmall?.copyWith(
            color: bots
                ? theme.colorScheme.onTertiaryContainer
                : theme.colorScheme.onSecondaryContainer,
          ),
        ),
      ),
    );
  }

  Future<void> _showPluginUpdateResults() => showDialog<void>(
    context: context,
    builder: (context) => AlertDialog(
      title: const Text('插件更新结果'),
      content: SingleChildScrollView(
        child: SelectableText(model.pluginUpdateResults.join('\n\n')),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: const Text('关闭'),
        ),
      ],
    ),
  );

  Widget _logs() => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Text('DSH 服务日志', style: Theme.of(context).textTheme.titleLarge),
      Text('服务实例：${model.serviceSnapshot.instanceId ?? '尚未启动'}'),
      _button('刷新服务日志', () async {
        await model.serviceLogs(LogQuery(limit: 500));
      }),
      const Text('显示原始输出；来源未提供原始时间时不生成时间戳。'),
      const SizedBox(height: 12),
      Expanded(
        child: SelectionArea(
          child: ListView.builder(
            itemCount: model.serviceLogEntries.length + model.logs.length + 1,
            itemBuilder: (context, index) {
              if (index == model.serviceLogEntries.length) {
                return Padding(
                  padding: const EdgeInsets.symmetric(vertical: 12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'Web 业务进程日志',
                        style: Theme.of(context).textTheme.titleLarge,
                      ),
                      Text('日志实例：${model.logInstanceId ?? '未提供'}'),
                      Text(model.logsTruncated ? '更早的日志已丢弃' : '已显示当前缓存的全部日志'),
                    ],
                  ),
                );
              }
              final service = index < model.serviceLogEntries.length;
              final entry = service
                  ? model.serviceLogEntries[index]
                  : model.logs[index - model.serviceLogEntries.length - 1];
              return Text(
                '${service ? 'DSH' : entry.stream.name}  ${entry.text}',
                style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
              );
            },
          ),
        ),
      ),
    ],
  );
}

String _stateName(ServiceState state) => switch (state) {
  ServiceState.running => '已就绪',
  ServiceState.starting => '正在连接',
  ServiceState.stopping => '正在停止',
  ServiceState.failed => '异常退出',
  ServiceState.unknown => '状态未知',
  ServiceState.stopped => '已停止',
};

String _pluginState(String state) => switch (state) {
  'fixed' => '符合仓库固定值',
  'expected' => '仓库固定快照',
  'drift' => '版本偏差',
  'unknown' => '未能核验',
  'untracked' => '仓库未固定',
  'bundled' => '随 App 更新',
  'coupled' => '与 DSH 版本联动',
  'local' => '本地依赖',
  'error' => '检查失败',
  'unsupported' => '不支持查询',
  'installed' => '已安装',
  'missing' => 'DSH 未找到安装',
  _ => '无法确认',
};
