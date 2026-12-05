import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { getActiveOrgRole, useAuthStore, type User } from '../store/auth';
import { API_BASE_URL } from '../utils/api';

function isCurrentOrgQuerySession(params: {
  userId?: string | null;
  orgId: string;
  accessToken?: string | null;
  sessionGeneration: number;
}): boolean {
  if (!params.userId || !params.orgId || !params.accessToken) return false;
  const live = useAuthStore.getState();
  if (!live.user || !live.accessToken) return false;
  if (live.user.id !== params.userId) return false;
  if (live.accessToken !== params.accessToken) return false;
  if (live.sessionGeneration !== params.sessionGeneration) return false;
  if ((live.user.teamId || '').trim() !== params.orgId) return false;
  return Boolean(getActiveOrgRole(live.user, params.orgId));
}

function getActiveQueryContext(user: User | null, accessToken: string | null, sessionGeneration: number) {
  const activeOrgId = (user?.teamId || '').trim();
  const hasActiveOrgMembership = Boolean(activeOrgId && getActiveOrgRole(user, activeOrgId));
  return {
    activeOrgId,
    hasActiveOrgMembership,
    enabled: Boolean(user && accessToken && hasActiveOrgMembership && !accessToken.startsWith('demo_')),
    sessionGeneration,
  };
}

export interface Shift {
  id: string;
  roleRequired: string;
  startTime: string;
  endTime: string;
  status: 'PUBLISHED' | 'SWAP_REQUESTED' | 'DRAFT';
}

/**
 * Hook for fetching user's upcoming shifts with persistent offline caching.
 */
