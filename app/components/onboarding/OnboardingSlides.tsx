import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { COPY, ILLUSTRATION_SAMPLE } from '../../constants/copy';
import { PlanConfigState } from '../../constants/plans';
import { AppTheme } from '../../constants/theme';
import {
  FloatBox,
  GrowLine,
  OnboardingAnimationContext,
  PopBox,
  PulseRing,
  RiseBox,
} from './OnboardingAnimations';

type GridCellKind = 'E' | 'T' | 'S' | 'C';

const GRID_PATTERN: readonly (readonly GridCellKind[])[] = [
  ['S', 'T', 'E', 'S', 'T'],
  ['T', 'S', 'C', 'E', 'S'],
  ['E', 'T', 'S', 'T', 'E'],
] as const;

const SCREEN_1_FEATURE_ICONS: readonly (keyof typeof Ionicons.glyphMap)[] = [
  'grid-outline',
  'shield-checkmark-outline',
  'refresh-outline',
] as const;

const SCREEN_2_STEP_ICONS: readonly (keyof typeof Ionicons.glyphMap)[] = [
  'git-network-outline',
  'person-add-outline',
  'paper-plane-outline',
] as const;

interface PillBadgeProps {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  theme: AppTheme;
  marginTop?: number;
  marginBottom?: number;
}

function PillBadge({ icon, label, theme, marginTop = 0, marginBottom = 10 }: PillBadgeProps) {
  return (
    <View
      style={[
        styles.pill,
        {
          backgroundColor: theme.accentBg,
          marginTop,
          marginBottom,
        },
      ]}
    >
      <Ionicons name={icon} size={13} color={theme.accentText} />
      <Text style={[styles.pillText, { color: theme.accentText }]}>{label}</Text>
    </View>
  );
}

interface SlideProps {
  ctx: OnboardingAnimationContext;
  theme: AppTheme;
  planState?: PlanConfigState;
}

export function SlideWhatIsRota({ ctx, theme }: SlideProps) {
  const avatarPalettes = [
    { bg: theme.accentBg, fg: theme.accentText },
    { bg: theme.successBg, fg: theme.successText },
    { bg: theme.warningBg, fg: theme.warningText },
  ];

  return (
    <View style={styles.slideInner}>
      {/* 1. Coverage Grid Illustration Card */}
      <View
        style={[
          styles.illustrationCard,
          { backgroundColor: theme.surface, borderColor: theme.border },
        ]}
      >
        <View
          accessible
          accessibilityRole="image"
          accessibilityLabel={COPY.onboarding.gridIllustrationA11y}
        >
          <View
            importantForAccessibility="no-hide-descendants"
            accessibilityElementsHidden
            style={styles.gridWrap}
          >
          {/* Header Row: empty 30px + 5 equal day columns */}
          <View style={styles.gridRow}>
            <View style={styles.gridAvatarCol} />
            {COPY.onboarding.screen1.dayLetters.map((day, dIdx) => (
              <View key={dIdx} style={styles.gridDayCol}>
                <Text style={[styles.gridDayText, { color: theme.textMuted }]}>{day}</Text>
              </View>
            ))}
          </View>

          {/* 3 Sample Staff Rows */}
          {GRID_PATTERN.map((cells, rIdx) => {
            const avatarTone = avatarPalettes[rIdx];
            const initials = ILLUSTRATION_SAMPLE.gridInitials[rIdx];
            return (
              <View key={rIdx} style={styles.gridRow}>
                <View style={styles.gridAvatarCol}>
                  <View style={[styles.gridAvatar, { backgroundColor: avatarTone.bg }]}>
                    <Text style={[styles.gridAvatarText, { color: avatarTone.fg }]}>
                      {initials}
                    </Text>
                  </View>
                </View>

                {cells.map((cell, cIdx) => {
                  const index = rIdx * 5 + cIdx;
                  if (cell === 'E') {
                    return (
                      <View
                        key={cIdx}
                        style={[styles.gridCell, { backgroundColor: theme.cellEmptyBg }]}
                      />
                    );
                  }

                  if (cell === 'C') {
                    return (
                      <View key={cIdx} style={styles.gridCellSlot}>
                        <PulseRing
                          ctx={ctx}
                          startAfterMs={1500}
                          ringColor={theme.warningRing}
                          borderRadius={8}
                        />
                        <PopBox
                          ctx={ctx}
                          delayMs={1500}
                          style={[
                            styles.gridCellInner,
                            {
                              backgroundColor: theme.warningBg,
                              borderWidth: 1,
                              borderColor: theme.warningBorder,
                            },
                          ]}
                        >
                          <Ionicons name="warning-outline" size={15} color={theme.warning} />
                        </PopBox>
                      </View>
                    );
                  }

                  const delayMs = 150 + 70 * index;
                  const isSolid = cell === 'S';
                  return (
                    <PopBox
                      key={cIdx}
                      ctx={ctx}
                      delayMs={delayMs}
                      style={[
                        styles.gridCell,
                        isSolid
                          ? { backgroundColor: theme.brandBlue }
                          : {
                              backgroundColor: theme.accentBg,
                              borderWidth: 0.5,
                              borderColor: theme.accentBorder,
                            },
                      ]}
                    >
                      <View />
                    </PopBox>
                  );
                })}
              </View>
            );
          })}
          </View>
        </View>

        <RiseBox
          ctx={ctx}
          delayMs={1900}
          style={[
            styles.conflictBanner,
            { backgroundColor: theme.warningBg, borderRadius: theme.radius },
          ]}
        >
          <Ionicons name="shield-checkmark-outline" size={16} color={theme.warningText} />
          <Text style={[styles.conflictBannerText, { color: theme.warningText }]}>
            {COPY.onboarding.screen1.conflictBanner}
          </Text>
        </RiseBox>
      </View>

      {/* 2. Pill */}
      <PillBadge
        icon="information-circle-outline"
        label={COPY.onboarding.screen1.pill}
        theme={theme}
        marginBottom={10}
      />

      {/* 3. Title & Body */}
      <Text style={[styles.title, { color: theme.textPrimary }]}>
        {COPY.onboarding.screen1.title}
      </Text>
      <Text style={[styles.body, { color: theme.textSecondary, marginBottom: 14 }]}>
        {COPY.onboarding.screen1.body}
      </Text>

      {/* 4. Feature Rows (delays 0.5s, 0.7s, 0.9s) */}
      <View style={styles.featureList}>
        {COPY.onboarding.screen1.features.map((label, idx) => (
          <RiseBox
            key={label}
            ctx={ctx}
            delayMs={500 + idx * 200}
            style={[
              styles.featureCard,
              { backgroundColor: theme.surface, borderColor: theme.border },
            ]}
          >
            <View style={[styles.featureTile, { backgroundColor: theme.accentBg }]}>
              <Ionicons name={SCREEN_1_FEATURE_ICONS[idx]} size={16} color={theme.accentText} />
            </View>
            <Text style={[styles.featureText, { color: theme.textPrimary }]}>{label}</Text>
          </RiseBox>
        ))}
      </View>
    </View>
  );
}

