import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  StyleProp,
  StyleSheet,
  View,
  ViewStyle,
} from 'react-native';

export interface OnboardingAnimationContext {
  active: boolean;
  slideStartDelayMs: number;
  replayKey: number;
  isForeground: boolean;
  reduceMotion: boolean;
}

const POP_EASING = Easing.bezier(0.2, 0.9, 0.3, 1.2);
const EASE_OUT = Easing.out(Easing.ease);
const EASE_IN_OUT = Easing.inOut(Easing.ease);

interface PopBoxProps {
  ctx: OnboardingAnimationContext;
  delayMs: number;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}

/**
 * Pop entrance: opacity 0 -> 1 and scale 0.55 -> 1, 500ms cubic-bezier(.2,.9,.3,1.2).
 */
export function PopBox({ ctx, delayMs, style, children }: PopBoxProps) {
  const opacity = useRef(new Animated.Value(ctx.reduceMotion ? 1 : 0)).current;
  const scale = useRef(new Animated.Value(ctx.reduceMotion ? 1 : 0.55)).current;

  useEffect(() => {
    if (ctx.reduceMotion) {
      opacity.stopAnimation();
      scale.stopAnimation();
      opacity.setValue(1);
      scale.setValue(1);
      return;
    }
    if (!ctx.active) {
      opacity.stopAnimation();
      scale.stopAnimation();
      opacity.setValue(0);
      scale.setValue(0.55);
      return;
    }

    opacity.setValue(0);
    scale.setValue(0.55);

    const anim = Animated.sequence([
      Animated.delay(ctx.slideStartDelayMs + delayMs),
      Animated.parallel([
        Animated.timing(opacity, {
          toValue: 1,
          duration: 500,
          easing: EASE_OUT,
          useNativeDriver: true,
        }),
        Animated.timing(scale, {
          toValue: 1,
          duration: 500,
          easing: POP_EASING,
          useNativeDriver: true,
        }),
      ]),
    ]);
    anim.start();

    return () => {
      anim.stop();
    };
  }, [ctx.active, ctx.replayKey, ctx.reduceMotion, ctx.slideStartDelayMs, delayMs, opacity, scale]);

  return (
    <Animated.View style={[style, { opacity, transform: [{ scale }] }]}>
      {children}
    </Animated.View>
  );
}

interface RiseBoxProps {
  ctx: OnboardingAnimationContext;
  delayMs: number;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}

/**
 * Rise entrance: opacity 0 -> 1 and translateY 14px -> 0, 550ms ease-out.
 */
export function RiseBox({ ctx, delayMs, style, children }: RiseBoxProps) {
  const opacity = useRef(new Animated.Value(ctx.reduceMotion ? 1 : 0)).current;
  const translateY = useRef(new Animated.Value(ctx.reduceMotion ? 0 : 14)).current;

  useEffect(() => {
    if (ctx.reduceMotion) {
      opacity.stopAnimation();
      translateY.stopAnimation();
      opacity.setValue(1);
      translateY.setValue(0);
      return;
    }
    if (!ctx.active) {
      opacity.stopAnimation();
      translateY.stopAnimation();
      opacity.setValue(0);
      translateY.setValue(14);
      return;
    }

    opacity.setValue(0);
    translateY.setValue(14);

    const anim = Animated.sequence([
      Animated.delay(ctx.slideStartDelayMs + delayMs),
      Animated.parallel([
        Animated.timing(opacity, {
          toValue: 1,
          duration: 550,
          easing: EASE_OUT,
          useNativeDriver: true,
        }),
        Animated.timing(translateY, {
          toValue: 0,
          duration: 550,
          easing: EASE_OUT,
          useNativeDriver: true,
        }),
      ]),
    ]);
    anim.start();

    return () => {
      anim.stop();
    };
  }, [ctx.active, ctx.replayKey, ctx.reduceMotion, ctx.slideStartDelayMs, delayMs, opacity, translateY]);

  return (
    <Animated.View style={[style, { opacity, transform: [{ translateY }] }]}>
      {children}
    </Animated.View>
  );
}

interface GrowLineProps {
  ctx: OnboardingAnimationContext;
  delayMs: number;
  color: string;
  style?: StyleProp<ViewStyle>;
}

/**
 * Grow entrance: scaleY 0 -> 1 anchored from the top edge, 600ms ease-out.
 */
export function GrowLine({ ctx, delayMs, color, style }: GrowLineProps) {
  const progress = useRef(new Animated.Value(ctx.reduceMotion ? 1 : 0)).current;
  const [measuredHeight, setMeasuredHeight] = useState(26);

  useEffect(() => {
    if (ctx.reduceMotion) {
      progress.stopAnimation();
      progress.setValue(1);
      return;
    }
    if (!ctx.active) {
      progress.stopAnimation();
      progress.setValue(0);
      return;
    }

    progress.setValue(0);
    const anim = Animated.sequence([
      Animated.delay(ctx.slideStartDelayMs + delayMs),
      Animated.timing(progress, {
        toValue: 1,
        duration: 600,
        easing: EASE_OUT,
        useNativeDriver: true,
      }),
    ]);
    anim.start();

    return () => {
      anim.stop();
    };
  }, [ctx.active, ctx.replayKey, ctx.reduceMotion, ctx.slideStartDelayMs, delayMs, progress]);

  const half = measuredHeight / 2;
  const topAnchoredTranslate = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [-half, 0],
  });

  return (
    <View
      style={style}
      onLayout={(e) => {
        const h = e.nativeEvent.layout.height;
        if (h > 0 && Math.abs(h - measuredHeight) > 0.5) {
          setMeasuredHeight(h);
        }
      }}
    >
      <Animated.View
        style={{
          flex: 1,
          width: '100%',
          backgroundColor: color,
          borderRadius: 1,
          transform: [{ translateY: topAnchoredTranslate }, { scaleY: progress }],
        }}
      />
    </View>
  );
}

