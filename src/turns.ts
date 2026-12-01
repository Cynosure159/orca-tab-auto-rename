import { CliUnavailable } from './targets.ts'
import type { Log } from './summary.ts'
import type { Config, Context, Status, TabRenamer, Target, TitleRecord } from './types.ts'

export type Clock = { now(): number; sleep(ms: number, signal: AbortSignal): Promise<void> }
export const clock: Clock = {
  now: Date.now,
  sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const abort = () => { clearTimeout(timer); reject(new Error('cancelled')) }
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
      signal.addEventListener('abort', abort, { once: true })
    })
  }
}
type Services = {
  targets: TabRenamer
  config(): Config
  summary(input: Context, signal: AbortSignal, localOnly?: boolean): Promise<string | undefined>
  record(key: string): Promise<TitleRecord | undefined>
  save(key: string, record: TitleRecord): Promise<void>
  suggest(event: Status, title: string | undefined, signal: AbortSignal): Promise<void>
  log: Log
  clock: Clock
}
type Pane = {
  event: Status; active: boolean; turnSeq: number; request?: AbortController
  providerSession?: string; targetKey?: string; visibleDigest?: string
}
type Baseline = { terminalId: string | null; sessionId?: string | null; stateStartedAt: number }
export class Turns {
  private panes = new Map<string, Pane>()
  private baselines = new Map<string, Baseline>()
  private owners = new Map<string, Pane>()
  private locks = new Map<string, Promise<void>>()
  private lastWrite = new Map<string, number>()
  private pending = new Set<Promise<void>>()
  private readonly svc: Services
  constructor(services: Services) { this.svc = services }

  baseline(workspace: string, rows: Baseline[]) {
    for (const row of rows) {
      const id = row.terminalId || row.sessionId
      if (id) this.baselines.set(JSON.stringify([workspace, id]), row)
    }
  }

  observe(event: Status) {
    if (!this.svc.config().enabled) return
    const key = JSON.stringify([event.workspaceId, event.paneKey])
    let pane = this.panes.get(key)
    if (pane && (event.receivedAt < pane.event.receivedAt ||
      (event.mainAgent && pane.event.mainAgent && event.mainAgent.stateStartedAt < pane.event.mainAgent.stateStartedAt))) return
    const identity = event.terminalId || event.sessionId
    const baselineKey = JSON.stringify([event.workspaceListId ?? event.workspaceId, identity])
    const baseline = this.baselines.get(baselineKey)
    this.baselines.delete(baselineKey)
    const state = event.mainAgent?.state ?? event.state
    if (!pane) {
      if (!baseline && state !== 'working') return
      pane = { event, turnSeq: 0, active: !!baseline && baseline.stateStartedAt <= event.receivedAt &&
        !(baseline.sessionId && event.sessionId && baseline.sessionId !== event.sessionId) }
      this.panes.set(key, pane)
    }
    if (event.sessionId && pane.providerSession && event.sessionId !== pane.providerSession) {
      pane.request?.abort()
      pane.active = false
      pane.turnSeq++
      pane.visibleDigest = undefined
    }
    pane.providerSession = event.sessionId ?? pane.providerSession
    pane.event = event
    if (state === 'working') {
      if (!pane.active) {
        pane.request?.abort()
        pane.turnSeq++
        pane.active = true
      }
      return
    }
    if (state !== 'done') return
    if (event.mainAgent?.outcome && event.mainAgent.outcome !== 'success') {
      pane.request?.abort()
      pane.active = false
      return
    }
    if (!pane.active) return
    pane.active = false
    const controller = new AbortController()
    pane.request = controller
    const run = this.finish(pane, event, pane.turnSeq, controller.signal).catch(() => {
      if (!controller.signal.aborted) this.svc.log('turn_failed')
    })
    this.pending.add(run)
    void run.finally(() => {
      this.pending.delete(run)
      if (pane.request === controller) pane.request = undefined
    })
  }

