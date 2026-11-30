import { notifyManager, QueryClient } from '@tanstack/react-query';

// Cache writes reach the screen in the same turn as a state change or an address change that follows them
// (the default waits a timer tick, which would show the new address with the old status for a moment).
notifyManager.setScheduler(queueMicrotask);

/**
 * One client for the app. The defaults keep what the hand-written loading did: a failed read is not tried
 * again by itself (each screen has a Retry), and nothing is read again on its own when the window gains focus
 * or the network returns.
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false },
    },
  });
}
