import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const dir = process.env.ORCA_MOBILE_DIR || join(homedir(), '.orca-mobile')
const file = join(dir, 'relay.json')
const [, , action, sshHost, origin] = process.argv
const awakeFile = join(dir, 'keep-awake')
const lidFile = join(dir, 'keep-lid-awake')
const helper = join(dir, 'orca-mobile-power')
const request = '/private/var/db/local.orca.mobile-power/request'
const route = /^[a-f0-9]{48}$/
function validate(config) {
  if (
    typeof config.sshHost !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(config.sshHost) ||
    !route.test(config.route)
  ) {
    throw new Error('Expected an SSH config alias and a generated route.')
  }
  const url = new URL(config.origin)
  if (!['ws:', 'wss:'].includes(url.protocol) || config.origin !== url.origin) {
    throw new Error('Use a WebSocket origin without a path, credentials or trailing slash.')
  }
  return config
}

function init() {
  const config = validate({ sshHost, origin, route: randomBytes(24).toString('hex') })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(config), { flag: 'wx', mode: 0o600 })
}

function probe(endpoint) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint)
    const timeout = setTimeout(() => {
      reject(new Error('WebSocket timeout'))
      socket.close()
    }, 8000)
    socket.onopen = () => {
      clearTimeout(timeout)
      socket.close()
      resolve()
    }
    socket.onerror = () => {
      clearTimeout(timeout)
      reject(new Error('WebSocket handshake failed. Check the relay, tunnel and local Orca port.'))
    }
  })
}

function runtimePort() {
  const base =
    process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : process.platform === 'win32'
        ? process.env.APPDATA
        : process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  const profile = process.env.ORCA_USER_DATA_PATH || join(base, 'orca')
  const metadata = JSON.parse(readFileSync(join(profile, 'orca-runtime.json'), 'utf8'))
  if (!Number.isSafeInteger(metadata.pid) || metadata.pid <= 0) throw new Error('Invalid Orca PID')
  process.kill(metadata.pid, 0)
  const url = new URL(metadata.transports.find((t) => t.kind === 'websocket').endpoint)
  if (
    url.protocol !== 'ws:' ||
    !['127.0.0.1', '0.0.0.0', 'localhost'].includes(url.hostname) ||
    !Number(url.port)
  ) {
    throw new Error('Orca needs a local IPv4 WebSocket listener')
  }
  return Number(url.port)
}

// Resolve the live profile for every connection so a restart cannot leave a fixed port forwarded.
function forward(socket) {
  let local
  try {
    local = createConnection(runtimePort(), '127.0.0.1')
  } catch {
    socket.destroy()
    return
  }
  const close = () => {
    socket.destroy()
    local.destroy()
  }
  for (const stream of [socket, local]) {
    stream.on('error', close)
    stream.on('close', close)
  }
  socket.pipe(local).pipe(socket)
}

function requestLid(active) {
  if (!existsSync(request)) return
  const stamp = active ? new Date() : new Date(0)
  try {
    utimesSync(request, stamp, stamp)
  } catch {
    // A missing or unwritable heartbeat expires automatically.
  }
}

function manageIdleSleep(signal) {
  if (process.platform !== 'darwin') return
  let assertion
  function refresh() {
    const lid = existsSync(lidFile)
    const idle = existsSync(awakeFile)
    let safe = false
    try {
      if ((idle || lid) && runtimePort()) {
        safe = spawnSync(helper, ['probe'], { stdio: 'ignore', timeout: 3000 }).status === 0
      }
    } catch {
      // The runtime's metadata disappears when Orca quits.
    }
    requestLid(lid && safe)
    if (!safe || !idle) {
      assertion?.kill()
    } else if (!assertion) {
      assertion = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], {
        stdio: 'ignore'
      })
      assertion.on('error', (error) => console.error('Cannot prevent idle sleep:', error.message))
      assertion.once('close', () => {
        assertion = undefined
      })
    }
  }
  refresh()
  const timer = setInterval(refresh, 5000)
  timer.unref()
  signal.addEventListener(
    'abort',
    () => {
      clearInterval(timer)
      requestLid(false)
      assertion?.kill()
    },
    { once: true }
  )
}

