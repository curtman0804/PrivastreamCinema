import { create } from 'zustand'; // PATCH_V19B_ALL_DONE
import { useState, useEffect } from 'react'; // PATCH_V245_OWNERSHIP — hook deps
import AsyncStorage from '../utils/mmkvStorage'; // PATCH_V19B_DISK_HELPERS
import * as _blobCache from '../utils/blobCache'; // V348_BLOB_CACHE

// V265_SQLITE_SWALLOW — monkey-patch AsyncStorage globally so that any
// SQLITE_FULL exception during writes is SWALLOWED instead of propagating.
// This loads before any other screen/store imports.  Without this, the
// login flow's auth_token write was throwing SQLITE_FULL and surfacing as
// "Login failed: database or disk is full" — completely locking the user
// out.  After this patch, write failures are logged but ignored; zustand
// in-memory state still drives the UI normally for the current session.
(() => {
  if ((AsyncStorage as any).__v265_patched) return;
  (AsyncStorage as any).__v265_patched = true;
  const _isFull = (e: any) => {
    const m = String(e?.message || e || '');
    return m.indexOf('SQLITE_FULL') !== -1 || m.indexOf('disk is full') !== -1 || m.indexOf('database or disk is full') !== -1;
  };
  const _origSet = AsyncStorage.setItem.bind(AsyncStorage);
  const _origMultiSet = AsyncStorage.multiSet ? AsyncStorage.multiSet.bind(AsyncStorage) : null;
  const _origMerge = (AsyncStorage as any).mergeItem ? (AsyncStorage as any).mergeItem.bind(AsyncStorage) : null;
  (AsyncStorage as any).setItem = async (k: string, v: string) => {
    try { return await _origSet(k, v); }
    catch (e: any) {
      if (_isFull(e)) { console.warn('[V265_SWALLOW] setItem SQLITE_FULL key=', k); return; }
      throw e;
    }
  };
  if (_origMultiSet) {
    (AsyncStorage as any).multiSet = async (pairs: any) => {
      try { return await _origMultiSet(pairs); }
      catch (e: any) {
        if (_isFull(e)) { console.warn('[V265_SWALLOW] multiSet SQLITE_FULL n=', (pairs || []).length); return; }
        throw e;
      }
    };
  }
  if (_origMerge) {
    (AsyncStorage as any).mergeItem = async (k: string, v: string) => {
      try { return await _origMerge(k, v); }
      catch (e: any) {
        if (_isFull(e)) { console.warn('[V265_SWALLOW] mergeItem SQLITE_FULL key=', k); return; }
        throw e;
      }
    };
  }
  console.log('[V265_SQLITE_SWALLOW] AsyncStorage write methods now SQLITE_FULL-safe');
})();

import { api, ContentItem, DiscoverResponse, Addon, LibraryResponse, SearchResult, Stream } from '../api/client';
import { getCached, setCache, clearCache, CACHE_DURATIONS } from '../utils/cache';
import { getParentalModeEnabled } from '../utils/parentalControls'; // V706C2I2

// ============================================================
// MODULE-LEVEL CACHES — persist across screen mounts/unmounts
// These are NOT in zustand to avoid triggering re-renders
// ============================================================
const _metaCache: Record<string, ContentItem> = {};
const _streamsCache: Record<string, Stream[]> = {};

// ============================================================
// PATCH_V244_USER_SCOPE + META_DISK_CACHE
// ------------------------------------------------------------
// Three bugs fixed at once:
//
//  1. CROSS-USER BLEED: when switching test -> choyt, the old user's
//     posters briefly showed on Discover.  Root cause: AsyncStorage
//     keys ('discover_data', '@streamsCache:...', '@metaCache:...')
//     were not scoped to the logged-in user.  Now every disk key is
//     prefixed with the JWT's user_id, and the in-memory caches are
//     wiped whenever the active user changes.
//
//  2. SLOW INITIAL DETAILS PAINT: on app restart, in-memory _metaCache
//     was empty so every Details visit re-fetched the addon's
//     /meta/... endpoint (~7s on Firestick).  Now setMetaCache also
//     persists to disk (24h TTL) and a lazy hydrate loads from disk
//     on first access — so the SECOND visit of a title after app
//     restart is instant.
//
//  3. BACK-TO-DISCOVER LAG: fetchDiscover was running a full background
//     refresh on every Back from Details (network + JSON.stringify
//     comparison).  Now it only background-refreshes if data is older
//     than 60s.
//
// Auth-code-free design: we read the JWT directly from AsyncStorage
// 'auth_token' on cache access, decode user_id from the JWT payload,
// and scope from there.  No external changes required.
// ============================================================

let _v244CurrentUserId: string = '__anon__';

const _v244DecodeJwtUid = (token: string): string => {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return '__anon__';
    // base64url -> base64
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    // global.atob is provided by React Native; fall back to Buffer if needed.
    let json: string;
    try {
      // @ts-ignore — atob exists in RN
      json = atob(b64 + '==='.slice((b64.length + 3) % 4));
    } catch {
      json = global.Buffer ? global.Buffer.from(b64, 'base64').toString('utf8') : '';
    }
    const p = JSON.parse(json);
    return (p && (p.user_id || p.sub)) || '__anon__';
  } catch {
    return '__anon__';
  }
};

const _v244WipeInMemoryCaches = () => {
  for (const k of Object.keys(_metaCache)) delete _metaCache[k];
  for (const k of Object.keys(_streamsCache)) delete _streamsCache[k];
};

const _v244RefreshUserScope = async (): Promise<string> => {
  const token = await AsyncStorage.getItem('auth_token');
  const uid = token ? _v244DecodeJwtUid(token) : '__anon__';
  if (uid !== _v244CurrentUserId) {
    // User CHANGED — wipe in-memory bleed.  Zustand state is reset by
    // the caller (fetchDiscover sees the new scope and starts fresh).
    _v244WipeInMemoryCaches();
    _v244CurrentUserId = uid;
    try {
      useContentStore.getState().resetStore();
      // PATCH_V247_REACTIVE_USER — publish the NEW uid to zustand AFTER
      // resetStore (which also wipes currentUserId).  Reactive components
      // (useDiscoverData) re-render immediately with the right scope.
      useContentStore.setState({ currentUserId: uid === '__anon__' ? null : uid });
    } catch (_) {}
  } else {
    // Same user — make sure currentUserId is at least published once.
    try {
      const cur = useContentStore.getState().currentUserId;
      const want = uid === '__anon__' ? null : uid;
      if (cur !== want) useContentStore.setState({ currentUserId: want });
    } catch (_) {}
  }
  return uid;
};

