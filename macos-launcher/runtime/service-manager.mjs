import { fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { prepareDesktopProfile } from './desktop-profile.mjs'
import { readDesktopHost } from './desktop-launch.mjs'
import { dshReadiness } from '../../scripts/dsh-readiness.mjs'
import { SERVICE_PROTOCOL, SERVICE_MANAGER_GENERATION, serviceDirectory, serviceSocket, redact } from './service-control.mjs'
import { listenManagerControl } from './manager-control.mjs'
import { attachManagerWebSocket } from './manager-websocket.mjs'
import { startBotsGateway } from './lan-gateway.mjs'
import { createServiceAdmission } from './service-admission.mjs'
import { serviceNotification } from './service-notification.mjs'
import { startupPluginResults } from './startup-plugins.mjs'
import { statusNotifications } from './status-notifications.mjs'
import { readLoginShellEnvironment } from './login-shell.mjs'
import { updateProfilePlugins, validatePluginUpdates } from './profile-plugin-update.mjs'
import { sameStationProcess, stationIdentity, stationDescendants, stationProcessTable } from './station-processes.mjs'
import { readTunnelPreference, writeTunnelPreference } from './station-dot-tunnel-control.mjs'
import { BOTS_PACKAGE, botsHome } from './bots-profile.mjs'
import { readHostV8 } from './host-v8.mjs'

async function health(host, timeout = 2000, profilePlugins = false) {
  const signal = AbortSignal.timeout(timeout)
  const response = await fetch(host.url, { redirect: 'manual', signal })
  const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  await response.text()
  if (!cookie) throw new Error('DSH authentication did not issue a session cookie')
  return dshReadiness(host.url, { cookie, signal, profilePlugins })
}

export async function waitForInitialHostHealth(host, deadline, isAlive, profilePlugins = false) {
  let lastTimeout
  while (Date.now() < deadline) {
    if (!isAlive()) throw new Error('DSH Host exited during readiness')
    try { return await health(host, Math.min(2000, Math.max(1, deadline - Date.now())), profilePlugins) }
    catch (error) {
      if (error.name !== 'TimeoutError') throw error
      lastTimeout = error
      const remaining = deadline - Date.now()
      if (remaining > 0) await delay(Math.min(100, remaining))
    }
  }
  throw lastTimeout ?? new Error('DSH 服务启动超时，请查看日志')
}

/** The manager owns the official Host; GUI clients only send explicit management commands. */
export async function serveManager({ dataRoot, resources, home, loginEnvironment = process.env, loginShells,
  updatePlugins = updateProfilePlugins, stationOwned = false, sharedHome }) {
  const directory = serviceDirectory(dataRoot), socketPath = serviceSocket(dataRoot)
  const server = createServer()
  let child, receipt, injections, admission, starting, stopping, normalStop, stopOperation, failure = '', state = 'stopped', closing = false
  let botsGateway, botsWeb
  let runningV8
  let controlId = 0, statusRevision = 0
  const dotTunnelPreference = join(dataRoot, 'global/.dsh-workflow/desktop/station-dot-tunnel-preference.json')
  let dotTunnel = { enabled:false, state:'off', connected:null }
  const acceptDotTunnelStatus = value => {
    if (!value || typeof value.enabled !== 'boolean' || value.connected !== null ||
        !['off','waiting_host','configured','missing_config','missing_tunnel_config','missing_mcp_config','invalid_config','checking_mcp','mcp_unavailable',
          'client_running','client_exited','start_failed','stop_failed'].includes(value.state)) return
    dotTunnel = { enabled:value.enabled, state:value.state, connected:null }
    updates.publish()
  }

  let notificationAuthorization, authorizing
  let preparingStop = false, pluginUpdate
  let currentPermissionMode
  let stopMessage = ''
  const shellRead = new AbortController()
  let shellEnvironment
  let logWrites = Promise.resolve()
  const logs = []
  let validatedReady = false, lastHealth = { ready: false, message: null }
  const publicSnapshot = () => {
    const paused = state === 'running' && stopOperation?.owned === child && admission?.locked
    return { protocol: SERVICE_PROTOCOL, managerGeneration: SERVICE_MANAGER_GENERATION, revision: ++statusRevision, service: {
      state, ready: state === 'running' && lastHealth.ready && !paused,
      ...(botsGateway ? { botsPort: botsGateway.port, botsLan: Boolean(botsWeb.password) } : {}),
      instanceId: receipt?.lease ?? null, pid: child?.pid ?? null,
      runtimeVersion: receipt?.runtimeVersion ?? null,
      ...(state === 'running' && child && runningV8 ? { v8: runningV8 } : {}),
      message: paused ? '正在等待停止或重启确认，暂缓接收新工作。'
        : pluginUpdate && state === 'stopped' ? '正在更新 DSH profile 插件。'
        : failure || (state === 'running' ? lastHealth.message : state === 'stopped' ? stopMessage || null : null),
      observedAt: new Date().toISOString(),
    }, logs: [...logs], notificationAuthorization: notificationAuthorization ?? null,
    notificationAuthorizationPending: Boolean(authorizing), dotTunnel }
  }
  const updates = statusNotifications(publicSnapshot)
  const log = value => {
    const entry = { text: redact(value).slice(-4096), observedAt: new Date().toISOString() }
    logs.push(entry)
    if (logs.length > 500) logs.shift()
    logWrites = logWrites.then(() => appendFile(join(directory, 'service.log'), JSON.stringify(entry) + '\n', { mode: 0o600 }))
    void logWrites.catch(() => {})
    updates.publish()
  }
  const hostRequest = (owned, type, fields = {}, timeout = 2000) => new Promise((accept, reject) => {
    const requestId = ++controlId
    const finish = (error, value) => {
      clearTimeout(timer)
      owned.removeListener('message', message)
      owned.removeListener('close', exited)
      if (error) reject(error)
      else accept(value)
    }
    const message = value => {
      if (value?.type !== type || value.requestId !== requestId) return
      if (value.error) finish(new Error(redact(value.error)))
      else finish(null, value)
    }
    const exited = () => finish(new Error('DSH 服务在处理请求期间退出'))
    const timer = setTimeout(() => finish(new Error(type === 'workflow-stop-inspection'
      ? 'DSH 任务检查超时，当前工作状态未知。' : 'DSH 桌面请求超时。')), timeout)
    owned.on('message', message)
    owned.once('close', exited)
    if (!owned.connected || child !== owned) { finish(new Error('DSH 服务实例已改变')); return }
    owned.send({ type, requestId, ...fields }, error => { if (error) finish(error) })
  })
  const inspect = async owned => {
    try {
      const result = await hostRequest(owned, 'workflow-stop-inspection')
      if (child !== owned || result.instanceId !== receipt?.lease || typeof result.hasWork !== 'boolean'
        || typeof result.unknown !== 'boolean') throw new Error('DSH 任务检查回执无效')
      if (result.unknown) log(`DSH 任务检查失败：${result.message || '原因未知'}`)
      return { unknown: result.unknown, hasWork: result.hasWork }
    } catch (error) {
      log(`DSH 任务检查失败：${error.message}`)
      return { unknown: true, hasWork: false }
    }
  }
  const releaseStop = async operation => {
    clearTimeout(operation.timer)
    if (child === operation.owned) await operation.admission.unlock()
  }
  const prepareStop = async action => {
    if (!['stop', 'restart'].includes(action)) throw new Error('Invalid DSH stop operation')
    if (starting || stopping || preparingStop) throw new Error('DSH 服务正在启动或停止，请稍后重试')
    preparingStop = true
    try {
      if (stopOperation) { await releaseStop(stopOperation); stopOperation = undefined }
      if (!child) return { stopped: true, action }
      if (state !== 'running' || !receipt || !admission) throw new Error('DSH 服务尚未就绪，请检查日志后重试。')
      const owned = child, instanceId = receipt.lease
      const operation = { action, owned, instanceId, admission, operationId: randomUUID() }
      stopOperation = operation
      let inspection
      try { await admission.lock(); updates.publish(); inspection = await inspect(owned) }
      catch (error) {
        log(`DSH 任务检查失败：${error.message}`)
        inspection = { unknown: true, hasWork: false }
      }
      if (child !== owned || receipt?.lease !== instanceId) throw new Error('DSH 服务实例已改变，请重新检查。')
      operation.inspection = inspection
      operation.timer = setTimeout(() => {
        if (stopOperation !== operation || stopping) return
        stopOperation = undefined
        void releaseStop(operation).then(() => log('停止确认已过期，服务继续运行。'), error => { failure = redact(error.message); log(failure) })
      }, 60_000).unref()
      updates.publish()
      return { ...inspection, operationId: operation.operationId, action }
    } finally { preparingStop = false }
  }
  const forceStop = async owned => {
    try {
      const host = stationIdentity(owned.pid)
      if (child === owned && host?.parent === process.pid) {
        const table = stationProcessTable([host])
        for (const row of stationDescendants([owned.pid], table)) {
          if (!sameStationProcess(row, stationIdentity(row.pid))) continue
          try { process.kill(row.pid, 'SIGKILL') }
          catch (error) { if (error.code !== 'ESRCH') log(`结束 DSH 子进程失败：${error.message}`) }
        }
      }
    } catch (error) { log(`读取 DSH 子进程失败：${error.message}`) }
    return child === owned && owned.kill('SIGKILL')
  }
  const stop = async input => {
    if (stopping) throw new Error('DSH 服务已有停止操作正在进行')
    if (starting) throw new Error('DSH 服务正在启动，请就绪后再停止')
    const operation = stopOperation
    if (!operation?.inspection || operation.operationId !== input.operationId || operation.owned !== child
      || operation.instanceId !== receipt?.lease || operation.action !== (input.type === 'restart-service' ? 'restart' : 'stop')) {
      throw new Error('DSH 停止确认已过期或实例已改变，请重新检查。')
    }
    if ((operation.inspection.unknown || operation.inspection.hasWork) && input.confirmed !== true) {
      throw new Error('需要确认停止当前 DSH 服务。')
    }
    const owned = child
    stopping = (async () => {
      const timer = new AbortController()
      const exited = Promise.withResolvers()
      const onExit = (code, signal) => exited.resolve({ code, signal })
      owned.once('close', onExit)
      clearTimeout(operation.timer)
      stopOperation = undefined
      normalStop = { owned, acknowledged: false }
      state = 'stopping'
      updates.publish()
      try {
        const deadline = delay(10_000, null, { signal: timer.signal })
        if (owned.connected) {
          owned.send({ type: 'shutdown' }, error => { if (error) log(`DSH 停机请求发送失败：${error.message}`) })
        }
        let result = await Promise.race([exited.promise, deadline])
        let forced = false
        if (!result) {
          forced = await forceStop(owned)
          result = await exited.promise
        }
        await operation.admission.close()
        state = 'stopped'; failure = ''; receipt = undefined; injections = undefined
        stopMessage = forced && result.signal === 'SIGKILL' ? 'DSH 停止超时，已强制停止。'
          : result.code !== 0 || result.signal !== null ? `DSH 已停止，清理异常（${result.signal || result.code}）。`
          : !normalStop.acknowledged ? 'DSH 已停止，未收到正常清理回执。' : ''
        log(stopMessage || 'DSH 服务已确认正常停止，Host 进程已退出。')
      } catch (error) {
        failure = redact(error.message); state = 'failed'; log(failure)
        throw error
      } finally {
        timer.abort()
        owned.removeListener('close', onExit)
        normalStop = undefined
      }
    })()
    try { return await stopping } finally { stopping = undefined }
  }
  const snapshot = async () => {
    let ready = false, identityVerified = false, message = failure || null
    if (state === 'running' && receipt && child) {
      try {
        const current = await readDesktopHost(join(dataRoot, 'global/.dsh-workflow/desktop'))
        if (current.lease !== receipt.lease || current.pid !== child.pid) throw new Error('DSH service identity changed')
        identityVerified = true
        ready = validatedReady
      } catch (error) { message = redact(error.message) }
    }
    if (!child && !starting) {
      try {
        const enabled = (await readTunnelPreference(dotTunnelPreference)) === true
        dotTunnel = {enabled, state:enabled ? 'waiting_host' : 'off', connected:null}
      } catch { dotTunnel = {enabled:false, state:'invalid_config', connected:null} }
    }
    lastHealth = { ready, message }
    updates.publish()
    return { identityVerified, value: publicSnapshot() }
  }
  const start = async (permissionMode = 'workspace-write', web = botsWeb) => {
    if (!['read-only', 'workspace-write', 'danger-full-access'].includes(permissionMode)) throw new Error('Invalid DSH permission mode')
    if (starting) return starting
    if (stopping) throw new Error('DSH 服务正在停止')
    if (child) return
    starting = (async () => {
      try {
        try {
          await readDesktopHost(join(dataRoot, 'global/.dsh-workflow/desktop'))
          throw new Error('检测到已有 DSH 服务。请先保存工作并停止旧服务，再启动新服务。')
        } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error }
        state = 'starting'; failure = ''; receipt = undefined; injections = undefined; validatedReady = false
        log('正在准备原有 DSH profile 与项目插件。')
        const runtime = resources
        shellEnvironment ??= (async () => {
          const prepared = await readLoginShellEnvironment(loginEnvironment, { signal: shellRead.signal, shells: loginShells })
          for (const failure of prepared.failures) log(`login shell: ${failure.shell} failed (${failure.reason})`)
          return prepared.environment
        })()
        const environment = await shellEnvironment
        if (closing) throw new Error('DSH 服务管理进程正在退出')
        const profile = await prepareDesktopProfile({ resourcesRoot: resources, desktopRuntimeRoot: runtime,
          globalRoot: join(dataRoot, 'global'), home, permissionMode,
          ...(sharedHome ? { sharedHome, sharedDataRoot: dirname(dataRoot) } : {}),
        })
        const executable = join(resources, 'node')
        const hostEnvironment = { ...environment, DSH_HOME: home, DSH_PERMISSION_MODE: permissionMode,
          PATH: `${join(resources, 'bin')}${delimiter}${resources}${delimiter}${environment.PATH ?? ''}` }
        delete hostEnvironment.ELECTRON_RUN_AS_NODE
        const script = sharedHome ? fileURLToPath(new URL('./web-host.mjs', import.meta.url))
          : join(resources, 'workflow/macos-launcher/runtime/web-host.mjs')
        const v8 = await readHostV8(sharedHome ? dirname(dataRoot) : dataRoot, {
          bots: Boolean(sharedHome), nodeOptions: hostEnvironment.NODE_OPTIONS, report: log,
        })
        if (closing) throw new Error('DSH 服务管理进程正在退出')
        const owned = fork(script,
          [resources, profile.profile, join(dataRoot, 'global/.dsh-workflow/desktop'), profile.overlay,
            ...(sharedHome ? ['bots', ...profile.sharedPatches] : [])], {
            execPath: executable,
            execArgv: ['--expose-internals', ...v8.args],
            cwd: profile.profile,
            env: hostEnvironment,
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          })
        child = owned
        let startupCleanup = false
        const ready = Promise.withResolvers()
        // Attach rejection handling before any IPC/error event can arrive.
        void ready.promise.catch(() => {})
        const deadline = Date.now() + 30_000
        const timeout = setTimeout(() => ready.reject(new Error('DSH 服务启动超时，请查看日志')), 30_000)
        createInterface({ input: owned.stdout }).on('line', log)
        createInterface({ input: owned.stderr }).on('line', log)
        owned.on('message', message => {
          if (child !== owned) return
          if (message?.type === 'shutdown-complete' && normalStop?.owned === owned) normalStop.acknowledged = true
          if (message?.type === 'workflow-dot-tunnel-status') acceptDotTunnelStatus(message.value)
          if (message?.type === 'ready') ready.resolve(message)
          if (message?.type === 'fatal') ready.reject(new Error(redact(message.diagnostic || message.message)))
        })
        owned.once('error', error => ready.reject(error))
        owned.once('close', (code, signal) => {
          const expected = closing || normalStop?.owned === owned
          const observed = child === owned
          if (child === owned) { child = undefined; state = expected ? 'stopped' : 'failed' }
          updates.publish()
          const previousGateway = botsGateway; botsGateway = undefined
          void previousGateway?.close().catch(error => log(redact(error.message)))
          const previousAdmission = admission; admission = undefined
          void previousAdmission?.close().catch(error => log(redact(error.message)))
          failure = expected ? '' : `DSH 服务已退出（${signal || code}）。请检查日志后手动启动。`
          if (failure) log(failure)
          if (observed && !expected && !startupCleanup) {
            const faultId = randomUUID()
            log(`DSH 服务故障：${JSON.stringify({ faultId, instanceId: receipt?.lease ?? null,
              pid: owned.pid, code, signal, observedAt: new Date().toISOString() })}`)
            void serviceNotification(resources, 'notify', faultId)
              .then(result => log(`DSH 服务故障通知：${JSON.stringify(result)}`))
              .catch(error => log(`DSH 服务故障通知结果未知：${redact(error.message)}`))
          }
          ready.reject(new Error(failure || 'DSH 服务已停止'))
        })
        try {
          const message = await ready.promise
          if (!Array.isArray(message.injections)) throw new Error('DSH 服务未提供兼容的界面接入信息。')
          const url = new URL(message.url)
          if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.searchParams.get('token')) throw new Error('Invalid DSH readiness address')
          let actual
          for (let attempt = 0; attempt < 50; attempt++) {
            try { actual = await readDesktopHost(join(dataRoot, 'global/.dsh-workflow/desktop')); break }
            catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; await delay(20) }
          }
          if (!actual || actual.pid !== owned.pid || actual.url !== message.url) {
            const detail = !actual ? 'receipt missing' : actual.pid !== owned.pid ? 'process identity changed' : 'connection address changed'
            throw new Error(`DSH readiness receipt does not identify the owned Host (${detail})`)
          }
          const health = await waitForInitialHostHealth(actual, deadline, () => child === owned && owned.exitCode === null && owned.signalCode === null, profile.profilePlugins)
          if (sharedHome && !health.plugins?.some(row => row.moduleName === BOTS_PACKAGE && row.enabled === true && row.fiberPhase === 'active')) {
            throw new Error(`${BOTS_PACKAGE} 未在 bots profile 成功加载，请查看服务日志。`)
          }
          validatedReady = health.ready === true
          lastHealth = { ready: validatedReady, message: null }
          for (const result of await startupPluginResults({ resourcesRoot: resources, profile: profile.profile, entries: health.plugins,
            preparation: profile.startup, checklist: profile.startupChecklist })) {
            log(`项目启动插件：${JSON.stringify(result)}`)
          }
          if (child !== owned || owned.exitCode !== null || owned.signalCode !== null) throw new Error('DSH Host exited during readiness')
          const gatewayRequire = createRequire(createRequire(join(runtime, 'package.json')).resolve('@deepseek-ai/dsh-api-gateway/package.json'))
          const ws = gatewayRequire('ws')
          // Cookies are scoped by hostname, not port. Keep the two login sessions independent.
          const gate = await createServiceAdmission({ url: actual.url, WebSocket: ws, WebSocketServer: ws.WebSocketServer,
            ...(sharedHome && !web ? { hostname: 'localhost' } : {}),
          })
          if (child !== owned) { await gate.close(); throw new Error('DSH Host exited during connection preparation') }
          admission = gate
          if (sharedHome && web) {
            const gateway = await startBotsGateway(web, gate)
            if (child !== owned) { await gateway.close(); throw new Error('bots 服务已退出') }
            botsWeb = web
            botsGateway = gateway
          }
          receipt = actual; injections = message.injections; state = 'running'
          runningV8 = v8.values
          currentPermissionMode = permissionMode
          log(`DSH 服务已就绪，实例 ${actual.lease}，Host PID ${owned.pid}。`)
        } catch (error) {
          if (child === owned) {
            startupCleanup = true
            owned.kill('SIGTERM')
            if (sharedHome) {
              // A partially mounted Host can retain handles. Release it before another start.
              const cleanup = setTimeout(() => { if (child === owned) owned.kill('SIGKILL') }, 5000).unref()
              owned.once('close', () => clearTimeout(cleanup))
            }
          }
          throw error
        } finally { clearTimeout(timeout) }
      } catch (error) {
        failure = redact(error.message); state = 'failed'; log(failure)
        throw error
      }
    })()
    try { await starting } finally { starting = undefined }
  }
  const command = async input => {
    if (input.protocol !== SERVICE_PROTOCOL) throw new Error('DSH 服务协议不兼容，请使用配套应用。')
    if (closing) throw new Error('DSH 服务管理进程正在退出')
    if (pluginUpdate && ['start-service', 'inspect-stop', 'stop-service', 'restart-service', 'update-plugins'].includes(input.type)) {
      throw new Error('DSH 插件正在更新，请等待更新结束。')
    }
    let stopInspection, pluginUpdates, dotSetup
    if (input.type === 'start-service') await start(input.permissionMode, input.botsWeb)
    else if (sharedHome && input.type === 'set-bots-password') {
      const password = input.botsWeb?.password
      if (!password) throw new Error('内网密码不能为空')
      botsGateway?.setPassword(password)
      if (botsWeb?.password) botsWeb.password = password
    }
    else if (input.type === 'set-dot-tunnel') {
      if (typeof input.enabled !== 'boolean') throw new Error('Station 隧道开关参数无效')
      if (starting || stopping || preparingStop) throw new Error('DSH 服务正在切换，请完成后再操作隧道。')
      const owned = child
      if (owned) {
        const response = await hostRequest(owned, 'workflow-set-dot-tunnel', {enabled:input.enabled}, 12_000)
        if (child !== owned) throw new Error('DSH 服务实例已改变')
        acceptDotTunnelStatus(response.value)
      } else {
        await writeTunnelPreference(dotTunnelPreference,input.enabled)
        acceptDotTunnelStatus({enabled:input.enabled,state:input.enabled?'waiting_host':'off',connected:null})
      }
    } else if (input.type === 'dot-setup-preview') {
      const owned=child
      if (!owned || starting || stopping || preparingStop) throw new Error('请先启动 DSH 服务，再读取可选会话。')
      const response=await hostRequest(owned,'workflow-dot-setup-preview',{},6000)
      if(child!==owned)throw new Error('DSH 服务实例已改变')
      dotSetup=response.value
    } else if (input.type === 'configure-dot-tunnel') {
      const owned = child
      if (!owned || starting || stopping || preparingStop)
        throw new Error('请先启动 DSH 服务，再保存 Dot 配对。')
      const response = await hostRequest(owned, 'workflow-configure-dot-tunnel', {pairing:input.pairing}, 12_000)
      if (child !== owned) throw new Error('DSH 服务实例已改变')
      acceptDotTunnelStatus(response.value)
    } else if (input.type === 'restart-dot-tunnel') {
      const owned = child
      if (!owned || starting || stopping || preparingStop || !dotTunnel.enabled)
        throw new Error('隧道未开启或 DSH 服务尚未就绪。')
      const response = await hostRequest(owned, 'workflow-restart-dot-tunnel', {}, 12_000)
      if (child !== owned) throw new Error('DSH 服务实例已改变')
      acceptDotTunnelStatus(response.value)
    }

    else if (input.type === 'open-desktop') {
      const { value } = await snapshot()
      if (!value.service.ready || closing) throw new Error('请先启动 DSH 服务。')
      const executable = join(resources, 'DSH Desktop.app/Contents/MacOS/DeepSeek Harness')
      await mkdir(join(dataRoot, 'desktop-ui'), { recursive: true, mode: 0o700 })
      const desktop = spawn(executable, [], {
        cwd: resources, env: {
          DSH_WORKFLOW_DATA_ROOT: dataRoot, DSH_HOME: home,
          HOME: loginEnvironment.HOME ?? process.env.HOME, PATH: loginEnvironment.PATH ?? process.env.PATH,
          ...(stationOwned ? {} : { DSH_TELEMETRY_DISABLED: '1' }),
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      createInterface({ input: desktop.stderr }).on('line', log)
      await once(desktop, 'spawn')
    }
    else if (input.type === 'authorize-notifications') {
      if (!authorizing) {
        notificationAuthorization = { authorizationRequest: { state: 'requesting' }, observedAt: new Date().toISOString() }
        authorizing = serviceNotification(resources, 'authorize')
          .then(result => { notificationAuthorization = result; log(`DSH 服务通知授权：${JSON.stringify(result)}`) })
          .catch(error => {
            notificationAuthorization = { available: false, authorizationRequest: { state: 'unknown' },
              message: `macOS 通知授权结果未知：${redact(error.message)}` }
            log(notificationAuthorization.message)
          })
          .finally(() => { authorizing = undefined; updates.publish() })
      }
    }
    else if (input.type === 'notification-status') {
      notificationAuthorization = await serviceNotification(resources, 'status')
      log(`DSH 服务通知状态：${JSON.stringify(notificationAuthorization)}`)
    }
    else if (input.type === 'inspect-stop') stopInspection = await prepareStop(input.action)
    else if (input.type === 'cancel-stop') {
      if (stopping) throw new Error('DSH 停止操作已经执行，无法返回确认阶段。')
      if (stopOperation) {
        if (stopOperation.operationId !== input.operationId) throw new Error('DSH 停止操作已过期')
        await releaseStop(stopOperation); stopOperation = undefined
      }
    }
    else if (input.type === 'update-plugins') {
      validatePluginUpdates(input.targets)
      if (starting || stopping || preparingStop || (child && !input.operationId)) throw new Error('请先完成 DSH 停止检查')
      const resume = Boolean(child)
      const permissionMode = currentPermissionMode
      pluginUpdate = (async () => {
        if (resume) {
          await stop({ ...input, type: 'stop-service' })
          if (stopMessage) {
            if (!closing) await start(permissionMode)
            throw new Error(`${stopMessage}本次未更新插件。`)
          }
        } else {
          if (input.operationId) throw new Error('DSH 服务实例已改变，请重新检查。')
          try {
            await readDesktopHost(join(dataRoot, 'global/.dsh-workflow/desktop'))
            throw new Error('检测到已有 DSH 服务。请先停止旧服务，再更新插件。')
          } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error }
        }
        updates.publish()
        try {
          pluginUpdates = await updatePlugins({ resources, home, dataRoot, targets: input.targets, bots: Boolean(sharedHome) })
        } catch (error) {
          pluginUpdates = input.targets.map(({ name, version }) => ({ name, version, status: 'failed', message: redact(error.message) }))
        }
        if (resume && !closing) {
          try { await start(permissionMode) }
          catch (error) { log(`插件更新结束，DSH 恢复启动失败：${redact(error.message)}`) }
        }
      })()
      try { await pluginUpdate } finally { pluginUpdate = undefined; updates.publish() }
    }
    else if (['stop-service', 'restart-service'].includes(input.type)) {
      await stop(input)
      if (input.type === 'restart-service') await start(input.permissionMode, input.botsWeb)
    }
    else if (!['status', 'logs', 'connect-web', 'connect-desktop', 'desktop-session', 'desktop-drag'].includes(input.type)) {
      throw new Error('Unsupported DSH service command')
    }
    const { value, identityVerified } = await snapshot()
    if (stopInspection) value.stop = stopInspection
    if (pluginUpdates) value.pluginUpdates = pluginUpdates
    if (dotSetup) value.dotSetup = dotSetup
    if (input.type === 'connect-web') {
      const paused = identityVerified && stopOperation?.owned === child && admission?.locked
      if (value.service.ready !== true && !paused || !receipt || !child || !injections || !admission) {
        throw new Error('DSH 服务未启动或暂不可用，请先启动 DSH 服务。')
      }
      if (input.runtimeVersion !== receipt.runtimeVersion) throw new Error('DSH 服务接入版本不兼容，请使用配套应用。')
      value.connection = { instanceId: receipt.lease, pid: receipt.pid,
        runtimeVersion: receipt.runtimeVersion, url: admission.url, injections }
    }
    if (['connect-desktop', 'desktop-session', 'desktop-drag'].includes(input.type)) {
      if (value.service.ready !== true || !receipt || !child || !admission) throw new Error('DSH 服务未启动或暂不可用，请先启动 DSH 服务。')
      if (input.runtimeVersion !== receipt.runtimeVersion) throw new Error('DSH 服务接入版本不兼容，请使用配套应用。')
      const owned = child, instanceId = receipt.lease
      if (input.type !== 'connect-desktop' && input.instanceId !== instanceId) {
        throw new Error('DSH 服务实例已改变')
      }
      if (input.type === 'desktop-drag') {
        if (typeof input.address !== 'string' || input.address.length > 8192) {
          throw new Error('DSH 桌面文件请求无效')
        }
        const { value: resource } = await hostRequest(owned, 'workflow-desktop-drag', { address: input.address }, 11_000)
        value.resource = resource
      } else if (input.type === 'desktop-session') {
        const { value: platformSession } = await hostRequest(owned, 'workflow-desktop-session', {}, 5000)
        value.platformSession = platformSession
      } else {
        const url = new URL('/', admission.url).href
        const { value: connection } = await hostRequest(owned, 'workflow-desktop-connect', {}, 8000)
        value.connection = { ...connection, url, instanceId, pid: owned.pid, runtimeVersion: receipt?.runtimeVersion }
      }
      if (child !== owned || receipt?.lease !== instanceId) throw new Error('DSH 服务实例已改变')
    }
    return value
  }
  const closeChannels = attachManagerWebSocket(server, command, updates)
  const control = await listenManagerControl(server, { directory, socketPath })
  if (!control) { updates.close(); closeChannels(); return null }
  if (control.backups.length) log(`已恢复失效的服务管理记录，原文件备份：${control.backups.join('，')}`)
  return { async close() {
    closing = true
    updates.close()
    closeChannels()
    shellRead.abort()
    await pluginUpdate?.catch(() => {})
    await starting?.catch(() => {})
    const owned = child
    if (owned) {
      const exited = new Promise(accept => owned.once('close', accept))
      if (owned.connected) owned.send({ type: 'shutdown' }, () => {})
      // Station owns the single deadline for its entire process tree.
      const force = stationOwned ? undefined : setTimeout(() => owned.kill('SIGKILL'), 10_000)
      try { await exited } finally { clearTimeout(force) }
    }
    await authorizing
    await control.close()
    await logWrites
  } }
}

if (import.meta.main) {
  const [dataRoot, resources, home, ...flags] = process.argv.slice(2)
  if (!dataRoot || !resources || !home) throw new Error('Missing DSH service paths')
  const bots = flags.includes('--bots')
  const manager = await serveManager({ dataRoot, resources, home: bots ? botsHome(dataRoot) : home,
    sharedHome: bots ? home : undefined, stationOwned: flags.includes('--station-owned') })
  if (manager) {
    let exiting = false
    const close = () => { if (!exiting) { exiting = true; void manager.close().catch(error => { console.error(redact(error.stack)); process.exitCode = 1 }) } }
    process.once('SIGINT', close); process.once('SIGTERM', close)
  }
}
