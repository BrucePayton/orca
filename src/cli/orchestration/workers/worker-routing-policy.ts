import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import type { AgentSessionModelOption } from '../../../shared/agent-session/options/model-catalog/agent-session-model-option'
import { RuntimeClientError } from '../../runtime/connection/types'

type Agent = 'antigravity' | 'codex' | 'dsh'
type Effort = 'low' | 'medium' | 'high'
type Rule = { role: string; match: RegExp; agents: Agent[]; effort: Effort }
const verify: Agent[] = ['codex', 'antigravity']
const develop: Agent[] = ['antigravity', 'codex']
const routine: Agent[] = ['dsh', 'codex', 'antigravity']
const rules: Rule[] = [
  { role: 'review', match: /评审|审查|审计|\b(review|audit)\b/i, agents: verify, effort: 'high' },
  {
    role: 'architecture',
    match: /架构|契约设计|技术方案|\b(architecture|architect|design)\b/i,
    agents: develop,
    effort: 'high'
  },
  {
    role: 'analysis',
    match: /需求分析|根因|分析(?!日志)|调研|\b(investigate|research|analy[sz]e)\b/i,
    agents: develop,
    effort: 'medium'
  },
  { role: 'fix', match: /修复|修正|\b(fix|debug|repair)\b/i, agents: verify, effort: 'medium' },
  {
    role: 'implementation',
    match: /实现|开发|重构|\b(implement|build|refactor)\b/i,
    agents: develop,
    effort: 'medium'
  },
  {
    role: 'acceptance',
    match: /验收|端到端|\b(e2e|acceptance|verify)\b/i,
    agents: ['codex', 'dsh'],
    effort: 'medium'
  },
  { role: 'test', match: /单测|测试|\b(tests?|testing)\b/i, agents: routine, effort: 'medium' },
  { role: 'docs', match: /文档|\b(docs?|documentation|readme)\b/i, agents: routine, effort: 'low' },
  { role: 'logs', match: /日志|\blogs?\b/i, agents: routine, effort: 'low' },
  {
    role: 'release',
    match: /发布|提交|\b(release|commit|publish)\b/i,
    agents: ['codex', 'dsh'],
    effort: 'low'
  }
]

export function workerRule(role: string, text: string) {
  const sample = text.slice(0, 2048)
  const rule =
    role === 'auto' ? rules.find((r) => r.match.test(sample)) : rules.find((r) => r.role === role)
  if (!rule && role !== 'auto') {
    throw new RuntimeClientError(
      'invalid_argument',
      `Expected --role auto or ${rules.map((r) => r.role).join(', ')}`
    )
  }
  const selected: Rule = rule ?? { role: 'general', agents: verify, effort: 'medium', match: /.*/ }
  const complex = /复杂|跨仓库|并发|迁移|\b(complex|migration|concurrency|cross-repo)\b/i.test(
    sample
  )
  return {
    ...selected,
    effort: complex && selected.effort === 'medium' ? ('high' as const) : selected.effort
  }
}

export type Quotas = Partial<Record<'antigravity' | 'codex' | 'deepseek', ProviderRateLimits>>
function freshLimits(limits: ProviderRateLimits | undefined, now: number) {
  if (
    !limits ||
    limits.status !== 'ok' ||
    limits.error ||
    !Number.isFinite(limits.updatedAt) ||
    now - limits.updatedAt > 15 * 60_000 ||
    limits.updatedAt > now + 60_000
  ) {
    return null
  }
  return limits
}

export function quotaUsed(snapshot: ProviderRateLimits | undefined, now: number) {
  const limits = freshLimits(snapshot, now)
  if (!limits) {
    return null
  }
  if (limits.provider === 'deepseek') {
    return limits.prepaidBalance?.available === false ? 100 : null
  }
  const gemini = limits.buckets?.filter((b) => b.id?.startsWith('gemini-'))
  const windows =
    limits.provider === 'antigravity' && gemini?.length
      ? gemini
      : [limits.session, limits.weekly, limits.monthly]
  const values = windows.flatMap((w) =>
    w &&
    (w.resetsAt == null || w.resetsAt > now) &&
    Number.isFinite(w.usedPercent) &&
    w.usedPercent >= 0
      ? [w.usedPercent]
      : []
  )
  return values.length ? Math.max(...values) : null
}

export function routeCandidates(
  rule: Rule,
  input: {
    quotas: Quotas
    active: string[]
    now: number
    chat: boolean
    pinned?: string
    failures: string[]
    history?: { role: string | null; agent: string; state: string }[]
    contextTokens?: number
  }
) {
  const critical = ['architecture', 'acceptance', 'review'].includes(rule.role)
  return rule.agents
    .flatMap((agent, index) => {
      if (input.pinned && input.pinned !== agent) {
        return []
      }
      const limits = input.quotas[agent === 'dsh' ? 'deepseek' : agent]
      const used = quotaUsed(limits, input.now)
      const working = input.active.filter((a) => a === agent).length
      const reasons: string[] = []
      let priority = index
      let effort = rule.effort
      let blocked = false
      if (
        agent === 'dsh' &&
        (!input.chat || freshLimits(limits, input.now)?.prepaidBalance?.available !== true)
      ) {
        blocked = true
        reasons.push('DeepSeek needs Chat and an available balance')
      }
      if (used !== null && (used >= 100 || (used >= 85 && !critical))) {
        blocked = true
        reasons.push('quota reserve')
      }
      if (working >= 5) {
        blocked = true
        reasons.push('five active agents')
      }
      if (used !== null && used >= 70) {
        priority += 10
        reasons.push('quota pressure')
      }
      if (working >= 3 && working < 5) {
        priority += 4
        reasons.push('busy provider')
      }
      const sample =
        input.history?.filter((row) => row.role === rule.role && row.agent === agent) ?? []
      if (
        sample.length >= 3 &&
        sample.filter((row) => row.state === 'failed').length * 2 >= sample.length
      ) {
        priority += 3
        reasons.push('at least half of recent same-role attempts failed')
      }
      if (input.failures.length === 2 && input.failures.every((a) => a === agent)) {
        priority += 20
        reasons.push('two previous failures')
      }
      if (!critical && ((used ?? 0) >= 50 || (input.contextTokens ?? 0) > 150000)) {
        effort = effort === 'high' ? 'medium' : 'low'
        reasons.push('reduced effort')
      }
      return [{ agent, effort, usedPercent: used, working, blocked, priority, reasons }]
    })
    .sort((a, b) => a.priority - b.priority)
}

export function selectWorkerModel(
  rule: Rule,
  agent: Agent,
  effort: Effort,
  models: AgentSessionModelOption[]
) {
  const available = models.filter((m) => !m.runningOnly)
  const family = rule.role === 'implementation' || rule.role === 'fix' ? 'carbon' : 'neon'
  const model =
    agent === 'antigravity'
      ? available.find(
          (m) => m.id.includes(family) && m.id.startsWith('gemini') && !m.levelVariants
        )
      : available.find((m) => m.isDefault)
  if (!model) {
    return undefined
  }
  const levels = ['low', 'medium', 'high']
  const selected = levels
    .slice(0, levels.indexOf(effort) + 1)
    .toReversed()
    .find((level) => model.efforts.some((e) => e.value === level))
  if (!selected && model.efforts.length) {
    return undefined
  }
  return { agent, model: model.id, effort: selected }
}