export function useUpcomingShifts() {
  const { user, accessToken, sessionGeneration } = useAuthStore();
  const ctx = getActiveQueryContext(user, accessToken, sessionGeneration);
  const capturedUserId = user?.id || null;
  const capturedToken = accessToken;

  return useQuery({
    queryKey: ['upcomingShifts', capturedUserId, ctx.activeOrgId, ctx.sessionGeneration],
    queryFn: async ({ signal }) => {
      if (
        !isCurrentOrgQuerySession({
          userId: capturedUserId,
          orgId: ctx.activeOrgId,
          accessToken: capturedToken,
          sessionGeneration: ctx.sessionGeneration,
        })
      ) {
        throw new Error('Authentication session or organisation changed.');
      }
      const res = await fetch(`${API_BASE_URL}/api/teams/${ctx.activeOrgId}/shifts/upcoming`, {
        headers: { Authorization: `Bearer ${capturedToken}` },
        signal,
      });
      if (!res.ok) throw new Error('Failed to load upcoming shifts');
      const data = await res.json();
      if (
        !isCurrentOrgQuerySession({
          userId: capturedUserId,
          orgId: ctx.activeOrgId,
          accessToken: capturedToken,
          sessionGeneration: ctx.sessionGeneration,
        })
      ) {
        throw new Error('Discarded stale upcoming shifts response.');
      }
      return {
        shifts: data.shifts as Shift[],
        lastUpdated: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
    },
    enabled: ctx.enabled,
    staleTime: 1000 * 60 * 15, // 15 mins
  });
}

/**
 * Requirement 1: Cursor-based infinite scroll hook with FlashList.
 */
export function useActivityFeed() {
  const { user, accessToken, sessionGeneration } = useAuthStore();
  const ctx = getActiveQueryContext(user, accessToken, sessionGeneration);
  const capturedUserId = user?.id || null;
  const capturedToken = accessToken;

  return useInfiniteQuery({
    queryKey: ['activityFeed', capturedUserId, ctx.activeOrgId, ctx.sessionGeneration],
    queryFn: async ({ pageParam = '', signal }) => {
      if (
        !isCurrentOrgQuerySession({
          userId: capturedUserId,
          orgId: ctx.activeOrgId,
          accessToken: capturedToken,
          sessionGeneration: ctx.sessionGeneration,
        })
      ) {
        throw new Error('Authentication session or organisation changed.');
      }
      const url = `${API_BASE_URL}/api/teams/${ctx.activeOrgId}/activity?limit=20${pageParam ? `&cursor=${pageParam}` : ''}`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${capturedToken}` },
        signal,
      });
      if (!res.ok) throw new Error('Failed to fetch activity feed');
      const data = await res.json();
      if (
        !isCurrentOrgQuerySession({
          userId: capturedUserId,
          orgId: ctx.activeOrgId,
          accessToken: capturedToken,
          sessionGeneration: ctx.sessionGeneration,
        })
      ) {
        throw new Error('Discarded stale activity feed response.');
      }
      return data;
    },
    initialPageParam: '',
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
    enabled: ctx.enabled,
  });
}

/**
 * Requirement 2: Optimistic Swap Request Mutation with automated rollback on failure.
 */
export function useRequestSwap() {
  const queryClient = useQueryClient();
  const { user, accessToken, sessionGeneration } = useAuthStore();

  return useMutation({
    mutationFn: async ({ shiftId, targetUserId }: { shiftId: string; targetUserId?: string }) => {
      const live = useAuthStore.getState();
      const orgId = (live.user?.teamId || '').trim();
      if (!live.user || !live.accessToken || !orgId || !getActiveOrgRole(live.user, orgId)) {
        throw new Error('Active organization membership is required to request a shift swap.');
      }
      const res = await fetch(`${API_BASE_URL}/api/teams/${orgId}/swaps`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${live.accessToken}`,
          'Idempotency-Key': `swap_${shiftId}_${Date.now()}`,
        },
        body: JSON.stringify({ shiftId, targetUserId }),
      });

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.error || 'Failed to submit swap request');
      }

      return res.json();
    },

    // Step 1: Optimistic Update
    onMutate: async ({ shiftId }) => {
      const orgId = (user?.teamId || '').trim();
      if (!user?.id || !orgId || !accessToken || !getActiveOrgRole(user, orgId)) {
        return {
          previousData: undefined,
          queryKey: null as readonly unknown[] | null,
          feedQueryKey: null as readonly unknown[] | null,
          orgId,
          userId: user?.id || null,
          token: accessToken,
          sessionGen: sessionGeneration,
        };
      }
      const queryKey = ['upcomingShifts', user.id, orgId, sessionGeneration] as const;
      const feedQueryKey = ['activityFeed', user.id, orgId, sessionGeneration] as const;

      // Cancel outgoing refetches so they don't overwrite our optimistic update
      await queryClient.cancelQueries({ queryKey });

      // Snapshot the previous state for rollback
      const previousData = queryClient.getQueryData(queryKey);

      // Optimistically update query cache immediately
      queryClient.setQueryData(queryKey, (old: any) => {
        if (!old || !Array.isArray(old.shifts)) return old;
        return {
          ...old,
          shifts: old.shifts.map((s: Shift) =>
            s.id === shiftId ? { ...s, status: 'SWAP_REQUESTED' } : s
          ),
        };
      });

      return {
        previousData,
        queryKey,
        feedQueryKey,
        orgId,
        userId: user.id,
        token: accessToken,
        sessionGen: sessionGeneration,
      };
    },

    // Step 2: Rollback on error only if still in the same user/org/session
    onError: (_err, _variables, context) => {
      if (
        context?.previousData &&
        context.queryKey &&
        isCurrentOrgQuerySession({
          userId: context.userId,
          orgId: context.orgId,
          accessToken: context.token,
          sessionGeneration: context.sessionGen,
        })
      ) {
        queryClient.setQueryData(context.queryKey, context.previousData);
      }
    },

    // Step 3: Always invalidate on settled to sync with canonical server state for the same active org/session
    onSettled: (_data, _err, _variables, context) => {
      if (
        context?.queryKey &&
        isCurrentOrgQuerySession({
          userId: context.userId,
          orgId: context.orgId,
          accessToken: context.token,
          sessionGeneration: context.sessionGen,
        })
      ) {
        void queryClient.invalidateQueries({ queryKey: context.queryKey });
        if (context.feedQueryKey) {
          void queryClient.invalidateQueries({ queryKey: context.feedQueryKey });
        }
      }
    },
  });
}
