import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:maclauncher_sdk/maclauncher_sdk.dart';

import 'maclauncher_integration.dart';
import 'service_stop.dart';
import 'native_bridge.dart';
import 'update_policy.dart';

Map<String, Object?> objectValue(Object? value) {
  if (value is! Map || value.keys.any((key) => key is! String)) {
    throw const FormatException('Expected a JSON object');
  }
  return value.cast<String, Object?>();
}

class PluginDownload {
  PluginDownload(Map<String, Object?> value)
    : phase = value['phase'] as String? ?? 'failed',
      received = (value['received'] as num?)?.toInt() ?? 0,
      total = (value['total'] as num?)?.toInt(),
      percent = (value['percent'] as num?)?.toDouble(),
      error = value['error'] as String?,
      code = value['code'] as String?,
      version = value['version'] as String? ?? '';
  final String phase, version;
  final int received;
  final int? total;
  final double? percent;
  final String? error, code;
  bool get active =>
      phase == 'preparing' || phase == 'downloading' || phase == 'verifying';
}

class PluginRow {
  PluginRow(Map<String, Object?> value)
    : raw = Map.unmodifiable(value),
      name = value['name'] as String,
      source = value['source'] as String,
      current = value['current'] as String?,
      latest = value['latest'] as String?,
      latestUnavailable = value['latestStatus'] == 'unavailable',
      expected = value['expected'] as String?,
      supportedDsh = value['supportedDsh'] as String?,
      latestSupportedDsh = value['latestSupportedDsh'] as String?,
      status = value['status'] as String,
      note = value['note'] as String?,
      githubRepository = value['githubRepository'] as String?,
      githubTagPrefix = value['githubTagPrefix'] as String?,
      githubBindable = value['githubBindable'] == true,
      updatable = value['updatable'] as bool? ?? false,
      managed = value['managed'] == true,
      enabled = value['enabled'] == true,
      pending = value['pending'] == true,
      restartRequired = value['restartRequired'] == true,
      restartReason = value['restartReason'] as String?,
      stagedVersion = value['stagedVersion'] as String?,
      action = const {'enable', 'restart', 'disable'}.contains(value['action'])
          ? value['action'] as String
          : null,
      downloadAvailable = value['downloadAvailable'] == true,
      download = value['download'] is Map
          ? PluginDownload(objectValue(value['download']))
          : null;
  final String name, source, status;
  final String? current,
      latest,
      expected,
      supportedDsh,
      latestSupportedDsh,
      note;
  final String? githubRepository, githubTagPrefix;
  final bool updatable, latestUnavailable, githubBindable;
  final bool managed, enabled, pending, downloadAvailable, restartRequired;
  final String? restartReason;
  final String? stagedVersion, action;
  final PluginDownload? download;
  final Map<String, Object?> raw;
}

String formatPluginBytes(int bytes) {
  if (bytes < 1024) return '$bytes B';
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  var value = bytes / 1024;
  var unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return '${value.toStringAsFixed(value >= 10 ? 1 : 2)} ${units[unit]}';
}

String pluginDownloadStageLabel(String phase) => switch (phase) {
  'preparing' => '准备下载',
  'downloading' => '正在下载',
  'verifying' => '正在校验',
  'ready' => '已暂存',
  'cancelled' => '已取消',
  'failed' => '下载失败',
  _ => '下载状态未知',
};

String pluginDownloadProgress(PluginDownload download) {
  final stage = pluginDownloadStageLabel(download.phase);
  final received = formatPluginBytes(download.received);
  final total = download.total;
  if (total == null || total <= 0) {
    return '$stage · 已收 $received（总长未知）';
  }
  final ratio = download.percent != null
      ? download.percent! / 100
      : download.received / total;
  final percent = (ratio.clamp(0.0, 1.0) * 100).round();
  return '$stage $percent% · $received / ${formatPluginBytes(total)}';
}

/// Server drive lifecycle. The fallback keeps older snapshots usable.
String? pluginLifecycleAction(PluginRow row) {
  if (row.action != null) return row.action;
  if (!row.managed) return null;
  if (!row.enabled) return 'enable';
  if (row.pending) return 'restart';
  return 'disable';
}

String pluginActionLabel(String action) => switch (action) {
  'enable' => '开启',
  'restart' => '重启',
  'disable' => '关闭',
  _ => '不可操作',
};

String pluginErrorText(Object failure) =>
    failure.toString().replaceFirst(RegExp(r'^(Bad state|Exception): '), '');

/// Why a saved selection waits for a DSH restart instead of claiming it is already loaded.
String pluginRestartReasonLabel(String? reason) => switch (reason) {
  'no-hmr' => '当前 Host 未启用热加载',
  'package-moved' => '插件安装位置已变化',
  'host-module' => 'Host 模块需重新加载',
  'unmanaged-plugin' => '插件由 Host 管理，不能单独热切换',
  'module-comparison' => 'Host 模块比对要求重启',
  _ => '需要重启 DSH 加载',
};

bool canRetryPluginDownload(PluginRow row) {
  final phase = row.download?.phase;
  return row.latest != null &&
      (row.downloadAvailable || phase == 'failed' || phase == 'cancelled');
}

