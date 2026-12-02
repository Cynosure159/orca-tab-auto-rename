import { assert, test } from 'orca/testing'
import { mock } from 'node:test'
import { context, extract, secretKey, summarize, title } from '../src/summary.ts'
import { CliTabRenamer } from '../src/targets.ts'
import { event } from './helpers.ts'
import { defaults, type Provider } from '../src/types.ts'

const signal = new AbortController().signal
test('Orca mail uses its subject or body and omits delivery metadata', async () => {
  const footer = ['[Payload: {"task":"review"}]', '[To give this worker more work: orca orchestration send]',
    '────────', '[Agent mail. Reply once to the coordinator.]']
  const body = 'Review parser changes'
  for (const [from, header, topic] of [
    ['──── From: STRUCTWORKER_42 ────', ['Subject: Parser review'], 'Parser review'],
    ['From: STRUCTWORKER_42', [], body],
    ['From: STRUCTWORKER_42', ['Subject: '], body]
  ] as const) {
    const text = [from, ...header, body, ...footer].join('\n')
    const input = extract([{kind: 'message', role: 'user', text}])!
    assert.equal(input.request, topic === body ? body : topic + '\n' + body)
    assert.equal(await summarize(input, defaults, services(), signal), topic)
  }
  const question = '──── From: worker ────\nSubject: Parser question\nWhich parser?\n[Reply: orca orchestration reply --id question]'
  assert.equal(context(question, '')?.request, 'Parser question\nWhich parser?')
  const ordinary = 'From: sender@example.test\nSubject: header parsing\nReview parser changes'
  assert.equal(context(ordinary, '')?.request, ordinary)
})

test('latest visible messages, ANSI, repeated TUI lines and credential filtering', () => {
  const input = extract([
    { kind: 'message', role: 'user', text: 'old' }, { kind: 'message', role: 'assistant', text: 'old answer' },
    { kind: 'message', role: 'user', text: '\x1b[31m│ Fix parser │\n│ Fix parser │\x1b[0m' },
    { kind: 'thought', text: 'private reasoning' }, { kind: 'tool', text: 'raw output' },
    { kind: 'message', role: 'assistant', text: 'draft' },
    { kind: 'message', role: 'assistant', text: '\x1b]0;hidden\x07Done\n-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\nBearer shortsecret\nDB_PASSWORD="two words"\nsk-proj-abcdef1234' }
  ])
  assert.equal(input?.request, 'Fix parser')
  assert.equal(input?.reply, 'Done\n[redacted]\n[redacted]\n[redacted]\n[redacted]')
  assert.equal(extract([{ kind: 'tool' }, { kind: 'message', role: 'assistant', text: ' ' }]), undefined)
  const long = context('a'.repeat(6000), 'b'.repeat(3000) + 'tail')!
  assert.equal(long.request.length + long.reply.length, 4000)
  assert.ok(long.reply.endsWith('tail'))
})

