import React from 'react';
import { Tabs } from 'expo-router';
import { View, Text, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { isActiveOrgManager, useAuthStore } from '../../store/auth';
import { useScheduleStore } from '../../store/schedule';
import { useActivityFeed } from '../../hooks/useShifts';
import { useResponsiveLayout } from '../../utils/responsive';
import { COPY } from '../../constants/copy';

function TabIconWithBadge({
  focused,
  iconFocused,
  iconDefault,
  color,
  badgeCount = 0,
}: {
  focused: boolean;
  iconFocused: keyof typeof Ionicons.glyphMap;
  iconDefault: keyof typeof Ionicons.glyphMap;
  color: string;
  badgeCount?: number;
}) {
  // Fixed outer dimensions guarantee zero layout shift when badge toggles on/off
  return (
    <View style={[styles.iconSlot, focused && styles.activeIconWrap]}>
      <Ionicons name={focused ? iconFocused : iconDefault} size={22} color={color} />
      {badgeCount > 0 && (
        <View style={styles.badgePill} pointerEvents="none">
          <Text style={styles.badgePillText}>{badgeCount > 99 ? '99+' : badgeCount}</Text>
        </View>
      )}
    </View>
  );
}

export default function TabsLayout() {
  const { user } = useAuthStore();
  const insets = useSafeAreaInsets();
  const layout = useResponsiveLayout();
  const teamId = useScheduleStore((s) => s.teamId);
  const isCompany = isActiveOrgManager(user, teamId || user?.teamId);

  const teamMembers = useScheduleStore((s) => s.teamMembers);
  const availabilityRequests = useScheduleStore((s) => s.availabilityRequests);
  const leaveRequests = useScheduleStore((s) => s.leaveRequests);
  const absenceReports = useScheduleStore((s) => s.absenceReports);
  const localActivityFeed = useScheduleStore((s) => s.activityFeed);
  const readActivityIds = useScheduleStore((s) => s.readActivityIds);
  const { data: feedPages } = useActivityFeed();

  const pendingApprovalsCount = teamMembers.filter(
    (m) => m.membershipStatus === 'PENDING'
  ).length;
  const pendingManagerRequestsCount =
    availabilityRequests.filter(
      (r) => r.status === 'PENDING' || r.status === 'CLARIFICATION_REQUESTED'
    ).length +
    leaveRequests.filter(
      (r) =>
        r.status === 'PENDING' ||
        r.status === 'CLARIFICATION_REQUESTED' ||
        r.cancellationStatus === 'REQUESTED'
    ).length +
    absenceReports.filter((r) => r.status !== 'RESOLVED').length;

  const allFeedIds = [
    ...localActivityFeed.map((a) => a.id),
    ...(feedPages?.pages.flatMap((p) => (Array.isArray(p.items) ? p.items.map((i: any) => i.id) : [])) ||
      []),
  ];
  const uniqueFeedIds = Array.from(new Set(allFeedIds));
  const readSet = new Set(readActivityIds);
  const unreadInboxCount = uniqueFeedIds.filter((id) => !readSet.has(id)).length;

  const bottomInset = Math.max(insets.bottom, 8);
  const tabHeight = (layout.isCompactPhone ? 58 : 62) + bottomInset;

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: '#2563EB',
        tabBarInactiveTintColor: '#64748B',
        tabBarStyle: {
          backgroundColor: '#FFFFFF',
          borderTopWidth: 1,
          borderTopColor: '#EFF6FF',
          height: tabHeight,
          paddingBottom: bottomInset,
          paddingTop: 6,
          paddingHorizontal: layout.isTabletOrDesktop
            ? Math.max(24, (layout.width - layout.dashboardMaxWidth) / 2)
            : 4,
          shadowColor: '#0F172A',
          shadowOffset: { width: 0, height: -4 },
          shadowOpacity: 0.06,
          shadowRadius: 12,
          elevation: 8,
        },
        tabBarLabelStyle: {
          fontSize: layout.isCompactPhone ? 10 : 11,
          fontWeight: '700',
          letterSpacing: 0.1,
        },
        tabBarItemStyle: {
          paddingTop: 2,
          minHeight: 44,
        },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: COPY.tabs.home,
          tabBarLabel: COPY.tabs.home,
          tabBarAccessibilityLabel: COPY.tabs.home,
          tabBarIcon: ({ color, focused }) => (
            <TabIconWithBadge
              focused={focused}
              iconFocused="home"
              iconDefault="home-outline"
              color={color as string}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="shifts"
        options={{
          title: COPY.tabs.schedule,
          tabBarLabel: COPY.tabs.schedule,
          tabBarAccessibilityLabel: COPY.tabs.schedule,
          tabBarIcon: ({ color, focused }) => (
            <TabIconWithBadge
              focused={focused}
              iconFocused="calendar"
              iconDefault="calendar-outline"
              color={color as string}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="team"
        options={{
          title: COPY.tabs.team,
          tabBarLabel: COPY.tabs.team,
          tabBarAccessibilityLabel: COPY.tabs.team,
          tabBarIcon: ({ color, focused }) => (
            <TabIconWithBadge
              focused={focused}
              iconFocused="people"
              iconDefault="people-outline"
              color={color as string}
              badgeCount={isCompany ? pendingApprovalsCount : 0}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="feed"
        options={{
          title: COPY.tabs.inbox,
          tabBarLabel: COPY.tabs.inbox,
          tabBarAccessibilityLabel: COPY.tabs.inbox,
          tabBarIcon: ({ color, focused }) => (
            <TabIconWithBadge
              focused={focused}
              iconFocused="notifications"
              iconDefault="notifications-outline"
              color={color as string}
              badgeCount={unreadInboxCount}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="more"
        options={{
          title: COPY.tabs.more,
          tabBarLabel: COPY.tabs.more,
          tabBarAccessibilityLabel: COPY.tabs.more,
          tabBarIcon: ({ color, focused }) => (
            <TabIconWithBadge
              focused={focused}
              iconFocused="ellipsis-horizontal"
              iconDefault="ellipsis-horizontal"
              color={color as string}
              badgeCount={isCompany ? pendingManagerRequestsCount : 0}
            />
          ),
        }}
      />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  iconSlot: {
    width: 48,
    height: 30,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  activeIconWrap: {
    backgroundColor: '#EFF6FF',
  },
  badgePill: {
    position: 'absolute',
    top: -1,
    right: 2,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: 9,
    backgroundColor: '#DC2626',
    borderWidth: 1.5,
    borderColor: '#FFFFFF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  badgePillText: {
    color: '#FFFFFF',
    fontSize: 9,
    fontWeight: '800',
  },
});
