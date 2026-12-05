import React, { useEffect } from 'react';
import { Stack } from 'expo-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SafeAreaProvider, initialWindowMetrics } from 'react-native-safe-area-context';
import { registerQueryLifecycleHandlers, useAuthStore } from '../store/auth';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000 * 60 * 5, // 5 minutes
      retry: 2,
    },
  },
});

export default function RootLayout() {
  useEffect(() => {
    const unregister = registerQueryLifecycleHandlers({
      onSessionOrOrgChange: () => {
        void queryClient.cancelQueries();
        queryClient.clear();
      },
    });
    void useAuthStore.getState().loadFromSecureStore();
    return unregister;
  }, []);

  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <QueryClientProvider client={queryClient}>
        <Stack screenOptions={{ headerShown: false }}>
          <Stack.Screen name="splash" options={{ animation: 'fade' }} />
          <Stack.Screen name="onboarding" options={{ animation: 'slide_from_right' }} />
          <Stack.Screen name="auth" options={{ animation: 'slide_from_bottom' }} />
          <Stack.Screen name="setup-departments" options={{ animation: 'slide_from_right' }} />
          <Stack.Screen name="auth/magic-link" options={{ animation: 'fade' }} />
          <Stack.Screen name="(tabs)" options={{ animation: 'fade' }} />
          <Stack.Screen name="create-shift" options={{ animation: 'slide_from_bottom', presentation: 'card' }} />
          <Stack.Screen name="join-team" options={{ animation: 'slide_from_bottom', presentation: 'card' }} />
          <Stack.Screen name="invite" options={{ animation: 'fade' }} />
          <Stack.Screen name="invite-staff" options={{ animation: 'slide_from_bottom', presentation: 'card' }} />
          <Stack.Screen name="shift-dispute" options={{ animation: 'slide_from_bottom', presentation: 'card' }} />
          <Stack.Screen name="availability-leave" options={{ animation: 'slide_from_bottom', presentation: 'card' }} />
          <Stack.Screen name="request-availability" options={{ animation: 'slide_from_bottom', presentation: 'card' }} />
          <Stack.Screen name="request-time-off" options={{ animation: 'slide_from_bottom', presentation: 'card' }} />
          <Stack.Screen name="my-requests" options={{ animation: 'slide_from_right' }} />
          <Stack.Screen name="report-absence" options={{ animation: 'slide_from_bottom', presentation: 'card' }} />
          <Stack.Screen name="manager-requests" options={{ animation: 'slide_from_right' }} />
          <Stack.Screen name="schedule-builder" options={{ animation: 'slide_from_right' }} />
          <Stack.Screen name="team-availability" options={{ animation: 'slide_from_right' }} />
          <Stack.Screen name="timesheets" options={{ animation: 'slide_from_right' }} />
          <Stack.Screen name="settings" options={{ animation: 'slide_from_right' }} />
          <Stack.Screen name="org-config" options={{ animation: 'slide_from_right' }} />
          <Stack.Screen name="swap-review" options={{ animation: 'slide_from_right' }} />
          <Stack.Screen name="billing" options={{ animation: 'slide_from_right' }} />
          <Stack.Screen name="profile" options={{ animation: 'slide_from_right' }} />
        </Stack>
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}
