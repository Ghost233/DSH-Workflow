import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';

enum _Option {
  oldSpaceGiB('老生代上限', 'GiB', 16, '8–32', 8, 32),
  semiSpaceMiB(
    '半空间上限',
    'MiB',
    0,
    '0 自适应，本机约 64 MiB；16 / 32 / 64 / 128 / 256',
    0,
    256,
  ),
  poolSize('V8 后台线程', '个', 4, '1–18', 1, 18),
  initialOldSpaceMiB('初始老生代', 'MiB', 0, '0 由 V8 决定；上限随老生代设置', 0, 32768),
  heapGrowingPercent('堆增长率', '%', 0, '0 由 V8 决定；1–1000', 0, 1000),
  stackTraceLimit('堆栈追踪深度', '帧', 10, '0 不记录堆栈帧；1–1000', 0, 1000),
  concurrentMarkingWorkers('并发标记线程上限', '个', 7, '0 使用工作线程数；1–18', 0, 18);

  const _Option(
    this.label,
    this.unit,
    this.base,
    this.hint,
    this.min,
    this.max,
  );
  final String label, unit, hint;
  final int base, min, max;

  bool accepts(int value, int oldSpace) => switch (this) {
    semiSpaceMiB => const [0, 16, 32, 64, 128, 256].contains(value),
    initialOldSpaceMiB => value >= min && value <= oldSpace * 1024,
    _ => value >= min && value <= max,
  };

  String display(int value) => unit == '%' ? '$value%' : '$value $unit';
}

enum _Profile {
  host('主 Host', 'host-v8.json'),
  bots('Bots', 'bots-v8.json');

  const _Profile(this.label, this.filename);
  final String label, filename;
}

Map<_Option, int> _read(File file) {
  try {
    if (file.statSync().type != FileSystemEntityType.file) return {};
    final json = jsonDecode(file.readAsStringSync());
    if (json is! Map<String, dynamic>) return {};
    int? integer(_Option option) {
      final value = json[option.name];
      return value is num && value.isFinite && value == value.toInt()
          ? value.toInt()
          : null;
    }

    final oldSpace = integer(_Option.oldSpaceGiB);
    final oldLimit =
        oldSpace != null && _Option.oldSpaceGiB.accepts(oldSpace, 16)
        ? oldSpace
        : _Option.oldSpaceGiB.base;
    return {
      for (final option in _Option.values)
        if (integer(option) case final value?
            when option.accepts(value, oldLimit))
          option: value,
    };
  } on FormatException {
    return {};
  } on FileSystemException {
    return {};
  }
}

void _write(File file, Map<_Option, int> settings) {
  final staging = file.parent.createTempSync('.v8-settings-');
  try {
    final next = File('${staging.path}/settings.json');
    final json = {
      for (final entry in settings.entries) entry.key.name: entry.value,
    };
    next.writeAsStringSync('${jsonEncode(json)}\n', flush: true);
    next.renameSync(file.path);
  } finally {
    staging.deleteSync(recursive: true);
  }
}

class V8SettingsTable extends StatefulWidget {
  const V8SettingsTable({
    super.key,
    required this.dataRoot,
    required this.hostRunning,
    required this.botsRunning,
    required this.hostV8,
    required this.botsV8,
  });
  final String dataRoot;
  final bool? hostRunning, botsRunning;
  final Map<String, int> hostV8, botsV8;

  @override
  State<V8SettingsTable> createState() => _V8SettingsTableState();
}

class _V8SettingsTableState extends State<V8SettingsTable> {
  _Profile _profile = _Profile.host;
  String? _message;
  File _file(_Profile profile) =>
      File('${widget.dataRoot}/${profile.filename}');
  late final _saved = {
    for (final profile in _Profile.values) profile: _read(_file(profile)),
  };
  late final _inputs = {
    for (final profile in _Profile.values)
      profile: {
        for (final option in _Option.values)
          option: TextEditingController(
            text: _saved[profile]![option]?.toString(),
          ),
      },
  };

  @override
  void dispose() {
    for (final inputs in _inputs.values) {
      for (final input in inputs.values) {
        input.dispose();
      }
    }
    super.dispose();
  }

  Map<_Option, TextEditingController> get _currentInputs => _inputs[_profile]!;

