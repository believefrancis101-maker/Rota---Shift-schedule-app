import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  AppState,
  BackHandler,
  Easing,
  I18nManager,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { COPY } from '../constants/copy';
import { usePublicPlanConfig } from '../constants/plans';
import { AppTheme, useAppTheme } from '../constants/theme';
import { useAuthStore } from '../store/auth';
import { useResponsiveLayout } from '../utils/responsive';
import {
  NudgeArrow,
  OnboardingAnimationContext,
} from '../components/onboarding/OnboardingAnimations';
import {
  SlideFreeToStart,
  SlideHowItWorks,
  SlideWhatIsRota,
} from '../components/onboarding/OnboardingSlides';

const TOTAL_SLIDES = 3;
const SLIDE_TRANSITION_MS = 380;
const SLIDE_EASING = Easing.bezier(0.3, 0.7, 0.2, 1);
const ANIMATION_START_AFTER_CHANGE_MS = 180;
const SWIPE_THRESHOLD_PX = 40;
const DOT_TRANSITION_MS = 300;
const MAX_COLUMN_WIDTH = 480;

interface PaginationDotProps {
  index: number;
  active: boolean;
  reduceMotion: boolean;
  theme: AppTheme;
  focused: boolean;
  onFocusChange: (focused: boolean) => void;
  onPress: () => void;
}

function PaginationDot({
  index,
  active,
  reduceMotion,
  theme,
  focused,
  onFocusChange,
  onPress,
}: PaginationDotProps) {
  const widthAnim = useRef(new Animated.Value(active ? 22 : 6)).current;
  const colorAnim = useRef(new Animated.Value(active ? 1 : 0)).current;

  useEffect(() => {
    const targetW = active ? 22 : 6;
    const targetC = active ? 1 : 0;

    if (reduceMotion) {
      widthAnim.stopAnimation();
      colorAnim.stopAnimation();
      widthAnim.setValue(targetW);
      colorAnim.setValue(targetC);
      return;
    }

    Animated.parallel([
      Animated.timing(widthAnim, {
        toValue: targetW,
        duration: DOT_TRANSITION_MS,
        easing: Easing.out(Easing.ease),
        useNativeDriver: false,
      }),
      Animated.timing(colorAnim, {
        toValue: targetC,
        duration: DOT_TRANSITION_MS,
        easing: Easing.out(Easing.ease),
        useNativeDriver: false,
      }),
    ]).start();
  }, [active, reduceMotion, widthAnim, colorAnim]);

  const backgroundColor = colorAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [theme.borderStrong, theme.brandBlue],
  });

  return (
    <Pressable
      onPress={onPress}
      onFocus={() => onFocusChange(true)}
      onBlur={() => onFocusChange(false)}
      accessibilityRole="button"
      accessibilityLabel={COPY.onboarding.dotLabel(index + 1)}
      accessibilityState={{ selected: active }}
      style={[
        styles.dotTapTarget,
        active ? styles.dotTapTargetActive : styles.dotTapTargetInactive,
        focused && { borderWidth: 2, borderColor: theme.focusRing, borderRadius: 22 },
      ]}
    >
      <Animated.View
        style={[
          styles.dotVisual,
          {
            width: widthAnim,
            backgroundColor,
          },
        ]}
      />
    </Pressable>
  );
}

