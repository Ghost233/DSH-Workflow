import 'package:dsh_workflow_launcher/dot_guided_setup_dialog.dart';
import 'package:dsh_workflow_launcher/launcher_controller.dart';
import 'package:dsh_workflow_launcher/main.dart';
import 'package:dsh_workflow_launcher/native_bridge.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

class UiNative extends NativeBridge {
  UiNative({this.loginStatus = 'disabled'});
  String loginStatus;
  String? openedUrl;
  int? savedPort;
  @override
  Future<void> openUrl(String url) async => openedUrl = url;
  bool hideWindowOnStart = false;
  @override
  Future<void> showWindow() async {}
  @override
  Future<void> savePreferences(
    bool fullAccess,
    bool allowLanSettings, {
    required bool hideWindowOnStart,
    required int botsPort,
  }) async {
    this.hideWindowOnStart = hideWindowOnStart;
    savedPort = botsPort;
  }

  @override
  Future<LauncherEnvironment> load() async => LauncherEnvironment({
    'resources': '/fixture',
    'botsPort': savedPort,
    'dataRoot': '/fixture',
    'home': '/fixture',
    'appVersion': '0.2.3',
    'loginStatus': loginStatus,
    'hideWindowOnStart': hideWindowOnStart,
  });

  @override
  Future<String> setLoginEnabled(bool enabled) async {
    if (enabled) throw StateError('This fixture only accepts unregistration');
    loginStatus = 'notRegistered';
    return loginStatus;
  }
}

class GithubBindingController extends LauncherController {
  GithubBindingController() : super(UiNative());
  (String, String, bool)? saved;

  @override
  Future<void> bindGithubPlugin(
    String name,
    String repository, {
    bool standardTag = false,
  }) async {
    saved = (name, repository, standardTag);
  }
}

