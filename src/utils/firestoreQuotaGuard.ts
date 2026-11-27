import firebaseConfig from '../../firebase-applet-config.json';

declare const __CONNEXA_APP_URL__: string | undefined;

export const QUOTA_USER_MESSAGE =
  'Daily free-tier database write limit reached. Viewing chats works normally, and sending new messages will resume automatically when your daily Firestore quota resets tomorrow.';

export class FirestoreQuotaExceededError extends Error {
  readonly code = 'resource-exhausted';
  constructor(message: string = QUOTA_USER_MESSAGE) {
    super(message);
    this.name = 'FirestoreQuotaExceededError';
  }
}

const QUOTA_STORAGE_KEY = 'connexa_fs_write_quota_exhausted_until';
// Re-probe every 5 minutes in case the daily quota resets at midnight PT or project plan is upgraded
const QUOTA_COOLDOWN_MS = 5 * 60 * 1000;

let quotaExhaustedUntil = 0;
let initialCheckPromise: Promise<boolean> | null = null;
let resolvedServerBaseUrl: string | null | undefined = undefined;
let serverProbePromise: Promise<string | null> | null = null;

const listeners = new Set<(exhausted: boolean) => void>();

// Hydrate cached cooldown state synchronously if still within cooldown window
try {
  if (typeof window !== 'undefined' && window.sessionStorage) {
    const raw = Number(window.sessionStorage.getItem(QUOTA_STORAGE_KEY) || '0');
    if (Number.isFinite(raw) && raw > Date.now()) {
      quotaExhaustedUntil = raw;
    }
  }
} catch {
  // ignore storage errors
}

function notifyListeners(): void {
  const exhausted = isFirestoreWriteQuotaExhausted();
  listeners.forEach((cb) => {
    try {
      cb(exhausted);
    } catch {
      // ignore listener errors
    }
  });
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof FirestoreQuotaExceededError) return true;
  const anyErr = err as any;
  if (anyErr?.code === 'resource-exhausted' || anyErr?.code === 429) return true;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('resource-exhausted') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota limit exceeded') ||
    msg.includes('quota exceeded') ||
    msg.includes('http 429')
  );
}

export function isFirestoreWriteQuotaExhausted(): boolean {
  return Date.now() < quotaExhaustedUntil;
}

export function markFirestoreWriteQuotaExhausted(): void {
  const nextUntil = Date.now() + QUOTA_COOLDOWN_MS;
  const wasExhausted = isFirestoreWriteQuotaExhausted();
  quotaExhaustedUntil = nextUntil;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(QUOTA_STORAGE_KEY, String(nextUntil));
    }
  } catch {
    // ignore
  }
  if (!wasExhausted) {
    notifyListeners();
  }
}

export function clearFirestoreWriteQuotaExhausted(): void {
  const wasExhausted = isFirestoreWriteQuotaExhausted();
  quotaExhaustedUntil = 0;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.removeItem(QUOTA_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
  if (wasExhausted) {
    notifyListeners();
  }
}

export function subscribeFirestoreQuotaStatus(
  listener: (exhausted: boolean) => void
): () => void {
  listeners.add(listener);
  listener(isFirestoreWriteQuotaExhausted());
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Resolves the active Express backend base URL ('' on same-origin Express/Cloud Run,
 * an explicit HTTPS URL on Capacitor APK if configured, or null on static-only hosts).
 */
export async function resolveExpressApiBaseUrl(): Promise<string | null> {
  if (resolvedServerBaseUrl !== undefined) {
    return resolvedServerBaseUrl;
  }
  if (serverProbePromise) {
    return serverProbePromise;
  }

  serverProbePromise = (async () => {
    const candidates: string[] = [];

    if (typeof window !== 'undefined') {
      const origin = window.location.origin || '';
      const isCapacitorLocal =
        origin === 'https://localhost' ||
        origin === 'capacitor://localhost' ||
        origin.startsWith('file://');
      if (!isCapacitorLocal) {
        candidates.push('');
      }
    }

    const envApiUrl =
      (typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_API_BASE_URL) ||
      (typeof __CONNEXA_APP_URL__ !== 'undefined' ? __CONNEXA_APP_URL__ : '') ||
      '';

    if (envApiUrl && typeof envApiUrl === 'string') {
      const trimmed = envApiUrl.trim().replace(/\/+$/, '');
      if (trimmed.startsWith('http') && !candidates.includes(trimmed)) {
        candidates.push(trimmed);
      }
    }

    for (const base of candidates) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1500);
        const resp = await fetch(`${base}/api/health`, {
          method: 'GET',
          signal: controller.signal,
          headers: { Accept: 'application/json' }
        });
        clearTimeout(timer);
        if (resp.ok) {
          const contentType = resp.headers.get('content-type') || '';
          if (contentType.includes('application/json')) {
            const data = await resp.json();
            if (data && data.status === 'ok') {
              resolvedServerBaseUrl = base;
              return base;
            }
          }
        }
      } catch {
        // try next candidate
      }
    }

    resolvedServerBaseUrl = null;
    return null;
  })();

  try {
    return await serverProbePromise;
  } finally {
    serverProbePromise = null;
  }
}