export function SlideHowItWorks({ ctx, theme }: SlideProps) {
  const tileDelays = [200, 1000, 1800] as const;
  const textDelays = [300, 1100, 1900] as const;
  const connectorDelays = [550, 1350] as const;

  return (
    <View style={styles.slideInner}>
      {/* 1. Pill */}
      <PillBadge
        icon="trail-sign-outline"
        label={COPY.onboarding.screen2.pill}
        theme={theme}
        marginTop={8}
        marginBottom={10}
      />

      {/* 2. Title & Subtext */}
      <Text style={[styles.title, { color: theme.textPrimary }]}>
        {COPY.onboarding.screen2.title}
      </Text>
      <Text style={[styles.body, { color: theme.textSecondary, marginBottom: 18 }]}>
        {COPY.onboarding.screen2.body}
      </Text>

      {/* 3. Stepper Card */}
      <View
        style={[
          styles.stepperCard,
          { backgroundColor: theme.surface, borderColor: theme.border },
        ]}
      >
        {COPY.onboarding.screen2.steps.map((step, idx) => {
          const isLast = idx === COPY.onboarding.screen2.steps.length - 1;
          return (
            <View
              key={step.title}
              style={[styles.stepRow, !isLast && styles.stepRowBottomGap]}
            >
              <View
                style={styles.stepLeftCol}
                importantForAccessibility="no-hide-descendants"
                accessibilityElementsHidden
              >
                <PopBox
                  ctx={ctx}
                  delayMs={tileDelays[idx]}
                  style={[styles.stepTile, { backgroundColor: theme.brandBlue }]}
                >
                  <Ionicons
                    name={SCREEN_2_STEP_ICONS[idx]}
                    size={20}
                    color={theme.textInverse}
                  />
                </PopBox>

                {!isLast && (
                  <GrowLine
                    ctx={ctx}
                    delayMs={connectorDelays[idx]}
                    color={theme.borderStrong}
                    style={styles.stepConnector}
                  />
                )}
              </View>

              <View style={styles.stepRightCol}>
                <RiseBox ctx={ctx} delayMs={textDelays[idx]}>
                  <Text style={[styles.stepTitle, { color: theme.textPrimary }]}>
                    {step.title}
                  </Text>
                  <Text style={[styles.stepDesc, { color: theme.textSecondary }]}>
                    {step.desc}
                  </Text>
                </RiseBox>

                {isLast && (
                  <PopBox
                    ctx={ctx}
                    delayMs={2400}
                    style={[
                      styles.publishedChip,
                      {
                        backgroundColor: theme.successBg,
                        borderRadius: theme.radius,
                      },
                    ]}
                  >
                    <Ionicons name="checkmark" size={13} color={theme.successText} />
                    <Text style={[styles.publishedChipText, { color: theme.successText }]}>
                      {COPY.onboarding.screen2.publishedChip}
                    </Text>
                  </PopBox>
                )}
              </View>
            </View>
          );
        })}
      </View>
    </View>
  );
}