const _v244Scoped = (k: string) => `${_v244CurrentUserId}:${k}`;

// Disk-backed meta cache (24h TTL)
const META_DISK_TTL_MS = 24 * 60 * 60 * 1000;
const META_DISK_KEY = (key: string) => '@metaCache:' + _v244Scoped(key);

export async function loadMetaFromDisk(key: string): Promise<ContentItem | null> {
  try {
    // V348: read from filesystem blob cache instead of SQLite AsyncStorage
    const raw = await _blobCache.getBlob(META_DISK_KEY(key));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.time || !parsed?.data) return null;
    if (Date.now() - parsed.time > META_DISK_TTL_MS) return null;
    return parsed.data as ContentItem;
  } catch { return null; }
}

async function saveMetaToDisk(key: string, data: ContentItem): Promise<void> {
  try {
    if (!data) return;
    // V348: write to filesystem blob cache (no SQLite 6MB limit)
    await _blobCache.setBlob(
      META_DISK_KEY(key),
      JSON.stringify({ time: Date.now(), data })
    );
  } catch { /* best-effort */ }
}

// Lazy hydrate: details page can await this to get last-known meta
// while the network refresh runs in background.
export async function hydrateMetaFromDisk(key: string): Promise<ContentItem | null> {
  if (_metaCache[key]) return _metaCache[key];
  // Make sure scope is up-to-date BEFORE reading disk
  await _v244RefreshUserScope();
  const fromDisk = await loadMetaFromDisk(key);
  if (fromDisk) { _metaCache[key] = fromDisk; return fromDisk; }
  return null;
}

// Exposed for explicit logout button (kept best-effort; the scope
// switch on next login also wipes the in-memory caches).
export async function clearAllUserCaches(): Promise<void> {
  _v244WipeInMemoryCaches();
  _v244CurrentUserId = '__anon__';
}

// Discover background-refresh debounce — see fetchDiscover for use.
let _v244LastDiscoverRefresh = 0;
// PATCH_V253_DEBOUNCE — bumped 60s → 300s (5 min).  Warm-relaunch from
// background (Firestick app return-to-foreground) now never re-fetches
// Discover within 5 minutes, eliminating the brief loading flash + JSON
// stringify-diff CPU spike on back-to-Discover navigation.
const DISCOVER_REFRESH_DEBOUNCE_MS = 5 * 60 * 1000;
// ============================================================

export const getMetaCache = (key: string) => _metaCache[key] || null;
export const setMetaCache = (key: string, data: ContentItem) => {
  _metaCache[key] = data;
  // v244 — fire-and-forget disk persistence with current user scope
  saveMetaToDisk(key, data);
};
export const getStreamsCache = (key: string) => {
  /* V434_MIN_CACHE_GUARD - discard tiny memory-cached entries so a fresh
     fetch is triggered. */
  const _cached = _streamsCache[key];
  if (!_cached || _cached.length < 3) {
    if (_cached && _cached.length < 3) {
      try { console.log('[V434] discarding tiny in-mem cache n=', _cached.length, 'key=', key); } catch (_) {}
      delete _streamsCache[key];
    }
    return null;
  }
  return _cached;
};
export const setStreamsCache = (key: string, data: Stream[]) => {
  /* V434_MIN_CACHE_GUARD - reject tiny lists in memory cache too. */
  if (!Array.isArray(data) || data.length < 3) {
    try { console.log('[V434] rejecting tiny in-memory cache set n=', data?.length, 'key=', key); } catch (_) {}
    return;
  }
  _streamsCache[key] = data;
};

// PATCH_V19B_DISK_HELPERS — AsyncStorage-backed persistent cache (6h TTL).
const STREAMS_DISK_TTL_MS = 6 * 60 * 60 * 1000;
// W121ZOD106C_OD_DISCOVERY_CACHE_EPOCH
// Old snapshots can omit sources for six hours without any network refresh.
// Give this OD policy a fresh catalog once, retaining all legacy files.
const STREAMS_DISK_KEY = (key: string) =>
  '@streamsCache:' + (/^(?:movie|series)\//.test(key) ? 'od106c:' : '') + key;
/* V170B_PREFETCH_REGISTRY — promote from a plain Set to a Map keyed by
   cacheKey, storing the in-flight promise so fetchStreams can await it
   instead of starting a duplicate parallel network call. */
const _pendingPrefetches = new Map<string, Promise<Stream[]>>();
// V257_FETCH_DEDUP — single source of truth for in-flight fetchStreams.
// Both the Discover focus prefetcher AND the Details page mount call
// fetchStreams.  Without this map they raced and double-fetched, doubling
// JS thread load (two sort passes, two prewarm cycles) and delaying paint
// of the Details page by 2-3s.  Anyone calling fetchStreams for the same
// (type,id) within the same fetch window gets the SAME promise.
const _inFlightFetches = new Map<string, Promise<Stream[]>>();
// V190_STORE_DEF — abort token incremented on Back from Details so
// late-arriving fetch results don't clobber a successfully-rendered list.
let _v190AbortToken = 0;

async function loadStreamsFromDisk(key: string): Promise<Stream[] | null> {
  try {
    // V348: read from filesystem blob cache
    const raw = await _blobCache.getBlob(STREAMS_DISK_KEY(key));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.time || !Array.isArray(parsed.streams)) return null;
    if (Date.now() - parsed.time > STREAMS_DISK_TTL_MS) return null;
    /* V434_MIN_CACHE_GUARD - reject suspiciously-small cached snapshots
       (e.g. a single stream persisted from a bad fetch window). Force a
       fresh addon call by returning null. */
    const _v434Min = 3;
    if (!Array.isArray(parsed.streams) || parsed.streams.length < _v434Min) {
      try { console.log('[V434] discarding tiny stream cache n=', parsed.streams?.length, 'key=', key); } catch (_) {}
      return null;
    }
    return parsed.streams as Stream[];
  } catch { return null; }
}

