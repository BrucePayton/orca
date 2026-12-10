import { comparablePath } from './agent-command-line-entrypoint'

// dsh-TUI 0.19+ runs this in-process host entry under Node, so macOS and Windows keep the process named node/node.exe.
export const DSH_TUI_HOST_ENTRYPOINT_PATTERN =
  /(?:^|\/)node_modules\/@deepseek-harness-tui\/dsh-tui\/lib\/types\/dsh-adapter\/host-entry\.js$/

export function isDshTuiHostEntrypoint(token: string): boolean {
  return DSH_TUI_HOST_ENTRYPOINT_PATTERN.test(comparablePath(token))
}
