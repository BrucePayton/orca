import { describe, expect, it } from 'vitest'
import { recognizeAgentProcessFromCommandLine } from './agent-process-recognition'
import { isDshNonInteractiveCommand } from './dsh-launch-command'

describe('dsh-tui host-entry process recognition', () => {
  it('recognizes in-process dsh-TUI host-entry.js across POSIX and Windows', () => {
    expect(
      recognizeAgentProcessFromCommandLine(
        '/opt/homebrew/Cellar/node/26.5.0/bin/node /Users/dev/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui/lib/types/dsh-adapter/host-entry.js web'
      )
    ).toEqual({ agent: 'dsh', processName: 'dsh-tui' })

    expect(
      recognizeAgentProcessFromCommandLine(
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\dev\\.dsh\\profiles\\dsh-tui\\node_modules\\@deepseek-harness-tui\\dsh-tui\\lib\\types\\dsh-adapter\\host-entry.js" --continue'
      )
    ).toEqual({ agent: 'dsh', processName: 'dsh-tui' })

    expect(
      recognizeAgentProcessFromCommandLine(
        '/usr/local/bin/node /srv/app/node_modules/other-pkg/lib/types/dsh-adapter/host-entry.js'
      )
    ).toBeNull()
  })

  it('treats the host entry as interactive even when the workspace folder is named like a headless profile', () => {
    const hostEntry =
      '/Users/dev/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui/lib/types/dsh-adapter/host-entry.js'
    expect(isDshNonInteractiveCommand(['/usr/local/bin/node', hostEntry, 'web'])).toBe(false)
    expect(
      isDshNonInteractiveCommand([
        '/usr/local/bin/node',
        '/srv/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
        'web'
      ])
    ).toBe(true)
  })
})