function lidControl() {
  if (process.platform !== 'darwin') throw new Error('Lid control requires macOS.')
  if (action === 'power-status') {
    console.log(
      'idle=%s lid=%s installed=%s',
      existsSync(awakeFile),
      existsSync(lidFile),
      existsSync(request)
    )
    for (const command of ['probe', 'status']) {
      const result = spawnSync(helper, [command], { stdio: 'inherit' })
      if (result.error) throw result.error
    }
    return
  }
  if (action === 'lid-off') {
    rmSync(lidFile, { force: true })
    requestLid(false)
    console.log('Closed-lid mode off. The separate idle setting is unchanged.')
    return
  }
  if (!existsSync(request)) {
    console.log(
      'Installing the macOS power helper. It changes system sleep while closed-lid mode is active.'
    )
    const install = spawnSync(
      '/usr/bin/sudo',
      ['/bin/bash', join(dir, 'power-admin.sh'), 'install'],
      { stdio: 'inherit' }
    )
    if (install.status !== 0)
      throw new Error('Administrator approval is required for closed-lid mode.')
  }
  if (!existsSync(lidFile)) utimesSync(request, new Date(0), new Date(0))
  writeFileSync(lidFile, '', { mode: 0o600 })
  console.log('Closed-lid mode requested. Check power-status before closing the lid.')
}

async function tunnel(alias) {
  const server = createServer(forward)
  server.maxConnections = 128
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  const stop = new AbortController()
  manageIdleSleep(stop.signal)
  let child
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      stop.abort()
      child?.kill()
      server.close()
    })
  }
  let delay = 1000
  while (!stop.signal.aborted) {
    const start = Date.now()
    child = spawn(
      'ssh',
      [
        '-NT',
        '-S',
        'none',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'BatchMode=yes',
        '-o',
        'ExitOnForwardFailure=yes',
        '-o',
        'ConnectTimeout=10',
        '-o',
        'ServerAliveInterval=20',
        '-o',
        'ServerAliveCountMax=3',
        '-R',
        '127.0.0.1:17668:127.0.0.1:' + port,
        alias
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] }
    )
    await new Promise((resolve, reject) => {
      child.once('error', (error) => {
        stop.abort()
        server.close()
        reject(error)
      })
      child.once('close', resolve)
    })
    if (stop.signal.aborted) break
    if (Date.now() - start > 60000) delay = 1000
    console.error('SSH disconnected. Retrying in %d seconds.', delay / 1000)
    await sleep(delay, undefined, { signal: stop.signal }).catch(() => {})
    delay = Math.min(30000, delay * 2)
  }
}

if (['lid-on', 'lid-off', 'power-status'].includes(action)) {
  lidControl()
  process.exit(0)
}
if (!['init', 'render', 'start', 'check', 'pair', 'awake-on', 'awake-off'].includes(action)) {
  throw new Error(
    'Use init <ssh-alias> <origin>, render, start, check, pair, awake-on, awake-off, lid-on, lid-off or power-status.'
  )
}
if (action === 'init') init()
const config = validate(JSON.parse(readFileSync(file, 'utf8')))
const endpoint = config.origin + '/orca/' + config.route
switch (action) {
  case 'init':
  case 'render': {
    const template = readFileSync(new URL('./nginx.conf', import.meta.url), 'utf8')
    writeFileSync(join(dir, 'nginx.conf'), template.replace('__ROUTE__', config.route), {
      mode: 0o600
    })
    break
  }
  case 'awake-on':
  case 'awake-off':
    if (process.platform !== 'darwin') throw new Error('Idle sleep control requires macOS.')
    if (action === 'awake-on') writeFileSync(awakeFile, '', { mode: 0o600 })
    else rmSync(awakeFile, { force: true })
    console.log(
      'Keep awake while Orca and the tunnel service run: %s (applies within 10s)',
      action === 'awake-on' ? 'on' : 'off'
    )
    break
  case 'start':
    await tunnel(config.sshHost)
    break
  case 'check':
  case 'pair': {
    await probe(endpoint)
    console.log('Orca WebSocket reachable via %s', config.origin)
    if (action === 'check') break
    const mac = '/Applications/Orca.app/Contents/Resources/bin/orca'
    const cli = process.env.ORCA_CLI || (existsSync(mac) ? mac : 'orca')
    const result = spawnSync(
      cli,
      ['pair', '--mobile', '--address', endpoint, '--environment', 'local'],
      {
        stdio: 'inherit',
        env: { ...process.env, ORCA_BACKGROUND_LAUNCH: '1' }
      }
    )
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
    break
  }
}
