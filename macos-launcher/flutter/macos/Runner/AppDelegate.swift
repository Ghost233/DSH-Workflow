import Cocoa
import FlutterMacOS
import ServiceManagement
import Security
import Darwin

@main
class AppDelegate: FlutterAppDelegate {
  private var statusItem: NSStatusItem?
  private var channel: FlutterMethodChannel?
  #if DEBUG
  private var lastOpenedUrl: String?
  private var entryGateToken: String?
  #endif
  private var instanceLock: Int32 = -1
  private var instanceClaimed = false
  private var quitApproved = false
  private var quitRequested = false
  private var flutterQuitFinished = false
  private var stationRuntime: Process?
  private var stationInput: FileHandle?
  private var stationShutdown: Process?
  private var reopenObserver: NSObjectProtocol?
  private var reopen: Notification.Name {
    let base = "com.ghostagent.dsh-workflow-launcher.reopen"
    return Notification.Name(testRoot == nil ? base : base + ".test." + dataRoot.path)
  }

  private var testRoot: URL? {
    #if DEBUG
    if let root = ProcessInfo.processInfo.environment["DSH_LAUNCHER_TEST_ROOT"] ?? Bundle.main.object(forInfoDictionaryKey: "DSHLauncherTestRoot") as? String {
      return URL(fileURLWithPath: root, isDirectory: true)
    }
    #endif
    return nil
  }

  #if DEBUG
  // Only the external T06 driver can hold this private candidate's real entry
  // action. Release performs the actual AppKit mutation; timeout/cancel fail.
  private var entryProbeRoot: URL? {
    guard let root = testRoot, root.lastPathComponent == "data",
          root.deletingLastPathComponent().lastPathComponent.hasPrefix("dsh-t06-"),
          root.deletingLastPathComponent().deletingLastPathComponent().path == "/private/tmp",
          (try? String(contentsOf: root.appendingPathComponent("entry-probe-owner"), encoding: .utf8)) ==
            String(ProcessInfo.processInfo.processIdentifier) else { return nil }
    return root
  }

  private func traceEntry(_ phase: String, item: NSStatusItem, managed: Bool) {
    guard let root = entryProbeRoot else { return }
    let path = root.appendingPathComponent("entry-native.jsonl")
    guard let data = try? JSONSerialization.data(withJSONObject: [
      "phase": phase, "token": entryGateToken as Any? ?? NSNull(),
      "managed": managed, "entryVisible": item.isVisible,
      "uptime": ProcessInfo.processInfo.systemUptime,
      "pid": ProcessInfo.processInfo.processIdentifier
    ]) else { return }
    if !FileManager.default.fileExists(atPath: path.path) {
      _ = FileManager.default.createFile(atPath: path.path, contents: nil, attributes: [.posixPermissions: 0o600])
    }
    guard let file = try? FileHandle(forWritingTo: path) else { return }
    defer { try? file.close() }
    do { try file.seekToEnd(); try file.write(contentsOf: data + Data([10])) } catch {}
  }

