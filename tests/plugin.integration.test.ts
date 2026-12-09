import { test, assert, mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { activate, deactivate } from '../src/main.ts'
import { CliUnavailable, type Cli } from '../src/targets.ts'
import { drain, event, FakeClock } from './helpers.ts'

test('background workspace working baseline survives startup and re-enable; manual edits pause before transcript or model access', async () => {
  const clock = new FakeClock()
  let current = 'initial personal title', topic = 'Fix parser', reads = 0, fetches = 0
  const writes: string[] = []
  const cli: Cli = async args => {
    if (args[1] === 'list') return { agents: [{ kind: 'chat', hostId: 'local', orcaSessionId: 'chat1',
      paneKey: event('done', 1).paneKey, title: current }] }
    if (args[1] === 'read') {
      reads++
      return { orcaSessionId: 'chat1', entries: [
        { kind: 'message', role: 'user', text: topic }, { kind: 'message', role: 'assistant', text: 'private-reply TOKEN=hidden-value' }] }
    }
    current = args.at(-1)!.slice('--name='.length)
    writes.push(current)
    return {}
  }
  const host = mockHost({ results: {
    'workspace.list': { workspaces: ['folder:front', 'folder:test'].map(id => ({
      kind: 'folder', id, name: id, path: '/test', branch: null, hostId: 'local' })), truncated: false },
    'agents.list': ({workspaceId}: {workspaceId: string}) => workspaceId !== 'folder:test' ? {agents: []} : ({ agents: [{ state: 'working', stateStartedAt: 1, terminalId: null, sessionId: 'provider1', agent: 'codex', title: null }] }),
    'statusBar.update': { ok: true }, 'secrets.protection': { status: 'os-keyring' }
  }, settings: { provider: 'openai-compatible', endpoint: 'https://mock.test/v1/chat', model: 'example' },
    secrets: { 'apiKey:openai-compatible:https://mock.test': 'private-key' } })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => activate(orca, { clock, cli,
    fetch: async () => { fetches++; throw Error('raw-error private-key') } }), deactivate }, { host })
  try {
    const emit = (state: 'working'|'done', at: number) => worker.emit('agent.status.changed', event(state, at))
    await emit('done', 2)
    await clock.advance(1200)
    assert.deepEqual(writes, ['Fix parser'])
    current = 'personal'
    topic = 'New subject'
    await emit('working', 3)
    await emit('done', 4)
    await clock.advance(2000)
    assert.ok(JSON.stringify(host.data().storage.titles).includes('"pausedByManualEdit":true'))
    await emit('working', 5)
    await emit('done', 6)
    await clock.advance(2000)
    assert.equal(reads, 1)
    assert.equal(fetches, 1)
    await worker.command('resume')
    await emit('working', 7)
    await emit('done', 8)
    await clock.advance(2000)
    assert.deepEqual(writes, ['Fix parser','New subject'])
    await emit('working', 9)
    await emit('done', 10)
    await worker.command('toggle')
    await drain()
    await clock.advance(10000)
    assert.equal(reads, 2)
    assert.equal(host.data().settings.enabled, false)
    topic = 'After re-enable'
    await worker.command('toggle')
    await drain()
    await emit('done', 11)
    await clock.advance(2000)
    assert.equal(writes.at(-1), 'After re-enable')
    assert.deepEqual(worker.refusals, [])
    assert.ok(worker.logs.some(line => line.startsWith('tab-auto-rename provider_fallback reason=')))
    assert.ok(!/Fix parser|New subject|private-reply|hidden-value|private-key|raw-error/.test(worker.logs.join(' ')))
    const status = await worker.request('secrets.status') as { lastOutcome?: { ok: boolean; reason?: string } }
    assert.equal(status.lastOutcome?.ok, false)
    assert.equal(status.lastOutcome?.reason, 'network_error')
    const probe = await worker.request('model.test') as { ok: boolean; reason?: string }
    assert.equal(probe.ok, false)
    assert.equal(probe.reason, 'network_error')
  } finally { await worker.deactivate() }
  assert.equal(clock.waits.size, 0)
})