/**
 * Zero-write-unit Firestore write quota health check.
 * Uses the Express server's cached `/api/firestore-status` endpoint first (200 OK, zero browser 429s),
 * or falls back to a rule-denied `_quota_probe/ping` REST check (returns 403 with 0 write units when healthy,
 * or 429 RESOURCE_EXHAUSTED when daily free-tier writes are exhausted).
 */
export async function checkFirestoreQuotaStatus(force = false): Promise<boolean> {
  if (!force && isFirestoreWriteQuotaExhausted()) {
    return false;
  }
  if (!force && initialCheckPromise) {
    return initialCheckPromise;
  }

  const runProbe = (async (): Promise<boolean> => {
    try {
      const apiBase = await resolveExpressApiBaseUrl();
      if (apiBase !== null) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);
        const resp = await fetch(`${apiBase}/api/firestore-status`, {
          method: 'GET',
          signal: controller.signal,
          headers: { Accept: 'application/json' }
        });
        clearTimeout(timer);
        if (resp.ok) {
          const data = await resp.json();
          if (data && data.writeQuotaAvailable === false) {
            markFirestoreWriteQuotaExhausted();
            return false;
          }
          if (data && data.writeQuotaAvailable === true) {
            clearFirestoreWriteQuotaExhausted();
            return true;
          }
        }
      }

      // Standalone / Capacitor fallback when no Express backend is reachable
      if (firebaseConfig.projectId && firebaseConfig.apiKey) {
        const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
        const probeUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
          firebaseConfig.projectId
        )}/databases/${encodeURIComponent(dbId)}/documents:commit?key=${encodeURIComponent(
          firebaseConfig.apiKey
        )}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);
        const resp = await fetch(probeUrl, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            writes: [
              {
                update: {
                  name: `projects/${firebaseConfig.projectId}/databases/${dbId}/documents/_quota_probe/ping`,
                  fields: {}
                }
              }
            ]
          })
        });
        clearTimeout(timer);

        if (resp.status === 429) {
          markFirestoreWriteQuotaExhausted();
          return false;
        }
        // 403 PERMISSION_DENIED means Firestore accepted the request past quota gates with 0 write units consumed!
        if (resp.status === 403 || resp.ok) {
          clearFirestoreWriteQuotaExhausted();
          return true;
        }
      }
    } catch {
      // Network offline or transient error: assume writes allowed until proven otherwise
    }
    return !isFirestoreWriteQuotaExhausted();
  })();

  if (!initialCheckPromise) {
    initialCheckPromise = runProbe;
  }

  return runProbe;
}

/**
 * Guards any outgoing Firestore SDK write so that when daily free-tier write units are exhausted,
 * the Firestore Web SDK never queues doomed mutations or enters maximum-backoff retry loops.
 */
export async function ensureFirestoreWriteAllowed(options?: {
  silent?: boolean;
}): Promise<boolean> {
  if (isFirestoreWriteQuotaExhausted()) {
    if (options?.silent) return false;
    throw new FirestoreQuotaExceededError();
  }

  if (initialCheckPromise) {
    const available = await Promise.race([
      initialCheckPromise,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 1200))
    ]);
    if (!available || isFirestoreWriteQuotaExhausted()) {
      if (options?.silent) return false;
      throw new FirestoreQuotaExceededError();
    }
  }

  return true;
}

/**
 * Normalizes any error caught from a Firestore write operation:
 * if it is a quota exhaustion error, trips the circuit breaker and returns/throws a clean user-facing error.
 */
export function handleCaughtFirestoreWriteError(
  err: unknown,
  options?: { silent?: boolean }
): never | void {
  if (isQuotaExceededError(err)) {
    markFirestoreWriteQuotaExhausted();
    if (options?.silent) return;
    throw new FirestoreQuotaExceededError();
  }
  if (options?.silent) return;
  throw err;
}