void main() {
  testWidgets('Station binds existing plugins directly to GitHub releases', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1200, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final model = GithubBindingController();
    await model.initialize();
    model.plugins = [
      PluginRow({
        'name': 'dsh-user-owned',
        'source': 'DSH 当前配置',
        'current': '1.0.0',
        'status': 'local',
        'githubBindable': true,
      }),
      PluginRow({
        'name': 'fixed-plugin',
        'source': 'DSH 内置 Bundle',
        'current': '1.0.0',
        'status': 'coupled',
      }),
    ];
    await tester.pumpWidget(LauncherApp(controller: model));
    await tester.tap(find.text('插件'));
    await tester.pumpAndSettle();
    expect(find.text('绑定 GitHub'), findsOneWidget);
    await tester.tap(find.text('绑定 GitHub'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextFormField), 'Owner/Repo');
    await tester.tap(find.text('单插件仓库：使用 v版本 标签'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('保存绑定'));
    await tester.pumpAndSettle();
    expect(model.saved, ('dsh-user-owned', 'Owner/Repo', true));
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox());
    await model.close();
    model.dispose();
  });

  testWidgets('paired Dot dialog contains no separate direct-send setting', (
    tester,
  ) async {
    Map<String, Object?>? result;
    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => TextButton(
            onPressed: () async {
              result = await showDialog<Map<String, Object?>>(
                context: context,
                builder: (_) => DotGuidedSetupDialog(
                  native: UiNative(),
                  load: () async => {
                    'clientAvailable': true,
                    'keyAvailable': true,
                    'paired': true,
                    'tunnelId': 'tunnel_0123456789abcdef0123456789abcdef',
                  },
                ),
              );
            },
            child: const Text('配置连接'),
          ),
        ),
      ),
    );
    await tester.tap(find.text('配置连接'));
    await tester.pumpAndSettle();
    expect(find.text('配置 Dot 连接'), findsOneWidget);
    expect(find.text('允许已配对的 Dot 发送会话消息'), findsNothing);
    expect(find.text('保存配对'), findsOneWidget);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(result, isNull);
  });

  test(
    'bots port persists independently and rejects invalid or reserved ports',
    () async {
      final native = UiNative();
      final model = LauncherController(native);
      await model.initialize();
      expect(model.botsPort, 33081);
      await model.saveBotsPort('33101');
      await model.savePreferences(false, true);
      for (final text in ['', '0', '65536', '33080', '1.5']) {
        await expectLater(model.saveBotsPort(text), throwsStateError);
      }
      expect((await native.load()).botsPort, 33101);
      await model.close();
      model.dispose();
    },
  );

  testWidgets('management exposes Web without Desktop controls', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1000, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final native = UiNative();
    final model = LauncherController(native);
    await model.initialize();
    await tester.pumpWidget(LauncherApp(controller: model));
    expect(find.text('启动 DSH 服务'), findsOneWidget);
    expect(find.text('打开 Web'), findsOneWidget);
    expect(
      tester
          .widget<OutlinedButton>(
            find.widgetWithText(OutlinedButton, '启动 bots'),
          )
          .onPressed,
      isNotNull,
    );
    expect(find.text('刷新 bots 状态'), findsOneWidget);
    expect(find.textContaining('启动端口 33081'), findsOneWidget);
    for (final label in ['重启 bots', '停止 bots']) {
      expect(
        tester
            .widget<OutlinedButton>(find.widgetWithText(OutlinedButton, label))
            .onPressed,
        isNull,
      );
    }
    for (final label in [
      'Superagent',
      '桌面版',
      '打开桌面版',
      '后台启动',
      '启动后显示',
      '隐藏窗口',
      '仅显示已运行窗口',
      '启动时隐藏窗口',
    ]) {
      expect(find.text(label), findsNothing);
    }
    final openWeb = find.widgetWithText(FilledButton, '打开 Web');
    expect(tester.widget<FilledButton>(openWeb).onPressed, isNull);
    model.webUrl = Uri.parse('http://127.0.0.1:33080/');
    model.setSdkMessage('connected');
    await tester.pumpAndSettle();
    await tester.tap(openWeb);
    await tester.pumpAndSettle();
    expect(native.openedUrl, 'http://127.0.0.1:33080/');
    final save = find.text('保存端口');
    await tester.scrollUntilVisible(
      save,
      250,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.enterText(
      find.widgetWithText(TextField, 'bots 启动端口'),
      '33123',
    );
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(native.savedPort, 33123);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox());
    await model.close();
    model.dispose();
  });

  testWidgets('pending system approval is shown and can be cancelled', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1000, 1200);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final model = LauncherController(UiNative(loginStatus: 'requiresApproval'));
    await model.initialize();
    await tester.pumpWidget(LauncherApp(controller: model));
    await tester.scrollUntilVisible(
      find.text('登录后启动应用'),
      300,
      scrollable: find.byType(Scrollable).first,
    );
    final choice = find.ancestor(
      of: find.text('登录后启动应用'),
      matching: find.byType(SwitchListTile),
    );
    expect(find.text('登录启动：需要系统批准。请在系统设置的登录项中允许启动。'), findsOneWidget);
    expect(tester.widget<SwitchListTile>(choice).value, isTrue);
    await tester.ensureVisible(choice);
    await tester.pumpAndSettle();
    await tester.tap(choice.hitTestable());
    await tester.pumpAndSettle();
    expect(find.text('登录启动：未注册'), findsOneWidget);
    expect(tester.widget<SwitchListTile>(choice).value, isFalse);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox());
    await model.close();
    model.dispose();
  });

  testWidgets(
    'management, plugin and log pages fit the minimum native window',
    (tester) async {
      tester.view.physicalSize = const Size(780, 560);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final model = LauncherController(UiNative());
      await model.initialize();
      model.setSdkMessage('disconnected: ${'connection details ' * 30}');
      model.plugins = [
        PluginRow({
          'name': 'a-project-maintained-plugin',
          'profiles': ['default', 'bots'],
          'source': 'project',
          'current': '1.1.0',
          'expected': '1.2.0',
          'status': 'drift',
        }),
        PluginRow({
          'name': 'a-profile-managed-plugin',
          'profiles': ['default'],
          'source': 'DSH profile',
          'current': '2.1.0',
          'latest': '2.2.0',
          'status': 'installed',
          'updatable': true,
        }),
        PluginRow({
          'name': 'browser-harness',
          'source': 'DSH Shell',
          'current': '0.1.13',
          'status': 'installed',
        }),
        PluginRow({
          'name': 'missing-browser-fixture',
          'source': 'DSH Shell',
          'status': 'missing',
        }),
      ];
      await tester.pumpWidget(LauncherApp(controller: model));
      expect(find.text('模型'), findsNothing);
      expect(find.text('启动 Web').hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.tap(find.text('Dot 配置'));
      await tester.pumpAndSettle();
      expect(find.text('启动隧道').hitTestable(), findsOneWidget);
      expect(find.text('启动 Web'), findsNothing);
      expect(tester.takeException(), isNull);
      await tester.tap(find.text('插件'));
      await tester.pumpAndSettle();
      expect(find.text('a-project-maintained-plugin'), findsOneWidget);
      expect(find.text('default'), findsNWidgets(2));
      expect(find.text('bots'), findsOneWidget);
      for (final value in [
        '当前版本',
        '最新版本',
        '要求版本',
        '1.1.0',
        '1.2.0',
        '2.1.0',
        '2.2.0',
      ]) {
        expect(find.text(value), findsOneWidget);
      }
      expect(find.text('版本偏差'), findsOneWidget);
      expect(find.text('已安装'), findsOneWidget);
      expect(find.text('DSH 未找到安装'), findsOneWidget);
      expect(find.text('编辑启动检查名单'), findsOneWidget);
      expect(find.textContaining('更新插件会重启正在运行的 DSH'), findsOneWidget);
      expect(
        tester
            .widget<OutlinedButton>(find.widgetWithText(OutlinedButton, '一键更新'))
            .onPressed,
        isNotNull,
      );
      expect(find.widgetWithText(TextButton, '更新'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.tap(find.text('日志'));
      await tester.pumpAndSettle();
      expect(find.text('Web 业务进程日志'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
      await model.close();
      model.dispose();
    },
  );
}