interface FloatBoxProps {
  ctx: OnboardingAnimationContext;
  delayMs: number;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}

/**
 * Continuous float loop: translateY 0 -> -4px -> 0, 3200ms ease-in-out.
 * Pauses immediately when inactive, backgrounded, or reduce-motion is enabled.
 */
export function FloatBox({ ctx, delayMs, style, children }: FloatBoxProps) {
  const translateY = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (ctx.reduceMotion || !ctx.active || !ctx.isForeground) {
      translateY.stopAnimation();
      translateY.setValue(0);
      return;
    }

    let cancelled = false;
    let loopAnim: Animated.CompositeAnimation | null = null;
    const timer = setTimeout(() => {
      if (cancelled) return;
      loopAnim = Animated.loop(
        Animated.sequence([
          Animated.timing(translateY, {
            toValue: -4,
            duration: 1600,
            easing: EASE_IN_OUT,
            useNativeDriver: true,
          }),
          Animated.timing(translateY, {
            toValue: 0,
            duration: 1600,
            easing: EASE_IN_OUT,
            useNativeDriver: true,
          }),
        ])
      );
      loopAnim.start();
    }, ctx.slideStartDelayMs + delayMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      loopAnim?.stop();
      translateY.stopAnimation();
    };
  }, [ctx.active, ctx.isForeground, ctx.reduceMotion, ctx.replayKey, ctx.slideStartDelayMs, delayMs, translateY]);

  return <Animated.View style={[style, { transform: [{ translateY }] }]}>{children}</Animated.View>;
}

interface PulseRingProps {
  ctx: OnboardingAnimationContext;
  startAfterMs: number;
  ringColor: string;
  borderRadius?: number;
}

/**
 * Expanding amber ring pulse: 1700ms ease-in-out infinite.
 * Pauses immediately when slide is inactive, app is backgrounded, or reduce-motion is enabled.
 */
export function PulseRing({ ctx, startAfterMs, ringColor, borderRadius = 8 }: PulseRingProps) {
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (ctx.reduceMotion || !ctx.active || !ctx.isForeground) {
      progress.stopAnimation();
      progress.setValue(0);
      return;
    }

    let cancelled = false;
    let loopAnim: Animated.CompositeAnimation | null = null;
    const timer = setTimeout(() => {
      if (cancelled) return;
      progress.setValue(0);
      loopAnim = Animated.loop(
        Animated.sequence([
          Animated.timing(progress, {
            toValue: 1,
            duration: 1700,
            easing: EASE_IN_OUT,
            useNativeDriver: true,
          }),
          Animated.timing(progress, {
            toValue: 0,
            duration: 0,
            useNativeDriver: true,
          }),
        ])
      );
      loopAnim.start();
    }, ctx.slideStartDelayMs + startAfterMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      loopAnim?.stop();
      progress.stopAnimation();
    };
  }, [ctx.active, ctx.isForeground, ctx.reduceMotion, ctx.replayKey, ctx.slideStartDelayMs, startAfterMs, progress]);

  if (ctx.reduceMotion || !ctx.active) {
    return null;
  }

  const ringScaleX = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 1.24],
  });
  const ringScaleY = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 1.42],
  });
  const ringOpacity = progress.interpolate({
    inputRange: [0, 0.15, 1],
    outputRange: [0, 1, 0],
  });

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        StyleSheet.absoluteFill,
        {
          borderRadius,
          borderWidth: 2,
          borderColor: ringColor,
          opacity: ringOpacity,
          transform: [{ scaleX: ringScaleX }, { scaleY: ringScaleY }],
        },
      ]}
    />
  );
}

interface NudgeArrowProps {
  active: boolean;
  isForeground: boolean;
  reduceMotion: boolean;
  rtl?: boolean;
  children: React.ReactNode;
}

/**
 * Horizontal arrow nudge loop on Screen 3 CTA: translateX 0 -> 4px -> 0, 1300ms ease-in-out.
 */
export function NudgeArrow({ active, isForeground, reduceMotion, rtl = false, children }: NudgeArrowProps) {
  const translateX = useRef(new Animated.Value(0)).current;
  const distance = rtl ? -4 : 4;

  useEffect(() => {
    if (reduceMotion || !active || !isForeground) {
      translateX.stopAnimation();
      translateX.setValue(0);
      return;
    }

    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(translateX, {
          toValue: distance,
          duration: 650,
          easing: EASE_IN_OUT,
          useNativeDriver: true,
        }),
        Animated.timing(translateX, {
          toValue: 0,
          duration: 650,
          easing: EASE_IN_OUT,
          useNativeDriver: true,
        }),
      ])
    );
    anim.start();

    return () => {
      anim.stop();
      translateX.stopAnimation();
    };
  }, [active, isForeground, reduceMotion, distance, translateX]);

  return <Animated.View style={{ transform: [{ translateX }] }}>{children}</Animated.View>;
}
