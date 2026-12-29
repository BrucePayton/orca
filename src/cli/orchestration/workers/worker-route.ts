import {
  nativeChatPreferenceFor,
  type NativeChatDefaultSettings
} from '../../../shared/agent-launch/choices/structured-native-chat-launch-route'
import type { AgentListResult } from '../../../shared/agent-conversations/agent-conversation-contracts'
import { readLaunchModels } from '../../agents/agent-models'
import { getPresentNonBlankStringFlag } from '../../arguments/flags'
import type { HandlerContext } from '../../dispatch/dispatch'
import { RuntimeClientError } from '../../runtime/connection/types'
import {
  resolveCoordinatorTerminalHandle,
  runScopedSessionCaller
} from '../identity/terminal-identity'
import { getOptionalPositiveIntegerValueFlag } from '../numeric-flags'
import type { TaskListResult } from '../tasks/task-agent-views'
import {
  workerRule,
  routeCandidates,
  selectWorkerModel,
  type Quotas
} from './worker-routing-policy'
import type { WorkerListResult } from './worker-view-results'
import { readWorkerDetail } from './worker-usage'

function invalid(message: string): never {
  throw new RuntimeClientError('invalid_argument', message)
}

async function routeTask(ctx: HandlerContext, task: string) {
  const { flags, client, cwd } = ctx
  const run = getPresentNonBlankStringFlag(flags, 'run')
  const callerTerminalHandle = run
    ? runScopedSessionCaller(flags)
    : await resolveCoordinatorTerminalHandle(flags, cwd, client)
  const { result } = await client.call<TaskListResult>('orchestration.taskList', {
    run,
    callerTerminalHandle
  })
  const row = result.tasks.find((t) => t.id === task)
  if (!row) {
    invalid('Cannot route a task outside the selected Run.')
  }
  return { text: row.task_title || row.spec, run: result.runId ?? run }
}

async function recentPerformance(
  ctx: HandlerContext,
  run: string | undefined,
  task: string | undefined
) {
  if (!run && !task) {
    return { failures: [], history: [] }
  }
  const { client } = ctx
  const {
    result: { workers }
  } = await client.call<WorkerListResult>('orchestration.workerList', {
    run,
    paginate: true,
    limit: 100
  })
  const recent = workers.filter((w) => w.taskId === task).slice(0, 2)
  const sample = workers
    .filter((w) => w.workerState === 'succeeded' || w.workerState === 'failed')
    .slice(0, 6)
  const records = await Promise.all(
    [...new Set([...recent, ...sample])].map((w) => readWorkerDetail(client, w))
  )
  const failures =
    recent.length === 2 && recent.every((w) => w.workerState === 'failed')
      ? records.slice(0, 2).map((w) => w.agent)
      : []
  return {
    failures,
    history: records.filter((row) => sample.some((w) => w.dispatchId === row.dispatchId))
  }
}

export async function planWorker(
  ctx: HandlerContext,
  task: string | undefined,
  spec: string | undefined,
  title: string | undefined
) {
  const { flags, client } = ctx
  const role = getPresentNonBlankStringFlag(flags, 'role')
  if (!role) {
    invalid('--dry-run and --context-tokens require --role.')
  }
  if (Boolean(task) === Boolean(spec?.trim())) {
    invalid('Routing requires exactly one --spec or --task.')
  }
  for (const flag of ['terminal', 'retry-of', 'retry-request', 'model', 'effort', 'on']) {
    if (flags.has(flag)) {
      invalid(
        `Use --${flag} without --role. Routing only selects new launches on the connected runtime.`
      )
    }
  }
  const pinned = getPresentNonBlankStringFlag(flags, 'agent')
  const contextTokens = getOptionalPositiveIntegerValueFlag(flags, 'context-tokens')
  const { text, run } = task
    ? await routeTask(ctx, task)
    : { text: title || spec || '', run: getPresentNonBlankStringFlag(flags, 'run') }
  const rule = workerRule(role, text)
  const [history, accounts, activity, settings] = await Promise.all([
    recentPerformance(ctx, run, task),
    client.call<{ rateLimits: Quotas }>('accounts.list', { refreshUsage: false }),
    client.call<AgentListResult>('agent.list', { state: 'working' }),
    client.call<{ settings: NativeChatDefaultSettings }>('settings.get').catch(() => null)
  ])
  const candidates = routeCandidates(rule, {
    quotas: accounts.result.rateLimits,
    active: activity.result.agents.flatMap((a) =>
      a.agent && a.state === 'working' ? [a.agent] : []
    ),
    now: Date.now(),
    chat: nativeChatPreferenceFor(settings?.result.settings, 'dsh'),
    pinned,
    ...history,
    contextTokens
  })
  const catalogFlags = new Map(flags)
  if (['new-child', 'new-top-level'].includes(String(flags.get('worktree')))) {
    catalogFlags.delete('worktree')
  }
  const advice: string[] = []
  if (contextTokens && contextTokens > 150000) {
    advice.push('Compact or hand off context before launch.')
  }
  if (activity.result.truncated) {
    advice.push('Active agent counts are lower bounds.')
  }
  for (const candidate of candidates) {
    if (candidate.blocked) {
      continue
    }
    const { agent, effort } = candidate
    try {
      const catalog = await readLaunchModels({ ...ctx, flags: catalogFlags }, agent)
      if (
        catalog._meta.runtimeId !== accounts._meta.runtimeId ||
        activity._meta.runtimeId !== accounts._meta.runtimeId
      ) {
        throw new RuntimeClientError(
          'runtime_unavailable',
          'Runtime changed during model selection.'
        )
      }
      const selection = selectWorkerModel(rule, agent, effort, catalog.result.models)
      if (selection) {
        if (candidate.usedPercent === null) {
          advice.push('No fresh percentage quota for the selected agent.')
        }
        return {
          id: accounts.id,
          ok: true as const,
          _meta: accounts._meta,
          result: { role: rule.role, ...selection, candidates, advice }
        }
      }
      candidate.reasons.push('no matching model or effort')
    } catch (error) {
      if (
        !(error instanceof RuntimeClientError) ||
        ![
          'model_catalog_unavailable',
          'model_catalog_timeout',
          'agent_unconfigured',
          'agent_disabled'
        ].includes(error.code)
      ) {
        throw error
      }
      candidate.reasons.push(error.code)
    }
    candidate.blocked = true
  }
  throw new RuntimeClientError(
    'invalid_argument',
    `No eligible model for ${rule.role}. ${candidates.map((c) => `${c.agent} ${c.reasons.join(', ')}`).join('. ')} Check agent availability or choose an explicit launch.`
  )
}
