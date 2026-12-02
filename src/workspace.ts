import type { OrcaWorkerApi } from 'orca/worker'
import type { CliTabRenamer } from './targets.ts'
import { clean, title, type WorkspaceInput, type Log } from './summary.ts'
import { setting, type Config, type Context } from './types.ts'

type RenameResult = { renamed: boolean; name?: string; unchanged?: boolean; reason?: string }
type PreviewResult =
  | { ok: true; workspaceId: string; currentName: string; suggestedName: string; unchanged: boolean }
  | { ok: false; reason: string }
type Summary = (input: WorkspaceInput, signal: AbortSignal) => Promise<string | undefined>

export function workspaceActions(host: OrcaWorkerApi['host'], targets: CliTabRenamer,
  summary: Summary, getConfig: () => Config, signal: AbortSignal, log: Log) {
  const busy = new Set<string>()
  const read = () => host.call('workspace.readContext', {}, { signal })

  async function status() {
    const current = await read()
    if (!current?.workspaceId) return null
    const { workspaceId, displayName, branch } = current
    return { workspaceId, displayName, branch }
  }

  async function previewCurrentWorkspace(): Promise<PreviewResult> {
    let locked: string | undefined
    try {
      const current = await read()
      if (!current?.workspaceId) return { ok: false, reason: 'No focused workspace.' }
      const { workspaceId, displayName, terminals } = current
      if (busy.has(workspaceId)) return { ok: false, reason: 'Workspace rename in progress.' }
      busy.add(workspaceId)
      locked = workspaceId

      const { agents } = await host.call('agents.list', { workspaceId }, { signal })
        .catch(() => { log('host_failed'); return { agents: [] } })
      const sessions = await targets.workspaceAgents(workspaceId, signal)
        .catch(() => { log('target_unavailable'); return [] })
      const config = getConfig()
      const maxTitles = setting(config, 'workspaceMaxTitles')
      const maxSessions = setting(config, 'workspaceMaxSessions')
      const topics = new Map<string, string>()
      const agentNames = new Set(agents.map(row => row.agent?.toLowerCase()))
      for (const row of [...sessions, ...agents, ...terminals]) {
        if (topics.size >= maxTitles) break
        if (!row.title) continue
        const title = clean(row.title).replace(/\s+/g, ' ').trim()
        const label = title.toLowerCase().replace(/^(?:new|untitled)\s+/, '')
          .replace(/[ #_-]*\d+$/, '').replace(/\s+(?:chat|session)$/, '').replace(/\s+cli$/, '').trim()
        if (/[\p{L}\p{N}]/u.test(title) && !agentNames.has(label) &&
          !/^(?:|tab|chat|terminal|session|agent|untitled|codex|claude(?: code)?|gemini|antigravity|bash|zsh|fish|shell|(?:新建|新)?(?:终端|标签页|对话|会话|聊天)|未命名)$/.test(label))
          topics.set(title, row.title)
      }
      const branch = current.branch.trim()
      const conversations: Context[][] = []
      const ids = new Set(sessions.map(session => session.orcaSessionId))
      for (const id of ids) {
        if (signal.aborted || conversations.length >= maxSessions) break
        if (!id) continue
        const turns = await targets.workspaceTurns(id, signal, config)
          .catch(() => { log('target_unavailable'); return [] })
        if (turns.length) conversations.push(turns)
      }
      const name = !signal.aborted && await summary({
        branch: /^(?:main|master|HEAD)$/i.test(branch) ? '' : branch,
        titles: [...topics.values()], sessions: conversations
      }, signal)
      if (signal.aborted) return { ok: false, reason: 'Workspace rename cancelled.' }
      if (!name) return { ok: false, reason: 'No workspace topic found.' }
      return { ok: true, workspaceId, currentName: displayName, suggestedName: name, unchanged: name === displayName }
    } catch {
      log('host_failed')
      return { ok: false, reason: 'Workspace rename unavailable.' }
    } finally {
      if (locked) busy.delete(locked)
    }
  }

  async function applyWorkspaceRename(input: unknown): Promise<RenameResult> {
    if (!input || typeof input !== 'object' || !('workspaceId' in input) ||
      typeof input.workspaceId !== 'string' || !input.workspaceId.trim() ||
      !('name' in input) || typeof input.name !== 'string')
      throw Object.assign(new Error('Invalid workspace rename request.'), { code: 'invalid_params' })
    const { workspaceId } = input
    const name = title(input.name, getConfig().maxTitleLength)
    if (!name) return { renamed: false, reason: 'empty_title' }
    if (busy.has(workspaceId)) return { renamed: false, reason: 'Workspace rename in progress.' }
    busy.add(workspaceId)
    try {
      const current = await read()
      if (current?.workspaceId === workspaceId && current.displayName === name)
        return { renamed: false, unchanged: true, name }
      const result = await host.call('workspace.rename', { workspaceId, name }, { signal })
      return { renamed: true, name: result.name }
    } catch {
      log('host_failed')
      return { renamed: false, reason: 'Workspace rename unavailable.' }
    } finally {
      busy.delete(workspaceId)
    }
  }

  async function renameCurrentWorkspace(): Promise<RenameResult> {
    const preview = await previewCurrentWorkspace()
    if (!preview.ok) return { renamed: false, reason: preview.reason }
    return applyWorkspaceRename({ workspaceId: preview.workspaceId, name: preview.suggestedName })
  }

  return { status, previewCurrentWorkspace, applyWorkspaceRename, renameCurrentWorkspace }
}