export function SlideFreeToStart({ ctx, theme, planState }: SlideProps) {
  const stackPalettes = [
    { bg: theme.accentBg, fg: theme.accentText },
    { bg: theme.successBg, fg: theme.successText },
    { bg: theme.warningBg, fg: theme.warningText },
  ];

  const isLoading = !planState || planState.status === 'loading';
  const isReady = planState?.status === 'ready';
  const showPolicyLine =
    isReady && planState.config.teamMembersAlwaysFree !== false;

  return (
    <View style={styles.slideInner}>
      {/* 1. Floating Notification Card (float wraps rise card) */}
      <View
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
        style={styles.notifOuterWrap}
      >
        <FloatBox ctx={ctx} delayMs={1200}>
          <RiseBox
            ctx={ctx}
            delayMs={150}
            style={[
              styles.notifCard,
              { backgroundColor: theme.surface, borderColor: theme.border },
            ]}
          >
            <View style={[styles.notifTile, { backgroundColor: theme.brandBlue }]}>
              <Ionicons name="calendar-outline" size={18} color={theme.textInverse} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={[styles.notifTitle, { color: theme.textPrimary }]}>
                {COPY.onboarding.screen3.notifTitle}
              </Text>
              <Text style={[styles.notifSub, { color: theme.textSecondary }]}>
                {COPY.onboarding.screen3.notifSub}
              </Text>
            </View>
            <Text style={[styles.notifTime, { color: theme.textMuted }]}>
              {COPY.onboarding.screen3.notifTime}
            </Text>
          </RiseBox>
        </FloatBox>
      </View>

      {/* 2. Avatar Stack (decorative, 4 circles overlapping 8px) */}
      <View
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
        style={styles.avatarStack}
      >
        {ILLUSTRATION_SAMPLE.stackInitials.map((initials, idx) => {
          const palette = stackPalettes[idx];
          return (
            <PopBox
              key={initials}
              ctx={ctx}
              delayMs={500 + idx * 150}
              style={[
                styles.stackCircle,
                {
                  backgroundColor: palette.bg,
                  borderColor: theme.bg,
                  marginStart: idx === 0 ? 0 : -8,
                },
              ]}
            >
              <Text style={[styles.stackInitials, { color: palette.fg }]}>{initials}</Text>
            </PopBox>
          );
        })}
        <PopBox
          ctx={ctx}
          delayMs={950}
          style={[
            styles.stackCircle,
            {
              backgroundColor: theme.brandBlue,
              borderColor: theme.bg,
              marginStart: -8,
            },
          ]}
        >
          <Text style={[styles.stackPlus, { color: theme.textInverse }]}>
            {COPY.onboarding.screen3.plusBadge}
          </Text>
        </PopBox>
      </View>

      {/* 3. Pill, Title, Body */}
      <PillBadge
        icon="gift-outline"
        label={COPY.onboarding.screen3.pill}
        theme={theme}
        marginBottom={10}
      />
      <Text style={[styles.title, { color: theme.textPrimary }]}>
        {COPY.onboarding.screen3.title}
      </Text>
      <Text style={[styles.body, { color: theme.textSecondary, marginBottom: 12 }]}>
        {COPY.onboarding.screen3.body}
      </Text>

      {/* 4. Three Benefit Rows */}
      <View style={styles.benefitList}>
        {COPY.onboarding.screen3.benefits.map((label, idx) => (
          <RiseBox
            key={label}
            ctx={ctx}
            delayMs={900 + idx * 150}
            style={styles.benefitRow}
          >
            <Ionicons name="checkmark-circle" size={18} color={theme.success} />
            <Text style={[styles.benefitText, { color: theme.textPrimary }]}>{label}</Text>
          </RiseBox>
        ))}
      </View>

      {/* 5. Trial Card */}
      <PopBox
        ctx={ctx}
        delayMs={1500}
        style={[styles.trialCard, { backgroundColor: theme.accentBg }]}
      >
        <Ionicons name="ribbon-outline" size={24} color={theme.accentText} />
        <View style={{ flex: 1 }}>
          {isLoading ? (
            <View
              style={[styles.trialSkeleton, { backgroundColor: theme.skeleton }]}
              accessibilityLabel={COPY.onboarding.screen3.trialFallback}
            />
          ) : isReady ? (
            <>
              <Text style={[styles.trialLine1, { color: theme.accentText }]}>
                {COPY.onboarding.screen3.trialSummary(
                  planState.config.trialDays,
                  planState.config.trialSeats
                )}
              </Text>
              {showPolicyLine && (
                <Text style={[styles.trialLine2, { color: theme.accentText }]}>
                  {COPY.onboarding.screen3.trialPolicyLine}
                </Text>
              )}
            </>
          ) : (
            <Text style={[styles.trialLine1, { color: theme.accentText }]}>
              {COPY.onboarding.screen3.trialFallback}
            </Text>
          )}
        </View>
      </PopBox>
    </View>
  );
}

