import { hostname as osHostname } from 'node:os'
import { AifcNodeBridgeClient, type AifcBridgeOptions } from './bridge-client'
import { DEFAULT_IDLE_THRESHOLD_SEC, parseActiveWindow } from './idle-sensor'

export type ParsedAifcCliArgs =
  | { kind: 'help' }
  | { kind: 'error'; message: string }
  | { kind: 'bridge'; options: AifcBridgeOptions }

export function formatAifcBridgeHelp(): string {
  return [
    'Usage:',
    '  aifc-bridge bridge --gateway <ws-url> --token <token> --repo <path> [options]',
    '',
    'Options:',
    '  --gateway <url>                     AIFC Gateway Node Bridge WebSocket URL',
    '  --token <token>                     Pre-shared node registration token (or AIFC_NODE_TOKEN)',
    '  --node-id <id>                      Unique node identifier (default: aifc-node-<hostname>)',
    '  --repo <path>                       Allowed git repository root (repeatable, at least 1)',
    '  --tenant-id <uuid>                  Optional tenant ID to bind this node to',
    '  --max-slots <n>                     Maximum concurrent execution slots (default: 4)',
    '  --sandbox <seatbelt|process-guarded> Execution sandbox backend (default: seatbelt on macOS)',
    '  --idle-threshold-sec <n>            HID idle seconds required for idle_ready (default: 180)',
    '  --active-window <HH:MM-HH:MM>       Optional local time window allowed for background runs',
    '  --preempt-on-user-active            Yield idle-priority tasks on user activity (default: on)',
    '  --no-preempt-on-user-active         Disable user-activity preemption for idle tasks',
    '  -h, --help                          Show this help message',
    ''
  ].join('\n')
}

function readFlagValue(
  argv: readonly string[],
  index: number,
  flagName: string
): { value: string; nextIndex: number } | { error: string } {
  const current = argv[index] ?? ''
  const eqIndex = current.indexOf('=')
  if (eqIndex !== -1) {
    const inlineValue = current.slice(eqIndex + 1).trim()
    return inlineValue
      ? { value: inlineValue, nextIndex: index }
      : { error: `Missing value for ${flagName}` }
  }
  const next = argv[index + 1]
  return !next || next.startsWith('-')
    ? { error: `Missing value for ${flagName}` }
    : { value: next, nextIndex: index + 1 }
}

function parsePreemptBool(
  arg: string
): { ok: true; value: boolean } | { ok: false; error: string } {
  const eqIndex = arg.indexOf('=')
  if (eqIndex === -1) {
    return { ok: true, value: true }
  }
  const raw = arg
    .slice(eqIndex + 1)
    .trim()
    .toLowerCase()
  if (raw === 'true' || raw === '1') {
    return { ok: true, value: true }
  }
  if (raw === 'false' || raw === '0') {
    return { ok: true, value: false }
  }
  return { ok: false, error: `--preempt-on-user-active expects true or false, got: ${raw}` }
}

type DraftBridgeFlags = {
  gatewayUrl: string
  token: string
  nodeId: string
  tenantId?: string
  maxSlots: number
  sandboxBackend?: 'seatbelt' | 'process-guarded'
  idleThresholdSec: number
  activeWindow?: string
  preemptOnUserActive: boolean
  repoRoots: string[]
}

function applyValueFlag(flag: string, value: string, draft: DraftBridgeFlags): string | null {
  switch (flag) {
    case '--gateway':
      draft.gatewayUrl = value
      return null
    case '--token':
      draft.token = value
      return null
    case '--node-id':
      draft.nodeId = value
      return null
    case '--repo':
      draft.repoRoots.push(value)
      return null
    case '--tenant-id':
      draft.tenantId = value
      return null
    case '--max-slots': {
      const n = Number.parseInt(value, 10)
      if (!Number.isInteger(n) || n < 1 || String(n) !== value.trim()) {
        return `--max-slots must be a positive integer, got: ${value}`
      }
      draft.maxSlots = n
      return null
    }
    case '--sandbox':
      if (value !== 'seatbelt' && value !== 'process-guarded') {
        return `--sandbox must be "seatbelt" or "process-guarded", got: ${value}`
      }
      draft.sandboxBackend = value
      return null
    case '--idle-threshold-sec': {
      const n = Number.parseInt(value, 10)
      if (!Number.isInteger(n) || n < 0 || String(n) !== value.trim()) {
        return `--idle-threshold-sec must be a non-negative integer, got: ${value}`
      }
      draft.idleThresholdSec = n
      return null
    }
    case '--active-window':
      try {
        draft.activeWindow = parseActiveWindow(value).raw
        return null
      } catch (err) {
        return err instanceof Error ? err.message : String(err)
      }
    default:
      return `Unknown option: ${flag}`
  }
}

