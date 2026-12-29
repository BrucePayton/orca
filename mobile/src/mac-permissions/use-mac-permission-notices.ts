import { useEffect, useState, useSyncExternalStore } from 'react'
import type { MacPermissionNotice } from '../../../src/shared/remote-runtime/relay/mobile-mac-permission-contract'
import type { BridgeRpcClient } from '../mobile-web-shell/bridge/client-state/bridge-rpc-client-contract'
import { onPageAppInactive } from '../mobile-web-shell/bridge/page-lifecycle/bridge-app-inactive'
import { readMobileRuntimeHostPlatform } from '../transport/connection/mobile-runtime-host-platform'
import { isMobileMethodUnavailableError } from '../transport/rpc/mobile-method-unavailable'
import { RpcRefusedError } from '../transport/rpc/rpc-refused-error'
import { watchMacPermissions } from './mac-permission-rpc'

function scheduleRetry(signal: AbortSignal, retry: () => void) {
  if (signal.aborted) {
    return
  }
  const cancel = () => clearTimeout(timer)
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', cancel)
    retry()
  }, 10_000)
  signal.addEventListener('abort', cancel, { once: true })
}

export function useMacPermissionNotices(client: BridgeRpcClient) {
  const [notices, setNotices] = useState<MacPermissionNotice[]>([])
  const [viewing, setViewing] = useState<string | null>(null)
  const connected = useSyncExternalStore(client.onStateChange, client.getState) === 'connected'
  const platform =
    readMobileRuntimeHostPlatform(client.getShellHostStatus()) ??
    client.getShellSession()?.host?.lastKnownHostPlatform
  useEffect(() => {
    if (!connected || (platform && platform !== 'darwin')) {
      return
    }
    let controller: AbortController | undefined
    const start = () => {
      controller?.abort()
      setViewing(null)
      setNotices([])
      if (document.hidden) {
        return
      }
      controller = new AbortController()
      const { signal } = controller
      const poll = async (after?: string) => {
        try {
          const next = await watchMacPermissions(client, after, signal)
          if (signal.aborted || next.status === 'unsupported') {
            return
          }
          if (next.status === 'watching') {
            if (after !== next.version) {
              setNotices(next.notices)
              setViewing((id) =>
                next.notices.some((row) => row.state === 'pending' && row.id === id) ? id : null
              )
            }
            void poll(next.version)
            return
          }
        } catch (error) {
          if (
            signal.aborted ||
            (error instanceof RpcRefusedError &&
              isMobileMethodUnavailableError(error.code, error.message))
          ) {
            return
          }
        }
        setViewing(null)
        setNotices([])
        scheduleRetry(signal, () => void poll())
      }
      void poll()
    }
    const inactive = onPageAppInactive(() => setViewing(null))
    document.addEventListener('visibilitychange', start)
    start()
    return () => {
      document.removeEventListener('visibilitychange', start)
      inactive()
      controller?.abort()
      setViewing(null)
      setNotices([])
    }
  }, [client, connected, platform])
  return { notices: connected ? notices : [], viewing: connected ? viewing : null, setViewing }
}