/// Static rows describe their install origin in prose (for example
/// `GitHub Release · owner/repo`); manager download targets only accept the
/// protocol kind, never that display label.
String pluginDownloadTargetSource(String sourceLabel) {
  final label = sourceLabel.trim().toLowerCase();
  return label == 'github' || label.startsWith('github release')
      ? 'github'
      : 'npm';
}

int pendingRestartCountFor(Iterable<PluginRow> rows) =>
    rows.where((row) => row.managed && row.enabled && row.pending).length;

List<PluginRow> mergePluginRows(
  List<PluginRow> staticRows,
  List<PluginRow> managerRows,
) {
  final merged = <String, PluginRow>{
    for (final row in managerRows) row.name: row,
  };
  for (final row in staticRows) {
    final manager = merged[row.name];
    if (manager == null) {
      merged[row.name] = row;
      continue;
    }
    // Manager owns lifecycle, staging and download state; static metadata fills
    // descriptive fields the manager row leaves empty.
    const authoritative = {
      'managed',
      'enabled',
      'pending',
      'stagedVersion',
      'action',
      'download',
      'downloadAvailable',
    };
    final combined = <String, Object?>{...row.raw};
    for (final entry in manager.raw.entries) {
      if (entry.value != null || authoritative.contains(entry.key)) {
        combined[entry.key] = entry.value;
      }
    }
    merged[row.name] = PluginRow(combined);
  }
  return merged.values.toList();
}

class LauncherController extends ChangeNotifier implements LauncherActions {
  static const _statusDisconnected = '状态通知连接已断开，重新打开管理窗口可重连。';
  LauncherController(this.native, {ProcessStarter? startProcess})
    : _startProcess = startProcess ?? Process.start;
  final NativeBridge native;
  final ProcessStarter _startProcess;
  late LauncherEnvironment environment;
  bool initialized = false,
      fullAccess = true,
      allowLanSettings = false,
      hideWindowOnStart = false;
  String? _password;
  String loginStatus = 'unknown', error = '', updateMessage = '尚未检查更新';
  String pluginMessage = '尚未检查插件版本';
  String sdkMessage = '等待 MacLauncher';
  String notificationMessage = '故障通知：尚未查询授权状态。';
  bool requestingNotificationAuthorization = false;
  bool dotTunnelEnabled = false;
  bool changingDotTunnel = false;
  String dotTunnelState = 'unknown';

  String get dotTunnelMessage => switch (dotTunnelState) {
    'off' => '隧道未开启。',
    'configured' => '配对已保存，点击启动以核验本机连接。',
    'waiting_host' => '已开启，等待 DSH Host 启动。',
    'missing_config' => '缺少隧道连接配置和本机会话观测配置。',
    'missing_tunnel_config' => '缺少隧道连接配置。',
    'missing_mcp_config' => '缺少本机会话观测配置。',
    'invalid_config' => '本机隧道配置无效，请检查文件权限和内容。',
    'checking_mcp' => '正在验证本机 MCP 并启动隧道。',
    'mcp_unavailable' => '本机 MCP 未就绪，隧道未启动。',
    'client_running' => '隧道客户端运行中，ChatGPT 连通尚未核验。',
    'client_exited' => '隧道客户端已退出，检查凭据或网络后再开启。',
    'start_failed' => '隧道启动失败，请检查本机配置、凭据和客户端。',
    'stop_failed' => '隧道停止未确认。请检查状态，不要重复启动。',
    _ => '隧道状态未确认。',
  };

  bool checkingUpdates = false, checkingPlugins = false;
  bool _pluginsBusySnapshot = false, _localPluginBusy = false;
  String? _pluginsApplyingSnapshot;
  final Set<String> _localApplyingPlugins = {},
      _startingDownloads = {},
      _cancellingDownloads = {};
  bool get pluginsBusy => _pluginsBusySnapshot || _localPluginBusy;
  String? get pluginsApplying =>
      _pluginsApplyingSnapshot ??
      (_localApplyingPlugins.isNotEmpty ? _localApplyingPlugins.first : null);
  List<PluginRow> plugins = [];
  bool pluginOperationInProgress(String name) =>
      pluginsBusy ||
      pluginsApplying == name ||
      _localApplyingPlugins.contains(name) ||
      _startingDownloads.contains(name) ||
      _cancellingDownloads.contains(name);
  bool pluginDownloadStarting(String name) => _startingDownloads.contains(name);
  bool pluginDownloadCancelling(String name) =>
      _cancellingDownloads.contains(name);
  int get pendingRestartCount => pendingRestartCountFor(plugins);
  AppUpdate? update;
  Uri? webUrl;
  List<String> lanUrls = [];
  ServiceStatus _web = ServiceStatus(state: ServiceState.stopped);
  ServiceStatus _service = ServiceStatus(
    state: ServiceState.stopped,
    ready: false,
  );
  bool _observingWeb = false, _observingService = false;
  bool _windowVisible = true;
  Process? _statusObserver;
  StreamSubscription<String>? _statusEvents;
  Future<void>? _watchStarting;
  Future<void>? _refreshingStatus;
  List<LogEntry> serviceLogEntries = [];
  final List<LogEntry> logs = [];
  String? _logInstanceId;
  bool _logsDropped = false;
  bool _closed = false;
  Future<void>? _mutation, _closeFuture;
  ServiceStatus get snapshot => _web;
  ServiceStatus get serviceSnapshot => _service;
  Map<String, int> _hostV8 = const {};
  Map<String, int> get hostV8 =>
      _service.state == ServiceState.running ? _hostV8 : const {};
  String? get logInstanceId => _logInstanceId;
  bool get logsTruncated => _logsDropped;
  bool get isActive =>
      _web.state == ServiceState.running ||
      _web.state == ServiceState.starting ||
      _mutation != null;
  bool get hasPassword => _password?.isNotEmpty == true;
  String get node => '${environment.resources}/node';
  String script(String name) =>
      '${environment.resources}/workflow/macos-launcher/runtime/$name';

