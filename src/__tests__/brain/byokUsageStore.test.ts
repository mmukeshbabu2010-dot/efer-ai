import { describe, expect, it } from 'vitest';
import {
  BYOK_USAGE_STORAGE_KEY,
  getByokSparklineSeries,
  getRecentDayKeys,
  incrementByokProviderUsage,
  isValidDateKey,
  loadByokUsageFromStorage,
  removeByokProviderUsage,
  saveByokUsageToStorage,
  toLocalDateKey,
  type ByokUsageMap,
} from '../../brain/byokUsageStore';
import type { StorageLike } from '../../brain/memoryStore';

function createMemoryStorage(): StorageLike {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

describe('byokUsageStore', () => {
  it('increments total and daily counts and prunes daily buckets beyond 14 days', () => {
    let usage: ByokUsageMap = {};
    for (let dayOffset = 16; dayOffset >= 0; dayOffset -= 1) {
      const date = new Date(2026, 10, 29 - dayOffset, 12, 0, 0);
      usage = incrementByokProviderUsage(usage, 'custom-groq-1', date);
    }

    const entry = usage['custom-groq-1'];
    expect(entry.totalMessages).toBe(17);
    expect(Object.keys(entry.dailyCounts)).toHaveLength(14);
    expect(entry.lastUsedAt).toBeTruthy();

    const todayKey = toLocalDateKey(new Date(2026, 10, 29, 12, 0, 0));
    expect(entry.dailyCounts[todayKey]).toBe(1);
  });

  it('persists and loads sanitized usage from storage and removes empty keys', () => {
    const storage = createMemoryStorage();
    const now = new Date(2026, 10, 29, 10, 0, 0);
    let usage = incrementByokProviderUsage({}, 'custom-a', now);
    usage = incrementByokProviderUsage(usage, 'custom-a', now);

    expect(saveByokUsageToStorage(usage, storage)).toBe(true);
    const loaded = loadByokUsageFromStorage(storage);
    expect(loaded['custom-a'].totalMessages).toBe(2);

    const cleaned = removeByokProviderUsage(loaded, 'custom-a');
    saveByokUsageToStorage(cleaned, storage);
    expect(storage.getItem(BYOK_USAGE_STORAGE_KEY)).toBeNull();
  });

  it('ignores malformed payloads, invalid calendar dates, and prototype-polluting keys when loading', () => {
    expect(isValidDateKey('2026-11-29')).toBe(true);
    expect(isValidDateKey('2024-02-29')).toBe(true);
    expect(isValidDateKey('2026-02-29')).toBe(false);
    expect(isValidDateKey('2026-02-30')).toBe(false);
    expect(isValidDateKey('2026-04-31')).toBe(false);
    expect(isValidDateKey('2026-13-01')).toBe(false);
    expect(isValidDateKey('2026-00-01')).toBe(false);
    expect(isValidDateKey('2026-01-00')).toBe(false);

    const storage = createMemoryStorage();
    storage.setItem(
      BYOK_USAGE_STORAGE_KEY,
      JSON.stringify({
        __proto__: { totalMessages: 99, dailyCounts: { '2026-11-29': 99 } },
        'bad-zero': { totalMessages: 0, dailyCounts: {} },
        'valid-id': {
          totalMessages: 4,
          dailyCounts: {
            '2026-11-29': 3,
            '2026-02-30': 5,
            '2026-13-01': 2,
            invalid: 10,
          },
        },
      }),
    );

    const loaded = loadByokUsageFromStorage(storage);
    expect(Object.keys(loaded)).toEqual(['valid-id']);
    expect(loaded['valid-id'].totalMessages).toBe(4);
    expect(loaded['valid-id'].dailyCounts).toEqual({ '2026-11-29': 3 });
  });

  it('builds a chronological 7-day sparkline series', () => {
    const now = new Date(2026, 10, 29, 9, 0, 0);
    const yesterday = new Date(2026, 10, 28, 9, 0, 0);
    let usage = incrementByokProviderUsage({}, 'custom-1', yesterday);
    usage = incrementByokProviderUsage(usage, 'custom-1', now);
    usage = incrementByokProviderUsage(usage, 'custom-1', now);

    const keys = getRecentDayKeys(7, now);
    const series = getByokSparklineSeries(usage['custom-1'], 7, now);
    expect(series).toHaveLength(7);
    expect(series.map((p) => p.dateKey)).toEqual(keys);
    expect(series[5].count).toBe(1);
    expect(series[6].count).toBe(2);
  });
});
