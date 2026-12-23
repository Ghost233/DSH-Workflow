import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dsh_workflow_launcher/launcher_controller.dart';
import 'package:dsh_workflow_launcher/native_bridge.dart';
import 'package:flutter_test/flutter_test.dart';

import '../tool/fixture_processes.dart';

import 'package:maclauncher_sdk/maclauncher_sdk.dart';

class FixtureNative extends NativeBridge {
  FixtureNative(this.root);
  final String root;
  bool? savedHideWindowOnStart;
  bool failPreferences = false;
  @override
  Future<void> showWindow() async {}
  @override
  Future<void> savePreferences(
    bool fullAccess,
    bool allowLanSettings, {
    required bool hideWindowOnStart,
  }) async {
    if (failPreferences) throw StateError('Preference storage refused');
    savedHideWindowOnStart = hideWindowOnStart;
  }

  @override
  Future<LauncherEnvironment> load() async => LauncherEnvironment({
    'resources': root,
    'dataRoot': root,
    'home': root,
    'appVersion': '0.2.3',
    'loginStatus': 'disabled',
    if (savedHideWindowOnStart != null)
      'hideWindowOnStart': savedHideWindowOnStart,
    'password': 'fixture-only',
  });
}

// The only test I/O adaptation is an ephemeral port. Every result comes from
// the actual project CLI and gateway; no DSH service is simulated.
const webPortAdapter = r"""
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
let body = '';
for await (const chunk of process.stdin) body += chunk;
const request = JSON.parse(body);
if (request.type === 'start-web') request.port = 0;
const child = spawn(process.execPath, [fileURLToPath(new URL('./web-cli-runtime.mjs', import.meta.url)), ...process.argv.slice(2)], {
  env: process.env, stdio: ['pipe', 'inherit', 'inherit'],
});
child.stdin.end(JSON.stringify(request));
child.once('error', error => { console.error(error.message); process.exitCode = 1; });
child.once('exit', code => { process.exitCode = code ?? 1; });
""";

Future<int?> ownedWebPid(Directory root) async {
  final record = File('${root.path}/global/.dsh-workflow/web/manager.json');
  if (!await record.exists()) return null;
  expect(await FileSystemEntity.isLink(record.path), isFalse);
  expect(
    await record.parent.resolveSymbolicLinks(),
    record.parent.absolute.path,
  );
  expect((await record.stat()).mode & 0x3f, 0);
  final value = jsonDecode(await record.readAsString()) as Map;
  final pid = value['pid'] as int;
  expect((await fixtureProcesses(root, 'web')).pid, pid);
  return pid;
}

