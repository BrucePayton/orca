import { useTabAgent } from '@/lib/agent-session/tab-identity/use-tab-agent'
import type { PlainShellDisambiguatedLabel } from '../../../../../shared/workspace-layout/tab-groups/tab-title-resolution'
import { resolveTerminalItemTab } from '../model/tab-bar-item-model'
import SortableTab from './SortableTab'
import type { SortableTabProps } from './sortable-tab-props'
import type { TerminalTab } from '../../../../../shared/workspace-layout/terminal-tab-types'

type TerminalSortableTabProps = Omit<SortableTabProps, 'tab' | 'agent' | 'signalTitle'> & {
  tab: TerminalTab
  generatedTitlesEnabled: boolean
  disambiguated?: PlainShellDisambiguatedLabel
}

/** A terminal pane can change agents, so its identity is inferred from live pane signals. */
export default function TerminalSortableTab(props: TerminalSortableTabProps): React.JSX.Element {
  const { tab, generatedTitlesEnabled, disambiguated, ...rest } = props
  const agent = useTabAgent(tab)
  return (
    <SortableTab
      {...rest}
      tab={resolveTerminalItemTab(tab, generatedTitlesEnabled, disambiguated, agent)}
      signalTitle={tab.title}
      agent={agent}
    />
  )
}
