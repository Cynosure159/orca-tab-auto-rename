import type { PluginEvents } from 'orca/worker'

export type Status = PluginEvents['agent.status.changed']
export type Provider = 'heuristic' | 'openai-compatible' | 'anthropic' | 'local-http'
export type Config = {
  enabled: boolean
  provider: Provider
  endpoint: string
  model: string
  language: 'auto' | 'zh' | 'en'
  maxTitleLength: number
  debounceMs: number
  modelTimeoutMs: number
  tabMaxRequests: number
  tabMaxReplies: number
  tabCharBudget: number
  workspaceMaxSessions: number
  workspaceMaxRequests: number
  workspaceMaxReplies: number
  workspaceMaxTitles: number
  workspaceCharBudget: number
  cliPath: string
}
export const defaults: Config = {
  enabled: true, provider: 'heuristic', endpoint: '', model: '', language: 'auto',
  maxTitleLength: 32, debounceMs: 1200, cliPath: '',
  modelTimeoutMs: 20000, tabMaxRequests: 6, tabMaxReplies: 4, tabCharBudget: 5000,
  workspaceMaxSessions: 3, workspaceMaxRequests: 3, workspaceMaxReplies: 2,
  workspaceMaxTitles: 8, workspaceCharBudget: 6000
}
const limits = {
  modelTimeoutMs: [2000, 120000],
  tabMaxRequests: [1, 20],
  tabMaxReplies: [0, 20],
  tabCharBudget: [500, 30000],
  workspaceMaxSessions: [1, 10],
  workspaceMaxRequests: [1, 10],
  workspaceMaxReplies: [0, 10],
  workspaceMaxTitles: [0, 30],
  workspaceCharBudget: [500, 40000],
} as const

export function setting(config: Config, key: keyof typeof limits): number {
  const [min, max] = limits[key]
  const value = config[key]
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : defaults[key]
}

export type Target = {
  key: string
  kind: 'chat' | 'terminal'
  session: string
  destination: string
  title: string
}
export type TitleRecord = { lastAppliedTitle: string; pausedByManualEdit: boolean; visibleDigest?: string }
export type Entry = { kind: string; role?: string; text?: string; tools?: unknown[] }
export type Context = { request: string; reply: string }
export type Transcript = { working?: boolean; context?: Context[]; localOnly?: boolean; trailingTools?: boolean; visibleDigest?: string }
export interface TabRenamer {
  resolve(event: Status, signal: AbortSignal): Promise<Target | undefined>
  read(target: Target, event: Status, signal: AbortSignal, config: Config): Promise<Transcript>
  rename(target: Target, title: string, signal: AbortSignal): Promise<void>
}