  Future<void> initialize() async {
    environment = await native.load();
    fullAccess = environment.fullAccess;
    allowLanSettings = environment.allowLanSettings;
    hideWindowOnStart = environment.hideWindowOnStart;
    _password = environment.password;
    loginStatus = environment.loginStatus;
    initialized = true;
    await _refreshStatus();
    await _subscribeStatus();
    notifyListeners();
  }

  Future<void> _refreshStatus() => _refreshingStatus ??= _readStatus()
      .whenComplete(() => _refreshingStatus = null);

  Future<void> _readStatus() async {
    if (_closed || exiting || !initialized) return;
    if (File(script('service-cli.mjs')).existsSync()) {
      await _observeService();
    }
    if (File(script('web-cli.mjs')).existsSync()) {
      await _observeWeb();
    }
  }

  void setWindowVisible(bool visible) {
    if (_closed || _windowVisible == visible) return;
    _windowVisible = visible;
    if (visible) {
      unawaited(refreshWindowStatus());
    }
  }

  Future<void> refreshWindowStatus() async {
    await _refreshStatus();
    await _subscribeStatus();
  }

  Future<void> _subscribeStatus() async {
    if (_closed ||
        exiting ||
        !initialized ||
        !File(script('launcher-events.mjs')).existsSync()) {
      return;
    }
    if (_statusObserver != null) {
      _statusObserver!.stdin.writeln('refresh');
      return;
    }
    await (_watchStarting ??= _openStatusNotifications().whenComplete(
      () => _watchStarting = null,
    ));
  }

  Future<void> _openStatusNotifications() async {
    try {
      final child = await _startProcess(node, [
        script('launcher-events.mjs'),
        environment.dataRoot,
      ], environment: processEnvironment);
      if (_closed) {
        await child.stdin.close();
        await child.exitCode;
        return;
      }
      _statusObserver = child;
      unawaited(child.stderr.drain<void>());
      _statusEvents = child.stdout
          .transform(utf8.decoder)
          .transform(const LineSplitter())
          .listen((line) {
            if (_closed || !identical(_statusObserver, child)) return;
            try {
              final event = objectValue(jsonDecode(line));
              final source = event['source'];
              if (source != 'service' && source != 'web') {
                throw const FormatException('Unknown status source');
              }
              if (event['value'] is Map) {
                if (error == _statusDisconnected) error = '';
                final value = objectValue(event['value']);
                if (source == 'service') {
                  _setServiceSnapshot(value);
                } else {
                  _setWebSnapshot(value);
                }
              } else {
                final status = ServiceStatus(
                  state: event['missing'] == true
                      ? ServiceState.stopped
                      : ServiceState.unknown,
                  ready: false,
                  message: event['error'] as String?,
                );
                if (source == 'service') {
                  _service = status;
                } else {
                  _web = status;
                  if (event['missing'] == true) {
                    webUrl = null;
                    lanUrls = [];
                  }
                }
                notifyListeners();
              }
            } catch (failure) {
              reportError(failure);
            }
          }, onError: reportError);
      unawaited(
        child.exitCode.then((_) {
          if (_closed || !identical(_statusObserver, child)) return;
          _statusObserver = null;
          unawaited(_statusEvents?.cancel());
          _statusEvents = null;
          _service = ServiceStatus(state: ServiceState.unknown, ready: false);
          _web = ServiceStatus(state: ServiceState.unknown, ready: false);
          reportError(_statusDisconnected);
        }),
      );
    } catch (failure) {
      if (!_closed) reportError(failure);
    }
  }

  Map<String, String> get processEnvironment => {
    ...Platform.environment,
    'DSH_HOME': environment.home,
    'DSH_PERMISSION_MODE': fullAccess
        ? 'danger-full-access'
        : 'workspace-write',
    'DSH_ALLOW_LAN_SETTINGS': allowLanSettings ? '1' : '0',
    'DSH_LAUNCH_PASSWORD': ?_password,
  };

  Future<void> _ensureStationManager(String role) async {
    if (!environment.stationOwnsManagers) return;
    if (exiting || _closed) throw StateError('Station 正在退出。');
    await native.startStationManager(role);
  }

  void reportError(Object failure) {
    error = failure.toString().replaceAll(
      RegExp(r'token=[^&\s]+'),
      'token=<REDACTED>',
    );
    notifyListeners();
  }

  void clearError() {
    if (error.isEmpty) return;
    error = '';
    notifyListeners();
  }

  void setSdkMessage(String message) {
    sdkMessage = message;
    notifyListeners();
  }

