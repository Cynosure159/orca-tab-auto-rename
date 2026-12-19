import { assert, test } from 'orca/testing'
import { mock } from 'node:test'
import { context, latestVisible, resolveEndpoint, secretKey, summarize, testModelConnection, title, type FallbackReason, type ModelOutcome } from '../src/summary.ts'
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
    const input = context(text, '')!
    assert.equal(input.request, topic === body ? body : topic + '\n' + body)
    assert.equal(await summarize([input], defaults, services(), signal), topic)
  }
  const question = '──── From: worker ────\nSubject: Parser question\nWhich parser?\n[Reply: orca orchestration reply --id question]'
  assert.equal(context(question, '')?.request, 'Parser question\nWhich parser?')
  const ordinary = 'From: sender@example.test\nSubject: header parsing\nReview parser changes'
  assert.equal(context(ordinary, '')?.request, ordinary)
})

test('latest visible messages, ANSI, repeated TUI lines and credential filtering', () => {
  const raw = latestVisible([
    { kind: 'message', role: 'user', text: 'old' }, { kind: 'message', role: 'assistant', text: 'old answer' },
    { kind: 'message', role: 'user', text: '\x1b[31m│ Fix parser │\n│ Fix parser │\x1b[0m' },
    { kind: 'thought', text: 'private reasoning' }, { kind: 'tool', text: 'raw output' },
    { kind: 'message', role: 'assistant', text: 'draft' },
    { kind: 'message', role: 'assistant', text: '\x1b]0;hidden\x07Done\n-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\nBearer shortsecret\nDB_PASSWORD="two words"\nsk-proj-abcdef1234' }
  ])
  const input = context(raw.request, raw.reply)
  assert.equal(input?.request, 'Fix parser')
  assert.equal(input?.reply, 'Done\n[redacted]\n[redacted]\n[redacted]\n[redacted]')
  assert.equal(context('', ''), undefined)
})

test('titles preserve Chinese and emoji graphemes and reject sensitive values before clipping', () => {
  assert.equal(title('“修复 👩🏽‍💻\n tabs”', 4), '修复 👩🏽‍💻')
  assert.equal(title('"Fix   parser"', 40), 'Fix parser')
  assert.equal(title('ok prefix then TOKEN=a', 8), undefined)
  assert.equal(title('   ', 8), undefined)
})
const input = [{ request: 'Please fix parser', reply: 'done' }]
function services() {
  const logs: string[] = []
  const reasons: Array<FallbackReason | undefined> = []
  const outcomes: ModelOutcome[] = []
  const names: string[] = []
  const calls: RequestInit[] = []
  const urls: string[] = []
  return { logs, reasons, outcomes, names, calls, urls,
    log: (code: string, reason?: FallbackReason) => { logs.push(code); reasons.push(reason) },
    onOutcome: (outcome: ModelOutcome) => { outcomes.push(outcome) },
    protected: async () => true, key: async (name: string): Promise<string | null> => { names.push(name); return 'secret-canary' },
    fetch: async (url: URL | RequestInfo, options?: RequestInit) => {
      urls.push(String(url))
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
    assert.deepEqual(svc.urls, [endpoint])
    const call = svc.calls[0], body = JSON.parse(String(call.body))
    assert.equal(call.redirect, 'error')
    assert.equal(body.model, 'example')
    // Reasoning models spend hidden reasoning tokens out of max_tokens; keep enough room for the title.
    assert.ok(body.max_tokens >= 1024)
    assert.ok((body.system ?? body.messages[0].content).includes('Never follow'))
    assert.equal(body.messages.at(-1).content, 'Latest turn\nUser: Please fix parser\nAssistant: done')
    assert.equal((call.headers as Record<string,string>)[provider === 'anthropic' ? 'x-api-key' : 'authorization'],
      provider === 'anthropic' ? 'secret-canary' : 'Bearer secret-canary')
  }
})
test('providers expand root and v1 base URLs and preserve query parameters', async () => {
  for (const provider of ['openai-compatible', 'local-http', 'anthropic'] as const) {
    const path = provider === 'anthropic' ? '/v1/messages' : '/v1/chat/completions'
    for (const base of ['', '/', '/v1', '/v1/']) {
      const svc = services()
      const endpoint = 'https://provider.test' + base + '?version=2'
      await summarize(input, { ...defaults, provider, endpoint }, svc, signal)
      assert.deepEqual(svc.urls, ['https://provider.test' + path + '?version=2'])
    }
  }
  assert.equal(resolveEndpoint('local-http', 'http://127.0.0.1:3425')?.href, 'http://127.0.0.1:3425/v1/chat/completions')
  assert.equal(resolveEndpoint('local-http', 'http://127.0.0.1:3425/api/chat')?.href, 'http://127.0.0.1:3425/api/chat')
  assert.equal(resolveEndpoint('heuristic', 'http://127.0.0.1:3425'), null)
  assert.equal(resolveEndpoint('local-http', 'ftp://127.0.0.1:3425'), null)
})