  ({Map<_Option, int> values, Map<_Option, String> errors}) _validate() {
    final values = <_Option, int>{}, errors = <_Option, String>{};
    for (final option in _Option.values) {
      final text = _currentInputs[option]!.text.trim();
      if (text.isEmpty) continue;
      final value = int.tryParse(text, radix: 10);
      final oldLimit = values[_Option.oldSpaceGiB] ?? _Option.oldSpaceGiB.base;
      if (value == null || !option.accepts(value, oldLimit)) {
        errors[option] = switch (option) {
          _Option.initialOldSpaceMiB => '请输入 0–${oldLimit * 1024} 的整数',
          _Option.semiSpaceMiB => '请输入 0、16、32、64、128 或 256',
          _ => '请输入 ${option.min}–${option.max} 的整数',
        };
      } else if (value != option.base) {
        values[option] = value;
      }
    }
    return (values: values, errors: errors);
  }

  void _save() {
    final draft = _validate();
    if (draft.errors.isNotEmpty) return;
    String message;
    try {
      _write(_file(_profile), draft.values);
      _saved[_profile] = draft.values;
      message = '${_profile.label} 已保存，下次启动或重启时生效。';
    } on FileSystemException {
      message = '无法保存 ${_profile.label} 的 V8 参数，请检查 Station 数据目录。';
    }
    setState(() => _message = message);
  }

  void _restore() => setState(() {
    _message = '已填入默认值，点保存后写入。';
    for (final option in _Option.values) {
      _currentInputs[option]!.text = option.base.toString();
    }
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final draft = _validate();
    final saved = _saved[_profile]!;
    final running = _profile == _Profile.host
        ? widget.hostRunning
        : widget.botsRunning;
    final current = _profile == _Profile.host ? widget.hostV8 : widget.botsV8;
    final pending =
        running == true &&
        _Option.values.any((option) {
          final value = current[option.name];
          return value != null && value != (saved[option] ?? option.base);
        });
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        SegmentedButton<_Profile>(
          segments: [
            for (final profile in _Profile.values)
              ButtonSegment(value: profile, label: Text(profile.label)),
          ],
          selected: {_profile},
          onSelectionChanged: (selected) => setState(() {
            _profile = selected.single;
            _message = null;
          }),
        ),
        const SizedBox(height: 10),
        Text(pending ? '已保存配置有改动，重启后生效。新值留空使用默认值。' : '保存后下次启动或重启生效。新值留空使用默认值。'),
        const SizedBox(height: 8),
        Table(
          defaultVerticalAlignment: TableCellVerticalAlignment.middle,
          columnWidths: const {
            0: FlexColumnWidth(2.2),
            1: FlexColumnWidth(0.9),
            2: FlexColumnWidth(0.9),
            3: FlexColumnWidth(1.6),
          },
          children: [
            TableRow(
              decoration: BoxDecoration(
                color: theme.colorScheme.surfaceContainerHigh,
              ),
              children: [
                for (final title in ['参数与范围', '当前值', '默认值', '新值'])
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 6,
                    ),
                    child: Text(title, style: theme.textTheme.labelLarge),
                  ),
              ],
            ),
            for (final option in _Option.values)
              TableRow(
                decoration: BoxDecoration(
                  border: Border(bottom: BorderSide(color: theme.dividerColor)),
                ),
                children: [
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 4,
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(option.label),
                        Text(option.hint, style: theme.textTheme.bodySmall),
                      ],
                    ),
                  ),
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    child: Text(switch ((running, current[option.name])) {
                      (false, _) => '未运行',
                      (true, final int value) => option.display(value),
                      _ => '未知',
                    }),
                  ),
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    child: Text(option.display(option.base)),
                  ),
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 4,
                    ),
                    child: Semantics(
                      label:
                          '${_profile.label} ${option.label}新值（${option.unit}）',
                      child: TextField(
                        key: ValueKey('${_profile.name}-${option.name}'),
                        controller: _currentInputs[option],
                        keyboardType: TextInputType.number,
                        onChanged: (_) => setState(() => _message = null),
                        decoration: InputDecoration(
                          border: const OutlineInputBorder(),
                          isDense: true,
                          contentPadding: const EdgeInsets.symmetric(
                            horizontal: 8,
                            vertical: 7,
                          ),
                          hintText: saved.containsKey(option)
                              ? '已存 ${saved[option]}'
                              : '使用默认',
                          suffixText: option.unit,
                          errorText: draft.errors[option],
                          errorMaxLines: 3,
                        ),
                      ),
                    ),
                  ),
                ],
              ),
          ],
        ),
        const SizedBox(height: 12),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            FilledButton(
              onPressed: draft.errors.isEmpty ? _save : null,
              child: const Text('保存'),
            ),
            OutlinedButton(onPressed: _restore, child: const Text('恢复默认')),
            if (_message case final message?)
              Semantics(liveRegion: true, child: Text(message)),
          ],
        ),
      ],
    );
  }
}