  private async finish(pane: Pane, event: Status, seq: number, signal: AbortSignal) {
    const { targets, clock } = this.svc
    const current = () => !signal.aborted && seq === pane.turnSeq && this.svc.config().enabled
    await clock.sleep(this.svc.config().debounceMs, signal)
    let candidate: string | undefined
    try {
      const target = await targets.resolve(event, signal)
      if (!current()) return
      if (!target) {
        this.discard(pane)
        return
      }
      const owner = this.owners.get(target.key)
      if (owner && owner !== pane) {
        if (owner.event.receivedAt >= event.receivedAt) return
        owner.request?.abort()
      }
      this.owners.set(target.key, pane)
      pane.targetKey = target.key
      const previous = this.locks.get(target.key)
      const write = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
        if (!current()) return
        const applied = await this.svc.record(target.key)
        if (applied?.pausedByManualEdit || !current()) return
        const initial = previous ? await targets.resolve(event, signal) : target
        if (!this.sameTarget(target, initial) || !current()) return
        if (applied && applied.lastAppliedTitle !== initial.title) {
          await this.svc.save(target.key, { ...applied, pausedByManualEdit: true })
          return
        }
        let page = await targets.read(target, event, signal)
        if (page.working && current()) {
          await clock.sleep(this.svc.config().debounceMs, signal)
          const refreshed = await targets.resolve(event, signal)
          if (!current() || !this.sameTarget(target, refreshed)) return
          page = await targets.read(target, event, signal)
        }
        if (page.working || !page.context || !current()) return
        if (page.trailingTools && !applied?.visibleDigest && !pane.visibleDigest) {
          pane.visibleDigest = page.visibleDigest
          return
        }
        if (page.visibleDigest && (applied?.visibleDigest === page.visibleDigest || pane.visibleDigest === page.visibleDigest)) return
        candidate = await this.svc.summary(page.context, signal, page.localOnly)
        if (!current()) return
        if (!candidate) {
          pane.visibleDigest = page.visibleDigest
          return
        }
        const title = candidate
        const remaining = (this.lastWrite.get(target.key) ?? -Infinity) + 2000 - clock.now()
        if (remaining > 0) await clock.sleep(remaining, signal)
        if (!current()) return
        const record = await this.svc.record(target.key)
        if (record?.pausedByManualEdit || !current()) return
        const fresh = await targets.resolve(event, signal)
        if (!current()) return
        if (!this.sameTarget(target, fresh)) {
          this.discard(pane)
          return
        }
        if (record && record.lastAppliedTitle !== fresh.title) {
          await this.svc.save(target.key, { ...record, pausedByManualEdit: true })
          return
        }
        if (fresh.title !== title) {
          await targets.rename(fresh, title, signal)
          this.lastWrite.set(target.key, clock.now())
        }
        await this.svc.save(target.key, { lastAppliedTitle: title, pausedByManualEdit: false,
          ...(page.visibleDigest ? { visibleDigest: page.visibleDigest } : {}) })
      })
      this.locks.set(target.key, write)
      try { await write } finally { if (this.locks.get(target.key) === write) this.locks.delete(target.key) }
    } catch (error) {
      if (current() && error instanceof CliUnavailable) {
        this.svc.log('target_unavailable')
        await this.svc.suggest(event, candidate, signal)
      } else throw error
    }
  }

  private sameTarget(before: Target, after?: Target): after is Target {
    return !!after && after.key === before.key && after.session === before.session && after.destination === before.destination
  }

  close(workspace: string, remainingTerminals?: Set<string>) {
    for (const key of this.baselines.keys()) {
      const [id, identity] = JSON.parse(key)
      const row = this.baselines.get(key)!
      if (id === workspace && (!remainingTerminals || (row.terminalId && !remainingTerminals.has(identity)))) this.baselines.delete(key)
    }
    for (const pane of this.panes.values()) {
      if (pane.event.workspaceId !== workspace && pane.event.workspaceListId !== workspace) continue
      if (remainingTerminals && (!pane.event.terminalId || remainingTerminals.has(pane.event.terminalId))) continue
      this.discard(pane)
    }
  }

  async reconcileChats(workspace: string, list: () => Promise<Set<string> | undefined>) {
    const watched: {pane: Pane; event: Status}[] = []
    for (const pane of this.panes.values()) {
      const event = pane.event
      if (event.terminalId || (event.workspaceId !== workspace && event.workspaceListId !== workspace)) continue
      const writtenAt = pane.targetKey ? this.lastWrite.get(pane.targetKey) : undefined
      if (!pane.active && !pane.request && (writtenAt === undefined || this.svc.clock.now() >= writtenAt + 2000)) {
        this.discard(pane)
      } else watched.push({ pane, event })
    }
    if (!watched.length) return
    const present = await list()
    if (!present) return
    for (const { pane, event } of watched) {
      if (pane.event === event && !present.has(event.paneKey) &&
        this.panes.get(JSON.stringify([event.workspaceId, event.paneKey])) === pane) this.discard(pane)
    }
  }

  private discard(pane: Pane) {
    pane.request?.abort()
    if (pane.targetKey && this.owners.get(pane.targetKey) === pane) {
      this.owners.delete(pane.targetKey)
      this.lastWrite.delete(pane.targetKey)
    }
    this.panes.delete(JSON.stringify([pane.event.workspaceId, pane.event.paneKey]))
  }

  reset() {
    for (const pane of this.panes.values()) pane.request?.abort()
    this.panes.clear()
    this.baselines.clear()
    this.owners.clear()
    this.lastWrite.clear()
  }

  async settled() { await Promise.all(this.pending) }
}