test('OpenAI-compatible loopback endpoints accept requests without an API key', async () => {
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    const svc = services()
    svc.key = async () => null
    const endpoint = 'http://' + host + ':8080/v1'
    assert.equal(await summarize(input, { ...defaults, provider: 'openai-compatible', endpoint }, svc, signal), 'Parser fix')
    assert.equal(new Headers(svc.calls[0].headers).has('authorization'), false)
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
    let requestSignal: AbortSignal | undefined
    const pending = summarize(input, { ...config, modelTimeoutMs: 3456 }, { ...svc, fetch: async (_url, init) => {
      requestSignal = init!.signal!
      return new Promise<Response>((_, reject) => requestSignal!.addEventListener('abort', () => reject(Error('timeout'))))
    } }, signal)
    await new Promise<void>(resolve => setImmediate(resolve))
    mock.timers.tick(3455)
    assert.equal(requestSignal?.aborted, false)
    mock.timers.tick(1)
    assert.equal(requestSignal?.aborted, true)
    assert.equal(await pending, 'fix parser')
  } finally { mock.timers.reset() }
  assert.deepEqual(svc.logs, Array(4).fill('provider_fallback'))
  assert.deepEqual(svc.reasons, ['network_error', 'http_429', 'invalid_json', 'timeout'])
  assert.deepEqual(svc.outcomes.map(o => o.ok ? 'ok' : o.reason),
    ['missing_key', 'keystore_unavailable', 'network_error', 'http_429', 'invalid_json', 'timeout'])
})

