import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '../store/auth';
import { API_BASE_URL } from '../utils/api';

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
  const { user, accessToken } = useAuthStore();

  return useQuery({
    queryKey: ['upcomingShifts', user?.id],
    queryFn: async () => {
      const res = await fetch(`${API_BASE_URL}/api/teams/${user?.teamId}/shifts/upcoming`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) throw new Error('Failed to load upcoming shifts');
      const data = await res.json();
      return {
        shifts: data.shifts as Shift[],
        lastUpdated: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
    },
    enabled: !!user && !!accessToken && !!user.teamId && !accessToken.startsWith('demo_'),
    staleTime: 1000 * 60 * 15, // 15 mins
  });
}

/**
 * Requirement 1: Cursor-based infinite scroll hook with FlashList.
 */
export function useActivityFeed() {
  const { user, accessToken } = useAuthStore();

  return useInfiniteQuery({
    queryKey: ['activityFeed', user?.teamId],
    queryFn: async ({ pageParam = '' }) => {
      const url = `${API_BASE_URL}/api/teams/${user?.teamId}/activity?limit=20${pageParam ? `&cursor=${pageParam}` : ''}`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) throw new Error('Failed to fetch activity feed');
      return res.json();
    },
    initialPageParam: '',
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
    enabled: !!user && !!accessToken && !!user.teamId && !accessToken.startsWith('demo_'),
  });
}

/**
 * Requirement 2: Optimistic Swap Request Mutation with automated rollback on failure.
 */
export function useRequestSwap() {
  const queryClient = useQueryClient();
  const { user, accessToken } = useAuthStore();

  return useMutation({
    mutationFn: async ({ shiftId, targetUserId }: { shiftId: string; targetUserId?: string }) => {
      const res = await fetch(`${API_BASE_URL}/api/teams/${user?.teamId}/swaps`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
          'Idempotency-Key': `swap_${shiftId}_${Date.now()}`,
        },
        body: JSON.stringify({ shiftId, targetUserId }),
      });

      if (!res.ok) {
        const errorData = await res.json();
        throw new Error(errorData.error || 'Failed to submit swap request');
      }

      return res.json();
    },

    // Step 1: Optimistic Update
    onMutate: async ({ shiftId }) => {
      // Cancel outgoing refetches so they don't overwrite our optimistic update
      await queryClient.cancelQueries({ queryKey: ['upcomingShifts', user?.id] });

      // Snapshot the previous state for rollback
      const previousData = queryClient.getQueryData(['upcomingShifts', user?.id]);

      // Optimistically update query cache immediately
      queryClient.setQueryData(['upcomingShifts', user?.id], (old: any) => {
        if (!old) return old;
        return {
          ...old,
          shifts: old.shifts.map((s: Shift) =>
            s.id === shiftId ? { ...s, status: 'SWAP_REQUESTED' } : s
          ),
        };
      });

      return { previousData };
    },

    // Step 2: Rollback on error
    onError: (_err, _variables, context) => {
      if (context?.previousData) {
        queryClient.setQueryData(['upcomingShifts', user?.id], context.previousData);
      }
    },

    // Step 3: Always invalidate on settled to sync with canonical server state
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['upcomingShifts', user?.id] });
      queryClient.invalidateQueries({ queryKey: ['activityFeed', user?.teamId] });
    },
  });
}
