import { randomUUID } from 'node:crypto'
import {
  MAX_MAC_NOTICES,
  type MacPermissionNotice
} from '../../shared/remote-runtime/relay/mobile-mac-permission-contract'
import { isOrcaAttributedPrompt, parseTccPromptEvent } from './macos-tcc-prompt-watch'

export const LOOKBACK_MINUTES = 15
const PENDING_MS = LOOKBACK_MINUTES * 60_000
const SETTLED_MS = 30_000
const resources = new Map<string, MacPermissionNotice['resource']>([
  ['kTCCServiceSystemPolicyAppData', 'appData'],
  ['kTCCServiceSystemPolicyAllFiles', 'allFiles'],
  ['kTCCServiceSystemPolicyDocumentsFolder', 'documents'],
  ['kTCCServiceSystemPolicyDesktopFolder', 'desktop'],
  ['kTCCServiceSystemPolicyDownloadsFolder', 'downloads']
])
const tools = new Map<string, MacPermissionNotice['tool']>([
  ['/bin/zsh', 'zsh'],
  ['/bin/bash', 'bash'],
  ['/usr/bin/find', 'find'],
  ['/bin/ls', 'ls']
])

type RecordLine = {
  processID?: unknown
  processImagePath?: unknown
  eventMessage?: unknown
  timestamp?: unknown
}

function parseLine(line: string): RecordLine | null {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

// Match only Apple's tccd and this login. Never pass log text, file paths or process IDs to a phone.
export class MacPermissionLedger {
  private readonly rows = new Map<string, MacPermissionNotice>()

  constructor(private readonly uid: number) {}

  consume(line: string): boolean {
    const record = parseLine(line)
    if (
      !record ||
      record.processImagePath !== '/System/Library/PrivateFrameworks/TCC.framework/Support/tccd' ||
      typeof record.processID !== 'number' ||
      typeof record.timestamp !== 'string' ||
      typeof record.eventMessage !== 'string'
    ) {
      return false
    }
    const message = record.eventMessage
    const msg = /^AUTHREQ_(PROMPTING|RESULT): msgID=(\d+\.\d+),/.exec(message)
    const at = Date.parse(record.timestamp.replace(' ', 'T'))
    if (!msg || !Number.isFinite(at)) {
      return false
    }
    const key = [record.processID, msg[2]].join('/')
    const existing = this.rows.get(key)
    if (msg[1] === 'RESULT') {
      if (!existing || existing.state !== 'pending' || at < existing.at) {
        return false
      }
      const value = /\bauthValue=(\d+),/.exec(message)?.[1]
      const state = value === '2' ? 'allowed' : value === '0' ? 'denied' : 'ended'
      this.rows.set(key, { ...existing, state, at })
      return true
    }
    const prompt = parseTccPromptEvent(message)
    const owner = /Resp:\{TCCDProcess:[^}]*?\bauid=(\d+),/.exec(message)
    if (!prompt || !isOrcaAttributedPrompt(prompt) || Number(owner?.[1]) !== this.uid) {
      return false
    }
    const resource = resources.get(prompt.service)
    if (!resource || (existing && at <= existing.at)) {
      return false
    }
    const tool = tools.get(prompt.binaryPath ?? '')
    this.rows.delete(key)
    this.rows.set(key, {
      id: randomUUID(),
      resource,
      state: 'pending',
      at,
      ...(tool ? { tool } : {})
    })
    if (this.rows.size > MAX_MAC_NOTICES) {
      const oldest = this.rows.keys().next().value
      if (oldest) {
        this.rows.delete(oldest)
      }
    }
    return true
  }

  expire(now: number): boolean {
    let changed = false
    for (const [key, row] of this.rows) {
      if (row.state === 'pending') {
        if (now - row.at >= PENDING_MS) {
          this.rows.set(key, { ...row, state: 'expired', at: now })
          changed = true
        }
      } else if (now - row.at >= SETTLED_MS) {
        this.rows.delete(key)
        changed = true
      }
    }
    return changed
  }

  pending(id: string, now: number): boolean {
    return [...this.rows.values()].some(
      (row) => row.id === id && row.state === 'pending' && now - row.at < PENDING_MS
    )
  }

  list(): MacPermissionNotice[] {
    return [...this.rows.values()].sort((a, b) => b.at - a.at)
  }
}
