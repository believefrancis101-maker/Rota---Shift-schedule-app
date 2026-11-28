# Rota: State Architecture Blueprint (`STATE.md`)

This document defines the state management topology for the **Rota** mobile application. Every piece of state in the application belongs strictly to one of three categories: **Server State**, **Client State**, or **Persisted Offline State**.

---

## 1. State Classification Matrix

| Data Entity | State Category | Tooling / Storage | TTL / Cache Strategy | Sync & Invalidation Strategy |
|---|---|---|---|---|
| **Upcoming User Shifts** | Persisted Offline State + Server State | MMKV / SQLite via TanStack Query Persist | 24 hours staleTime | Background refetch on app focus / foreground. Displays "Last updated: HH:mm". |
| **Shift Calendar & Team Roster** | Server State | TanStack Query (`useQuery`) | `staleTime: 2m`, `gcTime: 10m` | Explicit invalidation on `createShift`, `updateShift`, `deleteShift`. |
| **Activity Feed (Paginated)** | Server State | TanStack Query (`useInfiniteQuery`) | `staleTime: 30s` | Cursor-based appended pages. Pull-to-refresh resets to page 0. |
| **Pending Swap Requests** | Server State with Optimistic Updates | TanStack Query (`useMutation`) | N/A (Immediate UI update) | Immediate optimistic cache update with rollback snapshot if network fails. |
| **User Settings (Quiet Hours, Theme)** | Server State + Persisted State | TanStack Query + Server sync | Server as single source of truth | Optimistic toggle locally -> Server write -> Rollback on error. Server timestamp comparison (`updatedAt`). |
| **Active Auth Tokens** | Secure Persisted State | `expo-secure-store` | Access: 15 mins, Refresh: 7 days | Stored strictly in Android KeyStore / iOS Keychain. Never in unencrypted AsyncStorage. |
| **Active Screen / Selected Filter Tab** | Client State | React Local State (`useState`) | Session memory | Ephemeral; resets on tab change. |
| **Create Shift Draft Form** | Client State | Zustand Store (`useShiftDraftStore`) | App memory | Preserved across step navigation within shift creation wizard. |

---

## 2. Optimistic Updates with Automated Rollback

### The Swap Request Optimistic Flow
When a staff member taps "Request Swap", waiting 2 seconds for a round-trip network response can trigger duplicate taps or a perception of lag.

```mermaid
sequenceDiagram
    autonumber
    actor Staff as Staff Member (Mobile App)
    participant Store as TanStack Query Cache
    participant Server as Rota Backend (Node.js)
    participant Redis as Redis Queue

    Staff->>Store: Taps "Request Swap"
    Note over Store: 1. Snapshot previous shifts state<br/>2. Optimistically set status: "SWAP_REQUESTED"<br/>3. Disable button immediately
    Store-->>Staff: UI updates instantaneously (0ms)
    Store->>Server: POST /api/teams/:teamId/swaps (with Idempotency Key)
    alt Network Success
        Server->>Redis: Enqueue BullMQ Push Notification
        Server-->>Store: 201 Created (confirmed swap ID)
        Note over Store: Settle query and update with server canonical record
    else Network Failure / Server 500
        Server-->>Store: Error / Timeout
        Note over Store: Rollback to snapshot state<br/>Restore status: "PUBLISHED"<br/>Re-enable button
        Store-->>Staff: Toast Alert: "Swap request failed. Reverted."
    end
```

### Implementation Pattern in Code:
```typescript
const useRequestSwap = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: { shiftId: string; teamId: string }) =>
      api.post(`/api/teams/${data.teamId}/swaps`, data),

    // Step 1: When mutate is called
    onMutate: async ({ shiftId }) => {
      await queryClient.cancelQueries({ queryKey: ['shifts'] });
      const previousShifts = queryClient.getQueryData(['shifts']);

      // Optimistically mutate local cache
      queryClient.setQueryData(['shifts'], (old: any) =>
        old.map((s: any) =>
          s.id === shiftId ? { ...s, status: 'SWAP_REQUESTED', isOptimistic: true } : s
        )
      );

      // Return context with rollback snapshot
      return { previousShifts };
    },

    // Step 2: Rollback on error
    onError: (_err, _vars, context) => {
      if (context?.previousShifts) {
        queryClient.setQueryData(['shifts'], context.previousShifts);
      }
    },

    // Step 3: Always invalidate to maintain server truth
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['shifts'] });
    },
  });
};
```

---

## 3. Offline Viewing Architecture

- **Storage**: Upcoming shifts for the authenticated user are persisted into fast, sandboxed storage via TanStack Query's `persistQueryClient` plugin.
- **Offline Banner**: When NetInfo reports disconnected status, the app displays:
  > *"Offline mode — Showing shifts cached on May 15 at 14:32"*
- **Write Prevention**: Write actions (like requesting a swap or deleting a shift) display an explicit offline indicator and prevent ghost mutations when offline.
