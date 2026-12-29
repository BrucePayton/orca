import {
  MAC_PERMISSION_SCREEN,
  MAC_PERMISSION_WATCH,
  MacPermissionSnapshot,
  MacPermissionScreenReply,
  type MacPermissionScreenParams
} from '../../../src/shared/remote-runtime/relay/mobile-mac-permission-contract'
import { defineRpcOperation, runRpcOperation } from '../transport/rpc/rpc-operation'
import { rpcResultVariant } from '../transport/rpc/rpc-operation-result-reader'
import type { RpcClient } from '../transport/rpc/rpc-client-contract'

const watch = defineRpcOperation({
  name: 'mac-permissions.watch',
  method: MAC_PERMISSION_WATCH,
  acceptance: 'require-result-or-throw',
  barrier: 'on-settle',
  read: rpcResultVariant('snapshot', MacPermissionSnapshot)
})

const screen = defineRpcOperation({
  name: 'mac-permissions.screen',
  method: MAC_PERMISSION_SCREEN,
  acceptance: 'require-result-or-throw',
  barrier: 'on-settle',
  read: rpcResultVariant('frame', MacPermissionScreenReply)
})

export function watchMacPermissions(
  client: RpcClient,
  after: string | undefined,
  signal: AbortSignal
) {
  return runRpcOperation(client, watch, after ? { after } : {}, {
    signal,
    timeoutMs: 24_000,
    failWhenDisconnected: true
  })
}

export function screenFrame(
  client: RpcClient,
  params: MacPermissionScreenParams,
  signal?: AbortSignal
) {
  return runRpcOperation(client, screen, params, {
    signal,
    timeoutMs: 10_000,
    failWhenDisconnected: true
  })
}