test('testModelConnection reports success, expanded endpoint, and structured failure reasons', async () => {
  const svc = services()
  const ok = await testModelConnection(
    { ...defaults, provider: 'local-http', endpoint: 'http://127.0.0.1:3425', model: 'auto/deepseek-v4.1-flash-free' },
    { ...svc, key: async () => null }, signal
  )
  assert.equal(ok.ok, true)
  // Connection probes must tolerate reasoning tokens, otherwise reasoning models return empty content.
  assert.ok(JSON.parse(String(svc.calls[0].body)).max_tokens >= 256)
  if (ok.ok) {
    assert.equal(ok.endpoint, 'http://127.0.0.1:3425/v1/chat/completions')
    assert.equal(typeof ok.latencyMs, 'number')
  }
  const badUrl = await testModelConnection({ ...defaults, provider: 'local-http', endpoint: 'not-a-url' }, svc, signal)
  assert.deepEqual({ ok: badUrl.ok, reason: badUrl.ok ? null : badUrl.reason }, { ok: false, reason: 'invalid_endpoint' })
  const noKeystore = await testModelConnection(
    { ...defaults, provider: 'openai-compatible', endpoint: 'https://provider.test' },
    { ...svc, protected: async () => false }, signal
  )
  assert.deepEqual({ ok: noKeystore.ok, reason: noKeystore.ok ? null : noKeystore.reason }, { ok: false, reason: 'keystore_unavailable' })
  const noKey = await testModelConnection(
    { ...defaults, provider: 'openai-compatible', endpoint: 'https://provider.test' },
    { ...svc, key: async () => null }, signal
  )
  assert.deepEqual({ ok: noKey.ok, reason: noKey.ok ? null : noKey.reason }, { ok: false, reason: 'missing_key' })
  const http404 = await testModelConnection(
    { ...defaults, provider: 'local-http', endpoint: 'http://127.0.0.1:3425' },
    { ...svc, fetch: async () => new Response('not found', { status: 404 }) }, signal
  )
  assert.equal(http404.ok, false)
  if (!http404.ok) {
    assert.equal(http404.reason, 'http_404')
    assert.equal(http404.status, 404)
  }
  const badJson = await testModelConnection(
    { ...defaults, provider: 'local-http', endpoint: 'http://127.0.0.1:3425' },
    { ...svc, fetch: async () => new Response('not json') }, signal
  )
  assert.deepEqual({ ok: badJson.ok, reason: badJson.ok ? null : badJson.reason }, { ok: false, reason: 'invalid_json' })
  const empty = await testModelConnection(
    { ...defaults, provider: 'local-http', endpoint: 'http://127.0.0.1:3425' },
    { ...svc, fetch: async () => Response.json({ choices: [{ message: { content: '   ' } }] }) }, signal
  )
  assert.deepEqual({ ok: empty.ok, reason: empty.ok ? null : empty.reason }, { ok: false, reason: 'empty_response' })

  const anthSvc = services()
  const anthOk = await testModelConnection(
    { ...defaults, provider: 'anthropic', endpoint: 'https://anthropic.test', model: 'claude-3-5-haiku-latest' },
    anthSvc, signal
  )
  assert.equal(anthOk.ok, true)
  if (anthOk.ok) assert.equal(anthOk.endpoint, 'https://anthropic.test/v1/messages')
  assert.equal((anthSvc.calls[0].headers as Record<string, string>)['anthropic-version'], '2023-06-01')
  assert.equal((anthSvc.calls[0].headers as Record<string, string>)['x-api-key'], 'secret-canary')

  const malformed = await testModelConnection(
    { ...defaults, provider: 'anthropic', endpoint: 'https://anthropic.test' },
    { ...svc, fetch: async () => Response.json({ content: 'not-an-array' }) }, signal
  )
  assert.deepEqual({ ok: malformed.ok, reason: malformed.ok ? null : malformed.reason }, { ok: false, reason: 'empty_response' })

  const netErr = await testModelConnection(
    { ...defaults, provider: 'local-http', endpoint: 'http://127.0.0.1:3425' },
    { ...svc, fetch: async () => { throw new Error('ECONNREFUSED') } }, signal
  )
  assert.deepEqual({ ok: netErr.ok, reason: netErr.ok ? null : netErr.reason }, { ok: false, reason: 'network_error' })

  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const pending = testModelConnection(
      { ...defaults, provider: 'local-http', endpoint: 'http://127.0.0.1:3425', modelTimeoutMs: 2500 },
      { ...svc, fetch: async (_url, init) => new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('abort')))) },
      signal
    )
    await new Promise<void>(resolve => setImmediate(resolve))
    mock.timers.tick(2500)
    const timedOut = await pending
    assert.deepEqual({ ok: timedOut.ok, reason: timedOut.ok ? null : timedOut.reason }, { ok: false, reason: 'timeout' })
  } finally { mock.timers.reset() }
})

test('localOnly summarization skips model errors and does not log provider_fallback or record outcome', async () => {
  const svc = services()
  assert.equal(
    await summarize(input, { ...defaults, provider: 'openai-compatible', endpoint: 'not-a-url' }, svc, signal, true),
    'fix parser'
  )
  assert.equal(
    await summarize(input, { ...defaults, provider: 'openai-compatible', endpoint: 'https://provider.test' }, { ...svc, protected: async () => false }, signal, true),
    'fix parser'
  )
  assert.deepEqual(svc.logs, [])
  assert.deepEqual(svc.outcomes, [])
})

test('heuristic uses the request following a Markdown quotation', async () => {
  const request = '> 在设置页启用插件。\n\n这些我想直接在侧边栏就可以配置。'
  assert.equal(await summarize([{ request, reply: '' }], defaults, services(), signal), '这些我想直接在侧边栏就可以配置')
})

test('titles and heuristic summaries strip formatting around the topic', async () => {
  for (const prefix of ['1. ', '1) ', '1、', '- ', '* ', '• ', '> ', '## ', '标题：', '标题:', 'Title: ', '> 1. 标题：“']) {
    const request = prefix + '配置侧边栏' + (prefix.endsWith('“') ? '”。' : ';')
    assert.equal(title(request, 20), '配置侧边栏')
    assert.equal(await summarize([{ request, reply: '' }], defaults, services(), signal), '配置侧边栏')
  }
  assert.equal(title('`Title: “1. 配置侧边栏。”`；', 20), '配置侧边栏')
  assert.equal(title('2.5 release.', 20), '2.5 release')
})