  Future<Map<String, Object?>> _serviceCommand(
    String type, {
    Map<String, Object?> fields = const {},
  }) async {
    if (const {
      'start-service',
      'authorize-notifications',
      'set-dot-tunnel',
      'plugin-status',
      'start-plugin-download',
      'cancel-plugin-download',
      'plugin-action',
      'restart-pending-plugins',
    }.contains(type)) {
      await _ensureStationManager('service');
    }
    final child = await _startProcess(
      node,
      [
        script('service-cli.mjs'),
        environment.dataRoot,
        environment.resources,
        environment.home,
      ],
      environment: {
        ...processEnvironment,
        if (environment.stationOwnsManagers) 'DSH_STATION_OWNS_MANAGERS': '1',
      },
    );
    final output = child.stdout.transform(utf8.decoder).join();
    final diagnostics = child.stderr.transform(utf8.decoder).join();
    child.stdin.writeln(jsonEncode({'type': type, ...fields}));
    await child.stdin.close();
    final code = await child.exitCode;
    final text = await output;
    final stderr = await diagnostics;
    if (text.trim().isEmpty) {
      throw StateError('服务管理入口退出 $code：$stderr');
    }
    final reply = objectValue(jsonDecode(text));
    if (code != 0 || reply['ok'] != true) {
      throw StateError(reply['error'] as String? ?? '服务管理入口退出 $code：$stderr');
    }
    final value = objectValue(reply['value']);
    _setServiceSnapshot(value);
    return value;
  }

  void _setServiceSnapshot(Map<String, Object?> value) {
    final pluginSnapshot = value['plugins'];
    if (pluginSnapshot is Map) {
      final rows = pluginSnapshot['rows'];
      if (rows is List) {
        final next = rows.map((row) => PluginRow(objectValue(row))).toList();
        _pluginsBusySnapshot = pluginSnapshot['busy'] == true;
        _pluginsApplyingSnapshot = pluginSnapshot['applying'] as String?;
        for (final row in next) {
          final download = row.download;
          if (download != null &&
              (download.active || download.phase == 'ready')) {
            _startingDownloads.remove(row.name);
          }
          if (download == null || !download.active) {
            _cancellingDownloads.remove(row.name);
          }
        }
        plugins = next;
      }
    }
    final service = objectValue(value['service']);
    _service = ServiceStatus.fromJson(service);
    _hostV8 = _readV8(service['v8']);
    final dot = value['dotTunnel'];
    dotTunnelState = dot is Map && dot['state'] is String
        ? dot['state'] as String
        : 'unknown';
    dotTunnelEnabled = dot is Map && dot['enabled'] == true;

    final notification = value['notificationAuthorization'];
    if (notification is Map) {
      final settings = notification['authorization'];
      final request = notification['authorizationRequest'];
      final failure = request is Map ? request['error'] : null;
      requestingNotificationAuthorization =
          value['notificationAuthorizationPending'] == true ||
          request is Map && request['state'] == 'requesting';
      notificationMessage =
          notification['message'] as String? ??
          (failure is Map
              ? 'macOS 通知授权失败：${failure['message'] ?? failure['code']}'
              : null) ??
          (requestingNotificationAuthorization
              ? '正在等待 macOS 通知授权。'
              : switch (settings is Map ? settings['status'] : null) {
                  'authorized' => 'macOS 已授权故障通知。',
                  'provisional' => 'macOS 已允许静默故障通知。',
                  'denied' => 'macOS 已拒绝故障通知授权。',
                  'notDetermined' => '故障通知尚未获得 macOS 授权。',
                  _ => '故障通知授权状态未知，请查看服务日志。',
                });
    } else {
      notificationMessage = '故障通知：尚未查询授权状态。';
      requestingNotificationAuthorization = false;
    }
    serviceLogEntries = (value['logs'] as List)
        .cast<Map>()
        .map((row) => LogEntry(text: row['text'] as String))
        .toList();
    if (!_closed) notifyListeners();
  }

  @override
  Future<void> startService() async {
    if (_changingService) throw StateError('DSH 正在停止或重启');
    await _startService();
  }

  Future<void> _startService() async {
    if (_closed || exiting) throw StateError('启动器正在退出');
    _service = ServiceStatus(state: ServiceState.starting, ready: false);
    notifyListeners();
    try {
      await _serviceCommand('start-service');
    } catch (failure) {
      _service = ServiceStatus(
        state: ServiceState.failed,
        ready: false,
        message: failure.toString(),
        observedAt: DateTime.now().toUtc(),
      );
      notifyListeners();
      rethrow;
    }
  }

  @override
  Future<void> stopService() async {
    await _changeService('stop');
  }

  Future<bool> Function(ServiceStopInspection)? confirmServiceStop;
  bool _changingService = false;
  bool _serviceCommitStarted = false;
  String? serviceActionMessage;
  String? _pendingServiceStop;
  Future<void> restartService() async {
    await _changeService('restart');
  }

