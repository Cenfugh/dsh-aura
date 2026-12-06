/**
 * Event-driven Host lighting director.
 *
 * Maintains a per-session ledger (running / blocked / subagent / errors) and emits
 * a device-agnostic LightingProgram: base tone + one-shot flash + ending.
 * No general dwell window; only a cyan→blue tool-boundary settle (Host uses 1200ms)
 * avoids blue flicker when back-to-back tools would otherwise restart the crossfade.
 */
import { createProgram } from '../core/lighting.js'

const FLASH_COALESCE_MS = 300
const ATTENTION_COALESCE_MS = 350
const FLASH_GUARD_MS = 800
const TRANSIENT_RETAIN_MS = 4300
const ENDING_GUARD_MS = 4000

const FLASH_PRIORITY = { complete: 1, attention: 2, error: 3 }

export class LightingDirector {
  constructor({ baseHoldMs = 0 } = {}) {
    this.baseHoldMs = Math.max(0, Number(baseHoldMs) || 0)
    this.baseHoldTimer = null
    this.runningBySession = new Set()
    this.runningByAgent = new Set()
    this.blocked = new Map()
    this.subagentIds = new Map()
    this.errored = new Set()
    this.activeTools = 0
    this.activeWorkflows = 0
    this.pendingApprovals = 0
    this.pendingQuestions = 0
    this.auditApprovals = new Set()

    this.program = createProgram(Date.now())
    this.nextFlashId = 1
    this.nextEndingId = 1
    this.pendingFlash = null
    this.pendingEndingIssued = false

    this.listeners = new Set()
    this.disposed = false
  }

  getProgram() {
    return this.program
  }