Future<({LauncherController model, Directory root})> fixture({
  ProcessStarter? startProcess,
  bool webRuntime = false,
}) async {
  final root = await Directory('/private/tmp').createTemp('dsh-controller-');
  final node = Process.runSync('/usr/bin/which', ['node']);
  expect(node.exitCode, 0, reason: 'A Node toolchain must be initialized');
  await Link('${root.path}/node').create(node.stdout.toString().trim());
  final scripts = await Directory(
    '${root.path}/workflow/macos-launcher/runtime',
  ).create(recursive: true);
  final model = LauncherController(
    FixtureNative(root.path),
    startProcess: startProcess,
  );
  await model.initialize();
  addTearDown(() async {
    await model.close();
    final pid = await ownedWebPid(root);
    if (pid != null) {
      Process.killPid(pid, ProcessSignal.sigcont);
      Process.killPid(pid, ProcessSignal.sigterm);
      final elapsed = Stopwatch()..start();
      final record = File('${root.path}/global/.dsh-workflow/web/manager.json');
      while (elapsed.elapsed < const Duration(seconds: 10)) {
        if (!await record.exists() &&
            (await Process.run('/bin/kill', ['-0', '$pid'])).exitCode != 0) {
          break;
        }
        await Future<void>.delayed(const Duration(milliseconds: 10));
      }
      expect(
        await record.exists(),
        isFalse,
        reason: 'owned Web fixture control resources are released',
      );
      expect(
        (await Process.run('/bin/kill', ['-0', '$pid'])).exitCode,
        isNot(0),
      );
    }
    model.dispose();
    await root.delete(recursive: true);
  });
  if (webRuntime) {
    final launcher = Directory.current.parent;
    expect(
      File('${launcher.path}/flutter/pubspec.yaml').existsSync(),
      isTrue,
      reason: 'The fixed Flutter test command runs from macos-launcher/flutter',
    );
    for (final name in [
      'global-supervisor.mjs',
      'launcher-events.mjs',
      'manager-control.mjs',
      'manager-websocket.mjs',
      'lan-gateway.mjs',
      'web-control.mjs',
      'service-control.mjs',
      'status-notifications.mjs',
    ]) {
      await File('${launcher.path}/runtime/$name')
          .copy('${scripts.path}/$name');
    }
    final candidateResources =
        Platform.environment['DSH_SERVICE_TEST_RESOURCES'];
    final modules = candidateResources == null || candidateResources.isEmpty
        ? '${launcher.path}/node_modules'
        : '$candidateResources/node_modules';
    expect(
      await Directory(modules).exists(),
      isTrue,
      reason: 'The Web fixture requires the candidate runtime dependencies',
    );
    await Link('${root.path}/node_modules').create(modules);
    await File('${launcher.path}/runtime/web-cli.mjs')
        .copy('${scripts.path}/web-cli-runtime.mjs');
    await File('${launcher.parent.path}/dsh-runtime.json')
        .copy('${root.path}/workflow/dsh-runtime.json');
    await File('${scripts.path}/web-cli.mjs').writeAsString(webPortAdapter);
  }
  return (model: model, root: root);
}

Future<int> responseCode(Uri url) async {
  final client = HttpClient();
  try {
    final response = await (await client.getUrl(url))
        .close()
        .timeout(const Duration(seconds: 5));
    await response.drain<void>();
    return response.statusCode;
  } finally {
    client.close(force: true);
  }
}

