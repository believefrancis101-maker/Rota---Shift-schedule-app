import React, { useEffect, useRef } from 'react';
import { View, Text, StyleSheet, Animated, Linking } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../store/auth';
import { useResponsiveLayout } from '../utils/responsive';
import { parseInviteDeepLink } from '../utils/deepLink';

export default function SplashScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const layout = useResponsiveLayout();
  const { loadFromSecureStore } = useAuthStore();
  const scaleAnim = useRef(new Animated.Value(0.7)).current;
  const opacityAnim = useRef(new Animated.Value(0)).current;
  const taglineAnim = useRef(new Animated.Value(0)).current;
  const taglineSlideAnim = useRef(new Animated.Value(20)).current;

  useEffect(() => {
    // Brand entrance animation
    Animated.sequence([
      Animated.parallel([
        Animated.spring(scaleAnim, {
          toValue: 1,
          friction: 5,
          tension: 60,
          useNativeDriver: true,
        }),
        Animated.timing(opacityAnim, {
          toValue: 1,
          duration: 600,
          useNativeDriver: true,
        }),
      ]),
      Animated.parallel([
        Animated.timing(taglineAnim, {
          toValue: 1,
          duration: 400,
          useNativeDriver: true,
        }),
        Animated.spring(taglineSlideAnim, {
          toValue: 0,
          friction: 8,
          tension: 60,
          useNativeDriver: true,
        }),
      ]),
    ]).start();

    // Check session / invite deep link and navigate
    const checkSessionAndProceed = async () => {
      await loadFromSecureStore();
      const initialUrl = await Linking.getInitialURL().catch(() => null);
      const parsedInvite = parseInviteDeepLink({ url: initialUrl });

      setTimeout(() => {
        if (parsedInvite.isInvite) {
          if (parsedInvite.targetRoute === '/invite') {
            router.replace({
              pathname: '/invite',
              params: {
                ...(parsedInvite.token ? { token: parsedInvite.token } : {}),
                ...(parsedInvite.code ? { code: parsedInvite.code } : {}),
                ...(parsedInvite.email ? { email: parsedInvite.email } : {}),
              },
            });
            return;
          }
          router.replace({
            pathname: '/auth',
            params: {
              step: 'form',
              accountType: 'WORKER',
              ...(parsedInvite.code ? { code: parsedInvite.code } : {}),
              ...(parsedInvite.email ? { email: parsedInvite.email } : {}),
            },
          });
          return;
        }

        const state = useAuthStore.getState();
        const currentUser = state.user;
        if (currentUser) {
          if (
            currentUser.teamId &&
            state.onboardingStepByOrg[currentUser.teamId] === 'DEPARTMENTS'
          ) {
            router.replace('/setup-departments');
          } else {
            router.replace('/(tabs)');
          }
        } else {
          router.replace(state.onboardingSeen ? '/auth' : '/onboarding');
        }
      }, 1800);
    };

    checkSessionAndProceed();
  }, []);

  const logoBoxSize = layout.isCompactPhone ? 74 : 88;
  const circleScale = Math.min(1.25, layout.width / 390);

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom', 'left', 'right']}>
      {/* Decorative circles scaled cleanly to screen width */}
      <View
        style={[
          styles.decorCircle1,
          {
            width: Math.round(280 * circleScale),
            height: Math.round(280 * circleScale),
            borderRadius: Math.round(140 * circleScale),
          },
        ]}
      />
      <View
        style={[
          styles.decorCircle2,
          {
            width: Math.round(190 * circleScale),
            height: Math.round(190 * circleScale),
            borderRadius: Math.round(95 * circleScale),
          },
        ]}
      />
      <View
        style={[
          styles.decorCircle3,
          {
            width: Math.round(240 * circleScale),
            height: Math.round(240 * circleScale),
            borderRadius: Math.round(120 * circleScale),
          },
        ]}
      />

      <Animated.View
        style={[
          styles.content,
          {
            paddingHorizontal: layout.horizontalPadding,
            opacity: opacityAnim,
            transform: [{ scale: scaleAnim }],
          },
        ]}
      >
        <View
          style={[
            styles.logoCircle,
            {
              width: logoBoxSize,
              height: logoBoxSize,
              borderRadius: Math.round(logoBoxSize * 0.32),
            },
          ]}
        >
          <Ionicons name="calendar-sharp" size={layout.isCompactPhone ? 38 : 44} color="#FFFFFF" />
        </View>

        <Text style={[styles.brandTitle, { fontSize: layout.scaleFont(42) }]}>ROTA</Text>

        <Animated.View
          style={{
            opacity: taglineAnim,
            transform: [{ translateY: taglineSlideAnim }],
          }}
        >
          <Text style={[styles.brandSubtitle, { fontSize: layout.scaleFont(15) }]}>
            Intelligent Workforce Scheduling
          </Text>
        </Animated.View>
      </Animated.View>

      <Animated.View
        style={[styles.footer, { bottom: Math.max(insets.bottom + 24, 36), opacity: taglineAnim }]}
      >
        <View style={styles.badge}>
          <Ionicons name="shield-checkmark" size={13} color="#60A5FA" style={{ marginRight: 6 }} />
          <Text style={styles.badgeText}>Secure • Offline First</Text>
        </View>
        <Text style={styles.versionText}>Version 1.0.0</Text>
      </Animated.View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0F172A',
    justifyContent: 'center',
    alignItems: 'center',
  },
  decorCircle1: {
    position: 'absolute',
    width: 300,
    height: 300,
    borderRadius: 150,
    backgroundColor: '#1E3A8A',
    opacity: 0.2,
    top: -60,
    right: -80,
  },
  decorCircle2: {
    position: 'absolute',
    width: 200,
    height: 200,
    borderRadius: 100,
    backgroundColor: '#1D4ED8',
    opacity: 0.15,
    bottom: 100,
    left: -50,
  },
  decorCircle3: {
    position: 'absolute',
    width: 260,
    height: 260,
    borderRadius: 130,
    backgroundColor: '#1E3A8A',
    opacity: 0.3,
  },
  content: {
    alignItems: 'center',
    paddingHorizontal: 24,
  },
  logoCircle: {
    width: 88,
    height: 88,
    borderRadius: 28,
    backgroundColor: '#2563EB',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 20,
    shadowColor: '#3B82F6',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.5,
    shadowRadius: 24,
    elevation: 12,
  },
  brandTitle: {
    fontSize: 42,
    fontWeight: '900',
    color: '#FFFFFF',
    letterSpacing: 6,
    marginBottom: 8,
  },
  brandSubtitle: {
    fontSize: 15,
    fontWeight: '500',
    color: '#94A3B8',
    textAlign: 'center',
  },
  footer: {
    position: 'absolute',
    bottom: 48,
    alignItems: 'center',
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(30, 58, 138, 0.5)',
    paddingVertical: 7,
    paddingHorizontal: 16,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(96, 165, 250, 0.2)',
    marginBottom: 10,
  },
  badgeText: {
    color: '#CBD5E1',
    fontSize: 12,
    fontWeight: '600',
  },
  versionText: {
    color: '#475569',
    fontSize: 12,
    fontWeight: '500',
  },
});
