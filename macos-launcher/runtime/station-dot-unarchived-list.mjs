import { randomBytes } from 'node:crypto'

const idPattern = /^[A-Za-z0-9_-]{1,128}$/
const cursorPattern = /^([a-f0-9]{32})\.([1-9][0-9]{0,6})$/
const pageSize = 100
const ttlMs = 60_000

// The controller supplies read-only summaries and running state; the Workspace
// Registry defines membership and archives. An absent scope must not expose the corpus.
export function createStationUnarchivedList(controller, registry, aliasFor) {
  if (typeof controller?.list !== 'function' || !registry) return undefined
  let snapshot, inFlight
  const readScope = () => {
    const archived = registry.archivedSessionIds
    if (!Array.isArray(archived)) throw Error('archive_state_unavailable')
    const workspaces = registry.list?.()
    if (!Array.isArray(workspaces)) throw Error('workspace_scope_unavailable')
    const members = new Set()
    for (const workspace of workspaces) {
      const ids = workspace?.sessionIds
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw Error('workspace_scope_unavailable')
      for (const id of ids) members.add(id)
    }
    return {archived:new Set(archived),members}
  }
  const equal = (a, b) => a.size === b.size && [...a].every(id => b.has(id))
  const page = (capture, offset) => {
    const current = readScope()
    if (!equal(current.archived,capture.scope.archived) || !equal(current.members,capture.scope.members))
      throw Error('archive_scope_changed')
    return {captured_at:new Date(capture.time).toISOString(), total:capture.rows.length,
      rows:capture.rows.slice(offset, offset + pageSize),
      next_cursor:offset + pageSize < capture.rows.length ? capture.id+'.'+(offset+pageSize) : null}
  }
  return async (cursor, signal) => {
    if (cursor !== undefined) {
      const match = cursorPattern.exec(cursor)
      const offset = Number(match?.[2])
      if (!snapshot || !match || match[1] !== snapshot.id || Date.now() - snapshot.time > ttlMs ||
          offset % pageSize !== 0 || offset >= snapshot.rows.length) throw Error('session_cursor_invalid')
      return page(snapshot, offset)
    }
    if (inFlight) throw Error('session_list_busy')
    snapshot = undefined
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(3500)])
    const scope = readScope()
    const native = Promise.resolve().then(() => controller.list({}, bounded))
    inFlight = native
    const clear = () => { if (inFlight === native) inFlight = undefined }
    native.then(clear, clear)
    const result = await new Promise((resolve, reject) => {
      const stop = () => reject(Error('session_list_unavailable'))
      bounded.addEventListener('abort', stop, {once:true})
      if (bounded.aborted) stop()
      native.then(resolve,reject).then(() => bounded.removeEventListener('abort',stop))
    })
    bounded.throwIfAborted()
    if (!Array.isArray(result?.items) || result.items.length > 1_000_000) throw Error('session_list_unavailable')
    const seen = new Set(), rows = []
    for (const item of result.items) {
      const id = item?.sessionId
      if (typeof id !== 'string' || !idPattern.test(id)) throw Error('session_list_unavailable')
      if (seen.has(id) || item.origin === 'subagent' || scope.archived.has(id) || !scope.members.has(id)) continue
      seen.add(id)
      const rawTitle = [item.title,item.projections?.values?.title,item.projections?.title]
        .find(value => typeof value === 'string' && value.trim())
      const title = rawTitle?.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,100) || null
      rows.push({session_id:id,title,running:typeof item.running === 'boolean' ? item.running : null,
        ...(aliasFor?{notification_alias:aliasFor(id)}:{})})
    }
    const candidate = {id:randomBytes(16).toString('hex'),time:Date.now(),rows,scope}
    const first = page(candidate,0)
    snapshot = candidate
    return first
  }
}
