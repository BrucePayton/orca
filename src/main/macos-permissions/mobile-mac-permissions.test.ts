import { once } from 'node:events'
import { createConnection, createServer, type Socket } from 'node:net'
import { describe, expect, it } from 'vitest'
import { MacPermissionLedger } from './mobile-mac-permission-ledger'
import { MacPermissionScreen, type ScreenOwner } from './mobile-mac-screen'

const time = '2026-12-28 18:13:29.382954-0800'
const prompt =
  'AUTHREQ_PROMPTING: msgID=9817.17, service=kTCCServiceSystemPolicyAppData, subject=Sub:{com.stablyai.orca}Resp:{TCCDProcess: identifier=com.stablyai.orca, pid=77029, auid=501, euid=501, responsible_path=/private/hidden, binary_path=/bin/zsh},'
const denied = 'AUTHREQ_RESULT: msgID=9817.17, authValue=0, authReason=2,'

function event(eventMessage: string, processID = 450, timestamp = time): string {
  return JSON.stringify({
    processImagePath: '/System/Library/PrivateFrameworks/TCC.framework/Support/tccd',
    processID,
    eventMessage,
    timestamp
  })
}

describe('Mac permission events crossing the phone boundary', () => {
  it('exposes only an Orca request for this login and correlates by daemon, id and time', () => {
    const ledger = new MacPermissionLedger(501)
    ledger.consume(event(prompt.replace('auid=501', 'auid=502')))
    ledger.consume(event(prompt.replace('identifier=com.stablyai.orca', 'identifier=other')))
    ledger.consume(event(prompt).replace('/System/Library', '/tmp'))
    expect(ledger.list()).toEqual([])
    ledger.consume(event(prompt))
    ledger.consume(event(denied, 451))
    ledger.consume(event(denied.replace('9817.17', '9817.18')))
    ledger.consume(event(denied, 450, '2026-12-28 18:13:28.330000-0800'))
    expect(ledger.list()).toEqual([
      {
        id: expect.any(String),
        at: Date.UTC(2026, 11, 29, 2, 13, 29, 382),
        state: 'pending',
        resource: 'appData',
        tool: 'zsh'
      }
    ])
    const [row] = ledger.list()
    ledger.consume(event(denied))
    ledger.consume(event(prompt))
    expect(ledger.list()).toEqual([{ ...row, state: 'denied' }])
    expect(ledger.pending(row.id, row.at + 1)).toBe(false)
  })

  it('never grants a screen session for a stale prompt, even before the next poll', () => {
    const ledger = new MacPermissionLedger(501)
    ledger.consume(event(prompt))
    const [row] = ledger.list()
    const later = row.at + 900_000
    expect(ledger.pending(row.id, later)).toBe(false)
    ledger.expire(later)
    expect(ledger.list()[0].state).toBe('expired')
    ledger.expire(later + 30_000)
    expect(ledger.list()).toEqual([])
  })
})

const owner: ScreenOwner = {
  device: 'phone',
  connection: 'current',
  onDisconnect: () => () => {}
}

async function withAppleEndpoint(
  exercise: (context: {
    screen: MacPermissionScreen
    sessionId: string
    peer: Socket
    settle: () => void
  }) => Promise<void>
): Promise<void> {
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  if (!address || typeof address === 'string') {
    throw new Error('missing loopback port')
  }
  let active = true
  const subscribers = new Set<() => void>()
  const screen = new MacPermissionScreen(
    {
      pending: (id) => active && id === 'current',
      subscribe: (listener) => {
        subscribers.add(listener)
        return () => subscribers.delete(listener)
      }
    },
    async () => true,
    () => createConnection(address.port, '127.0.0.1')
  )
  const settle = () => {
    active = false
    for (const listener of subscribers) {
      listener()
    }
  }
  let peer: Socket | undefined
  try {
    const accepted = once(listener, 'connection')
    const opened = await screen.exchange(owner, { action: 'open', noticeId: 'current' })
    if (opened.kind !== 'open') {
      throw new Error('expected an open session')
    }
    const [socket] = await accepted
    peer = socket
    await exercise({ screen, sessionId: opened.sessionId, peer: socket, settle })
  } finally {
    settle()
    peer?.destroy()
    listener.close()
  }
}

describe('Mac screen session isolation', () => {
  it('binds reads to one phone connection and releases the pending read on resolution', async () => {
    await withAppleEndpoint(async ({ screen, sessionId, peer, settle }) => {
      const read = { action: 'read', sessionId, sequence: 0 } as const
      peer.write('RFB 003.889\n')
      expect(await screen.exchange({ ...owner, device: 'another' }, read)).toEqual({
        kind: 'closed'
      })
      expect(await screen.exchange({ ...owner, connection: 'old' }, read)).toEqual({
        kind: 'closed'
      })
      expect(await screen.exchange(owner, read)).toEqual({
        kind: 'data',
        bytes: 'UkZCIDAwMy44ODkK'
      })
      const pending = screen.exchange(owner, { ...read, sequence: 1 })
      settle()
      expect(await pending).toEqual({ kind: 'closed' })
      expect(await screen.exchange(owner, { action: 'open', noticeId: 'current' })).toEqual({
        kind: 'closed'
      })
    })
  })

  it('offers only Apple authentication and rejects a legacy selection', async () => {
    await withAppleEndpoint(async ({ screen, sessionId, peer }) => {
      peer.write('RFB 003.889\n')
      await screen.exchange(owner, { action: 'read', sessionId, sequence: 0 })
      const write = { action: 'write', sessionId, sequence: 0, bytes: 'UkZCIDAwMy4wMDgK' } as const
      const version = once(peer, 'data')
      await screen.exchange(owner, write)
      expect((await version)[0].toString()).toBe('RFB 003.008\n')
      peer.write(Buffer.from([3, 1, 2, 30]))
      expect(await screen.exchange(owner, { action: 'read', sessionId, sequence: 1 })).toEqual({
        kind: 'data',
        bytes: 'AR4='
      })
      expect(await screen.exchange(owner, { ...write, sequence: 1, bytes: 'Ag==' })).toEqual({
        kind: 'closed'
      })
    })
  })
})
