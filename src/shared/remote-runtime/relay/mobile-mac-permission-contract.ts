import * as z from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'

export const MAC_PERMISSION_WATCH = 'mobileRelay.macPermissions'
export const MAC_PERMISSION_SCREEN = 'mobileRelay.macPermissionScreen'
export const SCREEN_WRITE_BYTES = 32 * 1024
export const SCREEN_READ_BYTES = 192 * 1024
export const MAX_MAC_NOTICES = 16

const key = () => z.string().uuid()
const sequence = () => z.number().int().nonnegative()

export const MacPermissionWatchParams = lazyZodSchema(() =>
  z.strictObject({ after: key().optional() })
)

export const MacPermissionSnapshot = lazyZodSchema(() =>
  z.object({
    version: key(),
    status: z.enum(['watching', 'unavailable', 'unsupported']),
    notices: z
      .array(
        z.object({
          id: key(),
          tool: z.enum(['zsh', 'bash', 'find', 'ls']).optional(),
          resource: z.enum(['appData', 'allFiles', 'documents', 'desktop', 'downloads']),
          state: z.enum(['pending', 'allowed', 'denied', 'ended', 'expired']),
          at: z.number().int().positive()
        })
      )
      .max(MAX_MAC_NOTICES)
  })
)

export type MacPermissionSnapshot = z.infer<typeof MacPermissionSnapshot>
export type MacPermissionNotice = MacPermissionSnapshot['notices'][number]

export const MacPermissionScreenParams = lazyZodSchema(() =>
  z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('open'), noticeId: key() }),
    z.strictObject({ action: z.literal('read'), sessionId: key(), sequence: sequence() }),
    z.strictObject({
      action: z.literal('write'),
      sessionId: key(),
      sequence: sequence(),
      bytes: z
        .string()
        .min(4)
        .max(4 * Math.ceil(SCREEN_WRITE_BYTES / 3))
        .base64()
    }),
    z.strictObject({ action: z.literal('close'), sessionId: key() })
  ])
)
export type MacPermissionScreenParams = z.infer<typeof MacPermissionScreenParams>

export const MacPermissionScreenReply = lazyZodSchema(() =>
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('open'), sessionId: key() }),
    z.object({
      kind: z.literal('data'),
      bytes: z
        .string()
        .max(4 * Math.ceil(SCREEN_READ_BYTES / 3))
        .base64()
    }),
    z.object({ kind: z.literal('ok') }),
    z.object({ kind: z.literal('closed') }),
    z.object({ kind: z.literal('busy') }),
    z.object({ kind: z.literal('sharing-off') })
  ])
)
export type MacPermissionScreenReply = z.infer<typeof MacPermissionScreenReply>
