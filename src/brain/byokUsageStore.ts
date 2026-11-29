import type { StorageLike } from './memoryStore';

export const BYOK_USAGE_STORAGE_KEY = 'efer-byok-usage-v1';

const MAX_DAILY_BUCKETS = 14;
const MAX_STORED_PROVIDERS = 100;
const MAX_RAW_STORAGE_BYTES = 128_000;
const DATE_KEY_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidDateKey(key: string): boolean {
  if (!DATE_KEY_PATTERN.test(key)) return false;
  const [yearStr, monthStr, dayStr] = key.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const parsed = new Date(year, month - 1, day);
  return (
    parsed.getFullYear() === year &&
    parsed.getMonth() === month - 1 &&
    parsed.getDate() === day
  );
}

export interface ByokProviderUsage {
  totalMessages: number;
  dailyCounts: Record<string, number>;
  lastUsedAt?: string;
}

export type ByokUsageMap = Record<string, ByokProviderUsage>;

function resolveDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function toLocalDateKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getRecentDayKeys(
  days = 7,
  now: Date = new Date(),
): string[] {
  const safeDays = Math.max(1, Math.min(30, Math.floor(days)));
  const keys: string[] = [];
  for (let offset = safeDays - 1; offset >= 0; offset -= 1) {
    const dayDate = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - offset,
    );
    keys.push(toLocalDateKey(dayDate));
  }
  return keys;
}

function sanitizeDailyCounts(raw: unknown): Record<string, number> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {};
  }
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter(
      (entry): entry is [string, number] => {
        const [key, value] = entry;
        return (
          !UNSAFE_KEYS.has(key) &&
          isValidDateKey(key) &&
          typeof value === 'number' &&
          Number.isFinite(value) &&
          value > 0
        );
      },
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(-MAX_DAILY_BUCKETS);

  const sanitized: Record<string, number> = {};
  for (const [key, value] of entries) {
    sanitized[key] = Math.floor(value);
  }
  return sanitized;
}

function sanitizeUsageEntry(raw: unknown): ByokProviderUsage | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  const rawTotal = candidate.totalMessages;
  const dailyCounts = sanitizeDailyCounts(candidate.dailyCounts);
  const dailySum = Object.values(dailyCounts).reduce((sum, n) => sum + n, 0);

  const totalMessages =
    typeof rawTotal === 'number' && Number.isFinite(rawTotal) && rawTotal >= 0
      ? Math.max(Math.floor(rawTotal), dailySum)
      : dailySum;

  if (totalMessages <= 0) {
    return null;
  }

  const lastUsedAt =
    typeof candidate.lastUsedAt === 'string' && candidate.lastUsedAt.length <= 64
      ? candidate.lastUsedAt
      : undefined;

  return {
    totalMessages,
    dailyCounts,
    lastUsedAt,
  };
}

export function loadByokUsageFromStorage(
  storage: StorageLike | null = resolveDefaultStorage(),
): ByokUsageMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(BYOK_USAGE_STORAGE_KEY);
    if (!raw || raw.length > MAX_RAW_STORAGE_BYTES) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }

    const result: ByokUsageMap = {};
    let count = 0;
    for (const [providerId, entry] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (count >= MAX_STORED_PROVIDERS) break;
      if (
        !providerId ||
        providerId.length > 128 ||
        UNSAFE_KEYS.has(providerId)
      ) {
        continue;
      }
      const cleanEntry = sanitizeUsageEntry(entry);
      if (cleanEntry) {
        result[providerId] = cleanEntry;
        count += 1;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function saveByokUsageToStorage(
  usage: ByokUsageMap,
  storage: StorageLike | null = resolveDefaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    const keys = Object.keys(usage).filter(
      (key) => !UNSAFE_KEYS.has(key) && usage[key]?.totalMessages > 0,
    );
    if (keys.length === 0) {
      storage.removeItem(BYOK_USAGE_STORAGE_KEY);
    } else {
      const compact: ByokUsageMap = {};
      for (const key of keys.slice(0, MAX_STORED_PROVIDERS)) {
        compact[key] = usage[key];
      }
      storage.setItem(BYOK_USAGE_STORAGE_KEY, JSON.stringify(compact));
    }
    return true;
  } catch {
    return false;
  }
}

export function incrementByokProviderUsage(
  usage: ByokUsageMap,
  providerId: string,
  now: Date = new Date(),
): ByokUsageMap {
  const cleanId = providerId.trim();
  if (!cleanId || cleanId.length > 128 || UNSAFE_KEYS.has(cleanId)) {
    return usage;
  }

  const todayKey = toLocalDateKey(now);
  const existing = Object.prototype.hasOwnProperty.call(usage, cleanId)
    ? usage[cleanId]
    : undefined;

  const mergedDaily: Record<string, number> = {
    ...(existing?.dailyCounts ?? {}),
    [todayKey]: (existing?.dailyCounts[todayKey] ?? 0) + 1,
  };

  const prunedDaily = sanitizeDailyCounts(mergedDaily);

  return {
    ...usage,
    [cleanId]: {
      totalMessages: (existing?.totalMessages ?? 0) + 1,
      dailyCounts: prunedDaily,
      lastUsedAt: now.toISOString(),
    },
  };
}

export function removeByokProviderUsage(
  usage: ByokUsageMap,
  providerId: string,
): ByokUsageMap {
  if (!Object.prototype.hasOwnProperty.call(usage, providerId)) {
    return usage;
  }
  const next: ByokUsageMap = {};
  for (const [key, value] of Object.entries(usage)) {
    if (key !== providerId) {
      next[key] = value;
    }
  }
  return next;
}

export function getByokSparklineSeries(
  usage: ByokProviderUsage | undefined,
  days = 7,
  now: Date = new Date(),
): Array<{ dateKey: string; count: number }> {
  const dayKeys = getRecentDayKeys(days, now);
  return dayKeys.map((dateKey) => ({
    dateKey,
    count: usage?.dailyCounts[dateKey] ?? 0,
  }));
}
