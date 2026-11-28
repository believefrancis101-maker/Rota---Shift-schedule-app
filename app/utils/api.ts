import { Platform } from 'react-native';

const ENV_API_URL = process.env.EXPO_PUBLIC_API_URL || 'http://192.168.100.67:4000';

/**
 * Resolves the backend API base URL reliably for both desktop web browsers (`localhost`)
 * and physical mobile devices over LAN Wi-Fi (`EXPO_PUBLIC_API_URL`).
 */
export function resolveApiBaseUrl(): string {
  if (
    Platform.OS === 'web' &&
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') &&
    !ENV_API_URL.startsWith('https://')
  ) {
    return 'http://localhost:4000';
  }
  return ENV_API_URL;
}

export const API_BASE_URL = resolveApiBaseUrl();

/**
 * Returns a browser-pasteable invite URL when running on Expo Web (`http://localhost:8081/...`)
 * or a `rota://` deep link for mobile sharing.
 */
export function getBrowserInviteUrl(pathWithQuery: string): string | null {
  if (Platform.OS === 'web' && typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${pathWithQuery.startsWith('/') ? '' : '/'}${pathWithQuery}`;
  }
  return null;
}
