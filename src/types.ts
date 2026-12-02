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
  cliPath: string
}
export const defaults: Config = {
  enabled: true, provider: 'heuristic', endpoint: '', model: '', language: 'auto',
  maxTitleLength: 32, debounceMs: 1200, cliPath: ''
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
  read(target: Target, event: Status, signal: AbortSignal): Promise<Transcript>
  rename(target: Target, title: string, signal: AbortSignal): Promise<void>
}