test('CLI unavailable uses terminal suggestion, discards startup done, and stops queued work at unload', async () => {
  const clock = new FakeClock()
  const host = mockHost({ results: {
    'agents.list': { agents: [{ state: 'done', stateStartedAt: 1, terminalId: 'term',
      sessionId: null, agent: 'codex', title: null }] },
    'workspace.list': { workspaces: [{ id: 'folder:test', kind: 'folder', name: 'test', path: '/test',
      branch: null, hostId: 'local' }], truncated: false },
    'terminal.read': { lines: ['› Please fix parser', 'done'], truncated: false }, 'statusBar.update': { ok: true }
  } })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => activate(orca, { clock,
    cli: async () => { throw new CliUnavailable() }, fetch: async () => assert.fail() }), deactivate }, { host })
  const emit = (state: 'working'|'done', at: number) => worker.emit('agent.status.changed',
    event(state, at, { paneKey: 'tab:leaf', terminalId: 'term' }))
  try {
    await emit('done', 2)
    await clock.advance(10000)
    assert.equal(host.callsOf('terminal.read').length, 0)
    await emit('working', 3)
    await emit('done', 4)
    await clock.advance(1200)
    assert.ok(JSON.stringify(host.callsOf('statusBar.update')).includes('Suggested: fix parser'))
    assert.ok(!worker.logs.join(' ').includes('fix parser'))
    assert.deepEqual(worker.refusals, [])
    await emit('working', 5)
    await emit('done', 6)
  } finally { await worker.deactivate() }
  await clock.advance(10000)
  assert.equal(host.callsOf('terminal.read').length, 1)
})