  onProgramChange(listener) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  attach(ctx) {
    const disposers = []
    const add = (dispose) => { disposers.push(dispose) }
    const on = (event, fn, options) => {
      add(ctx.on(event, fn, options))
    }

    const agentsSvc = ctx.get?.('agents')
    if (agentsSvc && typeof agentsSvc.list === 'function') {
      for (const agent of agentsSvc.list()) {
        if (agent && agent.status === 'running' && agent.id) {
          this.runningByAgent.add(agent.id)
        }
      }
    }

    on('approval/request', async (req, next) => {
      this.pendingApprovals++
      if (req?.agent?.id) this._blockSession(req.agent.id)
      this._startFlash('attention')
      this._recompute()
      try {
        return await next()
      } finally {
        this.pendingApprovals = Math.max(0, this.pendingApprovals - 1)
        if (req?.agent?.id) this._unblockSession(req.agent.id)
        this._recompute()
      }
    }, { prepend: true, global: true })

    on('user-questions/request', async (request, next) => {
      this.pendingQuestions++
      if (request?.agent?.id) this._blockSession(request.agent.id)
      this._startFlash('attention')
      this._recompute()
      try {
        return await next()
      } finally {
        this.pendingQuestions = Math.max(0, this.pendingQuestions - 1)
        if (request?.agent?.id) this._unblockSession(request.agent.id)
        this._recompute()
      }
    }, { prepend: true, global: true })

    on('tools/execute', async (_exec, next) => {
      this.activeTools++
      this._recompute()
      try {
        return await next()
      } finally {
        this.activeTools = Math.max(0, this.activeTools - 1)
        this._recompute()
      }
    }, { prepend: true, global: true })

    on('agent/status', ({ agent, status } = {}) => {
      const id = agent?.id
      if (!id) return
      if (status === 'running') {
        this.runningByAgent.add(id)
        this.errored.delete(id)
      } else {
        this.runningByAgent.delete(id)
      }
      this._recompute()
    }, { global: true })

    on('api-session/status', (sessionId, running) => {
      if (!sessionId) return
      if (running) {
        this.runningBySession.add(sessionId)
        this.errored.delete(sessionId)
      } else {
        this.runningBySession.delete(sessionId)
      }
      this._recompute()
    }, { global: true })

    on('api-session/error', () => {
      this._startFlash('error')
      this._recompute()
    }, { global: true })

    on('agent/error', ({ agent } = {}) => {
      if (agent?.id) this.errored.add(agent.id)
      this._startFlash('error')
      this._recompute()
    }, { global: true })

    on('agent/turn-stopping', ({ agent } = {}) => {
      const id = agent?.id
      if (!id) return
      if (this.subagentIds.has(id)) return
      if (this.errored.has(id)) return
      if (this._endingActive(Date.now())) return
      this._startFlash('complete')
      this._recompute()
    }, { global: true })

    on('subagent/start', (info) => {
      if (info?.id) this.subagentIds.set(info.id, info.parentSessionId)
      this._recompute()
    }, { global: true })

    on('subagent/end', (info) => {
      if (info?.id) this.subagentIds.delete(info.id)
      this._recompute()
    }, { global: true })

    on('workflow/start', () => {
      this.activeWorkflows++
      this._recompute()
    }, { global: true })

    on('workflow/end', () => {
      this.activeWorkflows = Math.max(0, this.activeWorkflows - 1)
      this._recompute()
    }, { global: true })

    on('agent/disposed', ({ agent } = {}) => {
      const id = agent?.id
      if (!id) return
      this.runningByAgent.delete(id)
      this.errored.delete(id)
      this.blocked.delete(id)
      this.subagentIds.delete(id)
      this._recompute()
    }, { global: true })

    on('api-session/removed', (sessionId) => {
      if (!sessionId) return
      this.runningBySession.delete(sessionId)
      this.errored.delete(sessionId)
      this.blocked.delete(sessionId)
      this._recompute()
    }, { global: true })

    on('session/event', (sessionOrEvent, maybeEvent) => {
      const event = maybeEvent || sessionOrEvent
      if (!event || typeof event.type !== 'string') return
      if (event.type === 'approval/asked' && event.data?.id) {
        this.auditApprovals.add(event.data.id)
        this._recompute()
      } else if (event.type === 'approval/decided' && event.data?.id) {
        if (this.auditApprovals.delete(event.data.id)) this._recompute()
      } else if (event.type === 'turn/end' && this.auditApprovals.size > 0) {
        this.auditApprovals.clear()
        this._recompute()
      }
    }, { global: true })

    this._recompute()

    return () => {
      for (const dispose of disposers) dispose()
      this.dispose()
    }
  }

  _blockSession(id) {
    if (!id) return
    this.blocked.set(id, (this.blocked.get(id) || 0) + 1)
  }

  _unblockSession(id) {
    if (!id) return
    const next = (this.blocked.get(id) || 0) - 1
    if (next <= 0) this.blocked.delete(id)
    else this.blocked.set(id, next)
  }

  _hasPendingHumanInput() {
    return this.pendingApprovals > 0 || this.pendingQuestions > 0 || this.auditApprovals.size > 0
  }

  _isWorking() {
    for (const id of this.runningBySession) if (!this.blocked.has(id)) return true
    for (const id of this.runningByAgent) if (!this.blocked.has(id)) return true
    return false
  }

  _baseTone(working, pending) {
    if (!working) return null
    if (pending) return 'amber'
    if (this.subagentIds.size > 0 || this.activeWorkflows > 0) return 'purple'
    if (this.activeTools > 0) return 'cyan'
    return 'blue'
  }

  _endingActive(nowMs) {
    const ending = this.program.ending
    return Boolean(ending && nowMs - ending.startedAtMs < ENDING_GUARD_MS)
  }

