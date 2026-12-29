import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react'
import { Pressable, Text, View } from 'react-native'
import { SafeAreaInsetsContext, useSafeAreaInsets } from 'react-native-safe-area-context'
import { ChevronRight, ShieldCheck, ShieldQuestion, X } from 'lucide-react-native'
import type { MacPermissionNotice } from '../../../src/shared/remote-runtime/relay/mobile-mac-permission-contract'
import type { Translate } from '../i18n/mobile-i18n'
import { useMobileTranslation } from '../i18n/use-mobile-translation'
import { usePageBridgeClient } from '../transport/connection/client-context.web'
import { pressedStyle, spacing, type } from '../theme/mobile-theme'
import { useMobileColors } from '../theme/use-mobile-color-scheme'
import { themedStyleSheet, useThemedStyles } from '../theme/themed-styles'
import { useMacPermissionNotices } from './use-mac-permission-notices'

const MacPermissionViewer = lazy(() => import('./MacPermissionViewer.web'))

function resourceName(row: MacPermissionNotice, t: Translate): string {
  switch (row.resource) {
    case 'appData':
      return t('macPermissions.appData', 'Other apps’ data')
    case 'allFiles':
      return t('macPermissions.allFiles', 'Full Disk Access')
    case 'desktop':
      return t('macPermissions.desktop', 'Desktop folder')
    case 'documents':
      return t('macPermissions.documents', 'Documents folder')
    case 'downloads':
      return t('macPermissions.downloads', 'Downloads folder')
  }
}

function resultText(row: MacPermissionNotice, t: Translate): string {
  switch (row.state) {
    case 'pending':
      return t('macPermissions.pending', 'Mac needs your decision')
    case 'allowed':
      return t('macPermissions.allowed', 'macOS allowed access')
    case 'denied':
      return t('macPermissions.denied', 'macOS denied access')
    case 'expired':
      return t('macPermissions.expired', 'Check the result on your Mac')
    case 'ended':
      return t('macPermissions.ended', 'The Mac request ended')
  }
}

// One alert above the entire host document, including the workspace list and every session.
export function MacPermissionHost({ children }: { children: ReactNode }) {
  const client = usePageBridgeClient()
  const t = useMobileTranslation()
  const styles = useThemedStyles(stylesSheet)
  const colors = useMobileColors()
  const insets = useSafeAreaInsets()
  const { notices, viewing, setViewing } = useMacPermissionNotices(client)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const pending = notices.filter((row) => row.state === 'pending')
  const notice = pending.at(-1) ?? notices[0]
  const show = notice && (notice.state === 'pending' || notice.id !== dismissed)
  const childInsets = useMemo(() => (show ? { ...insets, top: 0 } : insets), [insets, show])
  const selected = pending.find((row) => row.id === viewing)
  const active = pending.length > 0
  const iconColor = active ? colors.agentQuestionText : colors.textSecondary
  const Icon = active ? ShieldQuestion : notice?.state === 'allowed' ? ShieldCheck : null
  const title =
    pending.length > 1
      ? t('macPermissions.more', 'Mac requests ({{total}})', { total: pending.length })
      : notice
        ? resultText(notice, t)
        : ''
  const detail = (row: MacPermissionNotice) =>
    [row.tool ?? 'Orca', resourceName(row, t)].join(' · ')

  return (
    <>
      {show && (
        <Pressable
          accessibilityRole="button"
          accessibilityLiveRegion="polite"
          accessibilityLabel={[
            title,
            detail(notice),
            active
              ? t('macPermissions.review', 'View and respond')
              : t('macPermissions.dismiss', 'Dismiss')
          ].join('. ')}
          style={({ pressed }) => [
            styles.bar,
            { paddingTop: insets.top + spacing.sm },
            pressed && pressedStyle
          ]}
          onPress={() => (active ? setViewing(notice.id) : setDismissed(notice.id))}
        >
          {Icon && <Icon size={21} color={iconColor} />}
          <View style={styles.description}>
            <Text numberOfLines={1} style={[styles.title, { color: iconColor }]}>
              {title}
            </Text>
            <Text numberOfLines={1} style={styles.detail}>
              {detail(notice)}
            </Text>
          </View>
          {active ? (
            <>
              <Text style={styles.action}>{t('macPermissions.review', 'View and respond')}</Text>
              <ChevronRight size={16} color={colors.textPrimary} />
            </>
          ) : (
            <X size={18} color={colors.textSecondary} />
          )}
        </Pressable>
      )}
      <SafeAreaInsetsContext.Provider value={childInsets}>
        {children}
      </SafeAreaInsetsContext.Provider>
      {selected && (
        <Suspense fallback={null}>
          <MacPermissionViewer
            key={selected.id}
            client={client}
            noticeId={selected.id}
            detail={detail(selected)}
            onClose={() => setViewing(null)}
          />
        </Suspense>
      )}
    </>
  )
}

const stylesSheet = themedStyleSheet((colors) => ({
  bar: {
    backgroundColor: colors.bgPanel,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm
  },
  description: { flex: 1, minWidth: 0, gap: spacing.xxs },
  title: { ...type.buttonCompact },
  detail: { ...type.meta, color: colors.textSecondary },
  action: { ...type.buttonCompact, color: colors.textPrimary }
}))
