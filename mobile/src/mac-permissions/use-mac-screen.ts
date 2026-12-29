import { useEffect, useRef, useState } from 'react'
import RFB from '@novnc/novnc'
import { onPageAppInactive } from '../mobile-web-shell/bridge/page-lifecycle/bridge-app-inactive'
import type { RpcClient } from '../transport/rpc/rpc-client-contract'
import { screenFrame } from './mac-permission-rpc'
import { MacScreenChannel } from './mac-screen-channel'

export type ScreenPhase =
  | 'connecting'
  | 'login'
  | 'signing-in'
  | 'view'
  | 'control'
  | 'busy'
  | 'closed'
  | 'sharing-off'
  | 'failed'
  | 'auth-failed'

function listenToViewer(remote: RFB, listeners: Record<string, () => void>) {
  for (const [name, listener] of Object.entries(listeners)) {
    remote.addEventListener(name, listener)
  }
  return () => {
    for (const [name, listener] of Object.entries(listeners)) {
      remote.removeEventListener(name, listener)
    }
  }
}

export function useMacScreen(client: RpcClient, noticeId: string) {
  const target = useRef<HTMLDivElement>(null)
  const viewer = useRef<RFB | null>(null)
  const credentials = useRef<{ username: string; password: string } | null>(null)
  const [phase, setPhase] = useState<ScreenPhase>('connecting')
  const [zoomed, setZoomed] = useState(false)

  useEffect(() => {
    let cancelled = false
    let channel: MacScreenChannel | undefined
    let remote: RFB | undefined
    let unlisten: (() => void) | undefined
    const clearCredentials = () => {
      if (credentials.current) {
        credentials.current.username = ''
        credentials.current.password = ''
        credentials.current = null
      }
    }
    const close = () => {
      cancelled = true
      unlisten?.()
      unlisten = undefined
      clearCredentials()
      viewer.current = null
      remote?.disconnect()
      remote = undefined
      channel?.close()
    }
    const onHide = () => {
      if (document.hidden) {
        close()
      }
    }
    const connect = async () => {
      const reply = await screenFrame(client, { action: 'open', noticeId })
      if (reply.kind !== 'open') {
        if (!cancelled) {
          setPhase(reply.kind === 'sharing-off' || reply.kind === 'busy' ? reply.kind : 'closed')
        }
        return
      }
      channel = new MacScreenChannel(client, reply.sessionId)
      if (!target.current || cancelled) {
        channel.close()
        return
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: noVNC checks its raw channel subset at attach; the declaration names only browser transports.
      remote = new RFB(target.current, channel as unknown as WebSocket, { shared: true })
      viewer.current = remote
      remote.scaleViewport = true
      remote.resizeSession = false
      remote.viewOnly = true
      remote.focusOnClick = false
      unlisten = listenToViewer(remote, {
        credentialsrequired: () => setPhase('login'),
        securityfailure: () => {
          clearCredentials()
          setPhase('auth-failed')
        },
        connect: () => {
          clearCredentials()
          setPhase('view')
        },
        disconnect: () => {
          unlisten?.()
          unlisten = undefined
          remote = undefined
          channel?.close()
          viewer.current = null
          clearCredentials()
          setPhase((current) => (current === 'auth-failed' ? current : 'closed'))
        }
      })
      void channel.receive()
    }
    const unsubscribe = onPageAppInactive(close)
    document.addEventListener('visibilitychange', onHide)
    void connect().catch(() => {
      channel?.close()
      if (!cancelled) {
        setPhase('failed')
      }
    })
    return () => {
      unsubscribe()
      document.removeEventListener('visibilitychange', onHide)
      close()
    }
  }, [client, noticeId])

  return {
    phase,
    target,
    zoomed,
    signIn: (username: string, password: string) => {
      if (phase === 'login' && viewer.current) {
        setPhase('signing-in')
        credentials.current = { username, password }
        viewer.current.sendCredentials(credentials.current)
      }
    },
    toggleZoom: () => {
      const remote = viewer.current
      if (remote) {
        remote.scaleViewport = zoomed
        remote.clipViewport = !zoomed
        remote.dragViewport = !zoomed
        setZoomed(!zoomed)
      }
    },
    toggleControl: () => {
      const remote = viewer.current
      if (remote && (phase === 'view' || phase === 'control')) {
        remote.viewOnly = phase === 'control'
        setPhase(remote.viewOnly ? 'view' : 'control')
      }
    }
  }
}
