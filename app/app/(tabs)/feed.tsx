import React, { useCallback, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  RefreshControl,
  TouchableOpacity,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import { FlashList } from '@shopify/flash-list';
import { Ionicons } from '@expo/vector-icons';
import { useActivityFeed } from '../../hooks/useShifts';
import { useScheduleStore } from '../../store/schedule';
import { getActiveOrgRole, isActiveOrgManager, useAuthStore } from '../../store/auth';
import { ResponsiveContainer } from '../../components/ResponsiveLayout';
import { ListSkeleton, OfflineBanner, ErrorStateCard, EmptyStateCard } from '../../components/StateViews';
import { COPY } from '../../constants/copy';
import { useResponsiveLayout } from '../../utils/responsive';

interface ActivityItem {
  id: string;
  type: string;
  details: { message?: string; actor?: string };
  created_at: string;
}

export default function InboxScreen() {
  const router = useRouter();
  const layout = useResponsiveLayout();
  const { user } = useAuthStore();
  const activeOrgId = (user?.teamId || '').trim();
  const activeOrgRole = getActiveOrgRole(user, activeOrgId);
  const isCompany = isActiveOrgManager(user, activeOrgId);
  const isConnectedToCompany = Boolean(activeOrgId && activeOrgRole);

  const {
    data,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isLoading,
    isError,
    error,
    refetch,
    isRefetching,
  } = useActivityFeed();

  const localActivityFeed = useScheduleStore((s) => s.activityFeed);
  const scheduleTeamId = useScheduleStore((s) => s.teamId);
  const readActivityIds = useScheduleStore((s) => s.readActivityIds);
  const markActivityRead = useScheduleStore((s) => s.markActivityRead);
  const syncStatus = useScheduleStore((s) => s.syncStatus);
  const canDisplayOrgFeed = Boolean(isConnectedToCompany && scheduleTeamId === activeOrgId);

  // Prepend live tenant feed events ahead of server items (no demo data fallback)
  const localItems: ActivityItem[] = canDisplayOrgFeed
    ? localActivityFeed.map((item) => ({
        id: item.id,
        type: item.type,
        details: { message: item.message, actor: item.actor },
        created_at: item.createdAt,
      }))
    : [];

  // Flatten server paginated pages into list without fabricated demo notifications
  const serverItems: ActivityItem[] = canDisplayOrgFeed
    ? data?.pages.flatMap((page) => page.items) || []
    : [];
  const displayItems: ActivityItem[] = [...localItems, ...serverItems];
  const readSet = new Set(readActivityIds);
  const unreadIds = displayItems.map((i) => i.id).filter((id) => !readSet.has(id));

  useFocusEffect(
    useCallback(() => {
      if (isConnectedToCompany) {
        void refetch();
      }
    }, [isConnectedToCompany, refetch])
  );

  // Mark items read once viewed in Inbox
  useEffect(() => {
    if (unreadIds.length > 0) {
      const timer = setTimeout(() => {
        markActivityRead(unreadIds);
      }, 800);
      return () => clearTimeout(timer);
    }
  }, [unreadIds.length, markActivityRead]);

  const handleEndReached = () => {
    if (hasNextPage && !isFetchingNextPage) {
      fetchNextPage();
    }
  };

  const getBadgeColors = (type: string) => {
    switch (type) {
      case 'PEER_SWAP_COMPLETED':
        return { bg: '#EFF6FF', text: '#2563EB', icon: 'swap-horizontal' };
      case 'PEER_SWAP_REVERTED':
        return { bg: '#FFF7ED', text: '#C2410C', icon: 'arrow-undo' };
      case 'SWAP_APPROVED':
        return { bg: '#ECFDF5', text: '#059669', icon: 'checkmark-circle' };
      case 'SWAP_REQUESTED':
        return { bg: '#FEF3C7', text: '#D97706', icon: 'hourglass-outline' };
      case 'PLAN_UPGRADED':
        return { bg: '#EFF6FF', text: '#2563EB', icon: 'trending-up' };
      case 'USER_INVITED':
        return { bg: '#F3E8FF', text: '#7C3AED', icon: 'person-add' };
      case 'SHIFT_PUBLISHED':
      default:
        return { bg: '#F1F5F9', text: '#334155', icon: 'calendar' };
    }
  };

  if (!isConnectedToCompany) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
        <ResponsiveContainer variant="dashboard" padded={false} style={{ flex: 1 }}>
          <View style={[styles.headerRow, { paddingHorizontal: layout.horizontalPadding }]}>
            <View>
              <Text style={styles.pageTitle}>{COPY.inbox.title}</Text>
              <Text style={styles.pageSub}>No workplace connected yet</Text>
            </View>
          </View>
          <View style={{ paddingHorizontal: layout.horizontalPadding }}>
            <EmptyStateCard
              icon="mail-outline"
              title={COPY.inbox.unassignedTitle}
              subtitle={COPY.inbox.unassignedSub}
              actionLabel="Enter Company Code / Link"
              onAction={() => router.push('/join-team')}
            />
          </View>
        </ResponsiveContainer>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
      <ResponsiveContainer variant="dashboard" padded={false} style={{ flex: 1 }}>
        <View style={[styles.headerRow, { paddingHorizontal: layout.horizontalPadding }]}>
          <View style={{ flex: 1 }}>
            <Text style={styles.pageTitle}>{COPY.inbox.title}</Text>
            <Text style={styles.pageSub}>{COPY.inbox.subtitle}</Text>
          </View>
          {unreadIds.length > 0 && (
            <TouchableOpacity
              style={styles.markReadBtn}
              onPress={() => markActivityRead(unreadIds)}
              accessibilityRole="button"
              accessibilityLabel={COPY.inbox.markAllRead}
            >
              <Text style={styles.markReadText}>{COPY.inbox.markAllRead}</Text>
            </TouchableOpacity>
          )}
        </View>

        {syncStatus === 'OFFLINE' && (
          <View style={{ paddingHorizontal: layout.horizontalPadding }}>
            <OfflineBanner onRetry={() => void refetch()} />
          </View>
        )}

        {isLoading ? (
          <View style={{ paddingHorizontal: layout.horizontalPadding }}>
            <ListSkeleton rows={4} />
          </View>
        ) : isError && displayItems.length === 0 ? (
          <View style={{ paddingHorizontal: layout.horizontalPadding }}>
            <ErrorStateCard
              message={(error as Error)?.message || COPY.states.errorTitle}
              onRetry={() => void refetch()}
            />
          </View>
        ) : (
        <FlashList
          data={displayItems}
          keyExtractor={(item) => item.id}
          onEndReached={handleEndReached}
          onEndReachedThreshold={0.5}
          contentContainerStyle={{ paddingBottom: 24 }}
          refreshControl={
            <RefreshControl
              refreshing={isRefetching}
              onRefresh={() => {
                void refetch();
              }}
              tintColor="#2563EB"
            />
          }
          renderItem={({ item }) => {
            const badge = getBadgeColors(item.type);
            const isUnread = !readSet.has(item.id);
            return (
              <View style={[styles.card, isUnread && styles.cardUnread]}>
                <View style={styles.cardTop}>
                  <View style={[styles.badge, { backgroundColor: badge.bg }]}>
                    <Ionicons
                      name={badge.icon as any}
                      size={11}
                      color={badge.text}
                      style={{ marginRight: 4 }}
                    />
                    <Text style={[styles.badgeText, { color: badge.text }]}>
                      {item.type.replace(/_/g, ' ')}
                    </Text>
                  </View>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    {isUnread && <View style={styles.unreadDot} />}
                    <Text style={styles.cardTime}>
                      {new Date(item.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </Text>
                  </View>
                </View>

                <Text style={styles.cardTitle}>{item.details.message || item.type}</Text>
              </View>
            );
          }}
          ListEmptyComponent={
            <View style={{ paddingHorizontal: layout.horizontalPadding }}>
              <EmptyStateCard
                icon="mail-open-outline"
                title={COPY.inbox.emptyTitle}
                subtitle={COPY.inbox.emptySub}
              />
            </View>
          }
          ListFooterComponent={
            displayItems.length === 0 ? null : isFetchingNextPage ? (
              <View style={styles.footerLoader}>
                <Text style={styles.footerText}>Loading older updates...</Text>
              </View>
            ) : (
              <View style={styles.footerLoader}>
                <Ionicons name="checkmark-circle-outline" size={15} color="#059669" style={{ marginRight: 6 }} />
                <Text style={styles.footerText}>You are all caught up</Text>
              </View>
            )
          }
        />
        )}
      </ResponsiveContainer>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#F0F4FF',
  },
  container: {
    flex: 1,
    backgroundColor: '#F0F4FF',
  },
  centerContainer: {
    flex: 1,
    backgroundColor: '#F0F4FF',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 14,
    paddingBottom: 12,
    gap: 10,
  },
  pageTitle: { fontSize: 22, fontWeight: '900', color: '#0F172A' },
  pageSub: { fontSize: 12, color: '#475569', marginTop: 2 },
  markReadBtn: {
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    justifyContent: 'center',
  },
  markReadText: { fontSize: 12, fontWeight: '700', color: '#1D4ED8' },
  cardUnread: {
    borderColor: '#2563EB',
    backgroundColor: '#F8FAFF',
  },
  unreadDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#2563EB',
  },
  headerCard: {
    backgroundColor: '#2563EB',
    marginHorizontal: 16,
    marginTop: 16,
    marginBottom: 12,
    padding: 18,
    borderRadius: 20,
    shadowColor: '#2563EB',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.22,
    shadowRadius: 12,
    elevation: 5,
  },
  headerTitle: {
    fontSize: 21,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  headerSubtitle: {
    fontSize: 12,
    color: '#DBEAFE',
    marginTop: 4,
    marginBottom: 12,
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.18)',
    paddingVertical: 7,
    paddingHorizontal: 11,
    borderRadius: 10,
    alignSelf: 'flex-start',
  },
  bannerText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  stateText: {
    fontSize: 14,
    color: '#64748B',
    marginTop: 10,
    textAlign: 'center',
    fontWeight: '500',
  },
  card: {
    backgroundColor: '#FFFFFF',
    padding: 16,
    marginHorizontal: 16,
    marginVertical: 6,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    shadowColor: '#2563EB',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.05,
    shadowRadius: 8,
    elevation: 2,
  },
  cardTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: '700',
  },
  cardTime: {
    fontSize: 11,
    color: '#94A3B8',
    fontWeight: '500',
  },
  cardTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: '#1E293B',
    lineHeight: 18,
  },
  footerLoader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 20,
  },
  footerText: {
    fontSize: 12,
    color: '#64748B',
    fontWeight: '600',
  },
});