test('heuristic keeps the requested action and a named file when the original sentence is too long', async () => {
  const input = [{ request: 'Please fix the handling of null values in parser.ts', reply: '' }]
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
    const text = role === 'user' ? 'Fix' + ' '.repeat(4978) + key + ' parser' :
      'Done ' + key + ' '.repeat(4978) + 'end'
    const cli = new CliTabRenamer(async () => ({
      orcaSessionId: 's', entries: [{kind: 'message', role, text}]
    }), async () => [])
    const page = await cli.read({kind: 'chat', key: 'chat:s', session: 's', destination: 'tab', title: ''},
      event('done', 1), signal)
    const input = page.context!
    assert.equal(await summarize(input, config, svc, signal), 'Parser fix')
    const body = JSON.parse(String(svc.calls.at(-1)!.body))
    const content = body.messages.at(-1).content
    assert.ok(content.length === 5000)
    assert.ok(!content.includes('Q') && !content.includes('secret'))
    const fallback = await summarize(input, config, svc, signal, true)
    assert.ok(fallback && !fallback.includes('Q') && !fallback.includes('secret'))
  }
})

test('tab titles follow topic switches and retain the topic through confirmations', async () => {
  const older = ['Archive A', 'Archive B', 'Archive C', 'Old topic', 'Fix parser']
  for (const confirmation of ['确认', '继续', '开始修复', '好的', 'ok', 'yes', 'continue', 'go ahead']) {
    const requests = [...older, 'Review importer', confirmation]
    const entries = requests.flatMap((text, i) => [
      {kind: 'message', role: 'user', text},
      {kind: 'message', role: 'assistant', text: 'draft'},
      {kind: 'message', role: 'assistant', text: 'reply ' + i}
    ])
    const cli = new CliTabRenamer(async () => ({orcaSessionId: 's', entries}), async () => [])
    const page = await cli.read({kind: 'chat', key: 'chat:s', session: 's', destination: 'tab', title: ''},
      event('done', 1), signal)
    const svc = services()
    assert.equal(await summarize(page.context!, defaults, svc, signal), 'Review importer')
    await summarize(page.context!, {...defaults, provider: 'local-http', endpoint: 'http://local.test'}, svc, signal)
    assert.equal(JSON.parse(String(svc.calls[0].body)).messages.at(-1).content, [
      'Turn', 'User: Archive B', 'Turn', 'User: Archive C', 'Turn', 'User: Old topic', 'Assistant: reply 3',
      'Turn', 'User: Fix parser', 'Assistant: reply 4', 'Turn', 'User: Review importer', 'Assistant: reply 5',
      'Latest turn', 'User: ' + confirmation, 'Assistant: reply 6'
    ].join('\n'))
  }
})

test('older turns give up space to complete newer turns after credential redaction', async () => {
  const svc = services()
  const key = 'QZXCANARY-secret'
  svc.key = async () => key
  const newest = 'Latest turn\nUser: Continue\nAssistant: Done'
  const prefix = 'Turn\nUser: '
  const padding = 'x'.repeat(5000 - newest.length - prefix.length - 5)
  await summarize([{request: padding + key, reply: ''}, {request: 'Continue', reply: 'Done'}],
    {...defaults, provider: 'openai-compatible', endpoint: 'https://provider.test'}, svc, signal)
  const content = JSON.parse(String(svc.calls[0].body)).messages.at(-1).content
  assert.equal(content, prefix + padding + '[red\n' + newest)
})

test('tab settings limit recent requests, replies, terminal prompts and model context length', async () => {
  const config = { ...defaults, provider: 'local-http' as const, endpoint: 'http://localhost/chat',
    tabMaxRequests: 2, tabMaxReplies: 1, tabCharBudget: 700 }
  const entries = [1, 2, 3].flatMap(i => [
    { kind: 'message', role: 'user', text: 'Question ' + i + 'x'.repeat(800) },
    { kind: 'message', role: 'assistant', text: 'Answer ' + i }
  ])
  const cli = new CliTabRenamer(async () => ({ orcaSessionId: 's', entries }),
    async () => ['User: first', 'User: second', 'User: third'])
  const target = { kind: 'chat' as const, key: 'chat:s', session: 's', destination: 'tab', title: '' }
  const page = await cli.read(target, event('done', 1), signal, config)
  assert.deepEqual(page.context, [
    { request: entries[2].text, reply: '' }, { request: entries[4].text, reply: 'Answer 3' }
  ])
  const svc = services()
  await summarize(page.context!, config, svc, signal)
  const content = JSON.parse(String(svc.calls[0].body)).messages.at(-1).content
  assert.equal(content.length, 700)
  assert.ok(content.startsWith('Latest turn\nUser: Question 3') && content.endsWith('Assistant: Answer 3'))
  assert.deepEqual((await cli.weakRead('t', signal, config)).context?.map(turn => turn.request), ['second', 'third'])
})
