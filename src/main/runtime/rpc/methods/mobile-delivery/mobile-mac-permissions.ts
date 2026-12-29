import {
  MAC_PERMISSION_SCREEN,
  MAC_PERMISSION_WATCH,
  MacPermissionWatchParams,
  MacPermissionScreenParams
} from '../../../../../shared/remote-runtime/relay/mobile-mac-permission-contract'
import { MacPermissionMonitor } from '../../../../macos-permissions/mobile-mac-permission-monitor'
import {
  MacPermissionScreen,
  type ScreenOwner
} from '../../../../macos-permissions/mobile-mac-screen'
import { isPersonRpcCaller } from '../../callers/rpc-caller-identity'
import { defineMethod, type RpcContext } from '../../core'

const monitor = new MacPermissionMonitor()
const screen = new MacPermissionScreen(monitor)

// Only an authenticated phone on this desktop. A raw token, delegated pairing or shared workspace is insufficient.
export function requirePermissionPhone(context: RpcContext): ScreenOwner {
  const { callerScope, caller, connectionId, pairedDeviceId, runtime } = context
  if (
    context.clientKind !== 'mobile' ||
    callerScope?.kind !== 'mobile' ||
    callerScope.delegated ||
    context.pairedDeviceParentId !== undefined ||
    !connectionId ||
    !pairedDeviceId ||
    !context.deviceSelf ||
    caller?.kind !== 'paired-device' ||
    caller.deviceId !== pairedDeviceId ||
    !isPersonRpcCaller(context)
  ) {
    throw new Error('directly_paired_phone_required')
  }
  return {
    device: pairedDeviceId,
    connection: connectionId,
    onDisconnect: (id, close) => {
      const key = `mac-permission-screen:${id}`
      runtime.registerSubscriptionCleanup(key, close, connectionId)
      return () => runtime.cleanupSubscription(key)
    }
  }
}

export const MOBILE_MAC_PERMISSION_METHODS = [
  defineMethod({
    name: MAC_PERMISSION_WATCH,
    permission: 'workspace',
    share: 'not-shared',
    params: MacPermissionWatchParams,
    handler: (params, context) => {
      requirePermissionPhone(context)
      return monitor.watch(params.after, context.signal)
    }
  }),
  defineMethod({
    name: MAC_PERMISSION_SCREEN,
    permission: 'desktop-control',
    share: 'not-shared',
    params: MacPermissionScreenParams,
    handler: (params, context) =>
      screen.exchange(requirePermissionPhone(context), params, context.signal)
  })
]
