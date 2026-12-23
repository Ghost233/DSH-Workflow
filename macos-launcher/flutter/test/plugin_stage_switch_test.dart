import 'package:dsh_workflow_launcher/launcher_controller.dart';
import 'package:flutter_test/flutter_test.dart';

PluginRow pluginRow({
  String name = 'alpha',
  bool managed = true,
  bool enabled = true,
  bool pending = false,
  String? stagedVersion,
  String? action,
  bool downloadAvailable = false,
  Map<String, Object?>? download,
}) => PluginRow({
  'name': name,
  'source': 'npm',
  'current': '1.0.0',
  'latest': '1.1.0',
  'latestStatus': 'ok',
  'status': pending ? 'drift' : 'installed',
  'updatable': downloadAvailable,
  'managed': managed,
  'enabled': enabled,
  'pending': pending,
  'stagedVersion': stagedVersion,
  'action': action,
  'downloadAvailable': downloadAvailable,
  'download': download,
});

Map<String, Object?> download({
  required String phase,
  int received = 0,
  int? total,
  num? percent,
  String? error,
  String? code,
  String version = '1.1.0',
}) => {
  'phase': phase,
  'received': received,
  'total': total,
  'percent': percent,
  'error': error,
  'code': code,
  'version': version,
};

void main() {
  test('lifecycle action follows managed, pending, and enabled decisions', () {
    expect(
      pluginLifecycleAction(pluginRow(managed: false, action: null)),
      isNull,
    );
    expect(
      pluginLifecycleAction(pluginRow(enabled: false, pending: true)),
      'enable',
    );
    expect(
      pluginLifecycleAction(pluginRow(enabled: true, pending: true)),
      'restart',
    );
    expect(
      pluginLifecycleAction(pluginRow(enabled: true, pending: false)),
      'disable',
    );
    expect(pluginActionLabel('enable'), '开启');
    expect(pluginActionLabel('restart'), '重启');
    expect(pluginActionLabel('disable'), '关闭');
  });

  test('pending restart count only includes enabled managed pending rows', () {
    final rows = [
      pluginRow(name: 'a', pending: true),
      pluginRow(name: 'b', pending: true, enabled: false),
      pluginRow(name: 'c', pending: true, managed: false),
      pluginRow(name: 'd', pending: false),
      pluginRow(name: 'e', pending: true),
    ];
    expect(pendingRestartCountFor(rows), 2);
  });

  test(
    'unknown total progress reports bytes and never invents a percentage',
    () {
      final state = PluginDownload(
        download(phase: 'downloading', received: 1536, total: null),
      );
      final text = pluginDownloadProgress(state);
      expect(text, '正在下载 · 已收 1.50 KiB（总长未知）');
      expect(text, isNot(contains('%')));
      expect(formatPluginBytes(0), '0 B');
      expect(formatPluginBytes(1024), '1.00 KiB');
      expect(formatPluginBytes(1024 * 1024 * 3), '3.00 MiB');
    },
  );

  test(
    'known total progress reports server percentage and received over total',
    () {
      final text = pluginDownloadProgress(
        PluginDownload(
          download(
            phase: 'downloading',
            received: 512,
            total: 1024,
            percent: 50,
          ),
        ),
      );
      expect(text, '正在下载 50% · 512 B / 1.00 KiB');
      final derived = pluginDownloadProgress(
        PluginDownload(
          download(
            phase: 'verifying',
            received: 1024,
            total: 1024,
            percent: null,
          ),
        ),
      );
      expect(derived, '正在校验 100% · 1.00 KiB / 1.00 KiB');
      final zeroTotal = pluginDownloadProgress(
        PluginDownload(
          download(phase: 'preparing', received: 0, total: 0, percent: null),
        ),
      );
      expect(zeroTotal, '准备下载 · 已收 0 B（总长未知）');
      expect(zeroTotal, isNot(contains('%')));
      final clamped = pluginDownloadProgress(
        PluginDownload(
          download(
            phase: 'downloading',
            received: 4096,
            total: 1024,
            percent: 180,
          ),
        ),
      );
      expect(clamped, contains('100%'));
    },
  );

  test(
    'download phases and retry eligibility are reflected in visible state',
    () {
      for (final entry in {
        'preparing': '准备下载',
        'downloading': '正在下载',
        'verifying': '正在校验',
        'ready': '已暂存',
        'cancelled': '已取消',
        'failed': '下载失败',
      }.entries) {
        expect(pluginDownloadStageLabel(entry.key), entry.value);
      }
      expect(pluginDownloadStageLabel('unknown'), '下载状态未知');
      for (final phase in ['preparing', 'downloading', 'verifying']) {
        final p = PluginDownload(download(phase: phase));
        expect(p.active, isTrue);
        expect(
          canRetryPluginDownload(
            pluginRow(
              downloadAvailable: false,
              download: download(phase: phase),
            ),
          ),
          isFalse,
        );
      }
      for (final phase in ['ready', 'cancelled', 'failed']) {
        final p = PluginDownload(download(phase: phase));
        expect(p.active, isFalse);
      }
      expect(
        canRetryPluginDownload(pluginRow(downloadAvailable: true)),
        isTrue,
      );
      expect(
        canRetryPluginDownload(
          pluginRow(
            downloadAvailable: true,
            download: download(phase: 'failed', error: '网络中断'),
          ),
        ),
        isTrue,
      );
      expect(
        canRetryPluginDownload(
          pluginRow(
            downloadAvailable: true,
            download: download(phase: 'cancelled'),
          ),
        ),
        isTrue,
      );
      expect(
        canRetryPluginDownload(pluginRow(downloadAvailable: false)),
        isFalse,
      );
    },
  );

  test('download target kind maps display sources to the manager protocol', () {
    expect(pluginDownloadTargetSource('GitHub Release · acme/alpha'), 'github');
    expect(pluginDownloadTargetSource('github'), 'github');
    expect(pluginDownloadTargetSource('DSH 当前配置'), 'npm');
    expect(pluginDownloadTargetSource('DSH 当前配置 Bundle'), 'npm');
    expect(pluginDownloadTargetSource('GitHub Release'), 'github');
    expect(pluginDownloadTargetSource('启动检查'), 'npm');
  });
}