const VALUE_FLAGS = new Set([
  '--gateway',
  '--token',
  '--node-id',
  '--repo',
  '--tenant-id',
  '--max-slots',
  '--sandbox',
  '--idle-threshold-sec',
  '--active-window'
])

export function parseAifcCliArgs(argv: readonly string[], cwd: string): ParsedAifcCliArgs {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    return { kind: 'help' }
  }
  if (argv[0] !== 'bridge') {
    return {
      kind: 'error',
      message: `Unknown aifc subcommand: ${argv[0]}. Expected "aifc-bridge" ("bridge").`
    }
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    return { kind: 'help' }
  }

  const draft: DraftBridgeFlags = {
    gatewayUrl: '',
    token: process.env.AIFC_NODE_TOKEN?.trim() ?? '',
    nodeId: '',
    maxSlots: 4,
    idleThresholdSec: DEFAULT_IDLE_THRESHOLD_SEC,
    preemptOnUserActive: true,
    repoRoots: []
  }

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    if (flag === '--preempt-on-user-active') {
      const parsed = parsePreemptBool(arg)
      if (!parsed.ok) {
        return { kind: 'error', message: parsed.error }
      }
      draft.preemptOnUserActive = parsed.value
    } else if (flag === '--no-preempt-on-user-active') {
      draft.preemptOnUserActive = false
    } else if (VALUE_FLAGS.has(flag)) {
      const read = readFlagValue(argv, i, flag)
      if ('error' in read) {
        return { kind: 'error', message: read.error }
      }
      const err = applyValueFlag(flag, read.value, draft)
      if (err) {
        return { kind: 'error', message: err }
      }
      i = read.nextIndex
    } else {
      return { kind: 'error', message: `Unknown option: ${arg}` }
    }
  }

  if (!draft.gatewayUrl || !/^wss?:\/\//i.test(draft.gatewayUrl)) {
    return { kind: 'error', message: 'Missing or invalid --gateway <ws://...|wss://...> URL.' }
  }
  if (!draft.token) {
    return {
      kind: 'error',
      message: 'Missing --token <token> (or AIFC_NODE_TOKEN environment variable).'
    }
  }
  if (draft.repoRoots.length === 0) {
    return {
      kind: 'error',
      message: 'At least one --repo <path> repository root whitelist argument is required.'
    }
  }

  const host = osHostname()
  return {
    kind: 'bridge',
    options: {
      gatewayUrl: draft.gatewayUrl,
      token: draft.token,
      nodeId: draft.nodeId || `aifc-node-${host}`,
      ...(draft.tenantId ? { tenantId: draft.tenantId } : {}),
      hostname: host,
      repoRoots: draft.repoRoots,
      cwd,
      maxSlots: draft.maxSlots,
      idleThresholdSec: draft.idleThresholdSec,
      ...(draft.activeWindow ? { activeWindow: draft.activeWindow } : {}),
      preemptOnUserActive: draft.preemptOnUserActive,
      ...(draft.sandboxBackend ? { sandboxBackend: draft.sandboxBackend } : {})
    }
  }
}

export async function runAifcCli(argv: readonly string[], cwd: string): Promise<void> {
  const parsed = parseAifcCliArgs(argv, cwd)
  if (parsed.kind === 'help') {
    process.stdout.write(formatAifcBridgeHelp())
    return
  }
  if (parsed.kind === 'error') {
    process.stderr.write(`Error: ${parsed.message}\n\n${formatAifcBridgeHelp()}`)
    process.exitCode = 1
    return
  }

  let client: AifcNodeBridgeClient
  try {
    client = new AifcNodeBridgeClient({
      ...parsed.options,
      onLog: (level, message) => {
        const stream = level === 'error' ? process.stderr : process.stdout
        stream.write(`[aifc-bridge:${level}] ${message}\n`)
      }
    })
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
    return
  }

  await new Promise<void>((resolve) => {
    let shuttingDown = false
    const onSignal = (): void => {
      if (!shuttingDown) {
        shuttingDown = true
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
        void client.stop().finally(() => resolve())
      }
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
    client.start()
  })
}
