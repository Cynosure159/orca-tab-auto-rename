import { test, assert } from 'orca/testing'
import { CliTabRenamer, CliUnavailable, localCli } from '../src/targets.ts'
import { event } from './helpers.ts'

const signal = new AbortController().signal
test('Chat uses active pane destination after clear and stable Orca id for transcripts', async () => {
  const argv: string[][] = []
  const cli = new CliTabRenamer(async args => {
    argv.push(args)
    if (args[1] === 'list') return { agents: [{ kind: 'chat', hostId: 'local', title: 'old',
      orcaSessionId: 'stable', paneKey: event('done', 1).paneKey }] }
    if (args[1] === 'read') return { orcaSessionId: 'stable', limited: false,
      entries: [{ kind: 'message', role: 'user', text: 'task' }] }
    return {}
  }, async () => assert.fail())
  const change = event('done', 1)
  const target = await cli.resolve(change, signal)
  assert.ok(target)
  assert.equal((await cli.read(target, change, signal)).context?.[0].request, 'task')
  await cli.rename(target, '--flag=x; $HOME', signal)
  assert.deepEqual(argv.slice(1), [
    ['agent', 'read', 'orca_session_id:stable', '--limit', '100'],
    ['chat', 'rename', '--session', 'chat1', '--name=--flag=x; $HOME']])
})

test('Terminal uses layout tab title, only resolves a complete single pane, and falls back to visible prompts', async () => {
  let split = false, truncated = false, hostId = 'local'
  const writes: string[][] = []
  const cli = new CliTabRenamer(async args => {
    if (args[0] === 'agent' && args[1] === 'list') return { agents: [
      { kind: 'terminal', hostId, paneKey: 'tab:leaf', worktreeId: 'wt', orcaSessionId: 's' }] }
    if (args[1] === 'read') throw Error('unavailable')
    if (args[1] === 'rename') { writes.push(args); return {} }
    assert.deepEqual(args, ['terminal','list','--worktree','id:wt','--include-visual-layouts'])
    const tab = { tabId: 'tab', title: 'actual', panes: split ? { type: 'pane-split' } :
      { type: 'terminal', leafId: 'leaf', handle: 'handle' } }
    return { truncated, visualLayouts: [{ worktreeId: 'wt', root: { type: 'split',
      first: { type: 'group', tabs: [] }, second: { type: 'group', tabs: [tab] } } }] }
  }, async () => ['› earlier', 'done', '› repair database', 'fixed'])
  const change = event('done', 1, { paneKey: 'tab:leaf', terminalId: 'handle' })
  const target = await cli.resolve(change, signal)
  assert.ok(target)
  assert.equal(target.title, 'actual')
  assert.deepEqual((await cli.read(target, change, signal)).context, [{ request: 'earlier', reply: '' }, { request: 'repair database', reply: '' }])
  await cli.rename(target, '--trace', signal)
  assert.deepEqual(writes, [['terminal','rename','--terminal','handle','--title=--trace']])
  split = true
  assert.equal(await cli.resolve(change, signal), undefined)
  split = false
  truncated = true
  assert.equal(await cli.resolve(change, signal), undefined)
  truncated = false
  hostId = 'remote'
  assert.equal(await cli.resolve(change, signal), undefined)
})

test('titles resolve paused Chat and Terminal keys to their current names', async () => {
  const cli = new CliTabRenamer(async () => ({ agents: [
    { kind: 'chat', hostId: 'local', orcaSessionId: 'chat1', paneKey: 'structured-agent-session-chat1:leaf', title: 'Chat topic' },
    { kind: 'terminal', hostId: 'local', worktreeId: 'folder:test', paneKey: 'tab:leaf', title: 'Terminal topic' },
    { kind: 'chat', hostId: 'remote', orcaSessionId: 'remote', paneKey: 'p', title: 'Remote' },
    { kind: 'chat', hostId: 'local', orcaSessionId: 'blank', paneKey: 'p', title: null }] }),
  async () => assert.fail())
  assert.deepEqual([...(await cli.titles(signal))], [
    ['chat:chat1', 'Chat topic'],
    [JSON.stringify(['local', 'folder:test', 'tab']), 'Terminal topic']])
})

test('unusable explicit CLI yields the degradation signal', async () => {
  await assert.rejects(localCli(() => 'relative')([], signal), err => err instanceof CliUnavailable)
})

test('local execution passes one literal argv value per argument and bounds process output and time', async () => {
  let called = false
  const cli = localCli(() => process.execPath, async (file, args, options) => {
    called = true
    assert.equal(file, process.execPath)
    assert.deepEqual(args, ['chat','rename','--session','s','--name','literal; $(example)','--environment','local','--json'])
    assert.equal(options.signal, signal)
    assert.ok(options.timeout > 0 && options.maxBuffer > 0)
    return { stdout: JSON.stringify({ ok: true, result: { applied: true } }) }
  })
  await cli(['chat','rename','--session','s','--name','literal; $(example)'], signal)
  assert.ok(called)
})