  _startFlash(kind, nowMs = Date.now()) {
    const current = this.program.flash
    const active = current && nowMs - current.startedAtMs < FLASH_GUARD_MS
    if (active) {
      const currentPriority = FLASH_PRIORITY[current.kind] || 0
      const nextPriority = FLASH_PRIORITY[kind] || 0
      const coalesce = kind === 'attention' ? ATTENTION_COALESCE_MS : FLASH_COALESCE_MS
      if (current.kind === kind && nowMs - current.startedAtMs < coalesce) return
      if (nextPriority < currentPriority) return
    }
    this.pendingFlash = { id: this.nextFlashId++, kind, startedAtMs: nowMs }
  }

  _recompute(ignoreBaseHold = false) {
    if (this.disposed) return
    const now = Date.now()
    const prev = this.program
    const pending = this._hasPendingHumanInput()
    const working = this._isWorking()
    let base = this._baseTone(working, pending)
    const holdToolBoundary = !ignoreBaseHold &&
      this.baseHoldMs > 0 &&
      base === 'blue' &&
      prev.base === 'cyan' &&
      working &&
      !pending
    if (holdToolBoundary) {
      if (!this.baseHoldTimer) {
        this.baseHoldTimer = setTimeout(() => {
          this.baseHoldTimer = null
          this._recompute(true)
        }, this.baseHoldMs)
        if (typeof this.baseHoldTimer === 'object' && typeof this.baseHoldTimer.unref === 'function') {
          this.baseHoldTimer.unref()
        }
      }
      base = prev.base
    } else if (this.baseHoldTimer) {
      clearTimeout(this.baseHoldTimer)
      this.baseHoldTimer = null
    }
    let program = {
      ...prev,
      pending,
      working,
    }

    if (this.pendingFlash) {
      program.flash = this.pendingFlash
      if (this.pendingFlash.kind === 'error') program.ending = null
      this.pendingFlash = null
      this.pendingEndingIssued = false
    }

    if (base !== prev.base) {
      program.prevBase = prev.base
      program.baseChangedAtMs = now
      program.base = base
    }

    if (program.flash && now - program.flash.startedAtMs > TRANSIENT_RETAIN_MS) {
      program.flash = null
    }
    if (program.ending && now - program.ending.startedAtMs > TRANSIENT_RETAIN_MS) {
      program.ending = null
    }

    if (prev.working && !working) {
      const errorRecent = Boolean(
        program.flash &&
        program.flash.kind === 'error' &&
        now - program.flash.startedAtMs < FLASH_GUARD_MS,
      )
      if (errorRecent) {
        program.ending = null
        this.pendingEndingIssued = true
      } else {
        program.ending = {
          id: this.nextEndingId++,
          kind: pending ? 'amber' : 'green',
          startedAtMs: now,
        }
        this.pendingEndingIssued = pending
      }
    } else if (!prev.working && working) {
      program.ending = null
      this.pendingEndingIssued = false
    } else if (!working && pending && !program.ending && !this.pendingEndingIssued) {
      program.ending = {
        id: this.nextEndingId++,
        kind: 'amber',
        startedAtMs: now,
      }
      this.pendingEndingIssued = true
    }

    this.program = program
    if (this._programChanged(prev, program)) {
      for (const listener of [...this.listeners]) listener(program)
    }
  }

  _programChanged(prev, next) {
    return prev.base !== next.base ||
      prev.pending !== next.pending ||
      prev.working !== next.working ||
      prev.flash?.id !== next.flash?.id ||
      prev.flash?.kind !== next.flash?.kind ||
      prev.ending?.id !== next.ending?.id ||
      prev.ending?.kind !== next.ending?.kind ||
      prev.ending?.startedAtMs !== next.ending?.startedAtMs
  }

  dispose() {
    this.disposed = true
    if (this.baseHoldTimer) {
      clearTimeout(this.baseHoldTimer)
      this.baseHoldTimer = null
    }
    this.runningBySession.clear()
    this.runningByAgent.clear()
    this.blocked.clear()
    this.subagentIds.clear()
    this.errored.clear()
    this.auditApprovals.clear()
    this.listeners.clear()
  }
}