  private func awaitEntryRelease(_ item: NSStatusItem, root: URL, token: String,
                                 deadline: TimeInterval, result: @escaping FlutterResult) {
    if (try? String(contentsOf: root.appendingPathComponent("entry-release"), encoding: .utf8)) == token {
      item.isVisible = false
      traceEntry("released-applied", item: item, managed: true)
      result(!item.isVisible)
    } else if (try? String(contentsOf: root.appendingPathComponent("entry-cancel"), encoding: .utf8)) == token {
      traceEntry("cancelled", item: item, managed: true)
      result(FlutterError(code: "entry_gate_cancelled", message: "Owned entry action cancelled", details: nil))
    } else if ProcessInfo.processInfo.systemUptime >= deadline {
      traceEntry("timeout", item: item, managed: true)
      result(FlutterError(code: "entry_gate_timeout", message: "Owned entry action release timed out", details: nil))
    } else {
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(20)) { [weak self] in
        self?.awaitEntryRelease(item, root: root, token: token, deadline: deadline, result: result)
      }
    }
  }
  #endif

  // Real system mutations are restricted to a disposable GitHub macOS runner.
  // The ordinary isolated Debug profile never reads or changes login items.
  private var systemBoundaryTest: Bool {
    #if DEBUG
    let environment = ProcessInfo.processInfo.environment
    if environment["GITHUB_ACTIONS"] == "true", environment["DSH_LAUNCHER_SYSTEM_BOUNDARY_CI"] == "1",
       let runner = environment["RUNNER_TEMP"], let root = testRoot {
      return root.standardizedFileURL.path.hasPrefix(URL(fileURLWithPath: runner, isDirectory: true).standardizedFileURL.path + "/")
    }
    #endif
    return false
  }

  private var ownQuitTraceEnabled: Bool {
    #if DEBUG
    let environment = ProcessInfo.processInfo.environment
    guard let root = testRoot, root.lastPathComponent == "data" else { return false }
    let requestedCandidate = root.deletingLastPathComponent()
    let requestedSocket = URL(fileURLWithPath: environment["DSH_LAUNCHER_TEST_SOCKET"] ??
      requestedCandidate.appendingPathComponent("manager/sdk-v1.sock").path)
    if environment["GITHUB_ACTIONS"] == "true", environment["DSH_LAUNCHER_LOCAL_ACCEPTANCE_ROOT"] == nil,
       let runner = environment["RUNNER_TEMP"] {
      let candidate = requestedCandidate.resolvingSymlinksInPath().standardizedFileURL
      let runnerRoot = URL(fileURLWithPath: runner, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL
      let socket = requestedSocket.resolvingSymlinksInPath().standardizedFileURL
      return root.standardizedFileURL.path == candidate.appendingPathComponent("data").path &&
        candidate.lastPathComponent.hasPrefix("dsh-") &&
        candidate.deletingLastPathComponent().path == runnerRoot.path &&
        socket.path == candidate.appendingPathComponent("manager/sdk-v1.sock").path
    }
    guard environment["GITHUB_ACTIONS"] != "true",
          let local = environment["DSH_LAUNCHER_LOCAL_ACCEPTANCE_ROOT"],
          local == "/private/tmp/dsh-launcher-local-" + String(getuid()),
          let localPhysical = realpath(local, nil),
          let candidatePhysical = realpath(requestedCandidate.path, nil),
          let socketPhysical = realpath(requestedSocket.deletingLastPathComponent().path, nil) else { return false }
    defer { free(localPhysical); free(candidatePhysical); free(socketPhysical) }
    guard String(cString: localPhysical) == local,
          String(cString: candidatePhysical) == requestedCandidate.path,
          String(cString: socketPhysical) == requestedSocket.deletingLastPathComponent().path,
          (try? FileManager.default.destinationOfSymbolicLink(atPath: requestedSocket.path)) == nil,
          let attributes = try? FileManager.default.attributesOfItem(atPath: local),
          (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid(),
          (attributes[.posixPermissions] as? NSNumber)?.intValue == 0o700,
          let candidateAttributes = try? FileManager.default.attributesOfItem(atPath: requestedCandidate.path),
          (candidateAttributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid(),
          (candidateAttributes[.posixPermissions] as? NSNumber)?.intValue == 0o700 else { return false }
    return root.path == requestedCandidate.appendingPathComponent("data").path &&
      requestedCandidate.lastPathComponent.hasPrefix("dsh-") &&
      requestedCandidate.deletingLastPathComponent().path == local &&
      requestedSocket.path == requestedCandidate.appendingPathComponent("manager/sdk-v1.sock").path
    #else
    return false
    #endif
  }

  private var dataRoot: URL {
    if let root = testRoot { return root }
    return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
      .appendingPathComponent("DSH Workflow", isDirectory: true)
  }

  private var runtimeResources: URL? {
    guard testRoot != nil else { return Bundle.main.resourceURL }
    if let path = ProcessInfo.processInfo.environment["DSH_LAUNCHER_TEST_RESOURCES"] {
      return URL(fileURLWithPath: path, isDirectory: true)
    }
    return dataRoot.deletingLastPathComponent().appendingPathComponent("missing-runtime", isDirectory: true)
  }

  private var dshHome: String {
    let environment = ProcessInfo.processInfo.environment
    if testRoot != nil { return environment["DSH_LAUNCHER_TEST_HOME"] ?? dataRoot.appendingPathComponent(".dsh").path }
    return environment["DSH_HOME"] ?? NSHomeDirectory() + "/.dsh"
  }

  private func runtimeScript(_ name: String, resources: URL) -> URL {
    resources.appendingPathComponent("workflow/macos-launcher/runtime/\(name)")
  }

  private func startRuntimeProcess(_ script: URL, resources: URL, arguments: [String], input: Pipe? = nil) throws -> Process {
    let child = Process()
    child.executableURL = resources.appendingPathComponent("node")
    child.arguments = [script.path] + arguments
    child.currentDirectoryURL = resources
    var environment = ProcessInfo.processInfo.environment
    environment["DSH_HOME"] = dshHome
    environment.removeValue(forKey: "DSH_LAUNCH_PASSWORD")
    child.environment = environment
    child.standardInput = input as Any? ?? FileHandle.nullDevice
    child.standardOutput = FileHandle.nullDevice
    child.standardError = FileHandle.standardError
    try child.run()
    return child
  }

  private func sendStationCommand(_ command: [String: Any]) throws {
    if stationRuntime?.isRunning != true || stationInput == nil {
      guard let resources = runtimeResources else { throw failure("应用资源目录不可用") }
      let input = Pipe()
      _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
      stationRuntime = try startRuntimeProcess(runtimeScript("station-runtime.mjs", resources: resources), resources: resources,
        arguments: [dataRoot.path, resources.path, dshHome], input: input)
      stationInput = input.fileHandleForWriting
    }
    try stationInput!.write(contentsOf: JSONSerialization.data(withJSONObject: command) + Data([10]))
  }

  private func startStationShutdown(_ deadline: Int) {
    guard let resources = runtimeResources else { return }
    let script = runtimeScript("station-shutdown.mjs", resources: resources)
    guard FileManager.default.fileExists(atPath: script.path) else { return }
    do {
      let cleanup = try startRuntimeProcess(script, resources: resources,
        arguments: [dataRoot.path, String(deadline), "station-parent"])
      stationShutdown = cleanup
      cleanup.terminationHandler = { [weak self] _ in
        DispatchQueue.main.async { self?.finishQuitWhenReady() }
      }
    } catch { NSLog("Station 退出清理入口无法启动：%@", error.localizedDescription) }
  }

  private func finishQuitWhenReady() {
    guard quitRequested, flutterQuitFinished, !quitApproved, stationShutdown?.isRunning != true else { return }
    quitApproved = true
    NSApp.terminate(nil)
  }

  // Called by MainFlutterWindow before creating the engine, so a duplicate
  // never starts Dart, SDK connection or password-triggered business work.
  func claimInstance() -> Bool {
    if instanceClaimed { return true }
    if quitApproved { return false }
    do { try FileManager.default.createDirectory(at: dataRoot, withIntermediateDirectories: true) }
    catch { quitApproved = true; NSApp.terminate(nil); return false }
    instanceLock = open(dataRoot.appendingPathComponent("launcher-instance.lock").path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    guard instanceLock >= 0, flock(instanceLock, LOCK_EX | LOCK_NB) == 0 else {
      DistributedNotificationCenter.default().postNotificationName(reopen, object: dataRoot.path, userInfo: nil, deliverImmediately: true)
      quitApproved = true
      NSApp.terminate(nil)
      return false
    }
    // Keep inherited process-group membership scoped to this Station instance.
    _ = setpgid(0, 0)
    instanceClaimed = true
    return true
  }

  override func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.accessory)
    guard claimInstance() else { return }
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    statusItem?.button?.image = NSImage(systemSymbolName: "bolt.circle", accessibilityDescription: "Ghost DSH Station")
    let menu = NSMenu()
    menu.addItem(NSMenuItem(title: "打开 DSH", action: #selector(openGlobal), keyEquivalent: ""))
    menu.addItem(NSMenuItem(title: "管理…", action: #selector(showWindow), keyEquivalent: ""))
    menu.addItem(.separator())
    menu.addItem(NSMenuItem(title: "退出 Station 并停止全部服务", action: #selector(requestQuit), keyEquivalent: "q"))
    for item in menu.items { item.target = self }
    statusItem?.menu = menu
    reopenObserver = DistributedNotificationCenter.default().addObserver(forName: reopen, object: dataRoot.path, queue: .main) { [weak self] _ in
      self?.showWindow()
    }
    showWindow()
    super.applicationDidFinishLaunching(notification)
  }

  func installChannel(_ messenger: FlutterBinaryMessenger) {
    let bridge = FlutterMethodChannel(name: "dsh-workflow/native", binaryMessenger: messenger)
    channel = bridge
    bridge.setMethodCallHandler { [weak self] call, result in
      guard let self else { result(FlutterError(code: "closed", message: "Application closed", details: nil)); return }
      do {
        switch call.method {
        case "environment":
          guard let resources = self.runtimeResources else { throw self.failure("应用资源目录不可用") }
          let preferences = self.loadPreferences()
          result([
            "resources": resources.path,
            "dataRoot": self.dataRoot.path,
            "stationOwnsManagers": self.testRoot == nil || FileManager.default.fileExists(atPath: self.runtimeScript("station-runtime.mjs", resources: resources).path),
            "desktopAvailable": FileManager.default.isExecutableFile(
              atPath: resources.appendingPathComponent("DSH Desktop.app/Contents/MacOS/DeepSeek Harness").path
            ),
            "testSocket": self.testRoot == nil ? NSNull() :
              (ProcessInfo.processInfo.environment["DSH_LAUNCHER_TEST_SOCKET"] ?? self.dataRoot.deletingLastPathComponent().appendingPathComponent("manager/sdk-v1.sock").path) as Any,
            "home": self.dshHome,
            "testReleaseEndpoint": self.testRoot == nil ? NSNull() :
              ProcessInfo.processInfo.environment["DSH_LAUNCHER_TEST_RELEASE_ENDPOINT"] as Any,
            "appVersion": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "未知",
            "fullAccess": preferences["fullAccess"] as? Bool ?? true,
            "allowLanSettings": preferences["allowLanSettings"] as? Bool ?? false,
            "hideWindowOnStart": preferences["hideWindowOnStart"] as? Bool ?? false,
            "password": self.loadPassword() as Any, "loginStatus": self.loginStatus(),
          ])
        case "startStationManager":
          guard !self.quitRequested, let role = call.arguments as? String, ["service", "web", "bots"].contains(role) else {
            throw self.failure("Station 无法启动此后台服务。")
          }
          try self.sendStationCommand(["type": role]); result(nil)
        case "showWindow": self.showWindow(); result(nil)
        case "chooseDotClientDirectory":
          let panel = NSOpenPanel()
          panel.canChooseDirectories = true
          panel.canChooseFiles = false
          panel.allowsMultipleSelection = false
          panel.showsHiddenFiles = true
          panel.prompt = "选择目录"
          panel.message = "选择现有 Tunnel 客户端及运行凭据所在的私有目录。"
          panel.begin { response in result(response == .OK ? panel.url?.resolvingSymlinksInPath().path : nil) }
        case "chooseCodexAuthFile":
          let panel = NSOpenPanel()
          panel.canChooseDirectories = false
          panel.canChooseFiles = true
          panel.allowsMultipleSelection = false
          panel.showsHiddenFiles = true
          panel.directoryURL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".codex", isDirectory: true)
          panel.prompt = "选择认证文件"
          panel.message = "选择 Codex CLI 的 auth.json。"
          panel.begin { response in result(response == .OK ? panel.url?.path : nil) }
        #if DEBUG
        case "debugState": result(["entryVisible": self.statusItem?.isVisible ?? false,
          "windowVisible": self.mainFlutterWindow?.isVisible ?? false,
          "activationPolicy": NSApp.activationPolicy().rawValue,
          "windowKey": self.mainFlutterWindow?.isKeyWindow ?? false,
          "appActive": NSApp.isActive,
          "windowOcclusionVisible": self.mainFlutterWindow?.occlusionState.contains(.visible) ?? false,
          "windowNumber": self.mainFlutterWindow?.windowNumber ?? 0,
          "windowWidth": self.mainFlutterWindow?.frame.width ?? 0,
          "windowHeight": self.mainFlutterWindow?.frame.height ?? 0,
          "pid": ProcessInfo.processInfo.processIdentifier,
          "isolated": self.testRoot != nil, "dataRoot": self.dataRoot.path,
          "ownQuitTraceEnabled": self.ownQuitTraceEnabled,
          "lastOpenedUrl": self.lastOpenedUrl as Any,
          "urlOpenMode": self.systemBoundaryTest ? "NSWorkspace" : "guarded",
          "systemBoundaryTest": self.systemBoundaryTest, "loginStatus": self.loginStatus()])
        case "debugWindow":
          guard self.testRoot != nil, let action = call.arguments as? String else { throw self.failure("需要隔离测试环境") }
          switch action {
          case "close": self.mainFlutterWindow?.performClose(nil)
          case "ownEntry":
            guard let item = self.statusItem?.menu?.item(withTitle: "管理…"), let action = item.action else { throw self.failure("管理菜单入口不可用") }
            NSApp.sendAction(action, to: item.target, from: item)
          case "quit": NSApp.terminate(nil)
          case "minimum":
            if let window = self.mainFlutterWindow { window.setFrame(NSRect(origin: window.frame.origin, size: window.minSize), display: true) }
          default: throw self.failure("无效窗口测试动作")
          }
          result(nil)
        #endif
        case "setEntryManaged":
          guard let managed = call.arguments as? Bool, let item = self.statusItem else { throw self.failure("菜单入口尚未就绪") }
          #if DEBUG
          if managed, let root = self.entryProbeRoot,
             let token = try? String(contentsOf: root.appendingPathComponent("entry-hold"), encoding: .utf8),
             !token.isEmpty, token.count <= 80 {
            self.entryGateToken = token
            self.traceEntry("held", item: item, managed: true)
            self.awaitEntryRelease(item, root: root, token: token,
              deadline: ProcessInfo.processInfo.systemUptime + (token.hasPrefix("timeout-") ? 3 : 12), result: result)
            return
          }
          #endif
          item.isVisible = !managed
          #if DEBUG
          self.traceEntry("applied", item: item, managed: managed)
          #endif
          result(item.isVisible == !managed)
        case "savePreferences":
          guard let values = call.arguments as? [String: Any], let access = values["fullAccess"] as? Bool,
                let lan = values["allowLanSettings"] as? Bool,
                let hide = values["hideWindowOnStart"] as? Bool else { throw self.failure("无效设置") }
          try self.savePreferences(["fullAccess": access, "allowLanSettings": lan, "hideWindowOnStart": hide])
          result(nil)
        case "savePassword":
          guard let password = call.arguments as? String, !password.isEmpty, password.utf8.count <= 1024 else {
            throw self.failure("密码须为 1–1024 字节")
          }
          try self.persistPassword(password); result(nil)
        case "getLoginStatus": result(self.loginStatus())
        case "setLoginEnabled":
          if self.testRoot != nil && !self.systemBoundaryTest { throw self.failure("测试环境不更改系统登录项") }
          guard let enabled = call.arguments as? Bool else { throw self.failure("无效登录启动设置") }
          if #available(macOS 13, *) {
            if enabled { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
            result(self.loginStatus())
          } else { throw self.failure("登录启动需要 macOS 13 或更新版本") }
        case "openUrl":
          guard let text = call.arguments as? String, let url = URL(string: text), ["http", "https"].contains(url.scheme ?? "") else {
            throw self.failure("无效网页地址")
          }
          #if DEBUG
          if self.testRoot != nil && !self.systemBoundaryTest {
            self.lastOpenedUrl = text
            result(nil)
            return
          }
          #endif
          guard NSWorkspace.shared.open(url) else { throw self.failure("系统未能打开网页") }
          #if DEBUG
          self.lastOpenedUrl = text
          #endif
          result(nil)
        case "finishQuit":
          if self.ownQuitTraceEnabled {
            FileHandle.standardError.write(Data("OWN_QUIT_TRACE phase=native-finish-received\n".utf8))
          }
          self.flutterQuitFinished = true; result(nil); self.finishQuitWhenReady()
        default: result(FlutterMethodNotImplemented)
        }
      } catch { result(FlutterError(code: "native-error", message: error.localizedDescription, details: nil)) }
    }
  }

  private func failure(_ text: String) -> NSError {
    NSError(domain: "DSH Workflow", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
  }
  private func loadPreferences() -> [String: Any] {
    if let root = testRoot {
      return NSDictionary(contentsOf: root.appendingPathComponent("test-preferences.plist")) as? [String: Any] ?? [:]
    }
    let defaults = UserDefaults.standard
    return ["fullAccess": defaults.object(forKey: "fullAccess") ?? true,
            "allowLanSettings": defaults.object(forKey: "allowLanSettings") ?? false,
            "hideWindowOnStart": defaults.object(forKey: "hideWindowOnStart") ?? false]
  }
  private func savePreferences(_ values: [String: Any]) throws {
    if let root = testRoot {
      let data = try PropertyListSerialization.data(fromPropertyList: values, format: .xml, options: 0)
      try data.write(to: root.appendingPathComponent("test-preferences.plist"), options: .atomic)
      return
    }
    for (key, value) in values { UserDefaults.standard.set(value, forKey: key) }
  }
  private func loginStatus() -> String {
    if testRoot != nil && !systemBoundaryTest { return "unavailableInTest" }
    if #available(macOS 13, *) {
      switch SMAppService.mainApp.status {
      case .enabled: return "enabled"
      case .requiresApproval: return "requiresApproval"
      case .notRegistered: return "notRegistered"
      case .notFound: return "notFound"
      @unknown default: return "unknown"
      }
    }
    return "unsupported"
  }
  private func persistPassword(_ password: String) throws {
    let url = dataRoot.appendingPathComponent("lan-password")
    try Data(password.utf8).write(to: url, options: .atomic)
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  }
  private func loadPassword() -> String? {
    if let data = try? Data(contentsOf: dataRoot.appendingPathComponent("lan-password")),
       let text = String(data: data, encoding: .utf8), !text.isEmpty { return text }
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.ghostagent.dsh-workflow-launcher",
      kSecAttrAccount as String: "lan-password", kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne,
      kSecUseAuthenticationUI as String: kSecUseAuthenticationUISkip,
    ]
    if testRoot != nil {
      // Ordinary Debug profiles never search the current user's keychains.
      // CI migration reads only the explicitly owned temporary keychain.
      #if DEBUG
      let environment = ProcessInfo.processInfo.environment
      guard environment["GITHUB_ACTIONS"] == "true", environment["DSH_LAUNCHER_LEGACY_KEYCHAIN_CI"] == "1",
            let runner = environment["RUNNER_TEMP"], let root = testRoot,
            root.standardizedFileURL.path.hasPrefix(URL(fileURLWithPath: runner).standardizedFileURL.path + "/"),
            let path = environment["DSH_LAUNCHER_TEST_LEGACY_KEYCHAIN"] else { return nil }
      let keychainURL = URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL
      let ownedRoot = root.deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL
      guard keychainURL.path.hasPrefix(ownedRoot.path + "/"), keychainURL.lastPathComponent == "legacy.keychain-db",
            let attributes = try? FileManager.default.attributesOfItem(atPath: keychainURL.path),
            (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid() else { return nil }
      var keychain: SecKeychain?
      guard SecKeychainOpen(keychainURL.path, &keychain) == errSecSuccess, let keychain else { return nil }
      query[kSecMatchSearchList as String] = [keychain]
      #else
      return nil
      #endif
    }
    var value: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &value)
    guard status == errSecSuccess, let data = value as? Data,
          let text = String(data: data, encoding: .utf8), !text.isEmpty else { return nil }
    try? persistPassword(text)
    return text
  }

  @objc private func showWindow() {
    let window = mainFlutterWindow ?? NSApp.windows.first { $0 is MainFlutterWindow }
    guard let window else { return }
    NSApp.setActivationPolicy(.regular)
    if window.isMiniaturized { window.deminiaturize(nil) }
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    channel?.invokeMethod("windowShown", arguments: nil)
  }
  func mainWindowDidHide() {
    NSApp.setActivationPolicy(.accessory)
  }
  @objc private func openGlobal() { channel?.invokeMethod("openGlobal", arguments: nil) }
  @objc private func requestQuit() { NSApp.terminate(nil) }
  override func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    if quitApproved || channel == nil { return .terminateNow }
    if !quitRequested {
      quitRequested = true
      let deadline = Int(Date().timeIntervalSince1970 * 1000) + 10_000
      let traceEnabled = ownQuitTraceEnabled
      if traceEnabled {
        FileHandle.standardError.write(Data("OWN_QUIT_TRACE phase=native-first-dispatch\n".utf8))
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(10)) { [weak self] in
        guard let self, !self.quitApproved else { return }
        self.quitApproved = true
        NSApp.terminate(nil)
      }
      startStationShutdown(deadline)
      channel?.invokeMethod("quitRequested", arguments: ["ownQuitTraceEnabled": traceEnabled])
    }
    return .terminateCancel
  }
  override func applicationWillTerminate(_ notification: Notification) {
    if let observer = reopenObserver { DistributedNotificationCenter.default().removeObserver(observer) }
    if instanceLock >= 0 { close(instanceLock); instanceLock = -1 }
    super.applicationWillTerminate(notification)
  }
  override func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    showWindow()
    return false
  }
  override func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
  override func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }
  override func application(_ application: NSApplication, open urls: [URL]) {
    if urls.contains(where: { $0.scheme == "dsh-workflow" && $0.host == "open-global" }) { openGlobal() }
  }
}