  Future<Map<String, Object?>?> _changeService(String action) async {
    if (exiting) throw StateError('正在退出 Station，请等待清理完成。');
    if (_closed || exiting) throw StateError('启动器正在退出');
    if (_changingService) throw StateError('DSH 服务已有停止或重启操作正在进行');
    final verb = action == 'restart' ? '重启' : '停止';
    _changingService = true;
    serviceActionMessage = '正在检查未完成的 DSH 工作…';
    notifyListeners();
    String? pending;
    try {
      final value = await _serviceCommand(
        'inspect-stop',
        fields: {'action': action},
      );
      final inspection = ServiceStopInspection(objectValue(value['stop']));
      if (inspection.stopped) {
        if (action == 'restart') await _startService();
        return null;
      }
      pending = inspection.operationId;
      if (pending == null) throw StateError('DSH 停止检查缺少操作标识');
      _pendingServiceStop = pending;
      if (_closed) throw StateError('启动器正在退出，已取消 DSH 停止操作');
      var confirmed = false;
      if (inspection.needsConfirmation) {
        serviceActionMessage = '等待确认$verb DSH 服务…';
        notifyListeners();
        final confirm = confirmServiceStop;
        if (confirm == null) {
          throw StateError(
            inspection.unknown
                ? '任务状态未知，请在 DSH 启动器中确认$verb。'
                : '请在 DSH 启动器中确认$verb。',
          );
        }
        confirmed = await confirm(inspection);
        if (!confirmed || _closed) throw StateError('已取消$verb');
      }
      _serviceCommitStarted = true;
      serviceActionMessage = '正在$verb DSH 服务…';
      notifyListeners();
      try {
        final result = await _serviceCommand(
          action == 'restart' ? 'restart-service' : 'stop-service',
          fields: {'operationId': pending, 'confirmed': confirmed},
        );
        pending = null;
        return result;
      } finally {
        _serviceCommitStarted = false;
      }
    } finally {
      try {
        if (pending != null) {
          await _serviceCommand(
            'cancel-stop',
            fields: {'operationId': pending},
          );
        }
      } finally {
        _pendingServiceStop = null;
        _changingService = false;
        serviceActionMessage = null;
        if (!_closed) notifyListeners();
      }
    }
  }

  Future<void> _observeService() async {
    if (_closed || _observingService) return;
    _observingService = true;
    try {
      await serviceStatus();
    } catch (failure) {
      _service = ServiceStatus(
        state: ServiceState.unknown,
        ready: false,
        message: failure.toString(),
        observedAt: DateTime.now().toUtc(),
      );
      if (!_closed) notifyListeners();
    } finally {
      _observingService = false;
    }
  }

  Future<ServiceStatus> serviceStatus() async {
    await _serviceCommand('status');
    return _service;
  }

  Map<String, int> _readV8(Object? value) => {
    if (value is Map)
      for (final MapEntry(:key, :value) in value.entries)
        if (key is String && value is int) key: value,
  };

  Future<void> setDotTunnelEnabled(bool enabled) =>
      _runDotTunnelCommand('set-dot-tunnel', fields: {'enabled': enabled});

  Future<Map<String, Object?>> loadDotSetup() async {
    return objectValue(
      (await _serviceCommand('dot-setup-preview'))['dotSetup'],
    );
  }

  Future<void> configureDotTunnel(Map<String, Object?> pairing) =>
      _runDotTunnelCommand(
        'configure-dot-tunnel',
        fields: {'pairing': pairing},
      );

  Future<void> restartDotTunnel() => _runDotTunnelCommand('restart-dot-tunnel');

  Future<void> _runDotTunnelCommand(
    String command, {
    Map<String, Object?> fields = const {},
  }) async {
    if (_closed || exiting || changingDotTunnel) return;
    changingDotTunnel = true;
    notifyListeners();
    try {
      await _serviceCommand(command, fields: fields);
    } finally {
      changingDotTunnel = false;
      if (!_closed) notifyListeners();
    }
  }

  Future<void> authorizeServiceNotifications() async {
    if (_closed || exiting) throw StateError('启动器正在退出');
    if (requestingNotificationAuthorization) return;
    requestingNotificationAuthorization = true;
    notificationMessage = '正在等待 macOS 通知授权。';
    notifyListeners();
    try {
      await _serviceCommand('authorize-notifications');
    } catch (_) {
      requestingNotificationAuthorization = false;
      notificationMessage = '故障通知授权结果未知，请查看服务日志。';
      notifyListeners();
      rethrow;
    }
  }

  Future<void> refreshServiceNotificationStatus() async {
    if (_closed || exiting) throw StateError('启动器正在退出');
    await _serviceCommand('notification-status');
  }

  @override
  Future<LogBatch> serviceLogs(LogQuery query) async {
    final value = await _serviceCommand('logs');
    final rows = (value['logs'] as List).cast<Map>();
    return LogBatch(
      entries: rows
          .skip(rows.length > query.limit ? rows.length - query.limit : 0)
          .map((row) => LogEntry(text: row['text'] as String))
          .toList(),
      instanceId: _service.instanceId,
      truncated: rows.length > query.limit,
      observedAt: DateTime.now().toUtc(),
    );
  }

  @override
  Future<void> startWeb() => _mutate(_startWeb);

  Future<void> _mutate(Future<void> Function() action) async {
    if (_closed || exiting) throw StateError('启动器正在退出');
    if (_mutation != null) {
      throw ProtocolError(ProtocolError.busy, 'Web 服务正在启动或回收');
    }
    final completed = Completer<void>();
    _mutation = completed.future;
    try {
      await action();
    } finally {
      _mutation = null;
      completed.complete();
      notifyListeners();
    }
  }

