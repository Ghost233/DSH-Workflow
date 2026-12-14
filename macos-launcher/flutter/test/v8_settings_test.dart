import 'dart:convert';
import 'dart:io';

import 'package:dsh_workflow_launcher/v8_settings.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets(
    'V8 form distinguishes running values, drafts and saved profiles',
    (tester) async {
      final root = Directory.current.createTempSync('.v8-settings-test-');
      addTearDown(() => root.deleteSync(recursive: true));
      final host = File('${root.path}/host-v8.json')
        ..writeAsStringSync('{"oldSpaceGiB":20,"semiSpaceMiB":128}');
      final bots = File('${root.path}/bots-v8.json')
        ..writeAsStringSync('{"poolSize":3}');
      final view = MaterialApp(
        home: Scaffold(
          body: MediaQuery(
            data: const MediaQueryData(textScaler: TextScaler.linear(1.5)),
            child: SingleChildScrollView(
              child: SizedBox(
                width: 620,
                child: V8SettingsTable(
                  dataRoot: root.path,
                  hostRunning: true,
                  botsRunning: false,
                  hostV8: const {
                    'oldSpaceGiB': 16,
                    'semiSpaceMiB': 0,
                    'poolSize': 4,
                  },
                  botsV8: const {},
                ),
              ),
            ),
          ),
        ),
      );
      Finder field(String key) => find.byKey(ValueKey(key));
      String input(String key) =>
          tester.widget<TextField>(field(key)).controller!.text;
      final save = find.widgetWithText(FilledButton, '保存');
      Future<void> tap(Finder target) async {
        await tester.ensureVisible(target);
        await tester.tap(target);
        await tester.pumpAndSettle();
      }

      await tester.pumpWidget(view);
      expect(input('host-oldSpaceGiB'), '20');
      expect(input('host-semiSpaceMiB'), '128');
      expect(find.text('16 GiB'), findsNWidgets(2));
      expect(find.text('20 GiB'), findsNothing);
      expect(find.textContaining('重启后生效'), findsOneWidget);
      await tester.enterText(field('host-oldSpaceGiB'), '24');
      await tester.enterText(field('host-initialOldSpaceMiB'), '24577');
      await tester.pump();
      expect(tester.widget<FilledButton>(save).onPressed, isNull);
      expect(jsonDecode(host.readAsStringSync())['oldSpaceGiB'], 20);
      await tap(find.text('Bots'));
      expect(find.text('未运行'), findsNWidgets(7));
      expect(input('bots-poolSize'), '3');
      await tester.enterText(field('bots-stackTraceLimit'), '0');
      await tester.pump();
      await tap(save);
      expect(jsonDecode(bots.readAsStringSync()), {
        'poolSize': 3,
        'stackTraceLimit': 0,
      });
      await tap(find.text('主 Host'));
      expect(input('host-oldSpaceGiB'), '24');
      expect(input('host-initialOldSpaceMiB'), '24577');
      expect(jsonDecode(host.readAsStringSync())['oldSpaceGiB'], 20);
      await tap(find.text('恢复默认'));
      expect(input('host-oldSpaceGiB'), '16');
      expect(input('host-semiSpaceMiB'), '0');
      expect(input('host-poolSize'), '4');
      expect(input('host-concurrentMarkingWorkers'), '7');
      expect(jsonDecode(host.readAsStringSync())['semiSpaceMiB'], 128);
      await tap(save);
      expect(jsonDecode(host.readAsStringSync()), isEmpty);
      expect(jsonDecode(bots.readAsStringSync())['stackTraceLimit'], 0);
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(view);
      expect(input('host-oldSpaceGiB'), isEmpty);
      expect(tester.takeException(), isNull);
    },
  );
}
