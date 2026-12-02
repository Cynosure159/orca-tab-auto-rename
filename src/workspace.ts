import type { OrcaWorkerApi } from 'orca/worker'
import type { CliTabRenamer } from './targets.ts'
import { clean, type Log } from './summary.ts'
import type { Context } from './types.ts'

type RenameResult = { renamed: boolean; name?: string; unchanged?: boolean; reason?: string }
type Summary = (input: Context, signal: AbortSignal, localOnly?: boolean) => Promise<string | undefined>

export function workspaceActions(host: OrcaWorkerApi['host'], targets: CliTabRenamer,
  summary: Summary, signal: AbortSignal, log: Log) {
  const busy = new Set<string>()
  const read = () => host.call('workspace.readContext', {}, { signal })

  async function status() {
    const current = await read()
    if (!current?.workspaceId) return null
    const { workspaceId, displayName, branch } = current
    return { workspaceId, displayName, branch }
  }

  async function renameCurrentWorkspace(): Promise<RenameResult> {
    let locked: string | undefined
    try {
      const current = await read()
      if (!current?.workspaceId) return { renamed: false, reason: 'No focused workspace.' }
      const { workspaceId, displayName, terminals } = current
      if (busy.has(workspaceId)) return { renamed: false, reason: 'Workspace rename in progress.' }
      busy.add(workspaceId)
      locked = workspaceId

      const { agents } = await host.call('agents.list', { workspaceId }, { signal })
        .catch(() => { log('host_failed'); return { agents: [] } })
      const sessions = await targets.workspaceAgents(workspaceId, signal)
        .catch(() => { log('target_unavailable'); return [] })
      let name: string | undefined
      for (const session of sessions) {
        if (signal.aborted) break
        if (!session.orcaSessionId) continue
        const transcript = await targets.readSession(session.orcaSessionId, signal)
          .catch(() => { log('target_unavailable'); return undefined })
        if (transcript) {
          name = await summary(transcript.visible, signal)
          if (name) break
        }
      }
      if (!name && !signal.aborted) {
        const titles = [...sessions, ...agents, ...terminals].map(row => clean(row.title ?? '').replace(/\s+/g, ' ').trim())
        const agentNames = new Set(agents.map(row => row.agent?.toLowerCase()))
        const topics = titles.filter(title => {
          const label = title.toLowerCase().replace(/^(?:new|untitled)\s+/, '')
            .replace(/[ #_-]*\d+$/, '').replace(/\s+(?:chat|session)$/, '').replace(/\s+cli$/, '').trim()
          return /[\p{L}\p{N}]/u.test(title) && !agentNames.has(label) &&
            !/^(?:|tab|chat|terminal|session|agent|untitled|codex|claude(?: code)?|gemini|antigravity|bash|zsh|fish|shell|(?:新建|新)?(?:终端|标签页|对话|会话|聊天)|未命名)$/.test(label)
        })
        if (topics.length) name = await summary({ request: [...new Set(topics)].join(' / '), reply: '' }, signal, true)
      }
      if (signal.aborted) return { renamed: false, reason: 'Workspace rename cancelled.' }
      if (!name) return { renamed: false, reason: 'No workspace topic found.' }
      if (name === displayName) return { renamed: false, unchanged: true, name }
      const result = await host.call('workspace.rename', { workspaceId, name }, { signal })
      return { renamed: true, name: result.name }
    } catch {
      log('host_failed')
      return { renamed: false, reason: 'Workspace rename unavailable.' }
    } finally {
      if (locked) busy.delete(locked)
    }
  }
  return { status, renameCurrentWorkspace }
}