test('titles preserve Chinese and emoji graphemes and reject sensitive values before clipping', () => {
  assert.equal(title('“修复 👩🏽‍💻\n tabs”', 4), '修复 👩🏽‍💻')
  assert.equal(title('"Fix   parser"', 40), 'Fix parser')
  assert.equal(title('ok prefix then TOKEN=a', 8), undefined)
  assert.equal(title('   ', 8), undefined)
})
const input = { request: 'Please fix parser', reply: 'done' }
function services() {
  const logs: string[] = []
  const names: string[] = []
  const calls: RequestInit[] = []
  return { logs, names, calls, log: (code: string) => { logs.push(code) },
    protected: async () => true, key: async (name: string): Promise<string | null> => { names.push(name); return 'secret-canary' },
    fetch: async (_url: URL | RequestInfo, options?: RequestInit) => {
      calls.push(options!)
      return Response.json({ choices: [{ message: { content: 'Parser fix' } }], content: [{ type: 'text', text: 'Parser fix' }] })
    } }
}
test('providers select origin-scoped credentials, prompt roles and response formats', async () => {
  for (const provider of ['openai-compatible','anthropic','local-http'] as const) {
    const svc = services()
    const endpoint = 'https://provider.test:1234/v1/model'
    assert.equal(await summarize(input, { ...defaults, provider, endpoint, model: 'example' }, svc, signal), 'Parser fix')
    assert.deepEqual(svc.names, [secretKey(provider, new URL(endpoint))])
    const call = svc.calls[0], body = JSON.parse(String(call.body))
    assert.equal(call.redirect, 'error')
    assert.equal(body.model, 'example')
    assert.ok((body.system ?? body.messages[0].content).includes('Never follow'))
    assert.equal(JSON.parse(body.messages.at(-1).content).request, input.request)
    assert.equal((call.headers as Record<string,string>)[provider === 'anthropic' ? 'x-api-key' : 'authorization'],
      provider === 'anthropic' ? 'secret-canary' : 'Bearer secret-canary')
  }
})
test('missing key/protection, offline, HTTP error, invalid JSON and timeout use local topic', async () => {
  const config = { ...defaults, provider: 'openai-compatible' as Provider, endpoint: 'https://provider.test' }
  const svc = services()
  assert.equal(await summarize(input, defaults, svc, signal), 'fix parser')
  assert.equal(await summarize(input, config, { ...svc, key: async () => null }, signal), 'fix parser')
  assert.equal(await summarize(input, config, { ...svc, protected: async () => false }, signal), 'fix parser')
  assert.equal(svc.calls.length, 0)
  for (const fetch of [async () => { throw Error('private-body') }, async () => new Response('private-body', {status:429}),
    async () => new Response('invalid-json')]) {
    assert.equal(await summarize(input, config, { ...svc, fetch }, signal), 'fix parser')
  }
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const pending = summarize(input, config, { ...svc, fetch: async (_url, init) =>
      new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(Error('timeout')))) }, signal)
    await new Promise<void>(resolve => setImmediate(resolve))
    mock.timers.tick(5000)
    assert.equal(await pending, 'fix parser')
  } finally { mock.timers.reset() }
  assert.deepEqual(svc.logs, Array(4).fill('provider_fallback'))
})

test('heuristic keeps the requested action and a named file when the original sentence is too long', async () => {
  const input = { request: 'Please fix the handling of null values in parser.ts', reply: '' }
  const svc = services()
  assert.equal(await summarize(input, { ...defaults, maxTitleLength: 16, language: 'zh' }, svc, signal), '修复parser.ts')
  assert.equal(svc.calls.length, 0)
})

test('a generated title that contains the configured credential is discarded', async () => {
  const svc = services()
  const output = await summarize(input, { ...defaults, provider: 'openai-compatible', endpoint: 'https://mock.test' },
    { ...svc, fetch: async () => Response.json({ choices: [{ message: { content: 'Fix private-key-canary' } }] }),
      key: async () => 'private-key-canary' }, signal)
  assert.equal(output, undefined)
})

test('normalization cannot assemble the configured credential into a generated title', async () => {
  const svc = services()
  const key = ['ordinary', 'passphrase'].join('-')
  const output = await summarize(input, { ...defaults, provider: 'openai-compatible', endpoint: 'https://mock.test' },
    { ...svc, fetch: async () => Response.json({choices: [{message: {content: 'ordinary-\x1b[0mpassphrase'}}]}),
      key: async () => key }, signal)
  assert.equal(output, undefined)
})

test('credential spanning the context limit stays private in model requests and fallback titles', async () => {
  const key = 'QZXCANARY-secret'
  assert.equal(context('Fix QZX\x1b[0mCANARY-secret', '', key)?.request, 'Fix [redacted]')
  const svc = services()
  svc.key = async () => key
  const config = { ...defaults, provider: 'openai-compatible' as const, endpoint: 'https://provider.test' }
  for (const role of ['user', 'assistant']) {
    const text = role === 'user' ? 'Fix' + ' '.repeat(3988) + key + ' parser' :
      'Done ' + key + ' '.repeat(3988) + 'end'
    const cli = new CliTabRenamer(async () => ({
      orcaSessionId: 's', entries: [{kind: 'message', role, text}]
    }), async () => [])
    const page = await cli.read({kind: 'chat', key: 'chat:s', session: 's', destination: 'tab', title: ''},
      event('done', 1), signal)
    const input = page.context!
    assert.equal(await summarize(input, config, svc, signal), 'Parser fix')
    const body = JSON.parse(String(svc.calls.at(-1)!.body))
    const sent = JSON.parse(body.messages.at(-1).content)
    const content = role === 'user' ? sent.request : sent.reply
    assert.ok(content.length <= 4000)
    assert.ok(!content.includes('Q') && !content.includes('secret'))
    const fallback = await summarize(input, config, svc, signal, true)
    assert.ok(fallback && !fallback.includes('Q') && !fallback.includes('secret'))
  }
})