async function saveStreamsToDisk(key: string, streams: Stream[]): Promise<void> {
  try {
    if (!streams || streams.length === 0) return;
    /* V434_MIN_CACHE_GUARD - never persist tiny snapshots. Prevents a bad
       fetch window (network glitch, addon timeout) from poisoning the disk
       cache with 1-2 streams that then lock users into that state until
       manual app-data clear. */
    if (streams.length < 3) {
      try { console.log('[V434] refusing to persist tiny stream list n=', streams.length, 'key=', key); } catch (_) {}
      return;
    }
    // V348: write to filesystem blob cache (unlimited size)
    await _blobCache.setBlob(STREAMS_DISK_KEY(key), JSON.stringify({ time: Date.now(), streams }));
  } catch (e: any) {
    // V259_SQLITE_FULL_RECOVERY — AsyncStorage uses SQLite on Android; once
    // it fills, EVERY future write (auth tokens, library, image cache,
    // discover persist) starts silently failing.  When we detect SQLITE_FULL,
    // synchronously evict the oldest stream-cache entries to reclaim space.
    const msg = String(e?.message || e || '');
    if (msg.indexOf('SQLITE_FULL') !== -1 || msg.indexOf('disk is full') !== -1) {
      try { await _v259EvictOldestStreams(40); } catch (_) {}
    }
  }
}

// V259_SQLITE_FULL_RECOVERY — evict oldest stream-cache entries beyond the
// `keepNewest` count.  Each stream payload is 10-50 KB; uncapped accumulation
// over weeks of usage fills SQLite and breaks every subsequent write.
async function _v259EvictOldestStreams(keepNewest: number): Promise<void> {
  try {
    const keys = await AsyncStorage.getAllKeys();
    const streamKeys = (keys || []).filter((k: string) =>
      typeof k === 'string' && k.indexOf('@streamsCache:') === 0
    );
    if (streamKeys.length <= keepNewest) return;
    // Read timestamps in parallel
    const stamped = await Promise.all(streamKeys.map(async (k) => {
      try {
        const raw = await AsyncStorage.getItem(k);
        const parsed = raw ? JSON.parse(raw) : null;
        return { k, t: (parsed && parsed.time) ? parsed.time : 0 };
      } catch { return { k, t: 0 }; }
    }));
    stamped.sort((a, b) => b.t - a.t); // newest first
    const toDelete = stamped.slice(keepNewest).map((x) => x.k);
    if (toDelete.length === 0) return;
    await AsyncStorage.multiRemove(toDelete);
    console.log('[V259_SQLITE] evicted', toDelete.length, 'stream cache entries, kept', keepNewest);
  } catch (e) {
    console.log('[V259_SQLITE] eviction failed', e);
  }
}

// V259_SQLITE_FULL_RECOVERY — one-shot purge on module load.  Reclaims space
// proactively so the FIRST write after a long absence doesn't hit SQLITE_FULL.
(async () => {
  try { await _v259EvictOldestStreams(50); } catch (_) {}
  // V260_AGGRESSIVE_NUKE — the targeted stream-cache eviction wasn't enough;
  // disk is being filled by image cache / watch-progress / meta cache writes.
  // Dump key counts by prefix so we can SEE what's eating space, then nuke
  // every cache prefix EXCEPT auth (login token + user settings).
  try {
    const keys = await AsyncStorage.getAllKeys();
    const buckets: Record<string, number> = {};
    (keys || []).forEach((k: string) => {
      const prefix = k.split(':')[0] || k.substring(0, 24);
      buckets[prefix] = (buckets[prefix] || 0) + 1;
    });
    console.log('[V260_NUKE] AsyncStorage key buckets:', JSON.stringify(buckets), 'total=', (keys || []).length);
    // KEEP only auth / settings / discoverDataUid / currentUserId.
    // V766U2_PRESERVE_RUNTIME_CODEC_KEYS
    // Learned device/runtime compatibility state; never purge as cache bloat.
    const KEEP_PREFIXES = [
      'auth_token',
      '@auth',
      // W121ZAUTH5_PRESERVE_EXACT_AUTH_USER_KEY
      'user',
      'user_',
      'jwt',
      'discoverDataUid',
      'currentUserId',
      'libraryCache',
      // W121ZEPG161U: keep the validated 2,676-channel display snapshot across app restarts.
      'w121zepg161b:guide:v1',
      // W121ZEPG161AO: preserve the validated near-term schedule cache on app startup.
      'w121zepg161am:programs:v1',
      'v766m_eac3_bad_hashes_v1',
      'v766_eac3_decoder_broken',
      // V769V45_PRESERVE_SEEK_HEALTH
      'v769_seek_health_v1',
    ];
    const toDelete = (keys || []).filter((k: string) => {
      if (typeof k !== 'string') return false;
      // BU23TR350: preserve the exact verified-guide presentation cache.
      // Live TV still validates schema, scope, age and rows before painting.
      if (k === 'bu23tr346:verified-guide:v1') {
        console.log('[BU23TR350 STARTUP RETAIN]', 'verifiedGuide=true');
        return false;
      }
      for (const p of KEEP_PREFIXES) {
        if (k === p || k.indexOf(p) === 0) return false;
      }
      return true;
    });
    if (toDelete.length > 0) {
      // Delete in chunks of 200 to avoid blocking on huge batches
      for (let i = 0; i < toDelete.length; i += 200) {
        try { await AsyncStorage.multiRemove(toDelete.slice(i, i + 200)); } catch (_) {}
      }
      console.log('[V260_NUKE] purged', toDelete.length, 'cache entries; kept', (keys || []).length - toDelete.length);
    }
  } catch (e) { console.log('[V260_NUKE] failed', e); }
})();

interface CurrentPlaying {
  contentType: string;
  contentId: string;
  title: string;
}

