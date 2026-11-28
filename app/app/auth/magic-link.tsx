import React, { useEffect, useState } from 'react';
import { View, Text, ActivityIndicator, TouchableOpacity, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../../store/auth';
import { useScheduleStore } from '../../store/schedule';
import { API_BASE_URL } from '../../utils/api';

/**
 * Deep-link callback for `rota://auth/magic-link?token=...&email=...`
 * Verifies single-use token, loads session + memberships, and navigates straight to Dashboard.
 */
export default function MagicLinkCallbackScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ token?: string; email?: string }>();
  const { setAuth } = useAuthStore();
  const { syncFromServer } = useScheduleStore();
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const verify = async () => {
      const token = typeof params.token === 'string' ? params.token.trim() : '';
      if (!token) {
        setErrorMsg('Magic link token is missing or malformed.');
        return;
      }

      try {
        const res = await fetch(`${API_BASE_URL}/api/auth/magic-link/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token,
            email: typeof params.email === 'string' ? params.email.trim() : undefined,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || 'Could not verify magic link.');
        }
        if (!active) return;
        await setAuth(data.user, data.accessToken, data.refreshToken || 'demo_refresh_token');
        await syncFromServer(data.accessToken, data.user.role, data.user.teamId, data.user.name);
        router.replace('/(tabs)');
      } catch (err: any) {
        if (!active) return;
        setErrorMsg(err.message || 'Magic link is invalid or has expired.');
      }
    };

    verify();
    return () => {
      active = false;
    };
  }, [params.token, params.email, router, setAuth, syncFromServer]);

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom', 'left', 'right']}>
      {errorMsg ? (
        <View style={styles.card}>
          <View style={styles.errorCircle}>
            <Ionicons name="alert-circle" size={30} color="#DC2626" />
          </View>
          <Text style={styles.title}>Magic Link Expired</Text>
          <Text style={styles.subtitle}>{errorMsg}</Text>
          <TouchableOpacity
            style={styles.btn}
            onPress={() => router.replace({ pathname: '/auth', params: { mode: 'LOGIN' } })}
          >
            <Text style={styles.btnText}>Back to Sign In</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <View style={styles.card}>
          <ActivityIndicator size="large" color="#2563EB" />
          <Text style={styles.title}>Signing You In...</Text>
          <Text style={styles.subtitle}>Verifying your single-use Rota magic link</Text>
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#F0F4FF',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    maxWidth: 380,
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 24,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  errorCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: '#FEE2E2',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 12,
  },
  title: { fontSize: 18, fontWeight: '800', color: '#0F172A', marginTop: 12, marginBottom: 6 },
  subtitle: { fontSize: 13, color: '#64748B', textAlign: 'center', lineHeight: 19, marginBottom: 18 },
  btn: {
    backgroundColor: '#2563EB',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 12,
  },
  btnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '800' },
});
