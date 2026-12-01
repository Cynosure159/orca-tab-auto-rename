import type { Clock } from '../src/turns.ts'
import type { Status } from '../src/types.ts'

export const drain = () => new Promise<void>(resolve => setImmediate(resolve))
export class FakeClock implements Clock {
  time = 0
  waits = new Map<number, { at: number; finish(): void }>()
  sequence = 0
  now = () => this.time
  sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const id = ++this.sequence
      const abort = () => { this.waits.delete(id); reject(new Error('cancelled')) }
      signal.addEventListener('abort', abort, { once: true })
      this.waits.set(id, { at: this.time + ms, finish: () => {
        signal.removeEventListener('abort', abort)
        resolve()
      } })
    })
  }
  async advance(ms: number) {
    const until = this.time + ms
    for (;;) {
      const next = [...this.waits].sort((a, b) => a[1].at - b[1].at)[0]
      if (!next || next[1].at > until) break
      this.time = next[1].at
      this.waits.delete(next[0])
      next[1].finish()
      await drain()
    }
    this.time = until
    await drain()
  }
}
export function event(state: Status['state'], receivedAt: number, extra: Partial<Status> = {}): Status {
  return { workspaceId: 'folder:test', paneKey: 'structured-agent-session-chat1:leaf',
    sessionId: 'provider1', state, receivedAt, ...extra }
}