  Future<Map<String, Object?>> _webCommand(String type) async {
    if (type == 'start-web') await _ensureStationManager('web');
    final child = await _startProcess(
      node,
      [script('web-cli.mjs'), environment.dataRoot, environment.resources],
      environment: {
        ...processEnvironment,
        if (environment.stationOwnsManagers) 'DSH_STATION_OWNS_MANAGERS': '1',
      },
    );
    final output = child.stdout.transform(utf8.decoder).join();
    final diagnostics = child.stderr.transform(utf8.decoder).join();
    child.stdin.writeln(
      jsonEncode({
        'type': type,
        if (type == 'start-web' &&
            kDebugMode &&
            environment.testSocket != null &&
            Platform.environment['DSH_LAUNCHER_TEST_PORT'] != null)
          'port': int.parse(Platform.environment['DSH_LAUNCHER_TEST_PORT']!),
      }),
    );
    await child.stdin.close();
    final code = await child.exitCode;
    final text = await output;
    final stderr = await diagnostics;
    if (text.trim().isEmpty) throw StateError('Web 管理入口退出 $code：$stderr');
    final reply = objectValue(jsonDecode(text));
    if (code != 0 || reply['ok'] != true) {
      throw StateError(reply['error'] as String? ?? 'Web 服务请求失败');
    }
    final value = objectValue(reply['value']);
    _setWebSnapshot(value);
    return value;
  }

  void _setWebSnapshot(Map<String, Object?> value) {
    _setSnapshot(objectValue(value['web']));
    logs.clear();
    logs.addAll(
      (value['logs'] as List).cast<Map>().map(
        (row) => LogEntry(text: row['text'] as String),
      ),
    );
    if (!_closed) notifyListeners();
  }

  Future<void> _observeWeb() async {
    if (_closed || _observingWeb) return;
    _observingWeb = true;
    try {
      await _webCommand('status');
    } catch (failure) {
      _web = ServiceStatus(
        state: ServiceState.failed,
        message: failure.toString(),
        observedAt: DateTime.now().toUtc(),
      );
      if (!_closed) notifyListeners();
    } finally {
      _observingWeb = false;
    }
  }

  Future<void> _startWeb() async {
    if (exiting) throw StateError('启动器正在退出');
    if (!hasPassword) throw StateError('请先设置内网访问密码');
    error = '';
    _web = ServiceStatus(
      state: ServiceState.starting,
      ready: false,
      observedAt: DateTime.now().toUtc(),
    );
    notifyListeners();
    try {
      await _webCommand('start-web');
    } catch (failure) {
      _web = ServiceStatus(
        state: ServiceState.failed,
        message: failure.toString(),
        observedAt: DateTime.now().toUtc(),
      );
      rethrow;
    }
  }

  Future<void> openDesktop() async {
    if (exiting) throw StateError('启动器正在退出');
    await _serviceCommand('open-desktop');
  }

  void _setSnapshot(Map<String, Object?> value) {
    final state = ServiceState.fromJson(value['state'] as String? ?? 'unknown');
    final instance = value['instanceId'] as String?;
    if (instance != null && instance != _logInstanceId) {
      logs.clear();
      _logsDropped = false;
      _logInstanceId = instance;
    }
    if (state == ServiceState.running && value['url'] is String) {
      webUrl = Uri.parse(value['url'] as String);
      lanUrls = (value['lanUrls'] as List? ?? []).cast<String>();
    } else if (state == ServiceState.stopped) {
      webUrl = null;
      lanUrls = [];
    }
    _web = ServiceStatus(
      state: state,
      instanceId: value['instanceId'] as String?,
      ready: state == ServiceState.running && value['ready'] == true,
      message: value['error'] as String?,
      observedAt: switch (value['observedAt']) {
        final String s => DateTime.tryParse(s)?.toUtc(),
        _ => null,
      },
    );
  }

  @override
  Future<void> stopWeb() => _mutate(_stopWeb);

  Future<void> _stopWeb() async {
    await _webCommand('recycle-web');
  }

  Future<void> restartWeb() => _mutate(() async {
    await _stopWeb();
    await _startWeb();
  });

  @override
  Future<ServiceStatus> webStatus() async {
    await _webCommand('status');
    return _web;
  }

  @override
  Future<ServiceStatus> desktopStatus() => serviceStatus();

  @override
  Future<LogBatch> recentLogs(LogQuery query) async {
    await _webCommand('logs');
    return LogBatch(
      entries: logs
          .skip(logs.length > query.limit ? logs.length - query.limit : 0)
          .toList(),
      instanceId: _logInstanceId,
      truncated: logs.length > query.limit || _logsDropped,
      observedAt: DateTime.now().toUtc(),
    );
  }

  @override
  Future<void> showWindow() => native.showWindow();
  @override
  Future<bool> setEntryManaged(bool managed) => native.setEntryManaged(managed);

  Future<void> savePreferences(
    bool access,
    bool lan, {
    bool? hideWindowOnStart,
  }) async {
    final hide = hideWindowOnStart ?? this.hideWindowOnStart;
    await native.savePreferences(access, lan, hideWindowOnStart: hide);
    fullAccess = access;
    allowLanSettings = lan;
    this.hideWindowOnStart = hide;
    notifyListeners();
  }

  Future<void> savePassword(String value) async {
    if (value.isEmpty || utf8.encode(value).length > 1024) {
      throw StateError('密码须为 1–1024 字节');
    }
    await native.savePassword(value);
    _password = value;
    await Future.wait([if (isActive) _webCommand('set-password')]);
    notifyListeners();
  }

  Future<void> refreshLoginStatus() async {
    loginStatus = await native.getLoginStatus();
    notifyListeners();
  }