interface ContentState {
  discoverData: DiscoverResponse | null;
  // PATCH_V245_OWNERSHIP — userId that owns the current `discoverData`.
  // When the JWT user changes (warm logout -> login), this won't match
  // the live JWT scope and `useDiscoverData()` returns null, suppressing
  // the stale-poster bleed across user switches.
  discoverDataUid: string | null;
  // PATCH_V247_REACTIVE_USER — current JWT user_id in zustand so any
  // change triggers a React re-render across all subscribed components.
  // Updated by the background poller and by fetchDiscover's scope-check.
  currentUserId: string | null;
  addons: Addon[];
  library: LibraryResponse | null;
  /* V176L_LIBRARY_SET — precomputed membership Set for O(1) lookup
     by cards.  Built every time library is updated. */
  librarySet: Set<string>;
  searchResults: SearchResult[];
  searchMovies: SearchResult[];
  searchSeries: SearchResult[];
  searchHasMore: boolean;
  searchSkip: number;
  currentSearchQuery: string;
  currentSearchMode: string; // V711F2_SEARCH_INTENT
  streams: Stream[];
  currentStreamsKey: string | null;
  selectedItem: ContentItem | null;
  currentPlaying: CurrentPlaying | null;
  isLoadingDiscover: boolean;
  isLoadingAddons: boolean;
  isLoadingLibrary: boolean;
  isLoadingSearch: boolean;
  isLoadingMoreSearch: boolean;
  isLoadingStreams: boolean;
  error: string | null;
  setSelectedItem: (item: ContentItem | null) => void;
  fetchDiscover: (forceRefresh?: boolean) => Promise<void>;
  fetchAddons: (forceRefresh?: boolean) => Promise<void>;
  fetchLibrary: (forceRefresh?: boolean) => Promise<void>;
  search: (query: string, mode?: string) => Promise<void>;
  loadMoreSearch: () => Promise<void>;
  fetchStreams: (type: string, id: string) => Promise<Stream[]>;
  // V199_TRUE_WIPE / V204_SOFT_NUKE
  nukeDiscoverCache: (soft?: boolean) => Promise<void>;
  // V190_STORE_DEF
  cancelInFlightStreams: () => void;
  // PATCH_V19B_INTERFACE
  prefetchStreams: (type: string, id: string) => Promise<void>;
  addToLibrary: (item: ContentItem) => Promise<void>;
  removeFromLibrary: (type: string, id: string) => Promise<void>;
  clearSearch: () => void;
  setCurrentPlaying: (info: CurrentPlaying | null) => void;
  resetStore: () => void;
}

const initialState = {
  discoverData: null,
  discoverDataUid: null as string | null, // PATCH_V245_OWNERSHIP
  currentUserId: null as string | null, // PATCH_V247_REACTIVE_USER
  addons: [],
  library: null,
  librarySet: new Set<string>(),
  searchResults: [],
  searchMovies: [],
  searchSeries: [],
  searchHasMore: false,
  searchSkip: 0,
  currentSearchQuery: '',
  currentSearchMode: 'auto',
  currentPlaying: null,
  selectedItem: null,
  streams: [],
  isLoadingDiscover: false,
  isLoadingAddons: false,
  isLoadingLibrary: false,
  isLoadingSearch: false,
  isLoadingMoreSearch: false,
  isLoadingStreams: false,
  error: null,
  // V180_FLASH_FIX — tracks which (type/id) is currently visible so
  // refetches of the SAME show keep stale streams on screen instead
  // of flashing the list to [].
  currentStreamsKey: null as string | null,
};

let _v711SearchGeneration = 0; // V711F2_SEARCH_STALE_GUARD

