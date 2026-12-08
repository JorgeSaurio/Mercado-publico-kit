import { QueryClient } from '@tanstack/react-query';
import { ApiError } from './api';
import { favorites } from './favorites';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 2 * 60_000,
      gcTime: 30 * 60_000,
      refetchOnWindowFocus: false,
      // Do not retry client errors (400/404/429): only network/server failures
      retry: (n, e) => n < 2 && !(e instanceof ApiError && e.status >= 400 && e.status < 500),
    },
  },
});

/**
 * Deletes everything the app stored on this device: saved items, API responses stored for
 * offline use and the in-memory cache. The app files (code, fonts) are kept because they
 * contain no personal data.
 */
export async function clearLocalData() {
  favorites.clearAll();
  queryClient.clear();
  if ('caches' in window) {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith('mp-api')).map((n) => caches.delete(n)));
  }
}
