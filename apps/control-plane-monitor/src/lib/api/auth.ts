/**
 * Monitor Auth Token Helper.
 *
 * Parses `#token=<hex>` from the URL fragment on initial load, persists it
 * to sessionStorage, and strips the fragment via history.replaceState so the
 * secret does not linger in the address bar or browser history.
 */

export const TOKEN_STORAGE_KEY = 'multi_claude_monitor_token';

function safeSessionGet(key: string): string | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeSessionSet(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage errors in restricted browsing contexts.
  }
}

export function initAuthTokenFromHash(): void {
  if (typeof window === 'undefined') return;
  const rawHash = window.location.hash;
  if (!rawHash || rawHash.length <= 1) return;

  const params = new URLSearchParams(rawHash.slice(1));
  const token = params.get('token')?.trim();
  if (!token) return;

  safeSessionSet(TOKEN_STORAGE_KEY, token);
  params.delete('token');
  const remaining = params.toString();
  const nextUrl = `${window.location.pathname}${window.location.search}${remaining ? `#${remaining}` : ''}`;
  window.history.replaceState(null, '', nextUrl);
}

initAuthTokenFromHash();

export function getAuthToken(): string | null {
  const stored = safeSessionGet(TOKEN_STORAGE_KEY)?.trim();
  if (stored) return stored;

  const envToken = import.meta.env.VITE_MONITOR_TOKEN;
  if (typeof envToken === 'string' && envToken.trim().length > 0) {
    return envToken.trim();
  }

  return null;
}

export function getAuthHeaders(): Record<string, string> {
  const token = getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}
