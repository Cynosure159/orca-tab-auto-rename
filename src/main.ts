import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { CliTabRenamer, localCli, type Cli } from './targets.ts'
import { isKeyOptional, resolveEndpoint, safeLogger, secretKey, summarize, testModelConnection, type ModelOutcome, type WorkspaceInput } from './summary.ts'
import { workspaceActions } from './workspace.ts'
import { clock, Turns, type Clock } from './turns.ts'
import { defaults, type Config, type Context, type Status, type TitleRecord } from './types.ts'

type Dependencies = { cli?: Cli; clock?: Clock; fetch?: typeof fetch }
let stop: (() => Promise<void>) | undefined

export async function activate(orca: OrcaWorkerApi, deps: Dependencies = {}) {
  const log = safeLogger(message => orca.log(message))
  const listeners: Disposable[] = []
  let config = { ...defaults }
  const lifetime = new AbortController()
  let disposed = false
  let revision = 0
  let ready = false
  let queued: Status[] = []
  const targets = new CliTabRenamer(deps.cli ?? localCli(() => config.cliPath),
    async (terminalId, signal) => (await orca.host.call('terminal.read', { terminalId, maxLines: 120 }, { signal })).lines)
  let lastModelOutcome: ModelOutcome | null = null
  let outcomeEpoch = 0
  const invalidateOutcome = () => {
    outcomeEpoch++
    lastModelOutcome = null
  }
  const model = {
    protected: async () => (await orca.host.call('secrets.protection')).status === 'os-keyring',
    key: (name: string) => orca.secrets.get(name), fetch: deps.fetch ?? fetch, log
  }
  const status = async (text: string, warning = false) => {
    if (disposed) return
    try { await orca.host.call('statusBar.update', { id: 'naming', text, tone: warning ? 'warning' : 'neutral' }) }
    catch { log('host_failed') }
  }

  let records: Record<string, TitleRecord> = {}
  let dirty = false
  let writing = Promise.resolve()
  const persist = () => {
    writing = writing.then(async () => {
      if (!dirty) return
      const snapshot = records
      try {
        await orca.storage.set('titles', snapshot)
        if (records === snapshot) dirty = false
      } catch { log('host_failed') }
    })
    return writing
  }
  const change = (edit: (next: Record<string, TitleRecord>) => void) => {
    records = { ...records }
    edit(records)
    dirty = true
    return persist()
  }
  const paused = () => Object.keys(records).filter(key => records[key].pausedByManualEdit)
  const resume = async (key: string) => {
    if (!records[key]?.pausedByManualEdit) return false
    await change(next => { delete next[key] })
    return true
  }
  const credentialScope = async () => {
    const { provider, endpoint } = { ...defaults, ...await orca.settings.get() } as Config
    let name: string | null = null
    if (provider !== 'heuristic' && URL.canParse(endpoint)) {
      const url = new URL(endpoint)
      if (['http:', 'https:'].includes(url.protocol)) name = secretKey(provider, url)
    }
    return { provider, endpoint, secretKey: name }
  }
  const invalid = () => Object.assign(new Error('Invalid settings or request.'), { code: 'invalid_params' })
  const expectedCredentialKey = async (input: unknown) => {
    if (!input || typeof input !== 'object' || !('expectedSecretKey' in input) ||
      typeof input.expectedSecretKey !== 'string' || !input.expectedSecretKey.trim()) throw invalid()
    const { secretKey } = await credentialScope()
    if (input.expectedSecretKey !== secretKey)
      throw Object.assign(new Error('Credential scope changed.'), { code: 'conflict' })
    return secretKey
  }
  const summary = (input: Context[] | WorkspaceInput, signal: AbortSignal, localOnly?: boolean) => {
    const epoch = outcomeEpoch
    return summarize(input, config, { ...model, onOutcome: outcome => {
      if (epoch === outcomeEpoch) lastModelOutcome = outcome
    } }, signal, localOnly)
  }
  const workspace = workspaceActions(orca.host, targets, summary, () => config, lifetime.signal, log)
  const turns = new Turns({
    targets, config: () => config, clock: deps.clock ?? clock, log,
    summary,
    record: async key => { if (dirty) await persist(); return records[key] },
    save: (key, record) => change(next => { next[key] = record }),
    suggest: async (event, candidate, signal) => {
      if (!candidate && event.terminalId) {
        try {
          const { workspaces } = await orca.host.call('workspace.list', {}, { signal })
          const workspace = workspaces.find(w => w.id === (event.workspaceListId ?? event.workspaceId))
          if (workspace && (!workspace.hostId || workspace.hostId === 'local')) {
            const { context } = await targets.weakRead(event.terminalId, signal, config)
            if (context && !signal.aborted) candidate = await summary(context, signal, true)
          }
        } catch { if (!signal.aborted) log('host_failed') }
      }
      if (!signal.aborted) await status(candidate ? 'Suggested: ' + candidate : 'Auto-name: CLI unavailable', true)
    }
  })
  listeners.push(orca.events.on('agent.status.changed', event => {
    if (ready) turns.observe(event)
    else queued.push(event)
  }), orca.events.on('workspace.changed', async ({ context }) => {
    if (!context?.workspaceId) return
    if (context.terminals.length < 50)
      turns.close(context.workspaceId, new Set(context.terminals.map(t => t.id)))
    try { await turns.reconcileChats(context.workspaceId, () => targets.chatPanes(lifetime.signal)) }
    catch { if (!disposed) log('target_unavailable') }
  }), orca.events.on('workspace.removed', event => {
    turns.close(event.workspaceId)
    if (event.workspaceListId) turns.close(event.workspaceListId)
  }))
  const baseline = async (generation: number) => {
    try {
      const { workspaces } = await orca.host.call('workspace.list')
      for (const workspace of workspaces) {
        if (disposed || generation !== revision || !config.enabled) return
        if (workspace.hostId && workspace.hostId !== 'local') continue
        try {
          const { agents } = await orca.host.call('agents.list', { workspaceId: workspace.id })
          if (!disposed && revision === generation)
            turns.baseline(workspace.id, agents.filter(a => a.state === 'working'))
        } catch { log('host_failed') }
      }
    } catch { log('host_failed') }
  }
  const refresh = async () => {
    const generation = ++revision
    const values = await orca.settings.get()
    if (disposed || generation !== revision) return
    const wasEnabled = config.enabled
    const prevProvider = config.provider
    const prevEndpoint = config.endpoint
    const prevModel = config.model
    config = { ...defaults, ...values } as Config
    if (config.provider !== prevProvider || config.endpoint !== prevEndpoint || config.model !== prevModel)
      invalidateOutcome()
    if (!config.enabled || !wasEnabled) turns.reset()
    if (!wasEnabled && config.enabled) ready = false
    if (config.enabled && (!wasEnabled || !ready)) await baseline(generation)
    if (disposed || generation !== revision) return
    if (!ready) {
      ready = true
      for (const event of queued) turns.observe(event)
      queued = []
    }
    if (generation === revision) await status(config.enabled ? 'Auto-name on' : 'Auto-name off')
  }
  stop = async () => {
    disposed = true
    lifetime.abort()
    for (const listener of listeners) listener.dispose()
    turns.reset()
    await turns.settled()
    await persist()
  }
  try {
    records = (await orca.storage.get('titles') as Record<string, TitleRecord> | null) ?? {}
    listeners.push(orca.settings.onDidChange(() => { void refresh().catch(() => log('host_failed')) }),
      orca.commands.register('toggle', () => orca.settings.set('enabled', !config.enabled)),
      orca.panels.handle('workspace.status', workspace.status),
      orca.panels.handle('workspace.preview', workspace.previewCurrentWorkspace),
      orca.panels.handle('workspace.apply', workspace.applyWorkspaceRename),
      orca.panels.handle('workspace.rename', workspace.renameCurrentWorkspace),
      orca.commands.register('renameWorkspace', async () => {
        const result = await workspace.renameCurrentWorkspace()
        if (result.renamed) return 'Renamed workspace to ' + result.name
        if (result.unchanged) return 'Workspace name unchanged.'
        return result.reason
      }),
      orca.commands.register('resume', async args => {
        const keys = paused()
        let key: string | undefined
        if (typeof args === 'string') key = args
        else if (args && typeof args === 'object' && 'key' in args && typeof args.key === 'string') key = args.key
        else if (args == null && keys.length === 1) key = keys[0]
        if (!key) return keys.length ? 'Select a paused tab in the settings panel.' : 'No paused tabs.'
        return await resume(key) ? 'Automatic naming resumes on the next completed turn.' : 'Tab is not paused.'
      }),
      orca.panels.handle('secrets.status', async () => {
        const scope = await credentialScope()
        const resolved = resolveEndpoint(scope.provider, scope.endpoint)
        const { status: protection } = await orca.host.call('secrets.protection')
        const configured = !!scope.secretKey && protection === 'os-keyring' && !!await orca.secrets.get(scope.secretKey)
        const keyOptional = Boolean(resolved && isKeyOptional(scope.provider, resolved))
        return { ...scope, configured, protection, keyOptional, lastOutcome: lastModelOutcome }
      }),
      orca.panels.handle('model.test', async () => {
        const latest = { ...defaults, ...await orca.settings.get() } as Config
        return testModelConnection(latest, model, lifetime.signal)
      }),
      orca.panels.handle('secrets.set', async input => {
        if (!input || typeof input !== 'object' || !('value' in input) ||
          typeof input.value !== 'string' || !input.value.trim()) throw invalid()
        await orca.secrets.set(await expectedCredentialKey(input), input.value.trim())
        invalidateOutcome()
        return { configured: true }
      }),
      orca.panels.handle('secrets.delete', async input => {
        await orca.secrets.delete(await expectedCredentialKey(input))
        invalidateOutcome()
        return { configured: false }
      }),
      orca.panels.handle('targets.listPaused', async () => {
        const keys = paused()
        let titles = new Map<string, string>()
        if (keys.length) {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 2000)
          try {
            titles = await targets.titles(AbortSignal.any([lifetime.signal, controller.signal]))
          } catch { log('target_unavailable') }
          finally { clearTimeout(timer) }
        }
        return keys.map(key => {
          const chat = key.startsWith('chat:')
          const id = chat ? key.slice(5) : JSON.parse(key)[2]
          const fallback = (chat ? 'Chat ' : 'Terminal ') + id
          return { key, kind: chat ? 'chat' : 'terminal',
            label: titles.get(key) || records[key]?.lastAppliedTitle || fallback }
        })
      }),
      orca.panels.handle('targets.resume', async input => {
        if (!input || typeof input !== 'object' || !('key' in input) || typeof input.key !== 'string') throw invalid()
        return { resumed: await resume(input.key) }
      }))
    await refresh()
  } catch (error) {
    await deactivate()
    throw error
  }
}

export default activate
export async function deactivate() {
  const cleanup = stop
  stop = undefined
  await cleanup?.()
}
