import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { clean, latestVisible, recentTurns } from './summary.ts'
import { defaults, setting, type Config } from './types.ts'
import type { Entry, Status, TabRenamer, Target, Transcript } from './types.ts'

const execute = promisify(execFile)
export class CliUnavailable extends Error {}
export type Cli = (argv: string[], signal: AbortSignal) => Promise<unknown>

type Execute = (file: string, args: string[], options: {
  signal: AbortSignal; timeout: number; maxBuffer: number; encoding: 'utf8'
}) => Promise<{ stdout: string }>
export function localCli(configured: () => string, run: Execute = execute): Cli {
  let previous: string | undefined
  let binary: string | undefined
  return async (args, signal) => {
    const path = configured()
    if (previous !== path || !binary) {
      previous = path
      binary = undefined
      const candidates = path ? [path] : [
        join(homedir(), '.config/orca/linux-orca-cli-shim/orca'), '/opt/Orca/resources/bin/orca-ide',
        '/Applications/Orca.app/Contents/Resources/bin/orca', '/usr/local/bin/orca-ide'
      ]
      for (const candidate of candidates) {
        if (!isAbsolute(candidate)) continue
        try { await access(candidate, constants.X_OK) } catch { continue }
        binary = candidate
        break
      }
    }
    if (!binary) throw new CliUnavailable()
    const argv = [...args, '--environment', 'local', '--json']
    try {
      const { stdout } = await run(binary, argv, { signal, timeout: 6000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' })
      const envelope = JSON.parse(stdout)
      if (!envelope.ok) throw new Error('command_failed')
      return envelope.result
    } catch (error) {
      if (['ENOENT', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        binary = undefined
        throw new CliUnavailable()
      }
      throw error
    }
  }
}

type Agent = {
  orcaSessionId: string | null; kind: 'chat' | 'terminal'; hostId: string; paneKey: string
  title: string | null; worktreeId: string; updatedAt: number
}
type Tab = { tabId: string; title: string | null; panes: { type: string; handle?: string; leafId?: string } }
type Layout = { type: 'split'; first: Layout; second: Layout } | { type: 'group'; tabs: Tab[] }
function tabs(node: Layout): Tab[] {
  return node.type === 'group' ? node.tabs : [...tabs(node.first), ...tabs(node.second)]
}

export class CliTabRenamer implements TabRenamer {
  private readonly cli: Cli
  private readonly terminalLines: (id: string, signal: AbortSignal) => Promise<string[]>

  constructor(cli: Cli, terminalLines: (id: string, signal: AbortSignal) => Promise<string[]>) {
    this.cli = cli
    this.terminalLines = terminalLines
  }

  async chatPanes(signal: AbortSignal) {
    const result = await this.cli(['agent', 'list'], signal) as { agents: Agent[]; truncated?: boolean }
    if (!result.truncated) return new Set(result.agents.filter(a => a.kind === 'chat' && a.hostId === 'local').map(a => a.paneKey))
  }

  /** Current name of every local Chat/Terminal target, keyed the same way Targets are. */
  async titles(signal: AbortSignal) {
    const { agents } = await this.cli(['agent', 'list'], signal) as { agents: Agent[] }
    const titles = new Map<string, string>()
    for (const agent of agents) {
      if (agent.hostId !== 'local' || !agent.title) continue
      if (agent.kind === 'chat') {
        if (agent.orcaSessionId) titles.set('chat:' + agent.orcaSessionId, agent.title)
      } else {
        titles.set(JSON.stringify(['local', agent.worktreeId, agent.paneKey.split(':')[0]]), agent.title)
      }
    }
    return titles
  }

  async workspaceAgents(workspaceId: string, signal: AbortSignal) {
    const selector = /^(?:identity|folder):/.test(workspaceId) ? workspaceId : 'id:' + workspaceId
    const { agents } = await this.cli(['agent', 'list', '--worktree', selector], signal) as { agents: Agent[] }
    return agents.filter(agent => agent.hostId === 'local').sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async resolve(event: Status, signal: AbortSignal): Promise<Target | undefined> {
    const { agents } = await this.cli(['agent', 'list'], signal) as { agents: Agent[] }
    const rows = agents.filter(a => a.hostId === 'local' && a.paneKey === event.paneKey)
    if (rows.length !== 1) return
    const agent = rows[0]
    const session = agent.orcaSessionId
    if (!session) return
    if (agent.kind === 'chat') {
      const destination = /^structured-agent-session-([^:]+):/.exec(agent.paneKey)?.[1]
      if (!destination) return
      return { kind: 'chat', key: 'chat:' + session, session, destination, title: agent.title ?? '' }
    }
    const workspace = agent.worktreeId.startsWith('folder:') ? agent.worktreeId : 'id:' + agent.worktreeId
    const layout = await this.cli(['terminal', 'list', '--worktree', workspace, '--include-visual-layouts'], signal) as {
      truncated?: boolean; visualLayouts?: { worktreeId: string; root: Layout }[]
    }
    if (layout.truncated) return
    const candidates = layout.visualLayouts?.filter(l => l.worktreeId === agent.worktreeId)
      .flatMap(l => tabs(l.root)).filter(tab => tab.panes.type === 'terminal' && tab.panes.handle &&
        (event.terminalId ? tab.panes.handle === event.terminalId : tab.tabId + ':' + tab.panes.leafId === event.paneKey))
    if (candidates?.length !== 1) return
    const tab = candidates[0]
    return { kind: 'terminal', key: JSON.stringify(['local', agent.worktreeId, tab.tabId]),
      session, destination: tab.panes.handle!, title: tab.title ?? '' }
  }

  async weakRead(id: string, signal: AbortSignal, config = defaults): Promise<Transcript> {
    const lines = (await this.terminalLines(id, signal)).join('\n')
    const cleaned = clean(lines)
    const prompts = [...cleaned.matchAll(/^(?:[❯›>]\s+|(?:User|用户):\s*)(.+)$/gmi)]
    const context = prompts.slice(-setting(config, 'tabMaxRequests')).map(match => ({ request: match[1], reply: '' }))
    return { localOnly: true, context: context.length ? context : undefined }
  }

  async read(target: Target, event: Status, signal: AbortSignal, config: Config = defaults): Promise<Transcript> {
    let transcript
    try {
      transcript = await this.sessionPage(target.session, 100, signal)
    } catch (error) {
      if (signal.aborted || target.kind !== 'terminal') throw error
      return this.weakRead(event.terminalId || target.destination, signal, config)
    }
    if (!transcript) return {}
    if (transcript.state === 'working') return { working: true }
    const { entries } = transcript
    const visible = latestVisible(entries)
    if (!visible.request && !visible.reply) return {}
    const visibleDigest = createHash('sha256').update(JSON.stringify(visible)).digest('hex')
    // Orca 1.4.284 supplies ordered entries without turn IDs or message timestamps.
    let trailingTools = false
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      if (entry.kind === 'message' && (entry.role === 'user' || entry.role === 'assistant') && entry.text?.trim()) break
      if (entry.kind === 'tool' || entry.tools?.length) {
        trailingTools = true
        break
      }
    }
    return { context: recentTurns(entries, setting(config, 'tabMaxRequests'), setting(config, 'tabMaxReplies')).reverse(), visibleDigest, trailingTools }
  }

  private async sessionPage(session: string, limit: number, signal: AbortSignal) {
    const page = await this.cli(['agent', 'read', 'orca_session_id:' + session, '--limit', String(limit)], signal) as {
      orcaSessionId: string; entries: Entry[]; state?: string; limited: boolean
    }
    return page.orcaSessionId === session ? page : undefined
  }

  async workspaceTurns(session: string, signal: AbortSignal, config: Config) {
    const page = await this.sessionPage(session, 100, signal)
    return recentTurns(page?.entries ?? [], setting(config, 'workspaceMaxRequests'), setting(config, 'workspaceMaxReplies'))
  }

  async rename(target: Target, title: string, signal: AbortSignal) {
    const args = target.kind === 'chat' ? ['chat', 'rename', '--session', target.destination, '--name=' + title]
      : ['terminal', 'rename', '--terminal', target.destination, '--title=' + title]
    await this.cli(args, signal)
  }
}