export const useContentStore = create<ContentState>((set, get) => ({
  ...initialState,

  setSelectedItem: (item: ContentItem | null) => {
    set({ selectedItem: item });
  },

  resetStore: () => {
    _v711SearchGeneration += 1;
    set(initialState);
  },

  // PATCH_V55_TWO_PHASE — Stremio-style two-phase discover:
  //   1) /api/discover?limit=5  (returns in ~1-2s with first 5 services)
  //   2) background /api/discover?skip=5 to fill in the rest
  fetchDiscover: async (forceRefresh = false) => {
    // v244 — gate every fetch on current JWT user.  Switching users
    // wipes in-memory caches BEFORE we read the disk cache, so test's
    // posters can never bleed into choyt's session.
    await _v244RefreshUserScope();

    // V706C2I2_STORE_PARENTAL_POLICY
    // Persistent Discover cache is scoped by BOTH user and policy state.
    const _v706c2i2ParentalModeEnabled =
      await getParentalModeEnabled();

    const _v706c2i2DiscoverCacheKey =
      'discover_data:' +
      _v244CurrentUserId +
      ':parental:' +
      (_v706c2i2ParentalModeEnabled ? '1' : '0');

    const currentData = get().discoverData;

    // Background background-refresh path (already have data)
    if (currentData && !forceRefresh) {
      // v244 — 60s debounce.  Back-from-Details used to fire a full
      // network refresh + JSON.stringify diff on every nav; on Firestick
      // that's the JS-thread freeze.  Skip if data is < 60s fresh.
      if (Date.now() - _v244LastDiscoverRefresh < DISCOVER_REFRESH_DEBOUNCE_MS) {
        return;
      }
      _v244LastDiscoverRefresh = Date.now();
      try {
        const data: any = await (api.content as any).getDiscover();
        if (data) {
          // V204_SKIP_IDENTICAL — same payload => keep the same object reference
          // so flatRows memos don't recompute and no row re-renders (this was
          // the post-back-nav D-pad freeze).
          try {
            const prev = get().discoverData;
            if (prev && JSON.stringify(prev) === JSON.stringify(data)) return;
          } catch (_) {}
          set({ discoverData: data, discoverDataUid: _v244CurrentUserId }); // v245 ownership
          // v244 — scope the disk cache key to the current user.
          setCache(_v706c2i2DiscoverCacheKey, data, CACHE_DURATIONS.MEDIUM);
        }
      } catch (err) {
        console.log('[ContentStore] Background refresh error:', err);
      }
      return;
    }

    // First open: try local cache for instant paint
    if (!currentData && !forceRefresh) {
      // v244 — read SCOPED cache so we never load the previous user's data.
      const cached = await getCached<DiscoverResponse>(_v706c2i2DiscoverCacheKey);
      if (cached) {
        set({ discoverData: cached, discoverDataUid: _v244CurrentUserId, isLoadingDiscover: false }); // v245
      }
    }

    set({ isLoadingDiscover: true, error: null });
    try {
      // PATCH_V57_FULL_FETCH — always fetch full discover (no backend pagination).
      // V54 frontend already staggers render so cold start stays fast,
      // and we need ALL addons (Streaming Catalogs especially) for proper
      // row population.
      let firstPage: any = null;
      try {
        firstPage = await (api.content as any).getDiscover();
      } catch (err) {
        console.log('[ContentStore] discover fetch failed:', err);
        throw err;
      }

      if (firstPage) {
        let identical = false; // V204_SKIP_IDENTICAL
        try {
          const prev = get().discoverData;
          identical = !!prev && JSON.stringify(prev) === JSON.stringify(firstPage);
        } catch (_) {}
        if (identical) {
          set({ isLoadingDiscover: false });
        } else {
          set({ discoverData: firstPage, discoverDataUid: _v244CurrentUserId, isLoadingDiscover: false }); // v245
          // v244 — scoped key.
          setCache(_v706c2i2DiscoverCacheKey, firstPage, CACHE_DURATIONS.MEDIUM);
        }
        _v244LastDiscoverRefresh = Date.now();
}
    } catch (error: any) {
      console.log('[ContentStore] fetchDiscover error:', error);
      set({ error: error?.message || 'discover failed', isLoadingDiscover: false, discoverData: currentData || null });
    }
  },

    fetchAddons: async (forceRefresh = false) => {
    set({ isLoadingAddons: true, error: null });
    try {
      const data = await api.addons.getAll();
      set({ addons: data || [], isLoadingAddons: false });
    } catch (error: any) {
      console.log('[ContentStore] fetchAddons error:', error);
      set({ error: error.message, isLoadingAddons: false, addons: [] });
    }
  },

  fetchLibrary: async (forceRefresh = false) => {
    set({ isLoadingLibrary: true, error: null });
    try {
      const data = await api.library.get();
      /* V176L_LIBRARY_SET — also build the membership Set so every
         subscribed ContentCard can do O(1) lookups. */
      const _v176lSet = new Set<string>();
      try {
        const _v176lArr: any[] = []
          .concat(((data as any) && (data as any).movies) || [])
          .concat(((data as any) && (data as any).series) || [])
          .concat(((data as any) && (data as any).channels) || [])
          .concat(((data as any) && (data as any).tv) || []);
        // V630_LIBRARY_ALL_ID_ALIASES
        // Keep every usable identity for each library item instead of
        // discarding all but the first non-empty field.
        for (const it of _v176lArr) {
          const ids = [
            it && it.content_id,
            it && it.imdb_id,
            it && it.id,
          ];

          for (const raw of ids) {
            const id =
              String(raw || '').trim();

            if (!id) continue;

            _v176lSet.add(id);

            if (/^tt\d+:/.test(id)) {
              _v176lSet.add(
                id.split(':')[0]
              );
            }
          }
        }
      } catch (_) {}
      set({ library: data, librarySet: _v176lSet, isLoadingLibrary: false });
    } catch (error: any) {
      console.log('[ContentStore] fetchLibrary error:', error);
      set({ error: error.message, isLoadingLibrary: false });
    }
  },

  search: async (query: string, mode: string = 'auto') => {
    if (!query.trim()) {
      _v711SearchGeneration += 1;
      set({ searchResults: [], searchMovies: [], searchSeries: [], searchHasMore: false, searchSkip: 0, currentSearchQuery: '', currentSearchMode: 'auto', isLoadingSearch: false, isLoadingMoreSearch: false });
      return;
    }
    const generation = ++_v711SearchGeneration;
    set({ isLoadingSearch: true, isLoadingMoreSearch: false, error: null, currentSearchQuery: query, currentSearchMode: mode, searchSkip: 0 });
    try {
      const data = await api.content.search(query, 0, 30, mode);
      if (generation !== _v711SearchGeneration) return;
      const movies = data.movies || [];
      const series = data.series || [];
      const results = [...movies, ...series];
      set({ 
        searchResults: results, 
        searchMovies: movies,
        searchSeries: series,
        searchHasMore: data.hasMore || false,
        searchSkip: 30,
        isLoadingSearch: false 
      });
    } catch (error: any) {
      if (generation !== _v711SearchGeneration) return;
      console.log('[ContentStore] search error:', error);
      set({ error: error.message, isLoadingSearch: false });
    }
  },

  loadMoreSearch: async () => {
    const { currentSearchQuery, currentSearchMode, searchSkip, searchMovies, searchSeries, isLoadingMoreSearch } = get();
    if (!currentSearchQuery || isLoadingMoreSearch) return;
    const generation = _v711SearchGeneration;
    
    set({ isLoadingMoreSearch: true });
    try {
      const data = await api.content.search(currentSearchQuery, searchSkip, 30, currentSearchMode || 'auto');
      if (generation !== _v711SearchGeneration) return;
      const current = get();
      if (current.currentSearchQuery !== currentSearchQuery || current.currentSearchMode !== currentSearchMode) return;
      const newMovies = data.movies || [];
      const newSeries = data.series || [];
      // v241 — dedup by id when appending (genre responses overlap)
      const _eM = new Set(searchMovies.map((m: any) => m.id || m.imdb_id));
      const _eS = new Set(searchSeries.map((s: any) => s.id || s.imdb_id));
      const uniqMovies = newMovies.filter((m: any) => { const k = m.id || m.imdb_id; return k ? !_eM.has(k) : true; });
      const uniqSeries = newSeries.filter((s: any) => { const k = s.id || s.imdb_id; return k ? !_eS.has(k) : true; });
      const _allDupes = uniqMovies.length === 0 && uniqSeries.length === 0 && (newMovies.length + newSeries.length) > 0;
      const _safeHasMore = _allDupes ? false : (data.hasMore || (newMovies.length >= 100 || newSeries.length >= 100));
      set({ 
        searchMovies: [...searchMovies, ...uniqMovies],
        searchSeries: [...searchSeries, ...uniqSeries],
        searchResults: [...searchMovies, ...uniqMovies, ...searchSeries, ...uniqSeries],
        searchHasMore: _safeHasMore,
        searchSkip: searchSkip + 30,
        isLoadingMoreSearch: false 
      });
    } catch (error: any) {
      if (generation !== _v711SearchGeneration) return;
      console.log('[ContentStore] loadMoreSearch error:', error);
      set({ error: error.message, isLoadingMoreSearch: false });
    }
  },

  fetchStreams: async (type: string, id: string) => {
    const _v746OwnerKey = `${type}/${id}`;
    const _v746SetIfOwner = (patch: any) => {
      if (get().currentStreamsKey === _v746OwnerKey) set(patch);
    };
    // V706C2I2_STREAM_PARENTAL_GATE
    // Authorize before dedup, memory cache, disk cache, prefetch, or network.
    try {
      const _v706c2i2Allowed = await
        (api.content as any).isAllowedByParentalMode(type, id);

      if (!_v706c2i2Allowed) {
        _v746SetIfOwner({ streams: [], isLoadingStreams: false, error: null });

        console.log(
          '[V706C2I2] streams blocked by Parental Mode',
          type,
          id
        );

        return [];
      }
    } catch (error) {
      // Certification lookup failure = unknown = blocked.
      console.warn(
        '[V706C2I2] stream policy lookup failed closed',
        error
      );

      _v746SetIfOwner({ streams: [], isLoadingStreams: false, error: null });

      return [];
    }
    // V257_FETCH_DEDUP — if another fetchStreams call for the same (type,id)
    // is already in flight, await it instead of starting a duplicate.
    // This catches the Discover-prefetch + Details-mount race that was
    // doubling network requests, sort passes, and prewarm cycles.
    const cacheKey = _v746OwnerKey;
    const _existing = _inFlightFetches.get(cacheKey);
    if (_existing) {
      console.log('[V257_DEDUP] await existing fetch', cacheKey);
      try {
        return await _existing;
      } catch (_) {
        // Existing promise failed — fall through and start a fresh one
      }
    }

    const _doFetch = (async (): Promise<Stream[]> => {
    // V190_STORE_DEF — retry-once on empty + abort-token gate + don't-clobber
    const _myToken = _v190AbortToken;
    const _setIf = (patch: any) => {
      const _v746CurrentOwner = get().currentStreamsKey;

      if (
        _myToken === _v190AbortToken &&
        _v746CurrentOwner === cacheKey
      ) {
        set(patch);
        return;
      }

      if (
        patch &&
        Object.prototype.hasOwnProperty.call(patch, 'streams')
      ) {
        try {
          console.log(
            '[V746 STREAM OWNER] blocked stale publish',
            cacheKey,
            'owner=',
            _v746CurrentOwner || 'none'
          );
        } catch (_) {}
      }
    };

    // 1. Memory cache — instant
    const cached = getStreamsCache(cacheKey);
    if (cached && cached.length > 0) {
      _setIf({ streams: cached, isLoadingStreams: false, error: null });
      return cached;
    }

    /*
     * V666_NO_PREMATURE_ZERO_STREAM_STATE
     *
     * Keep Details in "Finding Streams..." until the active fetch actually
     * settles or progressive results arrive. The old 30s watchdog changed
     * isLoadingStreams=false while network retries were still running,
     * causing the first visit to render "0 Streams" before late results landed.
     */
    _setIf({ isLoadingStreams: true, streams: [], error: null });

    // 3. Disk cache
    const diskCached = await loadStreamsFromDisk(cacheKey);
    if (diskCached && diskCached.length > 0) {
      setStreamsCache(cacheKey, diskCached);
      _setIf({ streams: diskCached, isLoadingStreams: false, error: null });
      return diskCached;
    }

    // 4. Wait on any in-flight focus-prefetch
    const _inflight = _pendingPrefetches.get(cacheKey);
    if (_inflight) {
      try {
        const shared = await _inflight;
        if (shared && shared.length > 0) {
          setStreamsCache(cacheKey, shared);
          _setIf({ streams: shared, isLoadingStreams: false, error: null });
          return shared;
        }
      } catch (_) { /* fall through */ }
    }

    // 5. Network — with one retry on empty (3 s delay)
    try {
      // V194_PROGRESSIVE_PAINT — paint streams as each source returns
      // instead of waiting for the slowest (direct Torrentio/TPB from
      // the Firestick can take 10-12 s; the backend returns in ~6 s on
      // cold cache).  The list never shrinks; once Backend lands 5
      // streams, the user sees them immediately.  Late-arriving direct
      // sources can append more — they can't take any away.
      let allStreams: any[] = [];
      let _v241LastPaintTs = 0;
      let _v241PendingTimer: any = null;
      let _v241PendingStreams: any[] | null = null;
      const _v241PaintNow = (s: any[]) => {
        _v241LastPaintTs = Date.now();
        // W121ZOD134C_PROGRESSIVE_NOT_AUTHORITATIVE
        // Partial provider results may feed Details immediately, but they are
        // not a final cache snapshot and discovery is still in progress.
        _setIf({ streams: s, isLoadingStreams: true, error: null });
        allStreams = s;
      };
      const _v194_onProgress = (partialStreams: any[]) => {
        if (_myToken !== _v190AbortToken) return;
        if (!partialStreams || partialStreams.length === 0) return;
        const _cur = get();
        const _curCount = (_cur && _cur.streams) ? _cur.streams.length : 0;
        if (partialStreams.length <= _curCount) return;
        const _elapsed = Date.now() - _v241LastPaintTs;
        if (_v241LastPaintTs === 0 || _elapsed >= 250) {
          if (_v241PendingTimer) { clearTimeout(_v241PendingTimer); _v241PendingTimer = null; }
          _v241PendingStreams = null;
          _v241PaintNow(partialStreams);
        } else {
          _v241PendingStreams = partialStreams;
          if (!_v241PendingTimer) {
            _v241PendingTimer = setTimeout(() => {
              _v241PendingTimer = null;
              if (_v241PendingStreams && _myToken === _v190AbortToken) {
                _v241PaintNow(_v241PendingStreams);
              }
              _v241PendingStreams = null;
            }, Math.max(0, 250 - _elapsed));
          }
        }
      };
      const result = await api.addons.getAllStreams(type, id, _v194_onProgress);
      allStreams = result.streams || allStreams;

      /*
       * W121ZOD108H4AR_TRANSIENT_STREAM_RECOVERY
       *
       * A provider/network failure is not an authoritative "0 Streams" result.
       * Keep Details in Finding Streams and retry while this exact content still
       * owns stream discovery. Only a successful all-provider empty pass may
       * settle the UI to a real zero-stream state.
       */
      let _h4arDiscoveryStatus: any =
        result?.discoveryStatus || null;

      if (
        (!allStreams || allStreams.length === 0) &&
        _myToken === _v190AbortToken &&
        _h4arDiscoveryStatus?.authoritativeEmpty !== true
      ) {
        console.log('[ContentStore v190] 0 streams on first try — retrying');

        const _v406Delays = [500, 1500, 3500];

        for (
          let _v406i = 0;
          _v406i < _v406Delays.length;
          _v406i++
        ) {
          if (_myToken !== _v190AbortToken) return [];
          if (get().currentStreamsKey !== cacheKey) return [];
          if (allStreams && allStreams.length > 0) break;

          if (
            _h4arDiscoveryStatus?.authoritativeEmpty === true
          ) {
            break;
          }

          await new Promise(
            (r) =>
              setTimeout(
                r,
                _v406Delays[_v406i]
              )
          );

          if (_myToken !== _v190AbortToken) return [];
          if (get().currentStreamsKey !== cacheKey) return [];

          try {
            const _v406R =
              await api.addons.getAllStreams(
                type,
                id,
                _v194_onProgress
              );

            _h4arDiscoveryStatus =
              _v406R?.discoveryStatus ||
              _h4arDiscoveryStatus;

            if (
              _v406R &&
              _v406R.streams &&
              _v406R.streams.length > 0
            ) {
              allStreams =
                _v406R.streams;

              console.log(
                '[V406] retry ' +
                (_v406i + 1) +
                '/3 succeeded, streams=' +
                allStreams.length
              );

              break;
            }

            if (
              _h4arDiscoveryStatus?.authoritativeEmpty === true
            ) {
              console.log(
                '[W121ZOD108H4AR] authoritative empty during bounded retry'
              );

              break;
            }

            console.log(
              '[V406] retry ' +
              (_v406i + 1) +
              '/3 returned 0',
              'hadFailure=' +
              String(
                _h4arDiscoveryStatus?.hadFailure === true
              )
            );
          }
          catch (_e) {
            _h4arDiscoveryStatus = {
              hadFailure: true,
              authoritativeEmpty: false,
            };

            console.log(
              '[V406] retry ' +
              (_v406i + 1) +
              '/3 threw',
              _e
            );
          }
        }
      }

      let _h4arRecoveryAttempt = 0;

      while (
        _myToken === _v190AbortToken &&
        get().currentStreamsKey === cacheKey &&
        (!allStreams || allStreams.length === 0) &&
        _h4arDiscoveryStatus?.hadFailure === true &&
        _h4arDiscoveryStatus?.authoritativeEmpty !== true
      ) {
        const _h4arDelay =
          Math.min(
            5000,
            1000 +
            (_h4arRecoveryAttempt * 1000)
          );

        _setIf({
          streams: [],
          isLoadingStreams: true,
          error: null,
        });

        console.log(
          '[W121ZOD108H4AR TRANSIENT RECOVERY]',
          'attempt=' +
          String(_h4arRecoveryAttempt + 1),
          'delayMs=' +
          String(_h4arDelay),
          'key=' +
          cacheKey
        );

        await new Promise(
          (resolve) =>
            setTimeout(
              resolve,
              _h4arDelay
            )
        );

        if (_myToken !== _v190AbortToken) return [];
        if (get().currentStreamsKey !== cacheKey) return [];

        try {
          const _h4arR =
            await api.addons.getAllStreams(
              type,
              id,
              _v194_onProgress
            );

          _h4arDiscoveryStatus =
            _h4arR?.discoveryStatus ||
            _h4arDiscoveryStatus;

          if (
            _h4arR &&
            _h4arR.streams &&
            _h4arR.streams.length > 0
          ) {
            allStreams =
              _h4arR.streams;

            console.log(
              '[W121ZOD108H4AR TRANSIENT RECOVERY] success',
              'attempt=' +
              String(_h4arRecoveryAttempt + 1),
              'streams=' +
              String(allStreams.length)
            );

            break;
          }

          if (
            _h4arDiscoveryStatus?.authoritativeEmpty === true
          ) {
            console.log(
              '[W121ZOD108H4AR TRANSIENT RECOVERY] authoritative-empty'
            );

            break;
          }
        }
        catch (_h4arError) {
          _h4arDiscoveryStatus = {
            hadFailure: true,
            authoritativeEmpty: false,
          };

          console.log(
            '[W121ZOD108H4AR TRANSIENT RECOVERY] threw',
            _h4arError
          );
        }

        _h4arRecoveryAttempt += 1;
      }

      if (allStreams.length > 0) {
        setStreamsCache(cacheKey, allStreams);
        saveStreamsToDisk(cacheKey, allStreams);
      }
      // V190_STORE_DEF — DON'T CLOBBER: if retry returned 0 but state already
      // has streams from a prior success, keep them.
      if (allStreams.length === 0) {
        const _cur = get();
        if (_cur && _cur.currentStreamsKey === cacheKey && _cur.streams && _cur.streams.length > 0) {
          console.log('[v190] keeping', _cur.streams.length, 'existing streams (refusing 0)');
          _setIf({ isLoadingStreams: false });
          return _cur.streams;
        }
        /* V406_DISK_RESCUE - a parallel prefetch (Discover / CW) may have
           written to disk while our fetch was retrying. Try one last read
           before returning []. */
        try {
          const _v406Disk = await loadStreamsFromDisk(cacheKey);
          if (_v406Disk && _v406Disk.length > 0) {
            console.log('[V406] disk rescue found', _v406Disk.length, 'streams');
            setStreamsCache(cacheKey, _v406Disk);
            _setIf({ streams: _v406Disk, isLoadingStreams: false });
            return _v406Disk;
          }
        } catch (_) {}
      }
      _setIf({ streams: allStreams, isLoadingStreams: false });
      return allStreams;
    } catch (error: any) {
      console.log('[ContentStore v190] fetchStreams error:', error);
      const _cur = get();
      if (_cur && _cur.currentStreamsKey === cacheKey && _cur.streams && _cur.streams.length > 0) {
        _setIf({ isLoadingStreams: false });
        return _cur.streams;
      }
      /* V406_DISK_RESCUE_CATCH - error path also gets a last-chance disk read. */
      try {
        const _v406Disk = await loadStreamsFromDisk(cacheKey);
        if (_v406Disk && _v406Disk.length > 0) {
          console.log('[V406] catch-path disk rescue found', _v406Disk.length, 'streams');
          setStreamsCache(cacheKey, _v406Disk);
          _setIf({ streams: _v406Disk, isLoadingStreams: false, error: null });
          return _v406Disk;
        }
      } catch (_) {}
      _setIf({ streams: [], isLoadingStreams: false });
      return [];
    }
    })();

    // V257_FETCH_DEDUP — register so concurrent callers reuse this promise.
    // Always unregister in finally so a future fetch (e.g. user re-enters
    // the same Details page) starts fresh and can retry the network.
    _inFlightFetches.set(cacheKey, _doFetch);
    try {
      return await _doFetch;
    } finally {
      if (_inFlightFetches.get(cacheKey) === _doFetch) {
        _inFlightFetches.delete(cacheKey);
      }
    }
  },

  // W121ZOD109D_PREFETCH_WRAPPER
  //
  // One best-effort preparation entrypoint for poster focus/click.
  //
  // IMPORTANT:
  // - Reuse fetchStreams() exactly.
  // - Do not duplicate provider discovery.
  // - Do not bypass parental gating.
  // - Do not claim currentStreamsKey.
  // - V257 remains authoritative for same-content in-flight dedup.
  // - Existing memory/disk stream caches remain authoritative.
  //
  prefetchStreams: async (type: string, id: string) => {
    const key = `${type}/${id}`;

    try {
      console.log(
        '[W121ZOD109D PREFETCH]',
        'start',
        key
      );

      const result = await get().fetchStreams(type, id);

      console.log(
        '[W121ZOD109D PREFETCH]',
        'done',
        key,
        'streams=' +
          String(
            Array.isArray(result)
              ? result.length
              : 0
          )
      );
    } catch (error: any) {
      console.log(
        '[W121ZOD109D PREFETCH]',
        'failed',
        key,
        String(error?.message || error)
      );
    }
  },
  // V198_NUKE_DISCOVER / V199_TRUE_WIPE — clear EVERY discover cache layer
  nukeDiscoverCache: async (soft = false) => {
    // V204_SOFT_NUKE — soft keeps current posters on screen (no blank flash, no
    // extra Discover re-render while the user is on Addons); fresh data simply
    // replaces them when the forced refetch lands.
    try {
      if (soft) set({ discoverNukeStamp: Date.now() } as any);
      else set({ discoverData: null, isLoadingDiscover: false, discoverNukeStamp: Date.now() } as any);
    } catch (_) {}

    // V706C2I2_PARENTAL_DISCOVER_NUKE
    // Purge legacy plus BOTH policy-scoped Discover snapshots so a
    // mode change cannot resurrect data produced under the other policy.
    try { await AsyncStorage.removeItem('@ps_discover_v1'); } catch (_) {}
    try { await clearCache('discover_data:' + _v244CurrentUserId); } catch (_) {}
    try { await clearCache('discover_data:' + _v244CurrentUserId + ':parental:1'); } catch (_) {}
    try { await clearCache('discover_data:' + _v244CurrentUserId + ':parental:0'); } catch (_) {}

    try {
      const AS = require('@react-native-async-storage/async-storage').default;
      const keys = await AS.getAllKeys();
      const targets = (keys || []).filter((k) => typeof k === 'string' && k.toLowerCase().indexOf('discover') !== -1);
      if (targets.length > 0) { await AS.multiRemove(targets); }
    } catch (_) {}
  },

  // V190_STORE_DEF — drop any in-flight fetch's state-writes
  cancelInFlightStreams: () => {
    _v190AbortToken++;
    // V257_FETCH_DEDUP — also clear the in-flight map so a re-open of the
    // same content starts a fresh fetch instead of awaiting a stale promise
    // whose state-writes are now no-ops.
    _inFlightFetches.clear();
    set({ currentStreamsKey: null });
  },

  /* V176J_STORE_FINALLY — fetchLibrary in finally so the local cache
     re-syncs with the server even if the API call throws (e.g. a 409
     because the item is already present).  Without this, repeated
     errors leave the UI permanently stale. */
  addToLibrary: async (item: ContentItem) => {
    try {
      await api.library.add(item);
    } catch (error: any) {
      console.log('[ContentStore] addToLibrary error:', error);
      set({ error: error.message });
    } finally {
      try { await get().fetchLibrary(); } catch (_) {}
    }
  },

  removeFromLibrary: async (type: string, id: string) => {
    try {
      await api.library.remove(type, id);
    } catch (error: any) {
      console.log('[ContentStore] removeFromLibrary error:', error);
      set({ error: error.message });
    } finally {
      try { await get().fetchLibrary(); } catch (_) {}
    }
  },

  clearSearch: () => {
    _v711SearchGeneration += 1;
    set({ searchResults: [], searchMovies: [], searchSeries: [], searchHasMore: false, searchSkip: 0, currentSearchQuery: '', currentSearchMode: 'auto', isLoadingSearch: false, isLoadingMoreSearch: false });
  },

  setCurrentPlaying: (info: CurrentPlaying | null) => {
    set({ currentPlaying: info });
  },
}));