  Future<void> setLoginEnabled(bool enabled) async {
    try {
      loginStatus = await native.setLoginEnabled(enabled);
    } catch (_) {
      loginStatus = await native.getLoginStatus();
      rethrow;
    } finally {
      notifyListeners();
    }
  }

  Future<void> checkUpdates() async {
    if (checkingUpdates) return;
    checkingUpdates = true;
    update = null;
    updateMessage = '正在检查更新…';
    notifyListeners();
    final http = HttpClient()..connectionTimeout = const Duration(seconds: 10);
    try {
      final body = await (() async {
        final request = await http.getUrl(
          Uri.parse(
            kDebugMode && environment.testSocket != null
                ? environment.testReleaseEndpoint ?? 'https://api.github.com/repos/Ghost233/DSH-Workflow/releases?per_page=100'
                : 'https://api.github.com/repos/Ghost233/DSH-Workflow/releases?per_page=100',
          ),
        );
        request.headers.set('Accept', 'application/vnd.github+json');
        request.headers.set('User-Agent', 'DSH-Workflow-macOS');
        final response = await request.close();
        if (response.statusCode != 200) {
          throw HttpException('GitHub 发布接口 ${response.statusCode}');
        }
        return response.transform(utf8.decoder).join();
      })().timeout(const Duration(seconds: 10));
      update = newerRelease(body, environment.appVersion);
      updateMessage = update == null ? '暂无新版本' : '发现新版本 ${update!.version}';
    } catch (failure) {
      updateMessage = '检查更新失败：$failure';
    } finally {
      http.close(force: true);
      checkingUpdates = false;
      notifyListeners();
    }
  }

  Future<void> checkPlugins() async {
    await refreshPlugins();
  }

  PluginRow? _pluginNamed(String name) {
    for (final row in plugins) {
      if (row.name == name) return row;
    }
    return null;
  }

  /// 汇总静态版本盘面与 manager 的启用/暂存/下载状态。
  Future<void> refreshPlugins() async {
    if (checkingPlugins || pluginsBusy) return;
    checkingPlugins = true;
    pluginMessage = '正在刷新插件状态…';
    notifyListeners();
    try {
      final report = await _runReport('plugin-versions.mjs', [
        environment.resources,
        environment.dataRoot,
      ]);
      final rows = report['rows'];
      if (rows is! List) throw const FormatException('Missing plugin rows');
      final staticRows = rows
          .map((row) => PluginRow(objectValue(row)))
          .toList();
      String? managerIssue;
      Map<String, Object?>? managerRows;
      try {
        final value = await _serviceCommand('plugin-status');
        final snapshot = value['plugins'];
        if (snapshot is Map && snapshot['rows'] is List) {
          managerRows = objectValue(snapshot);
        } else {
          managerIssue = '服务未返回插件状态';
        }
      } catch (failure) {
        managerIssue = '未能读取服务插件状态（${pluginErrorText(failure)}）';
      }
      if (managerRows != null) {
        final managed = (managerRows['rows'] as List)
            .map((row) => PluginRow(objectValue(row)))
            .toList();
        plugins = mergePluginRows(staticRows, managed);
        managerIssue = null;
      } else {
        plugins = staticRows;
      }
      final drift = plugins.where((p) => p.status == 'drift').length;
      pluginMessage = managerIssue == null
          ? '共 ${plugins.length} 项；$drift 项版本偏差；$pendingRestartCount 项待重启生效。'
          : '共 ${plugins.length} 项；$drift 项版本偏差；$managerIssue。';
    } catch (failure) {
      pluginMessage = '插件检查失败：${pluginErrorText(failure)}';
    } finally {
      checkingPlugins = false;
      if (!_closed) notifyListeners();
    }
  }

  /// 只为已有可用新版且当前无活动下载的行发起下载；重复点击为无操作。
  Future<void> startPluginDownload(String name) async {
    final row = _pluginNamed(name);
    if (row == null ||
        row.download?.active == true ||
        !canRetryPluginDownload(row)) {
      return;
    }
    if (pluginsBusy || pluginOperationInProgress(name) || row.latest == null) {
      return;
    }
    final source = pluginDownloadTargetSource(row.source);
    final version = row.latest!;
    _startingDownloads.add(name);
    pluginMessage = '正在开始下载 $name $version…';
    notifyListeners();
    try {
      await _serviceCommand(
        'start-plugin-download',
        fields: {
          'targets': [
            {'name': name, 'version': version, 'source': source},
          ],
        },
      );
      pluginMessage = '已开始下载 $name $version。';
    } catch (failure) {
      pluginMessage = '启动下载 $name 失败：${pluginErrorText(failure)}';
      rethrow;
    } finally {
      _startingDownloads.remove(name);
      if (!_closed) notifyListeners();
    }
  }

  Future<void> cancelPluginDownload(String name) async {
    final row = _pluginNamed(name);
    if (row?.download?.active != true ||
        _cancellingDownloads.contains(name) ||
        _startingDownloads.contains(name)) {
      return;
    }
    _cancellingDownloads.add(name);
    pluginMessage = '正在取消 $name 下载…';
    notifyListeners();
    try {
      await _serviceCommand('cancel-plugin-download', fields: {'name': name});
      pluginMessage = '已取消 $name 下载。';
    } catch (failure) {
      pluginMessage = '取消 $name 下载失败：${pluginErrorText(failure)}';
      rethrow;
    } finally {
      _cancellingDownloads.remove(name);
      if (!_closed) notifyListeners();
    }
  }