export default function OnboardingScreen() {
  const router = useRouter();
  const theme = useAppTheme();
  const layout = useResponsiveLayout();
  const planState = usePublicPlanConfig();
  const setOnboardingSeen = useAuthStore((s) => s.setOnboardingSeen);

  const isRtl = I18nManager.isRTL;
  const fallbackColumnWidth = Math.min(layout.width || 390, MAX_COLUMN_WIDTH);
  const [columnWidth, setColumnWidth] = useState(fallbackColumnWidth);

  const [currentIndex, setCurrentIndex] = useState(0);
  const [slideStartDelayMs, setSlideStartDelayMs] = useState(0);
  const [replayKeys, setReplayKeys] = useState<[number, number, number]>([1, 0, 0]);
  const [reduceMotion, setReduceMotion] = useState(false);
  const [isForeground, setIsForeground] = useState(AppState.currentState === 'active');
  const [focusedId, setFocusedId] = useState<string | null>(null);

  const currentIndexRef = useRef(0);
  const columnWidthRef = useRef(columnWidth);
  const trackX = useRef(new Animated.Value(0)).current;
  const activeSlideAnim = useRef<Animated.CompositeAnimation | null>(null);

  useEffect(() => {
    columnWidthRef.current = columnWidth;
  }, [columnWidth]);

  // Keep track offset synced on orientation/window resize without changing active slide
  useEffect(() => {
    const dir = isRtl ? 1 : -1;
    trackX.stopAnimation();
    trackX.setValue(dir * currentIndexRef.current * columnWidth);
  }, [columnWidth, isRtl, trackX]);

  // Respect system Reduce Motion preference live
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

  // Pause looping animations when backgrounded
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      setIsForeground(nextState === 'active');
    });
    return () => sub.remove();
  }, []);

  const animateTrackTo = useCallback(
    (targetIndex: number, immediate = false) => {
      const dir = isRtl ? 1 : -1;
      const targetX = dir * targetIndex * columnWidthRef.current;
      activeSlideAnim.current?.stop();

      if (immediate || reduceMotion) {
        trackX.setValue(targetX);
        return;
      }

      const anim = Animated.timing(trackX, {
        toValue: targetX,
        duration: SLIDE_TRANSITION_MS,
        easing: SLIDE_EASING,
        useNativeDriver: true,
      });
      activeSlideAnim.current = anim;
      anim.start();
    },
    [isRtl, reduceMotion, trackX]
  );

  const goToSlide = useCallback(
    (rawTarget: number) => {
      const target = Math.max(0, Math.min(TOTAL_SLIDES - 1, rawTarget));
      if (target === currentIndexRef.current) {
        animateTrackTo(target, false);
        return;
      }

      currentIndexRef.current = target;
      setSlideStartDelayMs(ANIMATION_START_AFTER_CHANGE_MS);
      setReplayKeys((prev) => {
        const next: [number, number, number] = [...prev] as [number, number, number];
        next[target] += 1;
        return next;
      });
      setCurrentIndex(target);
      animateTrackTo(target, false);

      AccessibilityInfo.announceForAccessibility?.(
        COPY.onboarding.slideAnnouncement(target + 1, TOTAL_SLIDES)
      );
    },
    [animateTrackTo]
  );

  // Android hardware back button moves back one slide, or exits on slide 1
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (currentIndexRef.current > 0) {
        goToSlide(currentIndexRef.current - 1);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [goToSlide]);

  const handleSkip = () => {
    void setOnboardingSeen(true);
    goToSlide(TOTAL_SLIDES - 1);
  };

  const handlePrimaryPress = () => {
    if (currentIndex < TOTAL_SLIDES - 1) {
      goToSlide(currentIndex + 1);
      return;
    }
    void setOnboardingSeen(true);
    router.replace('/auth');
  };

  const handleBack = () => {
    if (currentIndex > 0) {
      goToSlide(currentIndex - 1);
    }
  };

  const handleLogin = () => {
    void setOnboardingSeen(true);
    router.replace({ pathname: '/auth', params: { mode: 'LOGIN' } });
  };

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, gesture) =>
          Math.abs(gesture.dx) > 10 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.2,
        onPanResponderMove: (_, gesture) => {
          if (reduceMotion) return;
          const dir = isRtl ? 1 : -1;
          const base = dir * currentIndexRef.current * columnWidthRef.current;
          // Gentle resistance at edges
          const atStart = currentIndexRef.current === 0 && (isRtl ? gesture.dx < 0 : gesture.dx > 0);
          const atEnd =
            currentIndexRef.current === TOTAL_SLIDES - 1 && (isRtl ? gesture.dx > 0 : gesture.dx < 0);
          const dampenedDx = atStart || atEnd ? gesture.dx * 0.25 : gesture.dx;
          trackX.setValue(base + dampenedDx);
        },
        onPanResponderRelease: (_, gesture) => {
          const idx = currentIndexRef.current;
          if (Math.abs(gesture.dx) >= SWIPE_THRESHOLD_PX) {
            const forwardSwipe = isRtl ? gesture.dx > 0 : gesture.dx < 0;
            const nextIdx = forwardSwipe ? idx + 1 : idx - 1;
            const clamped = Math.max(0, Math.min(TOTAL_SLIDES - 1, nextIdx));
            if (clamped !== idx) {
              goToSlide(clamped);
              return;
            }
          }
          animateTrackTo(idx, false);
        },
        onPanResponderTerminate: () => {
          animateTrackTo(currentIndexRef.current, false);
        },
      }),
    [animateTrackTo, goToSlide, isRtl, reduceMotion, trackX]
  );

  const isFirst = currentIndex === 0;
  const isLast = currentIndex === TOTAL_SLIDES - 1;
  const backArrowIcon: keyof typeof Ionicons.glyphMap = isRtl ? 'arrow-forward' : 'arrow-back';
  const forwardArrowIcon: keyof typeof Ionicons.glyphMap = isRtl ? 'arrow-back' : 'arrow-forward';

  const makeSlideCtx = (index: 0 | 1 | 2): OnboardingAnimationContext => ({
    active: currentIndex === index,
    slideStartDelayMs,
    replayKey: replayKeys[index],
    isForeground,
    reduceMotion,
  });

  return (
    <SafeAreaView
      style={[styles.safeArea, { backgroundColor: theme.bg }]}
      edges={['top', 'bottom', 'left', 'right']}
    >
      <View
        style={styles.columnContainer}
        onLayout={(e) => {
          const w = Math.round(e.nativeEvent.layout.width);
          if (w > 0 && w !== columnWidth) {
            setColumnWidth(w);
          }
        }}
      >
        {/* 1. Shared Header Row (padding 0 16px 10px) */}
        <View style={styles.headerRow}>
          <View style={styles.brandRow}>
            <View style={[styles.logoTile, { backgroundColor: theme.brandBlue }]}>
              <Ionicons name="calendar-outline" size={16} color={theme.textInverse} />
            </View>
            <Text style={[styles.wordmark, { color: theme.textPrimary }]}>
              {COPY.brand.name}
            </Text>
          </View>

          <Pressable
            onPress={handleSkip}
            disabled={isLast}
            onFocus={() => setFocusedId('skip')}
            onBlur={() => setFocusedId((cur) => (cur === 'skip' ? null : cur))}
            accessibilityRole="button"
            accessibilityLabel={COPY.onboarding.skip}
            importantForAccessibility={isLast ? 'no-hide-descendants' : 'yes'}
            accessibilityElementsHidden={isLast}
            style={[
              styles.skipBtn,
              isLast && styles.hiddenPreserveLayout,
              focusedId === 'skip' && { borderColor: theme.focusRing, borderWidth: 2 },
            ]}
            {...(Platform.OS === 'web'
              ? ({ tabIndex: isLast ? -1 : 0, 'aria-hidden': isLast } as any)
              : {})}
          >
            <Text style={[styles.skipText, { color: theme.textSecondary }]}>
              {COPY.onboarding.skip}
            </Text>
          </Pressable>
        </View>

        {/* Polite screen change region for web assistive tech */}
        {Platform.OS === 'web' && (
          <Text
            style={styles.srOnly}
            aria-live="polite"
          >
            {COPY.onboarding.slideAnnouncement(currentIndex + 1, TOTAL_SLIDES)}
          </Text>
        )}

        {/* 2. Scrollable Equal-Height Horizontal Carousel Viewport */}
        <ScrollView
          style={[
            styles.scrollViewport,
            Platform.OS === 'web' ? ({ touchAction: 'pan-y' } as any) : undefined,
          ]}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
          bounces={false}
        >
          <View
            style={styles.carouselRegion}
            accessibilityLabel={COPY.onboarding.carouselA11yLabel}
            {...(Platform.OS === 'web' ? ({ role: 'region', 'aria-roledescription': 'carousel' } as any) : {})}
            {...panResponder.panHandlers}
          >
            <Animated.View
              style={[
                styles.track,
                {
                  width: columnWidth * TOTAL_SLIDES,
                  transform: [{ translateX: trackX }],
                },
              ]}
            >
              {[0, 1, 2].map((idx) => {
                const isActive = currentIndex === idx;
                const ctx = makeSlideCtx(idx as 0 | 1 | 2);
                return (
                  <View
                    key={idx}
                    style={[styles.slideFrame, { width: columnWidth }]}
                    pointerEvents={isActive ? 'auto' : 'none'}
                    importantForAccessibility={isActive ? 'yes' : 'no-hide-descendants'}
                    accessibilityElementsHidden={!isActive}
                    accessibilityLabel={COPY.onboarding.slideGroupLabel(idx + 1, TOTAL_SLIDES)}
                    {...(Platform.OS === 'web'
                      ? ({
                          role: 'group',
                          'aria-roledescription': 'slide',
                          'aria-hidden': !isActive,
                          tabIndex: isActive ? 0 : -1,
                        } as any)
                      : {})}
                  >
                    {idx === 0 && <SlideWhatIsRota ctx={ctx} theme={theme} />}
                    {idx === 1 && <SlideHowItWorks ctx={ctx} theme={theme} />}
                    {idx === 2 && (
                      <SlideFreeToStart ctx={ctx} theme={theme} planState={planState} />
                    )}
                  </View>
                );
              })}
            </Animated.View>
          </View>
        </ScrollView>

        {/* 3. Shared Footer (padding 0 16px) */}
        <View style={styles.footer}>
          {/* a) Dots */}
          <View style={styles.dotsRow}>
            {[0, 1, 2].map((idx) => (
              <PaginationDot
                key={idx}
                index={idx}
                active={currentIndex === idx}
                reduceMotion={reduceMotion}
                theme={theme}
                focused={focusedId === `dot-${idx}`}
                onFocusChange={(f) =>
                  setFocusedId((cur) => (f ? `dot-${idx}` : cur === `dot-${idx}` ? null : cur))
                }
                onPress={() => goToSlide(idx)}
              />
            ))}
          </View>

          {/* b) Back + Next / Start Free Trial row */}
          <View style={styles.buttonRow}>
            <Pressable
              onPress={handleBack}
              disabled={isFirst}
              onFocus={() => setFocusedId('back')}
              onBlur={() => setFocusedId((cur) => (cur === 'back' ? null : cur))}
              accessibilityRole="button"
              accessibilityLabel={COPY.onboarding.backA11y}
              importantForAccessibility={isFirst ? 'no-hide-descendants' : 'yes'}
              accessibilityElementsHidden={isFirst}
              style={[
                styles.backBtn,
                {
                  backgroundColor: theme.surface,
                  borderColor:
                    focusedId === 'back' ? theme.focusRing : theme.border,
                  borderWidth: focusedId === 'back' ? 2 : 0.5,
                },
                isFirst && styles.hiddenPreserveLayout,
              ]}
              {...(Platform.OS === 'web'
                ? ({ tabIndex: isFirst ? -1 : 0, 'aria-hidden': isFirst } as any)
                : {})}
            >
              <Ionicons name={backArrowIcon} size={18} color={theme.textPrimary} />
            </Pressable>

            <Pressable
              onPress={handlePrimaryPress}
              onFocus={() => setFocusedId('primary')}
              onBlur={() => setFocusedId((cur) => (cur === 'primary' ? null : cur))}
              accessibilityRole="button"
              accessibilityLabel={
                isLast ? COPY.onboarding.startTrial : COPY.onboarding.next
              }
              style={({ pressed }) => [
                styles.primaryBtn,
                { backgroundColor: theme.brandBlue },
                pressed && { opacity: 0.9 },
                focusedId === 'primary' && {
                  borderWidth: 2,
                  borderColor: theme.focusRing,
                },
              ]}
            >
              <Text style={[styles.primaryBtnText, { color: theme.textInverse }]}>
                {isLast ? COPY.onboarding.startTrial : COPY.onboarding.next}
              </Text>
              <NudgeArrow
                active={isLast}
                isForeground={isForeground}
                reduceMotion={reduceMotion}
                rtl={isRtl}
              >
                <Ionicons name={forwardArrowIcon} size={16} color={theme.textInverse} />
              </NudgeArrow>
            </Pressable>
          </View>

          {/* c) Login Link */}
          <View style={styles.loginRow}>
            <Text style={[styles.loginPromptText, { color: theme.textSecondary }]}>
              {COPY.onboarding.footerPrompt}
            </Text>
            <Pressable
              onPress={handleLogin}
              onFocus={() => setFocusedId('login')}
              onBlur={() => setFocusedId((cur) => (cur === 'login' ? null : cur))}
              accessibilityRole="link"
              accessibilityLabel={COPY.onboarding.footerLogin}
              style={[
                styles.loginTapTarget,
                focusedId === 'login' && {
                  borderWidth: 2,
                  borderColor: theme.focusRing,
                  borderRadius: 8,
                },
              ]}
            >
              <Text style={[styles.loginActionText, { color: theme.brandBlueInteractiveText }]}>
                {COPY.onboarding.footerLogin}
              </Text>
            </Pressable>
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
  columnContainer: {
    flex: 1,
    width: '100%',
    maxWidth: MAX_COLUMN_WIDTH,
    alignSelf: 'center',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 6,
    paddingHorizontal: 16,
    paddingBottom: 10,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  logoTile: {
    width: 26,
    height: 26,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  wordmark: {
    fontSize: 15,
    fontWeight: '500',
    letterSpacing: 2,
  },
  skipBtn: {
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: 6,
    alignItems: 'flex-end',
    justifyContent: 'center',
    borderRadius: 8,
  },
  skipText: {
    fontSize: 13,
    fontWeight: '500',
  },
  hiddenPreserveLayout: {
    opacity: 0,
  },
  srOnly: {
    position: 'absolute',
    width: 1,
    height: 1,
    overflow: 'hidden',
    opacity: 0,
  },
  scrollViewport: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  carouselRegion: {
    width: '100%',
    overflow: 'hidden',
  },
  track: {
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  slideFrame: {
    paddingTop: 4,
    paddingHorizontal: 16,
    paddingBottom: 8,
    justifyContent: 'center',
  },
  footer: {
    paddingHorizontal: 16,
    paddingBottom: 10,
  },
  dotsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginTop: 10,
    marginBottom: 12,
  },
  dotTapTarget: {
    height: 44,
    minWidth: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginVertical: -19,
  },
  dotTapTargetInactive: {
    marginHorizontal: -19,
  },
  dotTapTargetActive: {
    marginHorizontal: -11,
  },
  dotVisual: {
    height: 6,
    borderRadius: 3,
  },
  buttonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  backBtn: {
    minWidth: 44,
    minHeight: 46,
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtn: {
    flex: 1,
    minHeight: 46,
    borderRadius: 14,
    padding: 13,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  primaryBtnText: {
    fontSize: 15,
    fontWeight: '600',
  },
  loginRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 12,
    flexWrap: 'wrap',
  },
  loginPromptText: {
    fontSize: 13,
  },
  loginTapTarget: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 4,
    marginVertical: -11,
  },
  loginActionText: {
    fontSize: 13,
    fontWeight: '500',
  },
});
