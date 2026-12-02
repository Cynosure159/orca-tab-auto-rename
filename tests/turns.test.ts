import { assert, test } from 'orca/testing'
import { Turns } from '../src/turns.ts'
import { defaults, type Target, type TitleRecord, type Transcript, type TabRenamer } from '../src/types.ts'
import { event, FakeClock } from './helpers.ts'

function setup() {
  const clock = new FakeClock()
  const target: Target = { kind: 'chat', key: 'stable', session: 's', destination: 'tab', title: 'manual before installation' }
  const writes: string[] = []
  const records = new Map<string, TitleRecord>()
  const page = { context: [{ request: 'topic', reply: '' }] }
  const targets: TabRenamer = {
    resolve: async () => ({ ...target }),
    read: async () => page,
    rename: async (_t, text) => { writes.push(text); target.title = text }
  }
  const services = { targets, config: () => defaults, clock, log: () => {}, suggest: async () => {},
    summary: async (input: { request: string }[], _signal: AbortSignal): Promise<string | undefined> => input[0].request,
    record: async (k: string) => records.get(k), save: async (k: string, r: TitleRecord) => { records.set(k, r) } }
  return { clock, target, writes, records, page, targets, services, turns: new Turns(services) }
}
test('long working turn survives blocked/waiting, stale status and duplicate notifications', async () => {
  const { turns, clock, writes } = setup()
  turns.observe(event('done', 1))
  turns.observe(event('working', 2))
  turns.observe(event('blocked', 3))
  turns.observe(event('waiting', 4))
  turns.observe(event('working', 5))
  await clock.advance(3_600_000)
  turns.observe(event('done', 3))
  await clock.advance(5000)
  assert.deepEqual(writes, [])
  turns.observe(event('working', 6, { mainAgent: { state: 'done', stateStartedAt: 6, outcome: 'success' } }))
  turns.observe(event('done', 7))
  await clock.advance(1199)
  assert.deepEqual(writes, [])
  await clock.advance(1)
  assert.deepEqual(writes, ['topic'])
})
test('failed, cancelled, interrupted, superseded and unconfirmed turns do not write', async () => {
  for (const outcome of ['failure', 'cancellation', 'superseded', 'interruption', 'unconfirmed'] as const) {
    const { turns, clock, writes } = setup()
    turns.observe(event('working', 1))
    turns.observe(event('done', 2, { mainAgent: { state: 'done', stateStartedAt: 2, outcome } }))
    turns.observe(event('done', 3))
    await clock.advance(10000)
    assert.deepEqual(writes, [])
  }
})
test('tool activity following a failed request keeps the previous title until a new exchange', async () => {
  for (const outcome of ['failure', 'cancellation', 'superseded', 'interruption', 'unconfirmed'] as const) {
    const { turns, clock, writes, targets, records } = setup()
    let page: Transcript = {context: [{request: 'First topic', reply: 'Done'}], visibleDigest: 'A'}
    targets.read = async () => page
    const complete = async (n: number) => {
      turns.observe(event('working', n))
      turns.observe(event('done', n + 1))
      await clock.advance(2200)
    }
    await complete(1)
    assert.equal(records.get('stable')?.visibleDigest, 'A')
    page = {context: [{request: 'Failed request', reply: ''}], visibleDigest: 'B'}
    turns.observe(event('working', 3))
    turns.observe(event('done', 4, {mainAgent: {state: 'done', stateStartedAt: 4, outcome}}))
    await turns.reconcileChats('folder:test', async () => new Set([event('done', 4).paneKey]))
    page.trailingTools = true
    await complete(5)
    assert.deepEqual(writes, ['First topic'])
    page = {context: [{request: 'New topic', reply: 'Done'}], visibleDigest: 'D'}
    await complete(7)
    assert.deepEqual(writes, ['First topic', 'New topic'])
  }
})

