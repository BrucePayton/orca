import { hostname as osHostname } from 'node:os'
import { AifcNodeBridgeClient, type AifcBridgeOptions } from './bridge-client'

export type ParsedAifcCliArgs =
  | { kind: 'help' }
  | { kind: 'error'; message: string }
  | { kind: 'bridge'; options: AifcBridgeOptions }

export function formatAifcBridgeHelp(): string {
  return [
    'Usage:',
    '  orca aifc bridge --gateway <ws-url> --token <token> --repo <path> [options]',
    '',
    'Options:',
    '  --gateway <url>                     AIFC Gateway Node Bridge WebSocket URL',
    '                                      (e.g. ws://127.0.0.1:3001/ws/node-bridge)',
    '  --token <token>                     Pre-shared node registration token (or AIFC_NODE_TOKEN)',
    '  --node-id <id>                      Unique node identifier (default: orca-<hostname>)',
    '  --repo <path>                       Allowed git repository root (repeatable, at least 1)',
    '  --tenant-id <uuid>                  Optional tenant ID to bind this node to',
    '  --max-slots <n>                     Maximum concurrent execution slots (default: 4)',
    '  --sandbox <seatbelt|process-guarded> Execution sandbox backend (default: seatbelt on macOS)',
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
    if (!inlineValue) {
      return { error: `Missing value for ${flagName}` }
    }
    return { value: inlineValue, nextIndex: index }
  }
  const next = argv[index + 1]
  if (!next || next.startsWith('-')) {
    return { error: `Missing value for ${flagName}` }
  }
  return { value: next, nextIndex: index + 1 }
}

export function parseAifcCliArgs(argv: readonly string[], cwd: string): ParsedAifcCliArgs {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    return { kind: 'help' }
  }
  if (argv[0] !== 'bridge') {
    return {
      kind: 'error',
      message: `Unknown aifc subcommand: ${argv[0]}. Expected "orca aifc bridge".`
    }
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    return { kind: 'help' }
  }

  let gatewayUrl = ''
  let token = process.env.AIFC_NODE_TOKEN?.trim() ?? ''
  let nodeId = ''
  let tenantId: string | undefined
  let maxSlots = 4
  let sandboxBackend: 'seatbelt' | 'process-guarded' | undefined
  const repoRoots: string[] = []

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    switch (flag) {
      case '--gateway': {
        const read = readFlagValue(argv, i, '--gateway')
        if ('error' in read) {
          return { kind: 'error', message: read.error }
        }
        gatewayUrl = read.value
        i = read.nextIndex
        break
      }
      case '--token': {
        const read = readFlagValue(argv, i, '--token')
        if ('error' in read) {
          return { kind: 'error', message: read.error }
        }
        token = read.value
        i = read.nextIndex
        break
      }
      case '--node-id': {
        const read = readFlagValue(argv, i, '--node-id')
        if ('error' in read) {
          return { kind: 'error', message: read.error }
        }
        nodeId = read.value
        i = read.nextIndex
        break
      }
      case '--repo': {
        const read = readFlagValue(argv, i, '--repo')
        if ('error' in read) {
          return { kind: 'error', message: read.error }
        }
        repoRoots.push(read.value)
        i = read.nextIndex
        break
      }
      case '--tenant-id': {
        const read = readFlagValue(argv, i, '--tenant-id')
        if ('error' in read) {
          return { kind: 'error', message: read.error }
        }
        tenantId = read.value
        i = read.nextIndex
        break
      }
      case '--max-slots': {
        const read = readFlagValue(argv, i, '--max-slots')
        if ('error' in read) {
          return { kind: 'error', message: read.error }
        }
        const parsed = Number.parseInt(read.value, 10)
        if (!Number.isInteger(parsed) || parsed < 1) {
          return {
            kind: 'error',
            message: `--max-slots must be a positive integer, got: ${read.value}`
          }
        }
        maxSlots = parsed
        i = read.nextIndex
        break
      }
      case '--sandbox': {
        const read = readFlagValue(argv, i, '--sandbox')
        if ('error' in read) {
          return { kind: 'error', message: read.error }
        }
        if (read.value !== 'seatbelt' && read.value !== 'process-guarded') {
          return {
            kind: 'error',
            message: `--sandbox must be "seatbelt" or "process-guarded", got: ${read.value}`
          }
        }
        sandboxBackend = read.value
        i = read.nextIndex
        break
      }
      default:
        return { kind: 'error', message: `Unknown option: ${arg}` }
    }
  }

  if (!gatewayUrl || !/^wss?:\/\//i.test(gatewayUrl)) {
    return {
      kind: 'error',
      message: 'Missing or invalid --gateway <ws://...|wss://...> URL.'
    }
  }
  if (!token) {
    return {
      kind: 'error',
      message: 'Missing --token <token> (or AIFC_NODE_TOKEN environment variable).'
    }
  }
  if (repoRoots.length === 0) {
    return {
      kind: 'error',
      message: 'At least one --repo <path> repository root whitelist argument is required.'
    }
  }

  const host = osHostname()
  return {
    kind: 'bridge',
    options: {
      gatewayUrl,
      token,
      nodeId: nodeId || `orca-${host}`,
      ...(tenantId ? { tenantId } : {}),
      hostname: host,
      repoRoots,
      cwd,
      maxSlots,
      ...(sandboxBackend ? { sandboxBackend } : {})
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
        stream.write(`[orca-aifc:${level}] ${message}\n`)
      }
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`Error: ${message}\n`)
    process.exitCode = 1
    return
  }

  await new Promise<void>((resolve) => {
    let shuttingDown = false
    const onSignal = (): void => {
      if (shuttingDown) {
        return
      }
      shuttingDown = true
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      void client.stop().finally(() => resolve())
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
    client.start()
  })
}