// ============================================================
// PATCH_V245_OWNERSHIP — useDiscoverData() hook
// ------------------------------------------------------------
// Why: when user A logs out and user B logs in WITHOUT the app
// restarting (warm switch), zustand's `discoverData` still holds
// user A's payload.  The first render of Discover paints those
// posters BEFORE fetchDiscover's user-scope check completes.
// This hook does the check at render time using the userId we
// stamped on the data when we saved it (`discoverDataUid`).
//
// Drop-in replacement:
//   - Was:  const data = useContentStore(s => s.discoverData);
//   - Now:  const data = useDiscoverData();
// ============================================================
// ============================================================
// PATCH_V247_REACTIVE_USER — useDiscoverData() reactive edition
// ------------------------------------------------------------
// v246 used a useState seeded from a module variable — that variable
// was stale on warm logout/login because the Discover tab doesn't
// unmount between user switches.  v247 reads `currentUserId` straight
// from zustand state.  Any time `_v244RefreshUserScope` (or the
// 500 ms background poller below) updates it, EVERY subscribed
// component re-renders immediately with the right scope.
//
// Drop-in replacement (no consumer changes needed):
//   const data = useDiscoverData();
// ============================================================
export function useDiscoverData(): DiscoverResponse | null {
  const data = useContentStore(s => s.discoverData);
  const uid = useContentStore(s => s.discoverDataUid);
  const activeUid = useContentStore(s => s.currentUserId);

  // Kick a one-shot scope refresh on mount in case the poller hasn't
  // run yet (cold start).  Cheap — single AsyncStorage read.
  useEffect(() => {
    _v244RefreshUserScope().catch(() => { /* best-effort */ });
  }, []);

  // Until we KNOW who's logged in, withhold data.
  if (!activeUid) return null;
  // Data must belong to the current JWT user, full stop.
  if (uid && uid !== activeUid) return null;
  return data;
}

// ============================================================
// PATCH_V247_USER_POLLER — 500ms background poll of `auth_token`.
// Detects warm logout/login (where the Discover tab stays mounted)
// and immediately wipes + republishes the new scope so stale posters
// can NEVER paint, even for one frame.  Cost: 2 reads/sec of an
// already-hot AsyncStorage key.  Negligible on Firestick.
// ============================================================
let _v247PollerStarted = false;
function _v247StartUserPoller() {
  if (_v247PollerStarted) return;
  _v247PollerStarted = true;
  setInterval(() => {
    _v244RefreshUserScope().catch(() => { /* best-effort */ });
  }, 500);
  // Also fire one immediately on module init (covers cold-start).
  _v244RefreshUserScope().catch(() => {});
}
// Auto-start the poller as soon as this module is imported.
_v247StartUserPoller();