test('failed turn invalidates the persisted baseline across reload and retains manual protection', async () => {
  for (const pausedByManualEdit of [false, true]) {
    const { turns, services, clock, writes, records, targets, target } = setup()
    let page: Transcript = {context: [{request: 'A', reply: 'Done'}], visibleDigest: 'A'}
    targets.read = async () => page
    turns.observe(event('working', 1))
    turns.observe(event('done', 2))
    await clock.advance(2200)
    if (pausedByManualEdit) {
      target.title = 'Personal'
      records.set('stable', {...records.get('stable')!, pausedByManualEdit})
    }
    page = {context: [{request: 'B', reply: ''}], visibleDigest: 'B'}
    turns.observe(event('working', 3))
    turns.observe(event('done', 4, {mainAgent: {state: 'done', stateStartedAt: 4, outcome: 'failure'}}))
    turns.reset()
    await turns.settled()
    assert.deepEqual(records.get('stable'), {lastAppliedTitle: 'A', pausedByManualEdit})
    const reloaded = new Turns(services)
    page.trailingTools = true
    reloaded.observe(event('working', 5))
    reloaded.observe(event('done', 6))
    await clock.advance(2200)
    assert.deepEqual(writes, ['A'])
    assert.equal(target.title, pausedByManualEdit ? 'Personal' : 'A')
  }
})

test('first completion overwrites, later manual edit pauses and paused records survive another turn', async () => {
  const { turns, clock, writes, target, records, page } = setup()
  const run = async (n: number) => {
    turns.observe(event('working', n))
    turns.observe(event('done', n+1))
    await clock.advance(2200)
  }
  await run(1)
  assert.deepEqual(writes, ['topic'])
  target.title = 'personal'
  page.context[0].request = 'second'
  await run(3)
  assert.deepEqual(records.get('stable'), { lastAppliedTitle: 'topic', pausedByManualEdit: true })
  await run(5)
  assert.deepEqual(writes, ['topic'])
})
test('new work cancels a running summary and the latest turn wins during cooldown', async () => {
  const { turns, clock, writes, services, page } = setup()
  let release!: (title: string) => void
  let pendingSignal!: AbortSignal
  services.summary = async (_input, signal) => {
    pendingSignal = signal
    return new Promise(resolve => { release = resolve })
  }
  turns.observe(event('working', 1))
  turns.observe(event('done', 2))
  await clock.advance(1200)
  turns.observe(event('working', 3))
  assert.ok(pendingSignal.aborted)
  release('stale')
  services.summary = async input => input[0].request
  turns.observe(event('done', 4))
  await clock.advance(1200)
  turns.observe(event('working', 5))
  turns.observe(event('done', 6))
  page.context[0].request = 'superseded'
  await clock.advance(1200)
  assert.deepEqual(writes, ['topic'])
  turns.observe(event('working', 7))
  turns.observe(event('done', 8))
  page.context[0].request = 'latest'
  await clock.advance(2000)
  assert.deepEqual(writes, ['topic', 'latest'])
})
test('one transcript retry; closure, reset, identity change and clear cancel pending writes', async () => {
  for (const mode of ['retry', 'still working', 'closed', 'disabled', 'replaced', 'clear']) {
    const { turns, targets, target, page, writes, clock } = setup()
    let reads = 0
    targets.read = async (): Promise<Transcript> => {
      reads++
      if (reads === 1) return { working: true }
      if (mode === 'replaced') target.session = 'replacement'
      return mode === 'still working' ? { working: true } : page
    }
    turns.observe(event('working', 1))
    turns.observe(event('done', 2))
    await clock.advance(1200)
    if (mode === 'closed') turns.close('folder:test')
    if (mode === 'disabled') turns.reset()
    if (mode === 'clear') turns.observe(event('done', 3, { sessionId: 'new-provider' }))
    await clock.advance(10000)
    assert.deepEqual(writes, mode === 'retry' ? ['topic'] : [])
    assert.equal(reads, ['closed', 'disabled', 'clear'].includes(mode) ? 1 : 2)
  }
})

test('two pane identities resolving to one tab only write the latest candidate', async () => {
  const { turns, clock, writes, services, page } = setup()
  let release!: (title: string) => void
  let oldSignal!: AbortSignal
  services.summary = async (input, signal) => {
    if (input[0].request === 'latest') return 'latest'
    oldSignal = signal
    return new Promise(resolve => { release = resolve })
  }
  turns.observe(event('working', 1))
  turns.observe(event('done', 2))
  await clock.advance(1200)
  page.context[0].request = 'latest'
  turns.observe(event('working', 3, { paneKey: 'replacement' }))
  turns.observe(event('done', 4, { paneKey: 'replacement' }))
  await clock.advance(1200)
  assert.ok(oldSignal.aborted)
  release('obsolete')
  await turns.settled()
  assert.deepEqual(writes, ['latest'])
})
