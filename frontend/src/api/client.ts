import axios from 'axios';
import AsyncStorage from '../utils/mmkvStorage';
import {
  getParentalModeEnabled,
  isCertificationAllowedForParentalMode,
} from '../utils/parentalControls'; // V706C2E / V706C2J
import Constants from 'expo-constants';
import { Platform } from 'react-native';
// V287_PREMIUMIZE_MIDDLE_ISOLATION
import { resolveMagnet as _pmResolveMagnet, isPremiumizeConfigured } from '../services/premiumizeClient';

// ============================================================
// V287 â€” Premiumize client-side resolver cache.
// When a Premiumize key is stored in @pm_key_v1, all stream
// resolution happens on-device.  Backend is bypassed entirely
// for /api/stream/start, /status, /video.
// ============================================================
const _pmResolved = new Map<string, string>();        // infoHash -> absolute PM URL
const _pmInFlight = new Map<string, Promise<string | null>>();
const _pmFailed = new Set<string>();                  // infoHash that PM rejected
const _pmActiveKey = new Map<string, string>(); // base state -> title-qualified state

async function _hasPMKey(): Promise<boolean> {
  return isPremiumizeConfigured();
}

function _normHash(h: string): string {
  return (h || '').toLowerCase().trim();
}

function _pmTitleKey(title?: string): string {
  return String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 96);
}

function _pmStateKey(
  infoHash: string,
  season?: number,
  episode?: number,
  title?: string,
  year?: string
): string {
  const h = _normHash(infoHash);

  let key = h;

  if (
    season != null &&
    episode != null &&
    Number.isFinite(season) &&
    Number.isFinite(episode)
  ) {
    key = h + ':s' + season + ':e' + episode;
  }

  const titleKey = _pmTitleKey(title);

  if (titleKey) {
    key += ':t:' + titleKey;
  }

  const yearKey =
    String(year || '').match(/\b(?:18|19|20|21)\d{2}\b/)?.[0] || '';

  if (yearKey) {
    key += ':y:' + yearKey;
  }

  return key;
}

function _findMagnet(sources?: string[]): string | undefined {
  if (!sources) return undefined;
  return sources.find(s => typeof s === 'string' && s.toLowerCase().startsWith('magnet:'));
}

function _kickPmResolve(opts: {
  infoHash: string;
  magnet?: string;
  season?: number;
  episode?: number;
  title?: string;
  year?: string;
}): void {
  const h = _normHash(opts.infoHash);
  if (!h) return;
  const k = _pmStateKey(h, opts.season, opts.episode, opts.title, opts.year);
  if (_pmResolved.has(k) || _pmInFlight.has(k)) return;
  const magnet = opts.magnet || `magnet:?xt=urn:btih:${h}`;
  const p = _pmResolveMagnet({
    infoHash: h,
    magnet,
    season: opts.season,
    episode: opts.episode,
    title: opts.title,
    year: opts.year,
  })
    .then(url => {
      _pmInFlight.delete(k);
      if (url) {
        _pmResolved.set(k, url);
        _pmFailed.delete(k);
        console.log('[PM v287] resolved', h.slice(0, 8), 'â†’', String(url).slice(0, 60));
      } else {
        _pmFailed.add(k);
        console.warn('[PM v287] resolve returned null for', h.slice(0, 8));
      }
      return url;
    })
    .catch(err => {
      _pmInFlight.delete(k);
      _pmFailed.add(k);
      console.warn('[PM v287] resolve threw for', h.slice(0, 8), String(err?.message || err));
      return null;
    });
  _pmInFlight.set(k, p);
}

// ============================================
// V288 â€” Backend URL corrected: 71.9.152.146 was the
// ProtonVPN/Gluetun exit IP (outbound only).  The actual
// Hetzner public IPv4 is 5.161.49.99.  Inbound traffic
// must hit that address.
// ============================================
const BACKEND_URL = 'https://api.privastreamsolutions.com';

// Get the backend URL based on environment
const getBaseUrl = () => {
  // For web, use relative URL (proxied through same domain)
  if (Platform.OS === 'web') {
    return '';
  }
  
  // ALWAYS use hardcoded URL for mobile
  console.log('[API] Using hardcoded backend URL:', BACKEND_URL);
  return BACKEND_URL;
};

const BASE_URL = getBaseUrl();

const apiClient = axios.create({
  baseURL: BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
  timeout: 15000,
});