void main() {
  test('plugin lifecycle and staging go through the service manager without restarting DSH', () async {
    final f = await fixture();
    final calls = '${f.root.path}/plugin-calls.jsonl';
    await File(f.model.script('service-cli.mjs')).writeAsString(
      r"""
import fs from 'node:fs';
let body = '';
for await (const chunk of process.stdin) body += chunk;
const request = JSON.parse(body);
fs.appendFileSync(CALLS, JSON.stringify(request) + '\n');
const row = {
  name: 'plugin-fixture', source: 'npm', current: '0.24.2', latest: '0.25.0',
  latestStatus: 'ok', expected: null, supportedDsh: null, latestSupportedDsh: null,
  status: 'installed', updatable: true, note: null, githubBindable: false,
  githubRepository: null, managed: true, enabled: true, pending: true,
  stagedVersion: '0.25.0', download: null, action: 'restart', downloadAvailable: false,
};
if (process.argv.length !== 5) throw new Error('Unexpected profile argument');
const service = { state: 'stopped', ready: false, observedAt: new Date().toISOString() };
const value = { service, logs: [], plugins: { rows: [row], busy: false, applying: null } };
if (request.type === 'plugin-action') {
  if (request.name !== row.name || request.action !== 'restart') throw new Error('Unexpected action');
  row.pending = false; row.stagedVersion = null; row.action = 'disable';
} else if (request.type !== 'plugin-status' && request.type !== 'status') {
  throw new Error('Unexpected command: ' + request.type);
}
console.log(JSON.stringify({ ok: true, value }));
"""
          .replaceFirst('CALLS', jsonEncode(calls)),
    );
    await File(f.model.script('plugin-versions.mjs'))
        .writeAsString('console.log(JSON.stringify({ rows: [] }));');

    await f.model.refreshPlugins();
    expect(f.model.plugins.single.name, 'plugin-fixture');
    expect(f.model.plugins.single.stagedVersion, '0.25.0');
    expect(pluginLifecycleAction(f.model.plugins.single), 'restart');
    expect(f.model.pendingRestartCount, 1);

    await f.model.applyPluginAction('plugin-fixture', 'restart');
    final requests = await File(calls)
        .readAsLines()
        .then((lines) => lines.map(jsonDecode).cast<Map>().toList());
    expect(requests.map((r) => r['type']), ['plugin-status', 'plugin-action']);
    expect(requests.last['name'], 'plugin-fixture');
    expect(requests.last['action'], 'restart');
    expect(requests.any((r) => r['type'] == 'update-plugins'), isFalse);
    expect(f.model.plugins.single.pending, isFalse);
    expect(f.model.plugins.single.stagedVersion, isNull);
    expect(f.model.pluginMessage, '已重启 plugin-fixture。');
  });

  test('plugin refresh merges manager lifecycle and restart batch is sent to manager', () async {
    final f = await fixture();
    final calls = '${f.root.path}/plugin-batch-calls.jsonl';
    final stateFile = '${f.root.path}/plugin-batch-state.json';
    await File(f.model.script('service-cli.mjs')).writeAsString(
      r"""
import fs from 'node:fs';
let body = '';
for await (const chunk of process.stdin) body += chunk;
const request = JSON.parse(body);
fs.appendFileSync(CALLS, JSON.stringify(request) + '\n');
const initialRows = [
  { name: 'alpha', source: 'GitHub Release · acme/alpha', current: '1.0.0', latest: '1.1.0', latestStatus: 'ok',
    expected: null, supportedDsh: null, latestSupportedDsh: null, status: 'drift',
    updatable: true, note: null, githubBindable: false, githubRepository: null,
    managed: true, enabled: true, pending: true, stagedVersion: '1.1.0',
    download: null, action: 'restart', downloadAvailable: false },
  { name: 'beta', source: 'DSH 当前配置', current: '2.0.0', latest: '2.0.0', latestStatus: 'ok',
    expected: null, supportedDsh: null, latestSupportedDsh: null, status: 'installed',
    updatable: false, note: null, githubBindable: false, githubRepository: null,
    managed: true, enabled: true, pending: true, stagedVersion: '2.0.0',
    download: null, action: 'restart', downloadAvailable: false },
  { name: 'unmanaged', source: 'DSH 当前配置', current: '2.0.0', latest: '3.0.0', latestStatus: 'ok',
    expected: null, supportedDsh: null, latestSupportedDsh: null, status: 'installed',
    updatable: false, note: null, githubBindable: false, githubRepository: null,
    managed: false, enabled: true, pending: false, stagedVersion: null,
    download: null, action: null, downloadAvailable: false },
];
const rows = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : initialRows;
if (request.type === 'restart-pending-plugins') {
  for (const row of rows) { if (row.managed && row.enabled && row.pending) { row.pending = false; row.stagedVersion = null; row.action = 'disable'; } }
  fs.writeFileSync(STATE, JSON.stringify(rows));
} else if (request.type !== 'plugin-status' && request.type !== 'status') {
  throw new Error('Unexpected command: ' + request.type);
}
const service = { state: 'stopped', ready: false, observedAt: new Date().toISOString() };
console.log(JSON.stringify({ ok: true, value: { service, logs: [], plugins: { rows, busy: false, applying: null } } }));
"""
          .replaceAll('CALLS', jsonEncode(calls))
          .replaceAll('STATE', jsonEncode(stateFile)),
    );
    await File(f.model.script('plugin-versions.mjs')).writeAsString(r"""
console.log(JSON.stringify({ rows: [
  { name: 'alpha', source: 'DSH profile', current: '1.0.0', latest: '1.1.0', latestStatus: 'ok', status: 'drift', updatable: true, note: 'static metadata' },
  { name: 'unmanaged', source: 'DSH profile', current: '3.0.0', latest: '3.0.0', latestStatus: 'ok', status: 'installed', updatable: false }
] }));
""");

    await f.model.refreshPlugins();
    expect(f.model.plugins.map((r) => r.name), ['alpha', 'beta', 'unmanaged']);
    expect(f.model.plugins.first.note, 'static metadata');
    expect(f.model.plugins.last.managed, isFalse);
    expect(pluginLifecycleAction(f.model.plugins.last), isNull);
    expect(f.model.pendingRestartCount, 2);

    await f.model.restartPendingPlugins();
    expect(f.model.pendingRestartCount, 0);
    expect(f.model.pluginMessage, '已重启 2 个待生效插件。');
    final requests = await File(calls)
        .readAsLines()
        .then((lines) => lines.map(jsonDecode).cast<Map>().toList());
    expect(requests.last['type'], 'restart-pending-plugins');
  });

  test('plugin download cancel and retry update controller state from manager snapshots', () async {
    final f = await fixture();
    final calls = '${f.root.path}/plugin-download-calls.jsonl';
    final stateFile = '${f.root.path}/plugin-download-state.json';
    await File(f.model.script('service-cli.mjs')).writeAsString(
      r"""
import fs from 'node:fs';
let body = '';
for await (const chunk of process.stdin) body += chunk;
const request = JSON.parse(body);
fs.appendFileSync(CALLS, JSON.stringify(request) + '\n');
const initialRow = {
  name: 'alpha', source: 'GitHub Release · acme/alpha', current: '1.0.0', latest: '1.1.0', latestStatus: 'ok',
  expected: null, supportedDsh: null, latestSupportedDsh: null, status: 'drift',
  updatable: true, note: null, githubBindable: false, githubRepository: null,
  managed: true, enabled: true, pending: false, stagedVersion: null,
  download: { phase: 'failed', received: 0, total: null, percent: null, error: '网络中断', code: 'download_failed', version: '1.1.0' },
  action: 'disable', downloadAvailable: true };
const row = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : initialRow;
if (request.type === 'start-plugin-download') {
  const target = request.targets?.[0];
  if (target?.name !== row.name || target?.version !== row.latest || target?.source !== 'github') throw new Error('Unexpected target');
  row.download = { phase: 'downloading', received: 512, total: 1024, percent: 50, error: null, code: null, version: row.latest };
  row.downloadAvailable = false;
  fs.writeFileSync(STATE, JSON.stringify(row));
} else if (request.type === 'cancel-plugin-download') {
  if (request.name !== row.name || row.download?.phase !== 'downloading') throw new Error('Unexpected cancel');
  row.download = { phase: 'cancelled', received: 512, total: 1024, percent: 50, error: '用户取消', code: 'cancelled', version: row.latest };
  row.downloadAvailable = true;
  fs.writeFileSync(STATE, JSON.stringify(row));
} else if (request.type !== 'plugin-status' && request.type !== 'status') {
  throw new Error('Unexpected command: ' + request.type);
}
const service = { state: 'stopped', ready: false, observedAt: new Date().toISOString() };
console.log(JSON.stringify({ ok: true, value: { service, logs: [], plugins: { rows: [row], busy: false, applying: null } } }));
"""
          .replaceAll('CALLS', jsonEncode(calls))
          .replaceAll('STATE', jsonEncode(stateFile)),
    );
    await f.model.serviceStatus();
    expect(f.model.plugins.single.download?.phase, 'failed');
    expect(canRetryPluginDownload(f.model.plugins.single), isTrue);

    await f.model.startPluginDownload('alpha');
    expect(f.model.plugins.single.download?.phase, 'downloading');
    expect(
      pluginDownloadProgress(f.model.plugins.single.download!),
      contains('50%'),
    );
    expect(f.model.plugins.single.downloadAvailable, isFalse);

    await f.model.cancelPluginDownload('alpha');
    expect(f.model.plugins.single.download?.phase, 'cancelled');
    expect(f.model.plugins.single.downloadAvailable, isTrue);
    expect(canRetryPluginDownload(f.model.plugins.single), isTrue);
    expect(f.model.pluginMessage, '已取消 alpha 下载。');

    await f.model.startPluginDownload('alpha');
    expect(f.model.plugins.single.download?.phase, 'downloading');
    expect(f.model.plugins.single.download?.received, 512);
    final requests = await File(calls)
        .readAsLines()
        .then((lines) => lines.map(jsonDecode).cast<Map>().toList());
    expect(requests.map((r) => r['type']), [
      'status',
      'start-plugin-download',
      'cancel-plugin-download',
      'start-plugin-download',
    ]);
    expect(requests[1]['targets'], [
      {'name': 'alpha', 'version': '1.1.0', 'source': 'github'},
    ]);
    expect(requests[2]['name'], 'alpha');
    expect(requests[3]['targets'], [
      {'name': 'alpha', 'version': '1.1.0', 'source': 'github'},
    ]);
  });

  test(
    'rejected plugin action surfaces the manager failure and clears busy state',
    () async {
      final f = await fixture();
      await File(f.model.script('service-cli.mjs')).writeAsString(r"""
let body = '';
for await (const chunk of process.stdin) body += chunk;
const request = JSON.parse(body);
if (request.type === 'plugin-action') {
  console.log(JSON.stringify({ ok: false, error: '插件重启被拒绝' }));
} else {
  const row = { name: 'alpha', source: 'GitHub Release · acme/alpha', current: '1.0.0', latest: '1.1.0', latestStatus: 'ok',
    expected: null, supportedDsh: null, latestSupportedDsh: null, status: 'drift', updatable: true, note: null,
    githubBindable: false, githubRepository: null, managed: true, enabled: true, pending: true,
    stagedVersion: '1.1.0', download: null, action: 'restart', downloadAvailable: false };
  const service = { state: 'stopped', ready: false, observedAt: new Date().toISOString() };
  console.log(JSON.stringify({ ok: true, value: { service, logs: [], plugins: { rows: [row], busy: false, applying: null } } }));
}
""");
      await f.model.serviceStatus();
      await expectLater(
        f.model.applyPluginAction('alpha', 'restart'),
        throwsA(
          isA<StateError>().having(
            (error) => error.message,
            'message',
            '插件重启被拒绝',
          ),
        ),
      );
      expect(f.model.pluginMessage, '重启 alpha 失败：插件重启被拒绝');
      expect(f.model.pluginOperationInProgress('alpha'), isFalse);
      expect(f.model.plugins.single.pending, isTrue);
      expect(f.model.pendingRestartCount, 1);
    },
  );

  test('startup window preference migrates missing values and preserves storage failures', () async {
    final f = await fixture();
    final native = f.model.native as FixtureNative;
    expect(f.model.hideWindowOnStart, isFalse);
    await f.model.savePreferences(true, false, hideWindowOnStart: true);
    await f.model.initialize();
    expect(f.model.hideWindowOnStart, isTrue);
    native.failPreferences = true;
    await expectLater(
      f.model.savePreferences(true, false, hideWindowOnStart: false),
      throwsStateError,
    );
    expect(f.model.hideWindowOnStart, isTrue);
    await f.model.initialize();
    expect(f.model.hideWindowOnStart, isTrue);
  });
  test('UI startup and SDK recycle share the mutation gate before process startup completes', () async {
    final spawned = Completer<void>(), release = Completer<void>();
    final f = await fixture(
      webRuntime: true,
      startProcess:
          (executable, arguments, {workingDirectory, environment}) async {
            if (!spawned.isCompleted) {
              spawned.complete();
              await release.future;
            }
            return Process.start(
              executable,
              arguments,
              workingDirectory: workingDirectory,
              environment: environment,
            );
          },
    );
    final start = f.model.startWeb();
    await spawned.future;
    try {
      await expectLater(
        f.model.stopWeb(),
        throwsA(isA<ProtocolError>().having((e) => e.code, 'code', 'busy')),
      );
    } finally {
      release.complete();
    }
    await start;
    expect((await f.model.webStatus()).state, ServiceState.running);
    expect((await f.model.webStatus()).ready, isFalse);
    final url = f.model.webUrl!;
    expect(await responseCode(url), 503);
    await f.model.stopWeb();
    final check = await ServerSocket.bind(
      InternetAddress.loopbackIPv4,
      url.port,
    );
    await check.close();
    expect((await f.model.webStatus()).state, ServiceState.stopped);
  });
  test('reopening access keeps logs in the actual new Web run scope', () async {
    final f = await fixture(webRuntime: true);
    await f.model.startWeb();
    final first = (await f.model.webStatus()).instanceId;
    final firstLogs = await f.model.recentLogs(LogQuery(limit: 100));
    expect(firstLogs.instanceId, first);
    expect(
      firstLogs.entries.any((entry) => entry.text.contains(first!)),
      isTrue,
    );
    await f.model.restartWeb();
    final second = (await f.model.webStatus()).instanceId;
    expect(second, isNot(first));
    final logs = await f.model.recentLogs(LogQuery(limit: 100));
    expect(logs.instanceId, second);
    expect(logs.entries.any((entry) => entry.text.contains(second!)), isTrue);
    expect(logs.entries.any((entry) => entry.text.contains(first!)), isFalse);
    expect(logs.truncated, isFalse);
  });
  test('repeated close preserves a suspended independent Web daemon', () async {
    final f = await fixture(webRuntime: true);
    await f.model.startWeb();
    final url = f.model.webUrl!;
    final pid = (await ownedWebPid(f.root))!;
    expect(Process.killPid(pid, ProcessSignal.sigstop), isTrue);
    try {
      final first = f.model.close(), second = f.model.close();
      expect(identical(first, second), isTrue);
      await second.timeout(const Duration(seconds: 1));
      expect((await Process.run('/bin/kill', ['-0', '$pid'])).exitCode, 0);
    } finally {
      Process.killPid(pid, ProcessSignal.sigcont);
    }
    expect(await responseCode(url), 503);
    final reconnected = LauncherController(FixtureNative(f.root.path));
    await reconnected.initialize();
    try {
      expect(reconnected.snapshot.instanceId, f.model.snapshot.instanceId);
      expect(reconnected.snapshot.state, ServiceState.running);
      expect(reconnected.snapshot.ready, isFalse);
    } finally {
      await reconnected.close();
      reconnected.dispose();
    }
  });
  test('close waits for an authorized pending Web start and preserves its resource', () async {
    final spawned = Completer<void>(), release = Completer<void>();
    final f = await fixture(
      webRuntime: true,
      startProcess:
          (executable, arguments, {workingDirectory, environment}) async {
            if (!spawned.isCompleted) {
              spawned.complete();
              await release.future;
            }
            return Process.start(
              executable,
              arguments,
              workingDirectory: workingDirectory,
              environment: environment,
            );
          },
    );
    final starting = f.model.startWeb();
    await spawned.future;
    final closing = f.model.close();
    release.complete();
    await starting;
    await closing.timeout(const Duration(seconds: 5));
    expect(await responseCode(f.model.webUrl!), 503);
    expect(await ownedWebPid(f.root), isNotNull);
  });
  test('a late paused transport handle does not turn launcher close into Web recycle', () async {
    final spawned = Completer<Process>(), release = Completer<void>();
    final f = await fixture(
      webRuntime: true,
      startProcess:
          (executable, arguments, {workingDirectory, environment}) async {
            final child = await Process.start(
              executable,
              arguments,
              workingDirectory: workingDirectory,
              environment: environment,
            );
            if (!spawned.isCompleted) {
              spawned.complete(child);
              await release.future;
            }
            return child;
          },
    );
    final starting = f.model.startWeb();
    final child = await spawned.future;
    expect(child.kill(ProcessSignal.sigstop), isTrue);
    var closed = false;
    final closing = f.model.close().then((_) {
      closed = true;
    });
    release.complete();
    try {
      await Future<void>.delayed(const Duration(milliseconds: 100));
      expect(closed, isFalse);
      expect(
        (await Process.run('/bin/kill', ['-0', '${child.pid}'])).exitCode,
        0,
      );
    } finally {
      child.kill(ProcessSignal.sigcont);
    }
    await starting;
    await closing.timeout(const Duration(seconds: 5));
    expect(await child.exitCode, 0);
    expect(await responseCode(f.model.webUrl!), 503);
  });
  test('a missing Node executable reports the real startup failure without a Web resource', () async {
    final f = await fixture(webRuntime: true);
    await Link('${f.root.path}/node').delete();
    await expectLater(f.model.startWeb(), throwsA(isA<ProcessException>()));
    expect(f.model.snapshot.state, ServiceState.failed);
    expect(await ownedWebPid(f.root), isNull);
  });
}