test('without CLI no Chat transcript is available and remote terminal output stays unread', async () => {
  const clock = new FakeClock()
  const host = mockHost({ results: {
    'agents.list': { agents: [] }, 'statusBar.update': { ok: true },
    'workspace.list': { workspaces: [{ id: 'folder:test', kind: 'folder', name: 'test', path: '/test',
      branch: null, hostId: 'ssh:development' }], truncated: false },

  } })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => activate(orca, {
    clock, cli: async () => { throw new CliUnavailable() }, fetch: async () => assert.fail()
  }), deactivate }, { host })
  try {
    for (const extra of [{}, { paneKey: 'tab:leaf', terminalId: 'remote-handle' }]) {
      await worker.emit('agent.status.changed', event('working', 1, extra))
      await worker.emit('agent.status.changed', event('done', 2, extra))
      await clock.advance(1200)
    }
    assert.ok(JSON.stringify(host.callsOf('statusBar.update')).includes('Auto-name: CLI unavailable'))
    assert.equal(host.callsOf('terminal.read').length, 0)
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

test('credential RPC works from an empty store and offline/HTTP fallback never includes the credential in the body or CLI argv', async () => {
  const clock = new FakeClock()
  const credential = ['ordinary', 'phrase', '482'].join('-')
  const endpoint = 'https://model.test/v1/chat'
  let topic = 'Repair editor', current = 'before', mode = 'success'
  let completeRequest: ((response: Response) => void) | undefined
  const argv: string[][] = [], bodies: string[] = [], auth: string[] = []
  const cli: Cli = async args => {
    if (args[1] === 'list') return { agents: [{ kind: 'chat', hostId: 'local', orcaSessionId: 'chat1',
      paneKey: event('done', 1).paneKey, title: current }] }
    if (args[1] === 'read') return { orcaSessionId: 'chat1', entries: [
      { kind: 'message', role: 'user', text: topic + ' ' + credential },
      { kind: 'message', role: 'assistant', text: credential + ' in reply' }] }
    argv.push(args)
    current = args.at(-1)!.slice('--name='.length)
    return {}
  }
  const host = mockHost({ settings: { provider: 'openai-compatible', endpoint },
    results: { 'workspace.list': { workspaces: [], truncated: false }, 'statusBar.update': { ok: true },
      'secrets.protection': { status: 'os-keyring' } } })
  let settings!: OrcaWorkerApi['settings']
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => {
    settings = orca.settings
    return activate(orca, { cli, clock,
      fetch: async (_url, init) => {
        auth.push(new Headers(init?.headers).get('authorization') ?? '')
        bodies.push(String(init!.body))
        if (mode === 'pending') return new Promise<Response>(resolve => { completeRequest = resolve })
        if (mode === 'offline') throw Error(credential)
        if (mode === 'http') return new Response(credential, { status: 503 })
        return Response.json({choices: [{message: {content: 'Editor repair'}}]})
      } })
  }, deactivate }, {host})
  try {
    const scope = { provider: 'openai-compatible', endpoint, secretKey: 'apiKey:openai-compatible:https://model.test', protection: 'os-keyring', keyOptional: false, lastOutcome: null }
    assert.deepEqual(await worker.request('secrets.status'), { ...scope, configured: false })
    await assert.rejects(worker.request('secrets.set', {value: '  ', expectedSecretKey: scope.secretKey}))
    await worker.request('secrets.set', {value: credential, expectedSecretKey: scope.secretKey})
    assert.deepEqual(await worker.request('secrets.status'), { ...scope, configured: true })
    let sequence = 1
    for (const scenario of ['success', 'offline', 'http']) {
      mode = scenario
      topic = 'Repair ' + mode
      await worker.emit('agent.status.changed', event('working', sequence++))
      await worker.emit('agent.status.changed', event('done', sequence++))
      await clock.advance(2200)
    }
    assert.deepEqual(auth, Array(3).fill('Bearer ' + credential))
    assert.equal(bodies.length, 3)
    assert.ok(bodies.every(body => !body.includes(credential) && body.includes('[redacted]')))
    assert.deepEqual(argv.map(args => args.at(-1)), ['--name=Editor repair', '--name=Repair offline', '--name=Repair http'])
    assert.ok(!JSON.stringify(argv).includes(credential))
    assert.ok(!worker.logs.join(' ').includes(credential))
    const afterHttp = await worker.request('secrets.status') as { lastOutcome?: { ok: boolean; reason?: string; status?: number } }
    assert.equal(afterHttp.lastOutcome?.ok, false)
    assert.equal(afterHttp.lastOutcome?.reason, 'http_503')
    assert.equal(afterHttp.lastOutcome?.status, 503)
    mode = 'pending'
    topic = 'Repair delayed response'
    await worker.emit('agent.status.changed', event('working', sequence++))
    await worker.emit('agent.status.changed', event('done', sequence++))
    await clock.advance(2200)
    assert.ok(completeRequest)
    await settings.set('model', 'other-model')
    await drain()
    const afterModelChange = await worker.request('secrets.status') as { lastOutcome?: unknown }
    assert.equal(afterModelChange.lastOutcome, null)
    completeRequest(Response.json({ choices: [{ message: { content: 'Delayed repair' } }] }))
    await drain()
    assert.equal(current, 'Delayed repair')
    assert.equal((await worker.request('secrets.status') as { lastOutcome: unknown }).lastOutcome, null)
    await worker.request('secrets.delete', {expectedSecretKey: scope.secretKey})
    assert.deepEqual(await worker.request('secrets.status'), { ...scope, configured: false })
    assert.deepEqual(host.data().secrets, {})
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

test('multiple paused tabs need an explicit selection; target RPC resumes only the selected tab', async () => {
  const records = { 'chat:A': { lastAppliedTitle: 'private subject A', pausedByManualEdit: true },
    'chat:B': { lastAppliedTitle: 'private subject B', pausedByManualEdit: true } }
  const host = mockHost({ storage: { titles: records }, results: {
    'workspace.list': { workspaces: [], truncated: false }, 'statusBar.update': { ok: true } } })
  const worker = await mountWorker({default: (orca: OrcaWorkerApi) => activate(orca, {
    cli: async args => {
      assert.deepEqual(args, ['agent', 'list'])
      return { agents: [
        { kind: 'chat', hostId: 'local', orcaSessionId: 'A', paneKey: 'structured-agent-session-a:leaf', title: 'Private A' },
        { kind: 'chat', hostId: 'local', orcaSessionId: 'B', paneKey: 'structured-agent-session-b:leaf', title: 'Private B' }] }
    }, fetch: async () => assert.fail(), clock: new FakeClock() }), deactivate}, {host})
  try {
    await worker.command('resume')
    const choices = ['A', 'B'].map(id => ({key: 'chat:' + id, kind: 'chat', label: 'Private ' + id}))
    assert.deepEqual(await worker.request('targets.listPaused'), choices)
    assert.deepEqual(await worker.request('targets.resume', {key: 'chat:A'}), {resumed: true})
    assert.deepEqual(await worker.request('targets.listPaused'), choices.slice(1))
    assert.deepEqual(host.data().storage.titles, { 'chat:B': records['chat:B'] })
  } finally { await worker.deactivate() }
})

test('paused list falls back to the saved title when the CLI cannot report current names', async () => {
  const records = { 'chat:A': { lastAppliedTitle: 'Private subject A', pausedByManualEdit: true } }
  const host = mockHost({ storage: { titles: records }, results: {
    'workspace.list': { workspaces: [], truncated: false }, 'statusBar.update': { ok: true } } })
  const worker = await mountWorker({default: (orca: OrcaWorkerApi) => activate(orca, {
    cli: async () => { throw new CliUnavailable() }, fetch: async () => assert.fail(), clock: new FakeClock() }), deactivate}, {host})
  try {
    assert.deepEqual(await worker.request('targets.listPaused'),
      [{ key: 'chat:A', kind: 'chat', label: 'Private subject A' }])
    assert.ok(worker.logs.join(' ').includes('target_unavailable'))
  } finally { await worker.deactivate() }
})

test('failed storage write retains ownership, retries, and detects the next manual edit before reading', async () => {
  const clock = new FakeClock()
  let current = 'before', reads = 0, attempts = 0, persisted: unknown
  const cli: Cli = async args => {
    if (args[1] === 'list') return { agents: [{ kind: 'chat', hostId: 'local', orcaSessionId: 'chat1',
      paneKey: event('done', 1).paneKey, title: current }] }
    if (args[1] === 'read') { reads++; return {orcaSessionId: 'chat1', entries: [{kind:'message',role:'user',text:'First topic'}]} }
    current = args.at(-1)!.slice('--name='.length)
    return {}
  }
  const host = mockHost({results: { 'workspace.list': {workspaces: [], truncated:false}, 'statusBar.update': {ok:true},
    'storage.set': ({value}: {value: unknown}) => {
      if (++attempts === 1) throw Error('storage unavailable')
      persisted = value
      return {ok:true}
    } }})
  const worker = await mountWorker({default: (orca: OrcaWorkerApi) => activate(orca, {clock, cli, fetch: async () => assert.fail()}), deactivate}, {host})
  try {
    for (const n of [1,3]) {
      await worker.emit('agent.status.changed', event('working',n))
      await worker.emit('agent.status.changed', event('done',n+1))
      await clock.advance(2200)
      if (n === 1) { assert.equal(current, 'First topic'); current = 'Manual' }
    }
    assert.equal(reads, 1)
    assert.equal(current, 'Manual')
    assert.ok(JSON.stringify(persisted).includes('"pausedByManualEdit":true'))
    assert.ok(attempts >= 3)
  } finally { await worker.deactivate() }
})

test('workspace.changed reclaims vanished Chat and preserves a live Chat; workspace.removed cancels the whole workspace', async () => {
  const clock = new FakeClock()
  const rows = ['live','gone'].map(id => ({ kind: 'chat', hostId: 'local', orcaSessionId: id, title: 'initial',
    paneKey: 'structured-agent-session-' + id + ':leaf' }))
  const reads: string[] = []
  const cli: Cli = async args => {
    if (args[1] === 'list') return {agents: rows}
    if (args[1] === 'read') {
      const id = args[2].split(':')[1]; reads.push(id)
      return {orcaSessionId:id, entries:[{kind:'message',role:'user',text:'Review ' + id}]}
    }
    return {}
  }
  const host = mockHost({results: {'workspace.list': {workspaces:[],truncated:false},'statusBar.update':{ok:true}}})
  const worker = await mountWorker({default:(orca: OrcaWorkerApi) => activate(orca, {clock,cli,fetch:async()=>assert.fail()}),deactivate},{host})
  try {
    for (const row of rows) await worker.emit('agent.status.changed', event('working',1,{paneKey:row.paneKey}))
    const gone = rows.pop()!
    await worker.emit('workspace.changed', {context:{workspaceId:'folder:test',branch:'main',displayName:'Test',terminals:[]}})
    // Reopening the Chat must not inherit its closed incarnation's working state.
    rows.push(gone)
    for (const row of rows) await worker.emit('agent.status.changed', event('done',2,{paneKey:row.paneKey}))
    await clock.advance(2200)
    assert.deepEqual(reads,['live'])
    await worker.emit('agent.status.changed', event('working',3,{paneKey:gone.paneKey}))
    await worker.emit('agent.status.changed', event('done',4,{paneKey:gone.paneKey}))
    await worker.emit('workspace.removed',{workspaceId:'folder:test',kind:'folder',path:'/test'})
    await clock.advance(2200)
    assert.deepEqual(reads,['live'])
    assert.deepEqual(worker.refusals,[])
  } finally { await worker.deactivate() }
})

test('terminal.read fallback only uses the detected prompt locally with a configured model', async () => {
  const clock = new FakeClock()
  let fetches = 0
  const writes: string[][] = []
  const change = {terminalId: 'handle', paneKey: 'tab:leaf'}
  const cli: Cli = async args => {
    if (args[0] === 'agent' && args[1] === 'list') return {agents: [{
      hostId: 'local', kind: 'terminal', paneKey: change.paneKey, worktreeId: 'folder:test', orcaSessionId: 's'
    }]}
    if (args[1] === 'read') throw Error('transcript unavailable')
    if (args[1] === 'list') {
      // Only the directed worktree fits in a complete topology response.
      if (!args.includes('--worktree') || !args.includes('folder:test')) return {truncated: true}
      return {visualLayouts: [{worktreeId: 'folder:test', root: {type: 'group', tabs: [
        {tabId: 'tab', title: 'initial', panes: {type: 'terminal', leafId: 'leaf', handle: 'handle'}}
      ]}}]}
    }
    writes.push(args)
    return {}
  }
  const host = mockHost({settings: {provider: 'openai-compatible', endpoint: 'https://mock.test/v1/chat'},
    secrets: {'apiKey:openai-compatible:https://mock.test': 'ordinary-passphrase'},
    results: {'workspace.list': {workspaces: [], truncated: false}, 'statusBar.update': {ok: true},
      'secrets.protection': {status: 'os-keyring'},
      'terminal.read': {lines: ['› Please fix parser ordinary-passphrase', 'tool: private output', 'thinking: internal notes'], truncated: false}}})
  const worker = await mountWorker({default: (orca: OrcaWorkerApi) => activate(orca, {clock, cli,
    fetch: async () => { fetches++; throw Error('unexpected') }}), deactivate}, {host})
  try {
    await worker.emit('agent.status.changed', event('working', 1, change))
    await worker.emit('agent.status.changed', event('done', 2, change))
    await clock.advance(1200)
    assert.equal(fetches, 0)
    assert.deepEqual(writes, [['terminal','rename','--terminal','handle','--title=fix parser']])
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

test('tool-only turns skip old visible text both before and after a digest baseline exists', async () => {
  const clock = new FakeClock()
  let current = 'initial', reads = 0, fetches = 0, writes = 0
  const entries = [{kind: 'message', role: 'user', text: 'Fix parser'}, {kind: 'message', role: 'assistant', text: 'Done'}]
  const cli: Cli = async args => {
    if (args[1] === 'list') return {agents: [{kind:'chat', hostId:'local', orcaSessionId:'chat1',
      paneKey:event('done',1).paneKey, title:current}]}
    if (args[1] === 'read') { reads++; return {orcaSessionId:'chat1',entries} }
    writes++
    current = args.at(-1)!.slice('--name='.length)
    return {}
  }
  const host = mockHost({settings:{provider:'local-http',endpoint:'http://localhost/v1/chat'},
    results:{'workspace.list':{workspaces:[],truncated:false},'statusBar.update':{ok:true},'secrets.protection':{status:'os-keyring'}}})
  const worker = await mountWorker({default:(orca: OrcaWorkerApi) => activate(orca,{clock,cli,fetch:async () =>
    Response.json({choices:[{message:{content:'Parser ' + ++fetches}}]})}),deactivate},{host})
  try {
    for (const n of [1, 3, 5]) {
      if (n === 3) {
        entries.push({kind: 'message', role: 'user', text: 'Test parser'},
          {kind: 'tool', role: 'tool', text: 'test execution'},
          {kind: 'message', role: 'assistant', text: 'Tests passed'})
      } else {
        entries.push({kind: 'tool', role: 'tool', text: 'build finished'},
          {kind: 'message', role: 'assistant', text: ' '})
      }
      await worker.emit('agent.status.changed', event('working', n))
      await worker.emit('agent.status.changed', event('done', n+1))
      await clock.advance(2200)
      if (n === 1) {
        assert.equal(fetches, 0)
        assert.equal(writes, 0)
      }
    }
    assert.equal(reads, 3)
    assert.equal(fetches,1)
    assert.equal(writes,1)
  } finally { await worker.deactivate() }
})

test('credential mutations reject a stale or missing scope and leave both stores intact', async () => {
  const endpointA = 'https://a.test/v1/chat'
  const endpointB = 'https://b.test/v1/chat'
  const keyA = 'apiKey:openai-compatible:https://a.test'
  const keyB = 'apiKey:openai-compatible:https://b.test'
  const host = mockHost({settings: {provider: 'openai-compatible', endpoint: endpointA}, results: {
    'workspace.list': {workspaces: [], truncated: false}, 'statusBar.update': {ok: true},
    'secrets.protection': {status: 'os-keyring'}
  }})
  let settings!: OrcaWorkerApi['settings']
  const worker = await mountWorker({default: (orca: OrcaWorkerApi) => {
    settings = orca.settings
    return activate(orca, {clock: new FakeClock(), cli: async () => assert.fail(), fetch: async () => assert.fail()})
  }, deactivate}, {host})
  const hasCode = (code: string) => (error: unknown) =>
    !!error && typeof error === 'object' && 'code' in error && error.code === code
  try {
    await worker.request('secrets.set', {expectedSecretKey: keyA, value: 'value A'})
    await settings.set('endpoint', endpointB)
    await assert.rejects(worker.request('secrets.set', {expectedSecretKey: keyA, value: 'stale'}), hasCode('conflict'))
    assert.deepEqual(host.data().secrets, {[keyA]: 'value A'})
    await worker.request('secrets.set', {expectedSecretKey: keyB, value: 'value B'})
    await assert.rejects(worker.request('secrets.delete', {expectedSecretKey: keyA}), hasCode('conflict'))
    for (const expectedSecretKey of [null, '', '   ', 1]) {
      await assert.rejects(worker.request('secrets.delete', {expectedSecretKey}), hasCode('invalid_params'))
    }
    await assert.rejects(worker.request('secrets.set', {value: 'missing scope'}), hasCode('invalid_params'))
    assert.deepEqual(host.data().secrets, {[keyA]: 'value A', [keyB]: 'value B'})
    await worker.request('secrets.delete', {expectedSecretKey: keyB})
    assert.deepEqual(host.data().secrets, {[keyA]: 'value A'})
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})
