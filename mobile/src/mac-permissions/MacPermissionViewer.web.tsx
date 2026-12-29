import { useRef, useState } from 'react'
import { Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { Monitor, ShieldCheck, X } from 'lucide-react-native'
import { SheetPrimaryButton } from '../components/sheets/SheetPrimaryButton'
import { SheetSecondaryButton } from '../components/sheets/SheetSecondaryButton'
import { LoadingSpinner } from '../components/feedback/LoadingSpinner'
import { useWindowSafeAreaInsets } from '../layout/side-safe-area'
import { useKeyboardOcclusion } from '../platform/keyboard/keyboard-occlusion.web'
import { usePageBackClaim } from '../transport/connection/client-context.web'
import type { BridgeRpcClient } from '../mobile-web-shell/bridge/client-state/bridge-rpc-client-contract'
import type { Translate } from '../i18n/mobile-i18n'
import { useMobileTranslation } from '../i18n/use-mobile-translation'
import { pressedStyle, radii, spacing, type } from '../theme/mobile-theme'
import { themedStyleSheet, useThemedStyles } from '../theme/themed-styles'
import { useMobileColors } from '../theme/use-mobile-color-scheme'
import { useMacScreen, type ScreenPhase } from './use-mac-screen'

function phaseText(phase: ScreenPhase, t: Translate): string {
  switch (phase) {
    case 'connecting':
      return t('macPermissions.connecting', 'Connecting to Screen Sharing…')
    case 'signing-in':
      return t('macPermissions.signingIn', 'Signing in to the Mac…')
    case 'login':
      return t(
        'macPermissions.login',
        'Sign in with an authorized Mac account to see the entire desktop. Orca does not save the password.'
      )
    case 'view':
      return t(
        'macPermissions.view',
        'View only. Verify the request in the Mac window before enabling control.'
      )
    case 'control':
      return t(
        'macPermissions.control',
        'Your taps control the Mac. Choose in the original dialog. Some prompts require confirmation on the Mac.'
      )
    case 'busy':
      return t(
        'macPermissions.busy',
        'Screen Sharing is busy. Close the other view or try again shortly.'
      )
    case 'sharing-off':
      return t(
        'macPermissions.off',
        'On the Mac, open System Settings → General → Sharing → Screen Sharing. Allow only your account. Leave the separate VNC password option off.'
      )
    case 'auth-failed':
      return t(
        'macPermissions.authFailed',
        'Sign-in failed. Check the Mac account and its Screen Sharing access.'
      )
    case 'closed':
      return t(
        'macPermissions.closed',
        'Screen Sharing ended. Check the request on your Mac or reconnect if it is still waiting.'
      )
    case 'failed':
      return t(
        'macPermissions.failed',
        'Could not connect. Check Screen Sharing on the Mac and try again.'
      )
  }
}

function Login({ onSignIn }: { onSignIn: (user: string, password: string) => void }) {
  const t = useMobileTranslation()
  const styles = useThemedStyles(stylesSheet)
  const colors = useMobileColors()
  const user = useRef('')
  const password = useRef('')
  const [ready, setReady] = useState(false)
  const refresh = () => setReady(Boolean(user.current.trim() && password.current))
  const nameLabel = t('macPermissions.user', 'Mac account name')
  const passwordLabel = t('macPermissions.password', 'Mac account password')
  return (
    <View style={styles.form}>
      <TextInput
        style={styles.field}
        accessibilityLabel={nameLabel}
        placeholder={nameLabel}
        placeholderTextColor={colors.textMuted}
        autoCorrect={false}
        autoCapitalize="none"
        autoComplete="off"
        onChangeText={(text) => {
          user.current = text
          refresh()
        }}
      />
      <TextInput
        style={styles.field}
        accessibilityLabel={passwordLabel}
        placeholder={passwordLabel}
        placeholderTextColor={colors.textMuted}
        autoCorrect={false}
        autoCapitalize="none"
        secureTextEntry
        autoComplete="off"
        onChangeText={(text) => {
          password.current = text
          refresh()
        }}
      />
      <SheetPrimaryButton
        disabled={!ready}
        label={t('macPermissions.signIn', 'Sign in to view')}
        onPress={() => {
          onSignIn(user.current.trim(), password.current)
          password.current = ''
        }}
      />
    </View>
  )
}

type ViewerProps = {
  client: BridgeRpcClient
  noticeId: string
  detail: string
  onClose: () => void
}

export default function MacPermissionViewer({ client, noticeId, detail, onClose }: ViewerProps) {
  const t = useMobileTranslation()
  const styles = useThemedStyles(stylesSheet)
  const colors = useMobileColors()
  const insets = useWindowSafeAreaInsets()
  const keyboard = useKeyboardOcclusion()
  const [attempt, setAttempt] = useState(0)
  const host = client.getShellSession()?.host
  usePageBackClaim(() => {
    onClose()
    return true
  })
  return (
    <Modal visible animationType="none" onRequestClose={onClose}>
      <View
        style={[
          styles.screen,
          {
            paddingTop: insets.top,
            paddingLeft: insets.left,
            paddingRight: insets.right,
            paddingBottom: Math.max(insets.bottom, keyboard)
          }
        ]}
      >
        <View style={styles.heading}>
          <ShieldCheck size={22} color={colors.textPrimary} />
          <View style={styles.labels}>
            <Text style={styles.title} numberOfLines={1}>
              {host?.name || t('macPermissions.host', 'Mac')}
            </Text>
            <Text style={styles.caption} numberOfLines={1}>
              {detail}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('macPermissions.close', 'Close Screen Sharing')}
            onPress={onClose}
            style={({ pressed }) => [styles.close, pressed && pressedStyle]}
          >
            <X size={22} color={colors.textPrimary} />
          </Pressable>
        </View>
        <Screen
          key={attempt}
          client={client}
          noticeId={noticeId}
          retry={() => setAttempt((value) => value + 1)}
          onClose={onClose}
        />
      </View>
    </Modal>
  )
}