const styles = StyleSheet.create({
  slideInner: {
    width: '100%',
  },
  pill: {
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingVertical: 4,
    paddingHorizontal: 10,
    borderRadius: 999,
  },
  pillText: {
    fontSize: 11,
    fontWeight: '500',
  },
  title: {
    fontSize: 24,
    fontWeight: '500',
    lineHeight: 28.8,
    textAlign: 'center',
    marginBottom: 6,
  },
  body: {
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center',
  },

  /* Screen 1 */
  illustrationCard: {
    borderRadius: 20,
    borderWidth: 0.5,
    paddingTop: 14,
    paddingHorizontal: 14,
    paddingBottom: 12,
    marginBottom: 16,
  },
  gridWrap: {
    gap: 6,
  },
  gridRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  gridAvatarCol: {
    width: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  gridAvatar: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  gridAvatarText: {
    fontSize: 10,
    fontWeight: '500',
  },
  gridDayCol: {
    flex: 1,
    alignItems: 'center',
  },
  gridDayText: {
    fontSize: 11,
    fontWeight: '500',
  },
  gridCell: {
    flex: 1,
    height: 28,
    borderRadius: 8,
  },
  gridCellSlot: {
    flex: 1,
    height: 28,
    position: 'relative',
  },
  gridCellInner: {
    flex: 1,
    height: 28,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  conflictBanner: {
    marginTop: 10,
    paddingVertical: 7,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  conflictBannerText: {
    fontSize: 12,
    fontWeight: '500',
    flex: 1,
  },
  featureList: {
    gap: 8,
  },
  featureCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 14,
    borderWidth: 0.5,
    paddingVertical: 9,
    paddingHorizontal: 12,
  },
  featureTile: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  featureText: {
    fontSize: 13,
    flex: 1,
    flexShrink: 1,
  },

  /* Screen 2 */
  stepperCard: {
    borderRadius: 20,
    borderWidth: 0.5,
    paddingVertical: 16,
    paddingHorizontal: 14,
  },
  stepRow: {
    flexDirection: 'row',
    gap: 12,
  },
  stepRowBottomGap: {
    paddingBottom: 14,
  },
  stepLeftCol: {
    width: 40,
    alignItems: 'center',
  },
  stepTile: {
    width: 40,
    height: 40,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepConnector: {
    width: 2,
    flex: 1,
    minHeight: 26,
    marginVertical: 4,
  },
  stepRightCol: {
    flex: 1,
  },
  stepTitle: {
    fontSize: 14,
    fontWeight: '500',
    marginVertical: 2,
  },
  stepDesc: {
    fontSize: 12,
    lineHeight: 17,
  },
  publishedChip: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingVertical: 3,
    paddingHorizontal: 9,
    marginTop: 6,
  },
  publishedChipText: {
    fontSize: 11,
    fontWeight: '500',
  },

  /* Screen 3 */
  notifOuterWrap: {
    marginTop: 6,
    marginBottom: 10,
  },
  notifCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 16,
    borderWidth: 0.5,
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  notifTile: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  notifTitle: {
    fontSize: 13,
    fontWeight: '500',
  },
  notifSub: {
    fontSize: 12,
    marginTop: 1,
  },
  notifTime: {
    fontSize: 11,
  },
  avatarStack: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  stackCircle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stackInitials: {
    fontSize: 10,
    fontWeight: '500',
  },
  stackPlus: {
    fontSize: 11,
    fontWeight: '600',
  },
  benefitList: {
    alignSelf: 'center',
    maxWidth: '100%',
    gap: 7,
    marginBottom: 14,
  },
  benefitRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  benefitText: {
    fontSize: 13,
    flexShrink: 1,
  },
  trialCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 16,
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  trialSkeleton: {
    height: 15,
    width: '68%',
    borderRadius: 6,
  },
  trialLine1: {
    fontSize: 13,
    fontWeight: '500',
  },
  trialLine2: {
    fontSize: 12,
    marginTop: 2,
  },
});
