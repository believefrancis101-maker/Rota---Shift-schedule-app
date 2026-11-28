import React, { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  LayoutAnimation,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  UIManager,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useAppTheme } from '../constants/theme';
import { COPY } from '../constants/copy';
import { PlanConfigState } from '../constants/plans';
import { useResponsiveLayout } from '../utils/responsive';

export type SelectableAccountType = 'COMPANY' | 'WORKER';

if (Platform.OS === 'android' && UIManager.setLayoutAnimationEnabledExperimental) {
  UIManager.setLayoutAnimationEnabledExperimental(true);
}

interface AccountTypeSelectorProps {
  selectedType: SelectableAccountType | null;
  onSelectType: (type: SelectableAccountType) => void;
  onContinue: () => void;
  onLoginPress: () => void;
  planState: PlanConfigState;
}

const TRANSITION_MS = 175;

export function AccountTypeSelector({
  selectedType,
  onSelectType,
  onContinue,
  onLoginPress,
  planState,
}: AccountTypeSelectorProps) {
  const theme = useAppTheme();
  const layout = useResponsiveLayout();
  const [reduceMotion, setReduceMotion] = useState(false);
  const [focusedCard, setFocusedCard] = useState<SelectableAccountType | null>(null);
  const [focusedButton, setFocusedButton] = useState(false);
  const [focusedLogin, setFocusedLogin] = useState(false);
  const [announcement, setAnnouncement] = useState('');

  const companyExpandAnim = useRef(new Animated.Value(selectedType === 'COMPANY' ? 1 : 0)).current;
  const workerExpandAnim = useRef(new Animated.Value(selectedType === 'WORKER' ? 1 : 0)).current;

  useEffect(() => {
    let mounted = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (mounted) setReduceMotion(Boolean(enabled));
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener?.('reduceMotionChanged', (enabled) => {
      setReduceMotion(Boolean(enabled));
    });
    return () => {
      mounted = false;
      sub?.remove?.();
    };
  }, []);

  useEffect(() => {
    const companyTarget = selectedType === 'COMPANY' ? 1 : 0;
    const workerTarget = selectedType === 'WORKER' ? 1 : 0;

    if (reduceMotion) {
      companyExpandAnim.setValue(companyTarget);
      workerExpandAnim.setValue(workerTarget);
      return;
    }

    Animated.parallel([
      Animated.timing(companyExpandAnim, {
        toValue: companyTarget,
        duration: TRANSITION_MS,
        useNativeDriver: false,
      }),
      Animated.timing(workerExpandAnim, {
        toValue: workerTarget,
        duration: TRANSITION_MS,
        useNativeDriver: false,
      }),
    ]).start();
  }, [selectedType, reduceMotion, companyExpandAnim, workerExpandAnim]);

  const ctaLabel =
    selectedType === 'COMPANY'
      ? COPY.accountType.continueCompany
      : selectedType === 'WORKER'
        ? COPY.accountType.continueWorker
        : COPY.accountType.continueDefault;

  const handleChoose = (nextType: SelectableAccountType) => {
    // Tapping an already selected card keeps it selected (radio semantics)
    if (nextType === selectedType) return;

    if (!reduceMotion) {
      LayoutAnimation.configureNext({
        duration: TRANSITION_MS,
        create: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.opacity },
        update: { type: LayoutAnimation.Types.easeInEaseOut },
        delete: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.opacity },
      });
    }

    onSelectType(nextType);

    const chosenTitle =
      nextType === 'COMPANY' ? COPY.accountType.companyTitle : COPY.accountType.workerTitle;
    const nextCta =
      nextType === 'COMPANY' ? COPY.accountType.continueCompany : COPY.accountType.continueWorker;
    const msg = `${chosenTitle} ${COPY.accountType.a11ySelectedSuffix}. ${nextCta}`;
    setAnnouncement(msg);
    AccessibilityInfo.announceForAccessibility?.(msg);
  };

  const handleRadioKeyDown = (current: SelectableAccountType, e: any) => {
    const key = e?.nativeEvent?.key || e?.key;
    if (key === 'ArrowDown' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowLeft') {
      e?.preventDefault?.();
      const opposite: SelectableAccountType = current === 'COMPANY' ? 'WORKER' : 'COMPANY';
      handleChoose(opposite);
    } else if (key === ' ' || key === 'Enter') {
      e?.preventDefault?.();
      handleChoose(current);
    }
  };

  const renderBadge = (type: SelectableAccountType) => {
    if (type === 'WORKER') {
      return (
        <View
          style={[
            styles.pillBadge,
            { backgroundColor: theme.badgeBg, borderColor: theme.badgeBorder },
          ]}
        >
          <Text style={[styles.pillBadgeText, { color: theme.badgeText }]}>
            {COPY.accountType.workerBadge}
          </Text>
        </View>
      );
    }

    if (planState.status === 'loading') {
      return (
        <View
          accessibilityLabel="Loading plan details"
          style={[styles.badgeSkeleton, { backgroundColor: theme.skeleton }]}
        />
      );
    }

    if (planState.status === 'error' || !planState.config) {
      return null;
    }

    return (
      <View
        style={[
          styles.pillBadge,
          { backgroundColor: theme.badgeBg, borderColor: theme.badgeBorder },
        ]}
      >
        <Text style={[styles.pillBadgeText, { color: theme.badgeText }]}>
          {COPY.accountType.companyBadge(planState.config.trialDays, planState.config.trialSeats)}
        </Text>
      </View>
    );
  };

  const renderOptionCard = ({
    type,
    icon,
    title,
    subtitle,
    checklist,
    expandAnim,
  }: {
    type: SelectableAccountType;
    icon: keyof typeof Ionicons.glyphMap;
    title: string;
    subtitle: string;
    checklist: readonly string[];
    expandAnim: Animated.Value;
  }) => {
    const selected = selectedType === type;
    const isFocused = focusedCard === type;
    const webKeyProp =
      Platform.OS === 'web'
        ? ({ onKeyDown: (e: any) => handleRadioKeyDown(type, e) } as any)
        : {};

    return (
      <Pressable
        key={type}
        onPress={() => handleChoose(type)}
        onFocus={() => setFocusedCard(type)}
        onBlur={() => setFocusedCard((prev) => (prev === type ? null : prev))}
        accessibilityRole="radio"
        accessibilityState={{ checked: selected }}
        accessibilityLabel={`${title}, ${subtitle}`}
        {...webKeyProp}
        style={[
          styles.card,
          {
            backgroundColor: theme.surface,
            borderColor: selected
              ? theme.borderSelected
              : isFocused
                ? theme.focusRing
                : theme.border,
            borderWidth: selected ? 1.5 : isFocused ? 1.5 : 0.5,
          },
          Platform.OS === 'web' &&
            isFocused &&
            ({
              outlineWidth: 2,
              outlineStyle: 'solid',
              outlineColor: theme.focusRing,
              outlineOffset: 2,
            } as any),
        ]}
      >
        {/* Top Row: 44px icon tile + Title/Subtitle + 22px Radio indicator */}
        <View style={styles.cardHeaderRow}>
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={[
              styles.iconTile,
              selected
                ? { backgroundColor: theme.brandBlue, borderColor: theme.brandBlue, borderWidth: 0 }
                : {
                    backgroundColor: theme.iconTileBg,
                    borderColor: theme.iconTileBorder,
                    borderWidth: 0.5,
                  },
            ]}
          >
            <Ionicons
              name={icon}
              size={22}
              color={selected ? theme.textInverse : theme.iconTileColor}
            />
          </View>

          <View style={styles.cardTitleBlock}>
            <Text style={[styles.cardTitle, { color: theme.textPrimary }]}>{title}</Text>
            <Text style={[styles.cardSubtitle, { color: theme.textSecondary }]}>{subtitle}</Text>
          </View>

          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={[
              styles.radioCircle,
              selected
                ? { backgroundColor: theme.brandBlue, borderColor: theme.brandBlue }
                : { backgroundColor: 'transparent', borderColor: theme.radioBorder },
            ]}
          >
            {selected && <Ionicons name="checkmark" size={14} color={theme.textInverse} />}
          </View>
        </View>

        {/* Expanded checklist & pill badge (shown strictly when selected) */}
        {selected && (
          <Animated.View style={{ opacity: expandAnim }}>
            <View style={[styles.divider, { backgroundColor: theme.divider }]} />
            <View style={styles.checklistWrap}>
              {checklist.map((item) => (
                <View key={item} style={styles.checklistRow}>
                  <Ionicons
                    name="checkmark-circle"
                    size={16}
                    color={theme.brandBlueInteractiveText}
                    style={styles.checklistIcon}
                    accessibilityElementsHidden
                  />
                  <Text style={[styles.checklistText, { color: theme.textSecondary }]}>{item}</Text>
                </View>
              ))}
            </View>
            <View style={styles.badgeRow}>{renderBadge(type)}</View>
          </Animated.View>
        )}
      </Pressable>
    );
  };

  const horizontalPad = layout.width <= 340 ? 14 : layout.horizontalPadding;

  return (
    <SafeAreaView
      style={[styles.safeArea, { backgroundColor: theme.bg }]}
      edges={['top', 'bottom', 'left', 'right']}
    >
      {/* Polite screen-reader live announcement on selection & CTA change */}
      <Text accessibilityLiveRegion="polite" style={styles.srOnly}>
        {announcement}
      </Text>

      <View style={[styles.viewportWrap, { paddingHorizontal: horizontalPad }]}>
        <ScrollView
          style={styles.scrollArea}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
          bounces={false}
        >
          <View style={styles.column}>
            {/* 1. Brand block, centered */}
            <View style={styles.brandBlock}>
              <View
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={[styles.brandMark, { backgroundColor: theme.brandBlue }]}
              >
                <Ionicons name="calendar-sharp" size={26} color={theme.textInverse} />
              </View>
              <Text style={[styles.wordmark, { color: theme.textPrimary }]}>
                {COPY.brand.name}
              </Text>
              <Text style={[styles.tagline, { color: theme.textSecondary }]}>
                {COPY.brand.tagline}
              </Text>
            </View>

            {/* 2. Headline & subtext */}
            <View style={styles.headlineBlock}>
              <Text style={[styles.headline, { color: theme.textPrimary }]}>
                {COPY.accountType.headline}
              </Text>
              <Text style={[styles.subtext, { color: theme.textSecondary }]}>
                {COPY.accountType.subtext}
              </Text>
            </View>

            {/* 3. Selectable radio cards, stacked with 10px gap */}
            <View
              accessibilityRole="radiogroup"
              accessibilityLabel={COPY.accountType.a11yGroupLabel}
              style={styles.cardsStack}
            >
              {renderOptionCard({
                type: 'COMPANY',
                icon: 'business-outline',
                title: COPY.accountType.companyTitle,
                subtitle: COPY.accountType.companySubtitle,
                checklist: COPY.accountType.companyChecklist,
                expandAnim: companyExpandAnim,
              })}
              {renderOptionCard({
                type: 'WORKER',
                icon: 'people-outline',
                title: COPY.accountType.workerTitle,
                subtitle: COPY.accountType.workerSubtitle,
                checklist: COPY.accountType.workerChecklist,
                expandAnim: workerExpandAnim,
              })}
            </View>
          </View>
        </ScrollView>

        {/* Pinned bottom action bar & login footer */}
        <View style={[styles.bottomBar, { borderTopColor: layout.isShortScreen ? theme.divider : 'transparent', borderTopWidth: layout.isShortScreen ? StyleSheet.hairlineWidth : 0 }]}>
          <View style={styles.column}>
            <Pressable
              disabled={!selectedType}
              onPress={onContinue}
              onFocus={() => setFocusedButton(true)}
              onBlur={() => setFocusedButton(false)}
              accessibilityRole="button"
              accessibilityState={{ disabled: !selectedType }}
              accessibilityLabel={ctaLabel}
              style={({ pressed }) => [
                styles.continueBtn,
                {
                  backgroundColor: theme.brandBlue,
                  opacity: !selectedType ? 0.45 : pressed ? 0.9 : 1,
                },
                Platform.OS === 'web' &&
                  focusedButton &&
                  ({
                    outlineWidth: 2,
                    outlineStyle: 'solid',
                    outlineColor: theme.focusRing,
                    outlineOffset: 2,
                  } as any),
              ]}
            >
              <Text style={[styles.continueText, { color: theme.textInverse }]}>{ctaLabel}</Text>
            </Pressable>

            {!selectedType ? (
              <Text style={[styles.hintText, { color: theme.textSecondary }]}>
                {COPY.accountType.selectHint}
              </Text>
            ) : (
              <View style={styles.hintSpacer} />
            )}

            <View style={styles.footerRow}>
              <Text style={[styles.footerPrompt, { color: theme.textSecondary }]}>
                {COPY.accountType.footerPrompt}{' '}
              </Text>
              <Pressable
                onPress={onLoginPress}
                onFocus={() => setFocusedLogin(true)}
                onBlur={() => setFocusedLogin(false)}
                accessibilityRole="link"
                accessibilityLabel={COPY.accountType.footerLoginAction}
                hitSlop={8}
                style={[
                  styles.loginLinkBtn,
                  Platform.OS === 'web' &&
                    focusedLogin &&
                    ({
                      outlineWidth: 2,
                      outlineStyle: 'solid',
                      outlineColor: theme.focusRing,
                      outlineOffset: 2,
                      borderRadius: 6,
                    } as any),
                ]}
              >
                <Text style={[styles.loginLinkText, { color: theme.brandBlueInteractiveText }]}>
                  {COPY.accountType.footerLoginAction}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
  },
  srOnly: {
    position: 'absolute',
    width: 1,
    height: 1,
    opacity: 0,
  },
  viewportWrap: {
    flex: 1,
  },
  scrollArea: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingTop: 20,
    paddingBottom: 16,
  },
  column: {
    width: '100%',
    maxWidth: 480,
    alignSelf: 'center',
  },
  brandBlock: {
    alignItems: 'center',
    marginBottom: 22,
  },
  brandMark: {
    width: 52,
    height: 52,
    borderRadius: 16,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 10,
  },
  wordmark: {
    fontSize: 20,
    fontWeight: '800',
    letterSpacing: 3,
  },
  tagline: {
    fontSize: 13,
    marginTop: 3,
    textAlign: 'center',
  },
  headlineBlock: {
    alignItems: 'center',
    marginBottom: 18,
  },
  headline: {
    fontSize: 22,
    fontWeight: '500',
    textAlign: 'center',
    marginBottom: 4,
  },
  subtext: {
    fontSize: 13,
    textAlign: 'center',
  },
  cardsStack: {
    gap: 10,
  },
  card: {
    borderRadius: 18,
    padding: 14,
  },
  cardHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 44,
  },
  iconTile: {
    width: 44,
    height: 44,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
  },
  cardTitleBlock: {
    flex: 1,
    minWidth: 0,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: '500',
    flexShrink: 1,
  },
  cardSubtitle: {
    fontSize: 13,
    marginTop: 2,
    lineHeight: 18,
    flexShrink: 1,
  },
  radioCircle: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
  },
  divider: {
    height: 1,
    marginVertical: 12,
  },
  checklistWrap: {
    gap: 8,
  },
  checklistRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  checklistIcon: {
    marginTop: 1,
  },
  checklistText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  badgeRow: {
    flexDirection: 'row',
    marginTop: 12,
  },
  pillBadge: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  pillBadgeText: {
    fontSize: 12,
    fontWeight: '600',
  },
  badgeSkeleton: {
    width: 170,
    height: 26,
    borderRadius: 999,
  },
  bottomBar: {
    paddingTop: 10,
    paddingBottom: 14,
  },
  continueBtn: {
    width: '100%',
    minHeight: 50,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  continueText: {
    fontSize: 15,
    fontWeight: '600',
    textAlign: 'center',
  },
  hintText: {
    fontSize: 12,
    textAlign: 'center',
    marginTop: 8,
    minHeight: 16,
  },
  hintSpacer: {
    height: 24,
  },
  footerRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    flexWrap: 'wrap',
    marginTop: 4,
    minHeight: 44,
  },
  footerPrompt: {
    fontSize: 14,
  },
  loginLinkBtn: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  loginLinkText: {
    fontSize: 14,
    fontWeight: '700',
  },
});
