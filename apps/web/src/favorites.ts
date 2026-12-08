import { useSyncExternalStore } from 'react';

/** Favorites stored on the device (localStorage). Works the same on the web and in the Capacitor app. */
export interface Favorite {
  type: 'tender' | 'purchase-order';
  code: string;
  name: string;
  extra?: string; // e.g. closing date
  addedAt: string;
}

const KEY = 'mp-favorites-v2';
/** Key used by earlier versions (Spanish field names): migrated once so nobody loses their list. */
const LEGACY_KEY = 'mp-favoritos-v1';
const listeners = new Set<() => void>();

function migrateLegacy(): Favorite[] | null {
  const raw = localStorage.getItem(LEGACY_KEY);
  if (raw == null) return null;
  const old = JSON.parse(raw) as { tipo?: string; codigo?: string; nombre?: string; extra?: string; agregado?: string }[];
  const list: Favorite[] = old
    .filter((f) => f.codigo && f.nombre)
    .map((f) => ({
      type: f.tipo === 'licitacion' ? 'tender' : 'purchase-order',
      code: f.codigo!,
      name: f.nombre!,
      extra: f.extra,
      addedAt: f.agregado ?? new Date().toISOString(),
    }));
  localStorage.setItem(KEY, JSON.stringify(list));
  localStorage.removeItem(LEGACY_KEY);
  return list;
}

function read(): Favorite[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw == null) return migrateLegacy() ?? [];
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

let cache = read();

function save(list: Favorite[]) {
  cache = list;
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* storage unavailable: kept in memory */
  }
  listeners.forEach((f) => f());
}

window.addEventListener('storage', (e) => {
  if (e.key === KEY) {
    cache = read();
    listeners.forEach((f) => f());
  }
});

export const favorites = {
  toggle(f: Omit<Favorite, 'addedAt'>) {
    const exists = cache.some((x) => x.type === f.type && x.code === f.code);
    save(exists ? cache.filter((x) => !(x.type === f.type && x.code === f.code)) : [{ ...f, addedAt: new Date().toISOString() }, ...cache]);
  },
  clearAll() {
    save([]);
    try {
      localStorage.removeItem(KEY);
      localStorage.removeItem(LEGACY_KEY);
    } catch {
      /* no storage */
    }
  },
  remove(type: Favorite['type'], code: string) {
    save(cache.filter((x) => !(x.type === type && x.code === code)));
  },
};

export function useFavorites() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => cache,
  );
}

export function useIsFavorite(type: Favorite['type'], code: string) {
  return useFavorites().some((f) => f.type === type && f.code === code);
}