function Screen({
  client,
  noticeId,
  retry,
  onClose
}: Omit<ViewerProps, 'detail'> & { retry: () => void }) {
  const { phase, target, zoomed, signIn, toggleControl, toggleZoom } = useMacScreen(
    client,
    noticeId
  )
  const t = useMobileTranslation()
  const styles = useThemedStyles(stylesSheet)
  const colors = useMobileColors()
  const connected = phase === 'view' || phase === 'control'
  const waiting = phase === 'connecting' || phase === 'signing-in'
  return (
    <>
      <div
        ref={target}
        style={{ display: connected ? 'flex' : 'none', flex: 1, minHeight: 0, overflow: 'hidden' }}
      />
      {connected ? (
        <View style={styles.tools}>
          <div style={{ display: 'grid' }} aria-live="polite">
            {(['view', 'control'] as const).map((mode) => (
              <div
                key={mode}
                style={{ gridArea: '1 / 1', visibility: phase === mode ? 'visible' : 'hidden' }}
              >
                <Text style={styles.caption}>{phaseText(mode, t)}</Text>
              </div>
            ))}
          </div>
          <View style={styles.actions}>
            <View style={styles.labels}>
              <SheetSecondaryButton
                onPress={toggleZoom}
                label={
                  zoomed
                    ? t('macPermissions.fit', 'Fit screen')
                    : t('macPermissions.zoom', 'Zoom and pan')
                }
              />
            </View>
            <View style={styles.labels}>
              <SheetPrimaryButton
                onPress={toggleControl}
                label={
                  phase === 'view'
                    ? t('macPermissions.enable', 'Enable control')
                    : t('macPermissions.disable', 'View only')
                }
              />
            </View>
          </View>
        </View>
      ) : (
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.center}>
          <View style={styles.content}>
            {waiting ? (
              <LoadingSpinner color={colors.textSecondary} size={28} />
            ) : (
              <Monitor size={32} color={colors.textPrimary} />
            )}
            <Text style={styles.title}>{t('macPermissions.screen', 'Mac Screen Sharing')}</Text>
            <Text accessibilityLiveRegion="polite" style={styles.explanation}>
              {phaseText(phase, t)}
            </Text>
            {phase === 'login' ? (
              <Login onSignIn={signIn} />
            ) : (
              !waiting && (
                <SheetPrimaryButton
                  label={t('macPermissions.retry', 'Try again')}
                  onPress={retry}
                />
              )
            )}
            <SheetSecondaryButton
              label={t('macPermissions.later', 'Handle on Mac')}
              onPress={onClose}
            />
          </View>
        </ScrollView>
      )}
    </>
  )
}

const stylesSheet = themedStyleSheet((colors) => ({
  screen: { flex: 1, backgroundColor: colors.bgBase },
  heading: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingLeft: spacing.lg,
    paddingRight: spacing.sm,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle
  },
  labels: { flex: 1, minWidth: 0 },
  close: { padding: spacing.md },
  title: { ...type.navTitle, color: colors.textPrimary },
  caption: { ...type.meta, color: colors.textSecondary },
  center: { flexGrow: 1, justifyContent: 'center', alignItems: 'center', padding: spacing.lg },
  content: { alignItems: 'center', gap: spacing.md, maxWidth: 440, width: '100%' },
  explanation: { ...type.body, color: colors.textSecondary, textAlign: 'center' },
  form: { gap: spacing.md, width: '100%' },
  field: {
    ...type.field,
    padding: spacing.md,
    backgroundColor: colors.bgPanel,
    color: colors.textPrimary,
    borderColor: colors.borderSubtle,
    borderRadius: radii.control,
    borderWidth: 1
  },
  tools: { gap: spacing.sm, padding: spacing.md },
  actions: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm }
}))