  Future<void> applyPluginAction(String name, String action) async {
    if (!const {'enable', 'restart', 'disable'}.contains(action)) {
      throw ArgumentError.value(action, 'action', '未知插件操作');
    }
    if (pluginsBusy || pluginOperationInProgress(name)) return;
    _localPluginBusy = true;
    _localApplyingPlugins.add(name);
    pluginMessage = '正在${pluginActionLabel(action)} $name…';
    notifyListeners();
    try {
      final value = await _serviceCommand(
        'plugin-action',
        fields: {'name': name, 'action': action},
      );
      final plugins = value['plugins'] is Map ? objectValue(value['plugins']) : const <String, Object?>{};
      final operation = plugins['operation'] is Map ? objectValue(plugins['operation']) : const <String, Object?>{};
      if (operation['restartRequired'] == true) {
        pluginMessage =
            '已保存 $name 的选择，需重启 DSH 生效（${pluginRestartReasonLabel(operation['restartReason'] as String?)}）；当前运行状态未改变。';
      } else {
        pluginMessage = '已${pluginActionLabel(action)} $name。';
      }
    } catch (failure) {
      pluginMessage =
          '${pluginActionLabel(action)} $name 失败：${pluginErrorText(failure)}';
      rethrow;
    } finally {
      _localApplyingPlugins.remove(name);
      _localPluginBusy = false;
      if (!_closed) notifyListeners();
    }
  }

  Future<void> restartPendingPlugins() async {
    final count = pendingRestartCount;
    if (count == 0 || pluginsBusy) return;
    _localPluginBusy = true;
    pluginMessage = '正在重启 $count 个待生效插件…';
    notifyListeners();
    try {
      final value = await _serviceCommand('restart-pending-plugins');
      final plugins = value['plugins'] is Map ? objectValue(value['plugins']) : const <String, Object?>{};
      final operation = plugins['operation'] is Map ? objectValue(plugins['operation']) : const <String, Object?>{};
      final results = operation['results'];
      final restartRequired = results is List &&
          results.any((item) => objectValue(item)['restartRequired'] == true);
      final remaining = pendingRestartCount;
      if (restartRequired) {
        pluginMessage =
            '已保存待生效选择，需重启 DSH 生效；$remaining 个插件仍待生效，请查看单项状态或日志。';
      } else {
        pluginMessage = remaining == 0
            ? '已重启 $count 个待生效插件。'
            : '已处理 $count 个待生效插件，仍有 $remaining 个待生效，请查看单项状态或日志。';
      }
    } catch (failure) {
      pluginMessage = '重启待生效插件失败：${pluginErrorText(failure)}';
      rethrow;
    } finally {
      _localPluginBusy = false;
      if (!_closed) notifyListeners();
    }
  }

  Future<void> bindGithubPlugin(
    String name,
    String repository, {
    bool standardTag = false,
  }) async {
    if (checkingPlugins || pluginsBusy) throw StateError('插件操作正在进行');
    await _runReport('github-plugin-bindings.mjs', [
      environment.resources,
      environment.dataRoot,
      name,
      repository,
      standardTag ? 'v' : '',
    ]);
    await checkPlugins();
  }

  Future<void> openStartupChecklist() async {
    final path = '${environment.dataRoot}/startup-plugins.json';
    if (!await File(path).exists()) {
      await _runReport('plugin-configuration.mjs', [
        environment.resources,
        environment.dataRoot,
      ]);
    }
    final result = await Process.run('/usr/bin/open', ['-t', path]);
    if (result.exitCode != 0) {
      throw StateError('无法打开启动检查名单 $path：${result.stderr}');
    }
  }

  Future<Map<String, Object?>> _runReport(
    String file,
    List<String> arguments,
  ) async {
    final result = await Process.run(node, [
      script(file),
      ...arguments,
    ], environment: processEnvironment);
    if (result.exitCode != 0) {
      throw StateError('检查器退出 ${result.exitCode}：${result.stderr}');
    }
    return objectValue(jsonDecode(result.stdout.toString()));
  }

  bool exiting = false;
  String exitMessage = '';
  void beginQuit() {
    exiting = true;
    error = '';
    exitMessage = '正在退出并停止全部服务…';
    notifyListeners();
  }

  Future<void> close() => _closeFuture ??= _close();

  Future<void> _close() async {
    _closed = true;
    if (kDebugMode &&
        environment.testSocket != null &&
        Platform.environment['DSH_LAUNCHER_TEST_START_GATE'] != null) {
      await File('${environment.dataRoot}/lifecycle-close-started')
          .writeAsString('close-started');
    }
    await _watchStarting;
    final observer = _statusObserver;
    _statusObserver = null;
    await observer?.stdin.close();
    await observer?.exitCode;
    await _statusEvents?.cancel();
    if (_pendingServiceStop != null && !_serviceCommitStarted) {
      await _serviceCommand(
        'cancel-stop',
        fields: {'operationId': _pendingServiceStop},
      );
      _pendingServiceStop = null;
    }
    await _mutation;
  }
}

typedef ProcessStarter = Future<Process> Function(
  String executable,
  List<String> arguments, {
  String? workingDirectory,
  Map<String, String>? environment,
});
