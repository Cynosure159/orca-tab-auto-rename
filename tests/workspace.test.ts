import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { activate, deactivate } from '../src/main.ts'
import type { Cli } from '../src/targets.ts'

const workspaceId = 'identity:repo-tree'
const agent = { terminalId: null, title: null, agent: 'codex', state: 'working' as const, stateStartedAt: 10, sessionId: 'provider' }
const session = { kind: 'chat', hostId: 'local', updatedAt: 20, orcaSessionId: 'recent' }
const page = { orcaSessionId: 'recent', state: 'working', entries: [
  { kind: 'message', role: 'user', text: 'Old topic' },
  { kind: 'message', role: 'user', text: 'Please fix parser API_KEY=private-value' }
] }

for (const provider of ['heuristic', 'openai-compatible']) {
  test('workspace rename uses the latest scoped conversation with ' + provider, async () => {
    const reads: string[][] = [], writes: unknown[] = [], bodies: string[] = []
    const host = mockHost({ settings: { enabled: false, provider, endpoint: 'https://model.test/v1/chat', model: 'example' },
      secrets: { 'apiKey:openai-compatible:https://model.test': 'stored-key' }, results: {
        'workspace.readContext': { workspaceId, branch: 'main', displayName: 'Original', terminals: [] },
        'agents.list': { agents: [agent] }, 'statusBar.update': { ok: true }, 'secrets.protection': { status: 'os-keyring' },
        'workspace.rename': (input: { name: string }) => { writes.push(input); return { name: input.name } }
      } })
    const cli: Cli = async args => {
      reads.push(args)
      return args[1] === 'list' ? { agents: [
        { ...session, updatedAt: 1, orcaSessionId: 'older' },
        { ...session, updatedAt: 30, hostId: 'ssh:other' }, session
      ] } : page
    }
    const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => activate(orca, { cli, fetch: async (_url, init) => {
      bodies.push(String(init?.body))
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer stored-key')
      return Response.json({ choices: [{ message: { content: 'Parser repair' } }] })
    } }), deactivate }, { host })
    try {
      assert.deepEqual(await worker.request('workspace.status'), { workspaceId, branch: 'main', displayName: 'Original' })
      assert.equal(reads.length, 0)
      const name = provider === 'heuristic' ? 'fix parser' : 'Parser repair'
      assert.deepEqual(await worker.request('workspace.rename'), { renamed: true, name })
      assert.deepEqual(reads, [['agent', 'list', '--worktree', workspaceId], ['agent', 'read', 'orca_session_id:recent', '--limit', '20']])
      assert.deepEqual(writes, [{ workspaceId, name }])
      assert.equal(bodies.length, provider === 'heuristic' ? 0 : 1)
      assert.ok(bodies.every(body => body.includes('[redacted]') && body.includes('example') && !/private-value|Old topic|stored-key/.test(body)))
      assert.ok(!/Original|parser|stored-key|private-value/i.test(worker.logs.join(' ')))
      assert.deepEqual(worker.refusals, [])
    } finally { await worker.deactivate() }
  })
}

test('manual workspace command and RPC share a lock and keep fallback titles local', async () => {
  let focused = true, displayName = 'Original', subject = 'Parser migration', fetches = 0
  let started!: () => void, release!: () => void
  const reading = new Promise<void>(resolve => { started = resolve })
  const resumed = new Promise<void>(resolve => { release = resolve })
  const host = mockHost({ settings: { enabled: false, provider: 'local-http', endpoint: 'http://localhost/chat' }, results: {
    'workspace.readContext': () => focused ? { workspaceId, displayName, branch: 'main',
      terminals: [{ id: '1', title: 'Terminal 1' }, { id: '2', title: subject }, { id: '3', title: 'Codex CLI' }] } : null,
    'agents.list': { agents: [agent] }, 'secrets.protection': { status: 'os-keyring' }, 'statusBar.update': { ok: true },
    'workspace.rename': ({ name }: { name: string }) => { displayName = name; return { name } }
  } })
  const cli: Cli = async args => {
    if (args[1] === 'list') return { agents: [session] }
    started()
    await resumed
    throw Error('transcript unavailable')
  }
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => activate(orca, { cli,
    fetch: async () => { fetches++; throw Error('unexpected') } }), deactivate }, { host })
  try {
    const command = worker.command('renameWorkspace')
    await reading
    assert.deepEqual(await worker.request('workspace.rename'), { renamed: false, reason: 'Workspace rename in progress.' })
    release()
    assert.equal(await command, 'Renamed workspace to Parser migration')
    assert.deepEqual(await worker.request('workspace.rename'), { renamed: false, unchanged: true, name: displayName })
    subject = 'New Chat'
    assert.deepEqual(await worker.request('workspace.rename'), { renamed: false, reason: 'No workspace topic found.' })
    focused = false
    assert.equal(await worker.request('workspace.status'), null)
    assert.equal(await worker.command('renameWorkspace'), 'No focused workspace.')
    assert.equal(fetches, 0)
    assert.equal(host.callsOf('workspace.rename').length, 1)
    assert.deepEqual(worker.refusals, [])
  } finally { release(); await worker.deactivate() }
})
