import 'dart:convert';
import 'dart:io';

Future<({int pid, List<int> hosts})> fixtureProcesses(
  Directory root,
  String role, {
  bool stop = false,
}) async {
  final resources = Platform.environment['DSH_SERVICE_TEST_RESOURCES'];
  final result = await Process.run(
    Platform.environment['DSH_TEST_NODE24'] ?? 'node',
    ['tool/fixture_processes.mjs', root.path, role, if (stop) 'stop'],
    environment: {
      if (resources != null) 'NODE_PATH': '$resources/node_modules',
    },
  );
  if (result.exitCode != 0) throw StateError(result.stderr.toString());
  final data = jsonDecode(result.stdout as String) as Map;
  return (pid: data['pid'] as int, hosts: (data['hosts'] as List).cast<int>());
}