// Add auth token to requests
apiClient.interceptors.request.use(async (config) => {
  const token = await AsyncStorage.getItem('auth_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  // Log every request for debugging
  console.log('[API] Request:', config.method?.toUpperCase(), config.baseURL + config.url);
  return config;
});

// Handle 401/403 responses - clear invalid auth
apiClient.interceptors.response.use(
  (response) => {
    console.log('[API] Response OK:', response.config.url);
    return response;
  },
  async (error) => {
    console.log('[API] Response ERROR:', error.message, error.config?.url);
    
    const requestUrl = error.config?.url || '';
    const isAuthEndpoint = requestUrl.includes('/auth/') || requestUrl.includes('/login');
    if ((error.response?.status === 401 || error.response?.status === 403) && isAuthEndpoint) {
      console.log('[API] Auth error on auth endpoint, clearing stored credentials');
      await AsyncStorage.removeItem('auth_token');
      await AsyncStorage.removeItem('user');
    }
    
    // W121ZLIVE122R2_CANCELLED_REQUESTS_NEVER_RETRY
    //
    // AbortController cancellation is intentional lifecycle cleanup,
    // not a network/server failure. Axios cancellation commonly has
    // status=0, which the generic retry policy below otherwise treats
    // as retryable. Never resurrect a cancelled Live EPG/inventory
    // request after Live has lost focus.
    const isCancelledRequest =
      axios.isCancel(error) ||
      error?.code === 'ERR_CANCELED' ||
      error?.name === 'CanceledError' ||
      error?.config?.signal?.aborted === true;

    if (isCancelledRequest) {
      console.log(
        '[W121ZLIVE122R2 API CANCEL]',
        'no-retry',
        error?.config?.url || ''
      );

      return Promise.reject(error);
    }

    // Auto-retry on server errors (502, 503, 520, etc.)
    const config = error.config;
    if (!config || config.__retryCount >= 3) {
      return Promise.reject(error);
    }
    
    const status = error.response?.status || 0;
    const isServerError = status >= 500 || status === 0;

    /*
     * V666_STREAM_DISCOVERY_CALLER_OWNS_RETRY
     *
     * getAllStreams already runs Backend, Torrentio and TPB+ concurrently,
     * and contentStore owns the full-fetch retry path when every source is
     * empty. Do not let the generic Axios interceptor create another hidden
     * retry chain underneath stream discovery.
     */
    const _v351url = (config.url || '') + '';
    if (
      /\/api\/streams\//i.test(_v351url) ||
      /\/api\/addon-proxy\/(torrentio|tpb|thepiratebay)\//i.test(_v351url)
    ) {
      return Promise.reject(error);
    }

    if (isServerError && !config.__retryCount) {
      config.__retryCount = 0;
    }
    
    if (isServerError && config.__retryCount < 3) {
      config.__retryCount = (config.__retryCount || 0) + 1;
      const delay = config.__retryCount * 1500;
      console.log(`[API] Server error ${status}, retrying in ${delay}ms (attempt ${config.__retryCount}/3)`);
      await new Promise(resolve => setTimeout(resolve, delay));
      return apiClient(config);
    }
    
    return Promise.reject(error);
  }
);

export interface User {
  id: string;
  username: string;
  email: string | null;
  is_admin: boolean;
  created_at: string;
}

export interface AuthResponse {
  user: User;
  token: string;
}

export interface Episode {
  id: string;
  season: number;
  episode: number;
  name: string;
  title?: string;
  thumbnail?: string;
  overview?: string;
  released?: string;
}

export interface ContentItem {
  id: string;
  imdb_id?: string;
  name: string;
  type: 'movie' | 'series' | 'tv';
  poster: string;
  year?: string;
  imdbRating?: string | number;
  usCertification?: string | null;
  usCertifications?: string[];
  parentalBlocked?: boolean;
  description?: string;
  genre?: string[];
  cast?: string[];
  director?: string[];
  runtime?: string;
  background?: string;
  logo?: string;
  trailerStreams?: { title: string; ytId: string }[];
  videos?: Episode[];
}

export interface DiscoverResponse {
  continueWatching: ContentItem[];
  services: {
    [key: string]: {
      movies: ContentItem[];
      series: ContentItem[];
    };
  };
}

export interface Addon {
  id: string;
  userId: string;
  manifestUrl: string;
  manifest: {
    id: string;
    name: string;
    version: string;
    description: string;
    logo: string | null;
    types: string[];
    resources: string[];
  };
  installed: boolean;
  installedAt: string;
}

export interface Stream {
  name: string;
  title?: string;
  url?: string;
  directUrl?: string;
  proxyUrl?: string;
  provider?: string;
  infoHash?: string;
  sources?: string[];
  behaviorHints?: {
    bingeGroup?: string;
    notWebReady?: boolean;
    filename?: string;
  };
  filename?: string;
  fileIdx?: number;
  addon?: string;
  seeders?: number;
  quality?: string;
  externalUrl?: string;
  requiresWebView?: boolean;
  isLive?: boolean;
}

export interface LibraryResponse {
  movies: ContentItem[];
  series: ContentItem[];
  channels: ContentItem[];
}

export interface WatchProgress {
  content_id: string;
  content_type: string;
  title: string;
  poster?: string;
  backdrop?: string;
  logo?: string;
  progress: number;
  duration: number;
  percent_watched: number;
  season?: number;
  episode?: number;
  episode_title?: string;
  series_id?: string;
  stream_info_hash?: string;
  stream_url?: string;
  stream_file_idx?: number;
  stream_filename?: string;
  updated_at?: string;
}

export interface SearchResult {
  id: string;
  name: string;
  poster: string;
  type: 'movie' | 'series';
  year?: string;
  imdbRating?: number;
}

// ============================================================
// V706C2E_DISCOVER_PARENTAL_POLICY
// ============================================================

type V706C2ECertificationRecord = {
  id: string;
  type: 'movie' | 'series';
  tmdb_id?: number | null;
  certification?: string | null;
  certifications?: string[];
  status?: string;
  source?: string;
};

const _v706c2eCertificationCache =
  new Map<string, V706C2ECertificationRecord>();

function _v706c2eContentRef(
  item: ContentItem
): {
  key: string;
  id: string;
  type: 'movie' | 'series';
} | null {
  const type = item?.type;

  if (type !== 'movie' && type !== 'series') {
    return null;
  }

  const rawId = String(
    item?.imdb_id || item?.id || ''
  ).trim();

  // Episode IDs can arrive as tt1234567:season:episode.
  // Certification applies to the parent IMDb title.
  const baseId = rawId.includes(':')
    ? rawId.split(':')[0]
    : rawId;

  if (!/^tt\d+$/i.test(baseId)) {
    return null;
  }

  const id = baseId.toLowerCase();

  return {
    key: `${type}:${id}`,
    id,
    type,
  };
}

async function _v706c2eLoadCertifications(
  items: ContentItem[]
): Promise<void> {
  const missing = new Map<
    string,
    { id: string; type: 'movie' | 'series' }
  >();

  for (const item of items || []) {
    const ref = _v706c2eContentRef(item);

    if (!ref) continue;

    if (_v706c2eCertificationCache.has(ref.key)) {
      continue;
    }

    missing.set(ref.key, {
      id: ref.id,
      type: ref.type,
    });
  }

  const pending = [...missing.values()];

  // Backend hard-cap is 200. Stay safely below it.
  for (let offset = 0; offset < pending.length; offset += 120) {
    const chunk = pending.slice(offset, offset + 120);

    try {
      const response = await apiClient.post(
        '/api/content/certifications',
        { items: chunk },
        { timeout: 120000 }
      );

      const records =
        response?.data?.certifications &&
        typeof response.data.certifications === 'object'
          ? response.data.certifications
          : {};

      for (const request of chunk) {
        const key = `${request.type}:${request.id}`;
        const raw = records[key];

        if (!raw || typeof raw !== 'object') {
          continue;
        }

        _v706c2eCertificationCache.set(key, {
          id: request.id,
          type: request.type,
          tmdb_id: raw.tmdb_id ?? null,
          certification: raw.certification ?? null,
          certifications: Array.isArray(raw.certifications)
            ? raw.certifications
            : [],
          status: raw.status,
          source: raw.source,
        });
      }
    } catch (error) {
      // Locked policy is fail-closed while Parental Mode is ON.
      // Network failures are intentionally NOT cached so the next
      // refresh can recover immediately.
      console.warn(
        '[V706C2E] certification lookup unavailable; failing closed',
        error
      );
    }
  }
}

function _v706c2eIsAllowed(
  item: ContentItem
): boolean {
  const ref = _v706c2eContentRef(item);

  // Movie/series without a usable IMDb identity is UNKNOWN.
  if (!ref) {
    return false;
  }

  const record = _v706c2eCertificationCache.get(ref.key);

  // Missing certification response is UNKNOWN.
  if (!record) {
    return false;
  }

  // V706C2J_CANONICAL_CERT_POLICY
  // Policy uses the backend-selected official US certification.
  // Historical alternate release certifications do not make the
  // title stricter than its selected certification.
  return isCertificationAllowedForParentalMode(
    ref.type,
    record.certification
  );
}

function _v706c2eAttachCertification(
  item: ContentItem
): ContentItem {
  const ref = _v706c2eContentRef(item);

  if (!ref) {
    return {
      ...item,
      usCertification: null,
      usCertifications: [],
      parentalBlocked: true,
    };
  }

  const record = _v706c2eCertificationCache.get(ref.key);

  return {
    ...item,
    usCertification: record?.certification ?? null,
    usCertifications: record?.certifications || [],
    parentalBlocked: !_v706c2eIsAllowed(item),
  };
}

async function _v706c2eFilterDiscover(
  data: DiscoverResponse
): Promise<DiscoverResponse> {
  const allItems: ContentItem[] = [
    ...(data?.continueWatching || []),
  ];

  for (const service of Object.values(data?.services || {})) {
    allItems.push(...(service?.movies || []));
    allItems.push(...(service?.series || []));
  }

  await _v706c2eLoadCertifications(allItems);

  const services: DiscoverResponse['services'] = {};

  for (const [serviceName, service] of Object.entries(
    data?.services || {}
  )) {
    const movies = (service?.movies || [])
      .map(_v706c2eAttachCertification)
      .filter(_v706c2eIsAllowed);

    const series = (service?.series || [])
      .map(_v706c2eAttachCertification)
      .filter(_v706c2eIsAllowed);

    services[serviceName] = {
      ...service,
      movies,
      series,
    };
  }

  const continueWatching = (data?.continueWatching || [])
    .map(_v706c2eAttachCertification)
    .filter(_v706c2eIsAllowed);

  return {
    ...data,
    continueWatching,
    services,
  };
}

// ============================================================
// V706C2G_SEARCH_PARENTAL_POLICY
// ============================================================

type V706C2GSearchResponse = {
  movies: SearchResult[];
  series: SearchResult[];
  hasMore: boolean;
  total: number;
};

async function _v706c2gFilterSearch(
  data: V706C2GSearchResponse
): Promise<V706C2GSearchResponse> {
  const movies = Array.isArray(data?.movies)
    ? data.movies
    : [];

  const series = Array.isArray(data?.series)
    ? data.series
    : [];

  // SearchResult is structurally compatible with ContentItem
  // for the fields required by the certification resolver.
  await _v706c2eLoadCertifications([
    ...(movies as ContentItem[]),
    ...(series as ContentItem[]),
  ]);

  return {
    ...data,
    movies: movies.filter((item) =>
      _v706c2eIsAllowed(item as ContentItem)
    ),
    series: series.filter((item) =>
      _v706c2eIsAllowed(item as ContentItem)
    ),
  };
}

async function _v706c2gIsAllowedById(
  contentType: string,
  contentId: string
): Promise<boolean> {
  const parentalModeEnabled =
    await getParentalModeEnabled();

  // OFF means unrestricted.
  if (!parentalModeEnabled) {
    return true;
  }

  const rawType = String(contentType || '')
    .trim()
    .toLowerCase();

  const id = String(contentId || '').trim();

  // V706C2N2_LIVE_TV_ADULT_POLICY
  // Explicit adult-addon namespaces are blocked whenever Parental
  // Mode is ON, regardless of the route/content type supplied.
  const explicitAdultId =
    id.startsWith('pt:') ||
    id.startsWith('knaben:') ||
    id.startsWith('jt:') ||
    id.startsWith('porn') ||
    id.startsWith('xxx:');

  if (explicitAdultId) {
    return false;
  }

  // In this application `tv` is LIVE TV, not a TMDB television
  // series. Live channels have no movie/series certification and
  // are therefore outside the mainstream certification ceiling.
  if (rawType === 'tv') {
    return true;
  }

  const normalizedType = rawType;

  // Mainstream certification policy applies only to movie/series.
  // Unknown content types remain fail-closed.
  if (
    normalizedType !== 'movie' &&
    normalizedType !== 'series'
  ) {
    return false;
  }

  const probe: ContentItem = {
    id,
    imdb_id: id,
    name: '',
    poster: '',
    type: normalizedType,
  };

  await _v706c2eLoadCertifications([probe]);

  return _v706c2eIsAllowed(probe);
}

export const api = {
  auth: {
    login: async (username: string, password: string): Promise<AuthResponse> => {
      const response = await apiClient.post('/api/auth/login', { username, password });
      return response.data;
    },
    register: async (username: string, email: string, password: string): Promise<AuthResponse> => {
      const response = await apiClient.post('/api/auth/register', { username, email, password });
      return response.data;
    },
  },
  content: {
    getDiscover: async (): Promise<DiscoverResponse> => {
      // V706C2E:
      // Parental Mode ON  -> explicit adult addon catalogs hidden.
      // Parental Mode OFF -> installed adult addon catalogs allowed.
      const parentalModeEnabled = await getParentalModeEnabled();

      const response = await apiClient.get('/api/content/discover-organized', {
        params: {
          adult: parentalModeEnabled ? 0 : 1,
        },
        timeout: 120000,
      });

      const data = response.data as DiscoverResponse;

      if (!parentalModeEnabled) {
        return data;
      }

      return _v706c2eFilterDiscover(data);
    },
    // V784I_ADDON_EPG_CLIENT
    getLiveTvEpg: async (
      date: string,
      signal?: any
    ): Promise<any> => {
      const parentalModeEnabled = await getParentalModeEnabled();

      // V788T15V-R5: preserve the device-local EPG calendar day.
      let timeZone = '';

      try {
        timeZone =
          Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      } catch (_) {
        timeZone = '';
      }

      const response = await apiClient.get(
        `/api/content/live-tv/epg/${encodeURIComponent(date)}`,
        {
          params: {
            adult: parentalModeEnabled ? 0 : 1,
            tz: timeZone,
          },
          timeout: 240000,
          signal,
        }
      );

      return response.data;
    },

    // V788T11X2_UNIVERSAL_LIVE_TV_INVENTORY_CLIENT
    //
    // Provider-neutral cursor over every installed TV addon/catalog
    // exposed by the universal backend inventory layer.
    getLiveTvInventoryPage: async (
      sourceIndex: number = 0,
      skip: number = 0,
      limit: number = 100,
      signal?: any
    ): Promise<any> => {
      const parentalModeEnabled = await getParentalModeEnabled();

      const response = await apiClient.get(
        '/api/content/live-tv/inventory-page',
        {
          params: {
            source_index: sourceIndex,
            skip,
            limit,
            adult: parentalModeEnabled ? 0 : 1,
          },

          // Background only. It does not block the initial guide.
          timeout: 150000,
          signal,
        }
      );

      return response.data;
    },
    // BU23JL: opt-in Nexo-only catalog sample. Ordinary inventory unchanged.
    getBU23JLNexoInventoryPage: async (
      sourceIndex: number = 0,
      skip: number = 0,
      limit: number = 12,
      signal?: any
    ): Promise<any> => {
      const parentalModeEnabled = await getParentalModeEnabled();
      const response = await apiClient.get(
        '/api/content/live-tv/inventory-page',
        {
          params: {
            source_index: sourceIndex,
            skip,
            limit: Math.min(12, Math.max(1, limit)),
            adult: parentalModeEnabled ? 0 : 1,
            nexo_only: 1,
          },
          timeout: 60000,
          signal,
        }
      );
      return response.data;
    },
    isAllowedByParentalMode: async (
      type: string,
      id: string
    ): Promise<boolean> => {
      return _v706c2gIsAllowedById(type, id);
    },

    search: async (query: string, skip: number = 0, limit: number = 30, mode: string = 'auto'): Promise<{ movies: SearchResult[]; series: SearchResult[]; hasMore: boolean; total: number }> => { // V711F2_SEARCH_INTENT
      // V783Q_ASA_SEARCH_MERGE
      const mainSearchUrl =
        `/api/content/search?q=${encodeURIComponent(query)}&skip=${skip}&limit=${limit}&mode=${encodeURIComponent(mode)}`;

      const adultSearchUrl =
        `/api/content/search-adult?q=${encodeURIComponent(query)}&skip=${skip}&limit=${limit}`;

      const [response, adultResponse] =
        await Promise.all([
          apiClient.get(mainSearchUrl),

          apiClient
            .get(adultSearchUrl)
            .catch((error: any) => {
              console.log(
                '[V783Q ASA SEARCH] unavailable:',
                error?.message || error
              );

              return null;
            }),
        ]);

      const baseData =
        response.data as V706C2GSearchResponse;

      const adultData =
        (
          adultResponse?.data || {
            movies: [],
            series: [],
            hasMore: false,
            total: 0,
          }
        ) as V706C2GSearchResponse;

      const seenMovieIds =
        new Set<string>();

      const mergedMovies =
        [
          ...(
            Array.isArray(baseData?.movies)
              ? baseData.movies
              : []
          ),
          ...(
            Array.isArray(adultData?.movies)
              ? adultData.movies
              : []
          ),
        ].filter((item: any) => {
          const key =
            String(
              item?.id ||
              item?.imdb_id ||
              ''
            )
              .trim()
              .toLowerCase();

          if (!key) {
            return true;
          }

          if (seenMovieIds.has(key)) {
            return false;
          }

          seenMovieIds.add(key);
          return true;
        });

      const data: V706C2GSearchResponse = {
        ...baseData,
        movies: mergedMovies,

        series:
          Array.isArray(baseData?.series)
            ? baseData.series
            : [],

        hasMore:
          Boolean(
            baseData?.hasMore ||
            adultData?.hasMore
          ),

        total:
          (Number(baseData?.total) || 0) +
          (Number(adultData?.total) || 0),
      };

      console.log(
        '[V783Q ASA SEARCH]',
        `query=${query}`,
        `adult=${Array.isArray(adultData?.movies) ? adultData.movies.length : 0}`,
        `merged=${mergedMovies.length}`
      );

      // V714D_CANONICAL_SEARCH_POSTERS
      // Cinemeta/Discover use MetaHub artwork for canonical IMDb titles.
      // Normalize Search to that same deterministic poster before the row paints.
      const canonicalizePoster = (item: SearchResult): SearchResult => {
        const rawId = String(
          (item as any)?.imdb_id ||
          item?.id ||
          ''
        ).trim();

        const baseId = rawId.includes(':')
          ? rawId.split(':')[0]
          : rawId;

        if (!/^tt\d+$/.test(baseId)) {
          return item;
        }

        return {
          ...item,
          poster: /^https?:\/\//i.test(String(item.poster || "").trim()) ? item.poster : `https://images.metahub.space/poster/small/${baseId}/img`,
        };
      };

      const canonicalData: V706C2GSearchResponse = {
        ...data,
        movies: Array.isArray(data?.movies)
          ? data.movies.map(canonicalizePoster)
          : [],
        series: Array.isArray(data?.series)
          ? data.series.map(canonicalizePoster)
          : [],
      };

      const parentalModeEnabled =
        await getParentalModeEnabled();

      if (!parentalModeEnabled) {
        return canonicalData;
      }

      return _v706c2gFilterSearch(canonicalData);
    },
    getMeta: async (type: string, id: string): Promise<ContentItem> => {
      const cacheKey = `meta:${type}:${id}`;
      if (!((api as any)._metaCache)) (api as any)._metaCache = new Map();
      const cached = (api as any)._metaCache.get(cacheKey);
      if (cached && Date.now() - cached.time < 600000) {
        console.log(`[META] CACHE HIT for ${type}/${id}`);
        return cached.data;
      }
      
      const encodedId = encodeURIComponent(id);
      const response = await apiClient.get(`/api/content/meta/${type}/${encodedId}`);
      
      (api as any)._metaCache.set(cacheKey, { data: response.data, time: Date.now() });
      return response.data;
    },

    // V707_DETAILS_RATINGS_FRONTEND - independent Details enrichment.
    getRatings: async (type: string, id: string): Promise<{
      id: string;
      type: 'movie' | 'series';
      certification: string | null;
      certifications: string[];
      certification_status: string;
      certification_source: string;
      imdb_score: number | null;
      tomatoes_score: number | null;
      tomatoes_provider: 'mdblist' | 'omdb' | null;
      tomatoes_status: string;
      tomatoes_votes: number | null;
      tomatoes_url: string | null;
    }> => {
      const encodedType = encodeURIComponent(type);
      const encodedId = encodeURIComponent(id);

      // V708: tiny session-only Details ratings cache.
      // No Discover/Search prefetching and no extra provider request.
      const ratingsCacheKey = `${type}:${id}`;

      if (!(api as any)._ratingsCache) {
        (api as any)._ratingsCache = new Map();
      }

      const ratingsCache = (api as any)._ratingsCache as Map<
        string,
        { data: any; time: number }
      >;

      const cachedRatings = ratingsCache.get(ratingsCacheKey);

      if (
        cachedRatings &&
        Date.now() - cachedRatings.time < 10 * 60 * 1000
      ) {
        return cachedRatings.data;
      }

      const response = await apiClient.get(
        `/api/content/ratings/${encodedType}/${encodedId}`
      );

      // Cap the cache so long-running TV sessions cannot grow it forever.
      if (
        ratingsCache.size >= 100 &&
        !ratingsCache.has(ratingsCacheKey)
      ) {
        const firstKey = ratingsCache.keys().next().value as string | undefined;

        if (firstKey !== undefined) {
          ratingsCache.delete(firstKey);
        }
      }

      ratingsCache.set(ratingsCacheKey, {
        data: response.data,
        time: Date.now(),
      });

      return response.data;
    },
  },
  addons: {
    registerLiveSourceInventory: tr325Register,
    getAll: async (): Promise<Addon[]> => {
      const response = await apiClient.get('/api/addons');
      return response.data;
    },
    getStreams: async (addonId: string, type: string, id: string, failedLiveUrl?: string): Promise<{ streams: Stream[] }> => {
      const bu23tr322Choice = await bu23tr322Preferred(addonId, type, id, failedLiveUrl);
      if (bu23tr322Choice) return bu23tr322Choice;
      return tr325Select(addonId, type, id, failedLiveUrl, async () => {
      const response = await apiClient.get(`/api/addons/${addonId}/stream/${type}/${id}`);
      // BU23TR277: prefer only a relay already supplied by the authorized owner API.
      // Never construct tokens, alter provider URLs, or change other add-ons.
      const payload = response.data;
      if (addonId !== 'org.plutotv' || type !== 'tv' || !Array.isArray(payload?.streams)) {
        return payload;
      }
      const relay = (value: unknown): string => {
        if (typeof value !== 'string') return '';
        const v = value.trim();
        // Exact deployed origin and path; the opaque token must already exist.
        if (!/^(?:https:\/\/api\.privastreamsolutions\.com)?\/api\/live\/pluto\/master\.m3u8\?[^#]*$/i.test(v)) return '';
        if (!/[?&]token=[^&#\s]+/.test(v) || /\s/.test(v)) return '';
        return v.startsWith('/') ? 'https://api.privastreamsolutions.com' + v : v;
      };
      const preferred: Stream[] = [];
      const other: Stream[] = [];
      for (const stream of payload.streams) {
        const chosen = relay(stream?.url) || relay(stream?.directUrl) || relay(stream?.proxyUrl);
        if (chosen) {
          preferred.push({ ...stream, url: chosen });
        } else {
          other.push(stream);
        }
      }
      console.log('[BU23TR277 OWNER ROUTE]', 'relay=' + preferred.length, 'other=' + other.length);
      return preferred.length ? { ...payload, streams: tr525Order([...preferred, ...other], addonId, type, id) } : payload;
      });
    },
    getAllStreams: async (type: string, id: string, onProgress?: (streams: Stream[]) => void): Promise<{ streams: Stream[]; discoveryStatus?: { backend: 'success' | 'empty' | 'failed'; torrentio: 'success' | 'empty' | 'failed'; tpb: 'success' | 'empty' | 'failed'; hadFailure: boolean; authoritativeEmpty: boolean } }> => {
      console.log(`[STREAMS] ========== Fetching streams for ${type}/${id} ==========`);
      const startTime = Date.now();
      
      const cacheKey = `streams:${type}:${id}`;
      const cached = (api as any)._streamCache?.get(cacheKey);

      /*
       * V668_NO_ZERO_STREAM_CACHE
       *
       * A failed discovery pass must never poison retries. Only a
       * non-empty stream snapshot is a valid stream-cache hit.
       */
      if (
        cached &&
        Array.isArray(cached.streams) &&
        cached.streams.length > 0 &&
        Date.now() - cached.time < 120000
      ) {
        console.log(`[STREAMS] CACHE HIT: ${cached.streams.length} streams`);
        if (onProgress) onProgress(cached.streams);
        return { streams: cached.streams };
      }
      
      const encodedId = encodeURIComponent(id);
      
      /*
       * V773_ADULT_STREAM_BACKEND_ONLY
       *
       * Adult addon-native IDs use their dedicated backend resolver.
       * Do not race unrelated Torrentio/TPB discovery, and do not
       * apply V669's 3-second general backend timeout.
       */
      // V778C_TPBPORN_JSTRM_FRONTEND
      const isAdultAddonId =
        /^(?:pt:|porndb:|porn_id:|porn_|jstrm:|knaben:)/i.test(id) ||
        /^RedTube-movie-/i.test(id) ||
        /^https?:\/\//i.test(id);

      if (isAdultAddonId) {
        try {
          const result = await apiClient.get(
            `/api/streams/${type}/${encodedId}`,
            { timeout: 30000 }
          );

          const streams: Stream[] =
            Array.isArray(result.data?.streams)
              ? result.data.streams
              : [];

          console.log(
            `[V773 ADULT STREAMS] backend-only: ${streams.length} streams in ${Date.now() - startTime}ms`
          );

          if (!((api as any)._streamCache)) {
            (api as any)._streamCache = new Map();
          }

          if (streams.length > 0) {
            (api as any)._streamCache.set(
              cacheKey,
              { streams, time: Date.now() }
            );
          } else {
            (api as any)._streamCache.delete(cacheKey);
          }

          if (onProgress) onProgress(streams);
          return { streams };
        } catch (e) {
          console.log(
            `[V773 ADULT STREAMS] backend-only fetch failed:`,
            e
          );

          if ((api as any)._streamCache) {
            (api as any)._streamCache.delete(cacheKey);
          }

          return { streams: [] };
        }
      }
      if (type === 'tv') {
        try {
          const result = await apiClient.get(`/api/streams/${type}/${encodedId}`);
          const streams = result.data.streams || [];
          console.log(`[STREAMS] TV: ${streams.length} streams in ${Date.now() - startTime}ms`);
          if (onProgress) onProgress(streams);
          return { streams };
        } catch (e) {
          console.log(`[STREAMS] TV backend fetch failed:`, e);
          return { streams: [] };
        }
      }
      
      let allStreams: Stream[] = [];
      const existingHashes = new Set<string>();
      
      const mergeAndNotify = (newStreams: Stream[], sourceName: string) => {
        const deduplicated = newStreams.filter((s: Stream) => {
          if (s.infoHash) {
            const hash = s.infoHash.toLowerCase();
            if (existingHashes.has(hash)) return false;
            existingHashes.add(hash);
          }
          return true;
        });
        if (deduplicated.length > 0) {
          allStreams = [...allStreams, ...deduplicated];
          allStreams.sort((a: any, b: any) => (b.seeders || 0) - (a.seeders || 0));
          console.log(`[STREAMS] ${sourceName}: +${deduplicated.length} streams (total: ${allStreams.length}) in ${Date.now() - startTime}ms`);
          if (onProgress) onProgress([...allStreams]);
        } else {
          console.log(`[STREAMS] ${sourceName}: 0 new streams in ${Date.now() - startTime}ms`);
        }
      };
      
      const filterForEpisode = (streams: Stream[]): Stream[] => {
        if (type !== 'series' || !id.includes(':')) return streams;
        
        const parts = id.split(':');
        if (parts.length < 3) return streams;
        
        const sInt = parseInt(parts[1], 10);
        const eInt = parseInt(parts[2], 10);
        
        return streams.filter((s: Stream) => {
          const titleAndName = `${s.title || ''} ${s.name || ''} ${s.filename || ''}`.toUpperCase();
          
          if (/COMPLETE|ALL\s*SEASONS|FULL\s*SERIES/i.test(titleAndName)) return false;
          if (/S\d{1,2}\s*[-â€“]\s*S\d{1,2}/i.test(titleAndName)) return false;
          
          const seasonMatch = titleAndName.match(/\bS(\d{1,2})(?=E)/i);
          if (seasonMatch && parseInt(seasonMatch[1], 10) !== sInt) return false;
          
          const targetPattern = new RegExp(`S0?${sInt}E0?${eInt}\\b`, 'i');
          if (s.filename && targetPattern.test(s.filename)) return true;
          if (targetPattern.test(titleAndName)) return true;
          
          const rangePattern = /S(\d{1,2})E(\d{1,2})\s*[-â€“]\s*E?(\d{1,2})/gi;
          let rangeMatch;
          while ((rangeMatch = rangePattern.exec(titleAndName)) !== null) {
            const startE = parseInt(rangeMatch[2], 10);
            const endE = parseInt(rangeMatch[3], 10);
            if (parseInt(rangeMatch[1], 10) === sInt && startE <= eInt && endE >= eInt) {
              if (startE !== eInt || endE !== eInt) return false;
            }
          }
          
          // Check if there are ANY other episode refs that didn't match our target
          const anyEpPattern = /S\d{1,2}E\d{1,2}/i;
          if (anyEpPattern.test(titleAndName)) {
            // Has episode info but didn't match target - wrong episode
            return false;
          }
          
          // No explicit episode info - season/complete pack.
          // Only keep if source provided fileIdx (e.g. Torrentio resolves correct file)
          if (s.fileIdx !== undefined && s.fileIdx !== null) return true;
          
          // Season pack without fileIdx - will play wrong file
          return false;
        });
      };
      
      /*
       * V669_STREAM_BACKEND_FAST_FAIL
       *
       * Torrentio/TPB own fast stream discovery. Do not let a dead
       * /api/streams request hold the entire discovery attempt for the
       * global 15-second Axios timeout. V406 owns retries on an empty pass.
       */
      /*
       * W121ZOD108H4AQ5_STREAM_FAILURE_SEMANTICS
       *
       * Stream[] output and ranking stay unchanged.
       * Failure state is carried separately for contentStore.
       */
      let _h4aqBackendStatus: 'success' | 'empty' | 'failed' = 'failed';
      let _h4aqTorrentioStatus: 'success' | 'empty' | 'failed' = 'failed';
      let _h4aqTpbStatus: 'success' | 'empty' | 'failed' = 'failed';
      
      const backendPromise = apiClient.get(
        `/api/streams/${type}/${encodedId}`,
        { timeout: 3000 }
      )
        .then(r => {
          const streams = filterForEpisode(r.data.streams || []);

          _h4aqBackendStatus =
            streams.length > 0
              ? 'success'
              : 'empty';

          mergeAndNotify(streams, 'Backend');
        })
        .catch(e => {
          _h4aqBackendStatus = 'failed';
          console.log(`[STREAMS] Backend failed:`, e);
        });
      
      const torrentioPromise = api.addons.fetchTorrentioStreams(type, id)
        .then(streams => {
          const usable = filterForEpisode(streams);

          _h4aqTorrentioStatus =
            usable.length > 0
              ? 'success'
              : 'empty';

          mergeAndNotify(
            usable,
            'Torrentio'
          );
        })
        .catch(e => {
          _h4aqTorrentioStatus = 'failed';
          console.log(`[STREAMS] Torrentio failed:`, e);
        });
      
      const tpbPromise = api.addons.fetchTPBStreams(type, id)
        .then(streams => {
          const usable = filterForEpisode(streams);

          _h4aqTpbStatus =
            usable.length > 0
              ? 'success'
              : 'empty';

          mergeAndNotify(
            usable,
            'TPB+'
          );
        })
        .catch(e => {
          _h4aqTpbStatus = 'failed';
          console.log(`[STREAMS] TPB+ failed:`, e);
        });
      
      await Promise.allSettled([backendPromise, torrentioPromise, tpbPromise]);

      const _h4aqHadFailure =
        _h4aqBackendStatus === 'failed' ||
        _h4aqTorrentioStatus === 'failed' ||
        _h4aqTpbStatus === 'failed';

      const _h4aqAuthoritativeEmpty =
        !_h4aqHadFailure &&
        allStreams.length === 0;

      console.log(
        '[W121ZOD108H4AQ5 DISCOVERY STATUS]',
        'backend=' + _h4aqBackendStatus,
        'torrentio=' + _h4aqTorrentioStatus,
        'tpb=' + _h4aqTpbStatus,
        'hadFailure=' + String(_h4aqHadFailure),
        'authoritativeEmpty=' + String(_h4aqAuthoritativeEmpty),
        'streams=' + String(allStreams.length)
      );
      
      console.log(`[STREAMS] All sources done: ${allStreams.length} total streams in ${Date.now() - startTime}ms`);
      
      allStreams.forEach((s: any) => {
        if (!s.seeders && s.title) {
          const m = s.title.match(/ðŸ‘¤\s*(\d+)/);
          if (m) s.seeders = parseInt(m[1], 10);
        }
        if (!s.seeders && s.title) {
          const m = s.title.match(/ðŸŒ±\s*(\d+)/);
          if (m) s.seeders = parseInt(m[1], 10);
        }
      });
      allStreams.sort((a: any, b: any) => (b.seeders || 0) - (a.seeders || 0));
      
      if (!((api as any)._streamCache)) (api as any)._streamCache = new Map();
      /*
       * V668_NO_ZERO_STREAM_CACHE_WRITE
       *
       * A zero-stream discovery result is transient failure state, not
       * reusable data. Leave the cache empty so contentStore's retry can
       * perform a real discovery pass.
       */
      if (allStreams.length > 0) {
        (api as any)._streamCache.set(
          cacheKey,
          { streams: allStreams, time: Date.now() }
        );
      } else {
        (api as any)._streamCache.delete(cacheKey);
        console.log('[V668] refusing zero-stream cache for', cacheKey);
      }
      
      return {
        streams: allStreams,
        discoveryStatus: {
          backend: _h4aqBackendStatus,
          torrentio: _h4aqTorrentioStatus,
          tpb: _h4aqTpbStatus,
          hadFailure: _h4aqHadFailure,
          authoritativeEmpty: _h4aqAuthoritativeEmpty,
        },
      };
    },
    
    fetchTorrentioStreams: async (type: string, id: string): Promise<Stream[]> => {
      const TORRENTIO_BASE = 'https://torrentio.strem.fun';
      const CONFIG = 'sort=seeders|qualityfilter=480p,scr,cam';
      const torrentioUrl = `${TORRENTIO_BASE}/${CONFIG}/stream/${type}/${id}.json`;
      
      const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
        Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
      
      try {
        let data: any;
        
        const racePromises = [
          withTimeout(fetch(`https://api.allorigins.win/raw?url=${encodeURIComponent(torrentioUrl)}`, {
            method: 'GET', headers: { 'Accept': 'application/json' },
          }).then(async r => {
            if (!r.ok) throw new Error(`Status ${r.status}`);
            const result = await r.json();
            if (!result?.streams?.length) throw new Error('No streams');
            return result;
          }), 2500),
          /*
           * V670_DIRECT_TORRENTIO_GRACE
           *
           * Direct Torrentio is the preferred source. Give it enough time
           * to return a valid result instead of converting a slightly slow
           * response into a zero-stream retry cycle.
           */
          withTimeout(fetch(torrentioUrl, {
            method: 'GET', headers: { 'Accept': 'application/json' },
          }).then(async r => {
            if (!r.ok) throw new Error(`Status ${r.status}`);
            const result = await r.json();
            if (!result?.streams?.length) throw new Error('No streams');
            return result;
          }), 5000),
          withTimeout(apiClient.get(`/api/addon-proxy/torrentio/${type}/${id}`).then(r => {
            if (!r.data?.streams?.length) throw new Error('No streams');
            return r.data;
          }), 2500),
        ];
        
        try {
          data = await Promise.any(racePromises);
        } catch (e: any) {
          const errors =
            Array.isArray(e?.errors)
              ? e.errors
              : [];

          const explicitEmpty =
            errors.length === racePromises.length &&
            errors.every(
              (reason: any) =>
                String(
                  reason?.message ||
                  reason ||
                  ''
                ) === 'No streams'
            );

          if (explicitEmpty) {
            return [];
          }

          throw new Error(
            'STREAM_DISCOVERY_PROVIDER_FAILED:torrentio'
          );
        }
        
        const rawStreams = data?.streams || [];
        
        const parsedStreams = rawStreams.map((stream: any) => {
          const name = stream.name || '';
          const title = stream.title || '';
          
          let infoHash = stream.infoHash;
          if (!infoHash && stream.behaviorHints?.bingeGroup?.length === 40) {
            infoHash = stream.behaviorHints.bingeGroup;
          }
          if (!infoHash && stream.url?.includes('magnet:')) {
            const match = stream.url.match(/btih:([a-fA-F0-9]{40})/i);
            if (match) infoHash = match[1];
          }
          
          let seeders = 0;
          const seederMatch = title.match(/ðŸ‘¤\s*(\d+)/);
          if (seederMatch) seeders = parseInt(seederMatch[1], 10);
          
          const quality = name.toUpperCase().includes('4K') || name.includes('2160') ? '4K' :
                         name.includes('1080') ? '1080p' :
                         name.includes('720') ? '720p' : 'SD';
          
          const filename = stream.behaviorHints?.filename || '';
          const fileIdx = stream.fileIdx;
          
          return {
            name: `âš¡ ${name}`,
            title: title,
            infoHash: infoHash?.toLowerCase(),
            sources: stream.sources || ['tracker:http://tracker.opentrackr.org:1337/announce'],
            addon: 'Torrentio',
            seeders: seeders,
            quality: quality,
            filename: filename,
            fileIdx: fileIdx,
          };
        }).filter((s: any) => {
          if (!s.infoHash) return false;
          
          if (type === 'movie') {
            const combined = `${s.name || ''} ${s.title || ''}`.toLowerCase();
            const episodePattern = /S\d{1,2}E\d{1,2}/i;
            if (episodePattern.test(combined)) return false;
          }
          
          return true;
        });
        
        return parsedStreams;
      } catch (e: any) {
        console.log(
          `[TORRENTIO] Fetch error: ${e.message || e}`
        );

        throw new Error(
          'STREAM_DISCOVERY_PROVIDER_FAILED:torrentio'
        );
      }
    },
    
    fetchTPBStreams: async (type: string, id: string): Promise<Stream[]> => {
      const TPB_BASE = 'https://thepiratebay-plus.strem.fun';
      const tpbUrl = `${TPB_BASE}/stream/${type}/${id}.json`;
      
      const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
        Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
      
      try {
        let data: any;
        
        const racePromises = [
          withTimeout(fetch(`https://api.allorigins.win/raw?url=${encodeURIComponent(tpbUrl)}`, {
            method: 'GET', headers: { 'Accept': 'application/json' },
          }).then(async r => {
            if (!r.ok) throw new Error(`Status ${r.status}`);
            const result = await r.json();
            if (!result?.streams?.length) throw new Error('No streams');
            return result;
          }), 2500),
          withTimeout(fetch(tpbUrl, {
            method: 'GET', headers: { 'Accept': 'application/json' },
          }).then(async r => {
            if (!r.ok) throw new Error(`Status ${r.status}`);
            const result = await r.json();
            if (!result?.streams?.length) throw new Error('No streams');
            return result;
          }), 2500),
          withTimeout(apiClient.get(`/api/addon-proxy/tpb/${type}/${id}`).then(r => {
            if (!r.data?.streams?.length) throw new Error('No streams');
            return r.data;
          }), 2500),
        ];
        
        try {
          data = await Promise.any(racePromises);
        } catch (e: any) {
          const errors =
            Array.isArray(e?.errors)
              ? e.errors
              : [];

          const explicitEmpty =
            errors.length === racePromises.length &&
            errors.every(
              (reason: any) =>
                String(
                  reason?.message ||
                  reason ||
                  ''
                ) === 'No streams'
            );

          if (explicitEmpty) {
            return [];
          }

          throw new Error(
            'STREAM_DISCOVERY_PROVIDER_FAILED:tpb'
          );
        }
        
        const rawStreams = data?.streams || [];
        
        const parsedStreams = rawStreams.map((stream: any) => {
          const name = stream.name || '';
          const title = stream.title || '';
          
          let infoHash = stream.infoHash;
          if (!infoHash && stream.behaviorHints?.bingeGroup?.length === 40) {
            infoHash = stream.behaviorHints.bingeGroup;
          }
          if (!infoHash && stream.url?.includes('magnet:')) {
            const match = stream.url.match(/btih:([a-fA-F0-9]{40})/i);
            if (match) infoHash = match[1];
          }
          
          let seeders = 0;
          const seederMatch = title.match(/ðŸ‘¤\s*(\d+)/) || title.match(/Seeds?:\s*(\d+)/i) || title.match(/(\d+)\s*seeds?/i);
          if (seederMatch) seeders = parseInt(seederMatch[1], 10);
          
          const quality = name.toUpperCase().includes('4K') || name.includes('2160') ? '4K' :
                         name.includes('1080') ? '1080p' :
                         name.includes('720') ? '720p' : 'SD';
          
          const filename = stream.behaviorHints?.filename || '';
          const fileIdx = stream.fileIdx;
          
          return {
            name: `ðŸ´â€â˜ ï¸ ${name}`,
            title: title,
            infoHash: infoHash?.toLowerCase(),
            sources: stream.sources || ['tracker:http://tracker.opentrackr.org:1337/announce'],
            addon: 'ThePirateBay+',
            seeders: seeders,
            quality: quality,
            filename: filename,
            fileIdx: fileIdx,
          };
        }).filter((s: any) => {
          if (!s.infoHash) return false;
          
          const combined = `${s.name || ''} ${s.title || ''}`.toLowerCase();
          const adultKeywords = ['xxx', 'porn', 'adult', 'herlimit', 'blacked', 'vixen', 'tushy', 'brazzers', 'bangbros', 'naughty', 'milf', 'stepmom', 'stepsister', 'onlyfans', 'leaked', 'nude', 'naked', 'sex tape', 'hardcore'];
          
          for (const keyword of adultKeywords) {
            if (combined.includes(keyword)) return false;
          }
          
          if (type === 'movie') {
            const episodePattern = /S\d{1,2}E\d{1,2}/i;
            if (episodePattern.test(combined)) return false;
          }
          
          return true;
        });
        
        return parsedStreams;
      } catch (e: any) {
        console.log(
          `[TPB+] Fetch error: ${e.message || e}`
        );

        throw new Error(
          'STREAM_DISCOVERY_PROVIDER_FAILED:tpb'
        );
      }
    },
    
    // W121ZSPORTS133C_GENERIC_SPORT_API
    getCatalog: async (
      addonId: string,
      type: string,
      catalogId: string,
      skip: number = 0,
    ): Promise<{ metas: any[] }> => {
      // W121ZSPORTS140I_CATALOG_SKIP
      const safeSkip = Math.max(0, Math.floor(Number(skip) || 0));
      const query = safeSkip > 0 ? '?skip=' + String(safeSkip) : '';
      const response = await apiClient.get(
        `/api/addons/${encodeURIComponent(addonId)}/catalog/${encodeURIComponent(type)}/${encodeURIComponent(catalogId)}${query}`
      );

      return {
        metas: Array.isArray(response.data?.metas)
          ? response.data.metas
          : [],
      };
    },

    getMeta: async (
      addonId: string,
      type: string,
      id: string,
    ): Promise<{ meta: any | null }> => {
      const response = await apiClient.get(
        `/api/addons/${encodeURIComponent(addonId)}/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}`
      );

      return {
        meta:
          response.data?.meta &&
          typeof response.data.meta === 'object'
            ? response.data.meta
            : null,
      };
    },
    // /W121ZSPORTS133C_GENERIC_SPORT_API
    install: async (manifestUrl: string): Promise<Addon> => {
      const response = await apiClient.post('/api/addons/install', { manifestUrl });
      return response.data;
    },
    uninstall: async (addonId: string): Promise<void> => {
      await apiClient.delete(`/api/addons/${addonId}`);
    },
    resolveCode: async (code: string): Promise<{ url: string; code: string }> => {
      const response = await apiClient.get(`/api/addons/resolve-code/${code}`);
      return response.data;
    },
    createShareCode: async (manifestUrl: string): Promise<{ url: string; code: string }> => {
      const response = await apiClient.post('/api/addons/share-code', { url: manifestUrl });
      return response.data;
    },
  },
  library: {
    get: async (): Promise<LibraryResponse> => {
      const response = await apiClient.get('/api/library');
      return response.data;
    },
    add: async (item: ContentItem): Promise<void> => {
      await apiClient.post('/api/library', item);
    },
    remove: async (type: string, id: string): Promise<void> => {
      await apiClient.delete(`/api/library/${type}/${id}`);
    },
  },
  admin: {
    connectPremiumize: async (userId: string, apiKey: string): Promise<{connected: boolean; already_connected: boolean}> => {
      const response = await apiClient.post(`/api/admin/users/${encodeURIComponent(userId)}/services/premiumize`, { api_key: apiKey });
      return response.data;
    },
    getUserServices: async (userId: string): Promise<{premiumize_configured: boolean; sports_premium_installed: boolean}> => {
      const response = await apiClient.get(`/api/admin/users/${encodeURIComponent(userId)}/services`);
      return response.data;
    },
    connectPremiumSports: async (userId: string, manifestUrl: string): Promise<{connected: boolean; already_connected: boolean}> => {
      const response = await apiClient.post(`/api/admin/users/${encodeURIComponent(userId)}/services/sports-premium`, { manifest_url: manifestUrl });
      return response.data;
    },
    getUsers: async (): Promise<User[]> => {
      const response = await apiClient.get('/api/admin/users');
      return response.data;
    },
    createUser: async (userData: { username: string; password: string; email?: string; is_admin?: boolean }): Promise<User> => {
      const response = await apiClient.post('/api/admin/users', userData);
      return response.data;
    },
    updateUser: async (userId: string, userData: { username?: string; email?: string; password?: string; is_admin?: boolean; premiumize_api_key?: string }): Promise<User> => {
      const response = await apiClient.put(`/api/admin/users/${userId}`, userData);
      return response.data;
    },
    deleteUser: async (userId: string): Promise<void> => {
      await apiClient.delete(`/api/admin/users/${userId}`);
    },
  },
  subtitles: {
    get: async (contentType: string, contentId: string): Promise<{
      /* V407_SUB_META - backend now returns multiple subs per language plus
         OpenSubtitles metadata (filename / downloads / matchedBy / hash).
         All new fields are optional so older backends still work. */
      subtitles: Array<{
        id: string;
        url: string;
        lang: string;
        langName: string;
        filename?: string | null;
        downloads?: number | string | null;
        matchedBy?: string | null;
        hash?: string | null;
      }>;
    }> => {
      try {
        const response = await apiClient.get(`/api/subtitles/${contentType}/${contentId}`);
        return response.data;
      } catch (err) {
        return { subtitles: [] };
      }
    },
  },
  stream: {
    // V656_CLIENT_PM_ONLY_STREAMS
    // infoHash/magnet playback may resolve through Premiumize only.
    // Legacy Privastream /api/stream/* P2P endpoints are never called.
    start: async (infoHash: string, fileIdx?: number, filename?: string, sources?: string[], season?: number, episode?: number, title?: string, year?: string): Promise<{ status: string; info_hash: string }> => {
      const h = _normHash(infoHash);
      if (!h) {
        return { status: 'error', info_hash: h };
      }

      /*
       * W121ZOD104B_PM_RESOLVE_FIRST
       *
       * Do not synchronously gate stream start on /premiumize/status.
       * That status request can consume the prewarm window before
       * actual resolution begins. The authenticated Premiumize
       * resolver remains authoritative and fails closed itself.
       */
      const baseKey = _pmStateKey(h, season, episode);
      const activeKey = _pmStateKey(h, season, episode, title, year);

      _pmActiveKey.set(baseKey, activeKey);

      _kickPmResolve({
        infoHash: h,
        magnet: _findMagnet(sources),
        season,
        episode,
        title,
        year,
      });

      return { status: 'starting', info_hash: h };
    },

    status: async (infoHash: string, season?: number, episode?: number): Promise<{
      status: string;
      progress?: number;
      ready_progress?: number;
      peers?: number;
      download_rate?: number;
      upload_rate?: number;
      video_file?: string;
      video_size?: number;
      downloaded?: number;
    }> => {
      const h = _normHash(infoHash);
      const baseKey = _pmStateKey(h, season, episode);
      const k = _pmActiveKey.get(baseKey) || baseKey;

      if (_pmResolved.has(k)) {
        return {
          status: 'ready',
          progress: 100,
          ready_progress: 100,
          peers: 0,
          video_file: 'premiumize.mkv',
          video_size: 1,
        };
      }

      if (_pmInFlight.has(k)) {
        return {
          status: 'downloading',
          progress: 50,
          ready_progress: 0,
          peers: 0,
        };
      }

      if (_pmFailed.has(k)) {
        return { status: 'error', progress: 0, peers: 0 };
      }

      if (!(await _hasPMKey())) {
        return { status: 'error', progress: 0, peers: 0 };
      }

      // Premiumize exists but this candidate was never started.
      // The player may move to the next candidate; do not contact P2P backend.
      return { status: 'not_found', progress: 0, peers: 0 };
    },

    prewarm: async (_infoHash: string, _sources?: string[]): Promise<{ status: string }> => {
      // Legacy torrent prewarm is intentionally disabled.
      // Premiumize resolution begins when the stream candidate is started.
      return { status: 'disabled' };
    },

    getVideoUrl: (infoHash: string, _fileIdx?: number, _torrServerUrl?: string, season?: number, episode?: number): string => {
      const h = _normHash(infoHash);
      const baseKey = _pmStateKey(h, season, episode);
      const k = _pmActiveKey.get(baseKey) || baseKey;
      const pmUrl = _pmResolved.get(k);

      if (pmUrl) return pmUrl;

      // Fail closed until Premiumize supplies an absolute playback URL.
      // Never synthesize /api/stream/video or torrent-server URLs.
      return '';
    },

    seek: async (_infoHash: string, _positionBytes: number): Promise<{ status: string }> => {
      // Premiumize CDN playback seeks directly in the media URL.
      return { status: 'not_required' };
    },

    prefetch: async (_infoHash: string, _positionBytes: number): Promise<{ status: string; wait_ms?: number }> => {
      // No torrent piece-prefetch operation exists in PM-only mode.
      return { status: 'not_required' };
    },
  },
  debrid: {
    checkCache: async (hashes: string[]): Promise<{ cached: string[] }> => {
      try {
        const response = await apiClient.get(`/api/rd/check?hashes=${hashes.join(',')}`);
        return response.data;
      } catch (err) {
        return { cached: [] };
      }
    },
  },
  watchProgress: {
    getAll: async (): Promise<{ continueWatching: WatchProgress[] }> => {
      try {
        const response = await apiClient.get('/api/watch-progress');
        return response.data;
      } catch (err) {
        return { continueWatching: [] };
      }
    },
    get: async (contentId: string): Promise<{ progress: WatchProgress | null }> => {
      try {
        const response = await apiClient.get(`/api/watch-progress/${encodeURIComponent(contentId)}`);
        return response.data;
      } catch (err) {
        return { progress: null };
      }
    },
    save: async (progress: Omit<WatchProgress, 'percent_watched' | 'updated_at'>): Promise<{ message: string; percent_watched: number }> => {
      try {
        const response = await apiClient.post('/api/watch-progress', progress);
        return response.data;
      } catch (err) {
        return { message: 'Error', percent_watched: 0 };
      }
    },
    delete: async (contentId: string): Promise<{ message: string }> => {
      try {
        const response = await apiClient.delete(`/api/watch-progress/${encodeURIComponent(contentId)}`);
        return response.data;
      } catch (err) {
        return { message: 'Error' };
      }
    },
  },
};

export default apiClient;
// BU23TR322: one guide identity; only the previously verified equivalent source.
let bu23tr322LastAlternate = '';
let bu23tr322CooldownUntil = 0;
async function bu23tr322Preferred(addonId: string, type: string, id: string, failedLiveUrl?: string): Promise<{streams: Stream[]} | null> {
  if (addonId !== 'org.plutotv' || type !== 'tv' || !/^(?:00s-replay|62ba60f059624e000781c436)$/i.test(id)) return null;
  if (failedLiveUrl && bu23tr322LastAlternate && failedLiveUrl === bu23tr322LastAlternate) {
    bu23tr322CooldownUntil = Date.now() + 120000;
    console.log('[BU23TR322 SOURCE COOLDOWN]', 'source=stremtv', 'reason=active-source-failure');
  }
  if (Date.now() < bu23tr322CooldownUntil) return null;
  try {
    // The existing authenticated addon API verifies this addon is installed for the user.
    const result = await apiClient.get('/api/addons/com.stremtv.us/stream/tv/stremtv-us:00sReplay.us', { timeout: 3500 });
    const offers = Array.isArray(result.data?.streams) ? result.data.streams : [];
    for (const offer of offers) {
      const url = String(offer?.url || offer?.directUrl || offer?.proxyUrl || '').trim();
      // Preserve the provider-issued URL and every advertised rendition; no URL rewriting.
      if (!/^https:\/\/[^/?#@\s]+\/[^?#\s]*\.m3u8(?:\?[^#\s]*)?$/i.test(url)) continue;
      bu23tr322LastAlternate = url;
      console.log('[BU23TR322 BEST SOURCE]', 'source=stremtv', 'channel=00s-replay');
      // Return only the preferred offer, so legacy Pluto relay ordering cannot override it.
      return { ...result.data, streams: [{ ...offer, url }] };
    }
    console.log('[BU23TR322 OWNER FALLBACK]', 'reason=no-eligible-alternate');
  } catch (_) {
    console.log('[BU23TR322 OWNER FALLBACK]', 'reason=alternate-unavailable');
  }
  return null;
}
// BU23TR325: registry of explicitly matching station identities, not display rows.
type Tr325Source = {addonId: string; id: string};
type Tr325Payload = {streams: Stream[]};
let tr325Scope = '';
let tr325ReadScope: (() => string | null) | null = null;
let tr325Groups = new Map<string, Tr325Source[]>();
let tr565Preferred = new Map<string, string>();
let tr325Cooldown = new Map<string, number>();
let tr325Selected = new Map<string, {source: string; urls: string[]}>();
const tr325Key = (a: string, i: string) => JSON.stringify([a,i]);
const tr325SafeId = (s: string) => /^[A-Za-z0-9._:-]{1,256}$/.test(s);
const tr325Name = (s: unknown) => String(s || '').trim().toLowerCase().replace(/\s+/g,' ');
function tr325Clear() { tr325Scope=''; tr325ReadScope=null; tr325Groups.clear(); tr565Preferred.clear(); tr325Cooldown.clear(); tr325Selected.clear(); }
function tr325Register(rows: any[], readScope: () => string | null) {
  const scope = readScope();
  if (!scope || !Array.isArray(rows)) { tr325Clear(); return; }
  if (scope !== tr325Scope) { tr325Clear(); tr325Scope=scope; }
  tr325ReadScope=readScope;
  const buckets = new Map<string, Map<string,Tr325Source>>();
  const membership = new Map<string, Set<string>>();
  for (const row of rows) {
    const item = row?.item || {};
    const addonId = String(row?.addonId || '').trim();
    const id = String(item.imdb_id || item.id || '').trim();
    const name = tr325Name(row?.name);
    const tvg = String(item.tvgId || item.tvg_id || item.behaviorHints?.tvgId || '').trim().toLowerCase();
    if (!tr325SafeId(addonId) || !tr325SafeId(id) || !tr325SafeId(tvg) || name.length < 4) continue;
    const groupKey=JSON.stringify([name,tvg]); const key=tr325Key(addonId,id);
    const bucket=buckets.get(groupKey) || new Map<string,Tr325Source>();
    bucket.set(key,{addonId,id}); buckets.set(groupKey,bucket);
    const groups=membership.get(key) || new Set<string>(); groups.add(groupKey); membership.set(key,groups);
  }
  const next=new Map<string,Tr325Source[]>();
  for (const bucket of buckets.values()) {
    const members=Array.from(bucket.values());
    // Refuse ambiguity: one distinct feed per addon, and no conflicting station metadata.
    if (members.length<2 || new Set(members.map(m=>m.addonId)).size!==members.length ||
        Array.from(bucket.keys()).some(k=>membership.get(k)?.size!==1)) continue;
    for (const [key] of bucket) next.set(key,members);
  }
  // BU23TR565: a missing TVG ID is not a name-only match. Both independently
  // supplied addon identifiers must corroborate the complete displayed name.
  // Keep the scope and ambiguity checks, and do not infer other providers' IDs.
  const aliases = new Map<string, Map<string, {source:Tr325Source; tvg:string; valid:boolean}>>();
  const aliasNames = new Map<string, Set<string>>();
  const canonical = (v:string) => /^[a-z0-9 ._'’&()-]+$/i.test(v) ? v.toLowerCase().replace(/[^a-z0-9]/g,'') : '';
  for (const row of rows) {
    const item = row?.item || {};
    const addonId = String(row?.addonId || '').trim();
    if (addonId !== 'org.plutotv' && addonId !== 'com.stremtv.us') continue;
    const id = String(item.imdb_id || item.id || '').trim();
    const name = tr325Name(row?.name);
    const station = canonical(name);
    if (station.length < 4 || !tr325SafeId(id)) continue;
    const alias = addonId === 'org.plutotv'
      ? (/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(id) ? id : '')
      : (/^stremtv-us:([a-z0-9]+)\.us$/i.exec(id)?.[1] || '');
    const key = tr325Key(addonId,id);
    const tvg = String(item.tvgId || item.tvg_id || item.behaviorHints?.tvgId || item.epgId || '').trim();
    const b = aliases.get(station) || new Map<string,{source:Tr325Source; tvg:string; valid:boolean}>();
    const previous = b.get(key);
    b.set(key,{source:{addonId,id},tvg:previous?.tvg || tvg,valid:(!previous || previous.valid) && canonical(alias)===station});
    aliases.set(station,b);
    const names = aliasNames.get(key) || new Set<string>(); names.add(station); aliasNames.set(key,names);
  }
  const preferred = new Map<string,string>();
  let aliasPairs = 0;
  for (const b of aliases.values()) {
    const members = Array.from(b.values());
    if (members.length !== 2 || members.some(m=>!m.valid || !!m.tvg) ||
        Array.from(b.keys()).some(k=>next.has(k) || membership.has(k) || aliasNames.get(k)?.size!==1)) continue;
    const pluto = members.find(m=>m.source.addonId==='org.plutotv')?.source;
    const strem = members.find(m=>m.source.addonId==='com.stremtv.us')?.source;
    if (!pluto || !strem) continue;
    const pk=tr325Key(pluto.addonId,pluto.id), sk=tr325Key(strem.addonId,strem.id);
    if (/^(?:00s-replay|62ba60f059624e000781c436)$/i.test(pluto.id)) continue;
    next.set(pk,[pluto,strem]); next.set(sk,[pluto,strem]);
    preferred.set(pk,sk); aliasPairs++;
  }
  tr565Preferred=preferred;
  console.log('[BU23TR565 ALIAS INVENTORY]', 'pairs='+aliasPairs);
  tr325Groups=next;
  for (const key of tr325Selected.keys()) {
    const selected=tr325Selected.get(key);
    if (!next.get(key)?.some(m=>tr325Key(m.addonId,m.id)===selected?.source)) tr325Selected.delete(key);
  }
  for (const key of tr325Cooldown.keys()) if (!next.has(key) || (tr325Cooldown.get(key)||0)<=Date.now()) tr325Cooldown.delete(key);
  console.log('[BU23TR325 ROUTE INVENTORY]', 'eligibleIdentities='+next.size);
}
function tr325Url(s: any): string { return String(s?.url || s?.directUrl || s?.proxyUrl || '').trim(); }
function tr325Playable(u: string): boolean { return /^https?:\/\//i.test(u) || u.startsWith('/api/'); }
function tr325Hls(u: string): boolean { return /^https:\/\/[^/?#@\s]+\/[^?#\s]*\.m3u8(?:\?[^#\s]*)?$/i.test(u); }
async function tr325Select(addonId: string,type: string,id: string,failedUrl: string|undefined,owner:()=>Promise<Tr325Payload>): Promise<Tr325Payload> {
  if (type!=='tv' || (addonId==='org.plutotv' && /^(?:00s-replay|62ba60f059624e000781c436)$/i.test(id))) return owner();
  if (!tr325ReadScope || tr325ReadScope()!==tr325Scope) { tr325Clear(); return owner(); }
  const key=tr325Key(addonId,id); const group=tr325Groups.get(key);
  if (!group) return owner();
  const scope=tr325Scope;
  const validScope=()=>tr325Scope===scope && tr325ReadScope?.()===scope;
  const last=tr325Selected.get(key);
  if (failedUrl && last?.urls.includes(failedUrl)) {
    tr325Cooldown.set(last.source,Date.now()+120000);
    tr325Selected.delete(key);
    console.log('[BU23TR325 SOURCE COOLDOWN]', 'reason=active-source-failure');
  }
  const preferred=tr325Selected.get(key)?.source || tr565Preferred.get(key) || key;
  const sorted=group.slice().sort((a,b)=>Number(tr325Key(b.addonId,b.id)===preferred)-Number(tr325Key(a.addonId,a.id)===preferred) || Number(tr325Key(b.addonId,b.id)===key)-Number(tr325Key(a.addonId,a.id)===key));
  // A cooled owner remains a last resort; no more than two alternate requests.
  const eligible=sorted.filter(s=>(tr325Cooldown.get(tr325Key(s.addonId,s.id))||0)<=Date.now());
  const ordered=eligible.filter(s=>tr325Key(s.addonId,s.id)!==key).slice(0,2);
  const ownerSource={addonId,id};
  if (eligible.some(s=>tr325Key(s.addonId,s.id)===key)) {
    if (preferred===key || !ordered.some(s=>tr325Key(s.addonId,s.id)===preferred)) ordered.unshift(ownerSource);
    else ordered.splice(1,0,ownerSource);
  } else ordered.push(ownerSource);
  let original:Tr325Payload|undefined; let ownerError:unknown; let ownerTried=false;
  for (const source of ordered) {
    if (!validScope()) return {streams:[]};
    const sourceKey=tr325Key(source.addonId,source.id);
    try {
      let result:Tr325Payload;
      if (sourceKey===key) { ownerTried=true; original=await owner(); result=original; }
      else {
        const response=await apiClient.get(`/api/addons/${source.addonId}/stream/tv/${source.id}`,{timeout:3500});
        result=response.data;
      }
      if (!validScope()) return {streams:[]};
      const streams=Array.isArray(result?.streams)?result.streams:[];
      const valid=streams.filter(s=>sourceKey===key?tr325Playable(tr325Url(s)):tr325Hls(tr325Url(s)));
      // An owner-only payload retains existing ordering and all other metadata.
      if (valid.length) {
        const selected=valid.find(s=>/\.m3u8(?:[?#]|$)/i.test(tr325Url(s))) || valid[0];
        tr325Selected.set(key,{source:sourceKey,urls:sourceKey===key?valid.map(tr325Url):[tr325Url(selected)]});
        console.log('[BU23TR325 SOURCE SELECTED]', 'addon='+source.addonId, 'role='+(sourceKey===key?'owner':'alternate'));
        return sourceKey===key?result:{...result,streams:[{...selected,url:tr325Url(selected)}]};
      }
    } catch(e) { if (sourceKey===key) ownerError=e; }
    if (validScope()) tr325Cooldown.set(sourceKey,Date.now()+120000);
  }
  if (!validScope()) return {streams:[]};
  if (!ownerTried) return owner();
  if (ownerError) throw ownerError;
  return original || {streams:[]};
}

function tr525Order(streams: any[], addon: string, type: string, id: string): any[] {
  if (addon !== 'org.plutotv' || type !== 'tv' || !id || /00s-replay|62ba60f059624e000781c436/i.test(id)) return streams;
  const direct = (v: unknown) => typeof v === 'string' && /^https:\/\/(?:[a-z0-9-]+\.)+pluto\.tv(?::443)?\/[^?#\s\\]*stitch\/hls\/[^?#\s\\]*\.m3u8(?:\?[^#\s\\]*)?$/i.test(v);
  const relay = (v: unknown) => typeof v === 'string' && /^https:\/\/api\.privastreamsolutions\.com\/api\/live\/pluto\/master\.m3u8\?token=[^&#\s]+$/i.test(v);
  const marked = streams.filter(s => s?.bu23tr522PairedRelay === true);
  if (!marked.length) return streams;
  const pairs = marked.map(r => ({r, ds: streams.filter(d => d !== r && d?.bu23tr522PairedRelay !== true && d?.url === r.directUrl && direct(d.url))}));
  if (pairs.some(p => !relay(p.r.url) || p.ds.length !== 1) || new Set(pairs.map(p=>p.ds[0])).size !== pairs.length) return streams;
  const out = streams.slice();
  for (const p of pairs) {
    const d = p.ds[0];
    if (out.indexOf(d) > out.indexOf(p.r)) { out.splice(out.indexOf(d),1); out.splice(out.indexOf(p.r),0,d); }
  }
  return out;
}
