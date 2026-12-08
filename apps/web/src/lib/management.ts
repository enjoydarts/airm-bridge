import { goto } from '$app/navigation';
import type { Language, Localized } from './i18n';
import { managementRequestTarget } from './management-origin';

export type Device = {
  id: string;
  label: string;
  tokenVersion: number;
  syncTokenVersion: number;
  syncTokenEnabled: boolean;
  lastSeenAt: string | null;
  revokedAt: string | null;
};

export type LocationInput = {
  label: string;
  latitude: number;
  longitude: number;
  timezone: string;
  country?: string | null;
  nameEn?: string | null;
  nameJa?: string | null;
};

export type SavedLocation = LocationInput & { id: string; updatedAt: string };
export type Place = {
  id: number;
  name: string;
  latitude: number;
  longitude: number;
  timezone: string;
  country: string | null;
  region: string | null;
};

export type Assignment = {
  locationId: string | null;
  location: LocationInput;
  source: 'manual' | 'sync';
  observedAt: string | null;
  revision: number;
  lastServedRevision: number | null;
  updatedAt: string;
};

type Forecast<T> = {
  data?: { current?: T | null } | null;
  freshness?: 'fresh' | 'stale';
  fetchedAt?: number | null;
};
type Reading = { timestamp?: number | null };
type ChinaAqiObservation = {
  station: string;
  observedAt: number;
  aqi: number | null;
  validPollutants: number;
  freshness: 'fresh' | 'stale';
  quality: 'provisional';
  attribution: string;
  sourceUrl: string;
};

export type DevicePreview = {
  device: Device;
  assignment: Assignment | null;
  locationRevision?: number;
  preview: {
    weather?: Forecast<Reading & { temperature?: number | null; skycon?: string | null }> | null;
    airQuality?: Forecast<Reading & { value?: number | null }> | null;
    chinaAqi?: ChinaAqiObservation;
  } | null;
  previewError?: 'provider_unavailable';
};

type IssuedToken = { device: Device; token: string };

export class ManagementError extends Error {
  constructor(readonly status: number) {
    super('Management request failed');
  }
}

async function request<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const { url, credentials } = managementRequestTarget(
    window.location.origin,
    import.meta.env.VITE_MANAGEMENT_PRODUCTION_BUILD,
    import.meta.env.VITE_MANAGEMENT_CONFIGURED_ORIGIN,
    path,
  );
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    credentials,
    cache: 'no-store',
    redirect: 'error',
  });
  if (!res.ok) throw new ManagementError(res.status);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

const devicePath = (id: string) => `/devices/${encodeURIComponent(id)}`;
const locationPath = (id: string) => `/locations/${encodeURIComponent(id)}`;

export const management = {
  signIn: (token: string) => request<void>('/session', 'POST', { token }),
  signOut: () => request<void>('/session', 'DELETE'),
  health: () => request<{ status: string }>('/health'),
  listDevices: () => request<{ devices: Device[] }>('/devices'),
  createDevice: (label: string) => request<IssuedToken>('/devices', 'POST', { label }),
  renameDevice: (id: string, label: string) => request<{ device: Device }>(devicePath(id), 'PATCH', { label }),
  revokeDevice: (id: string) => request<void>(devicePath(id), 'DELETE'),
  rotateToken: (id: string) => request<IssuedToken>(`${devicePath(id)}/rotate-token`, 'POST'),
  issueSyncToken: (id: string) => request<IssuedToken>(`${devicePath(id)}/sync-token`, 'POST'),
  revokeSyncToken: (id: string) => request<void>(`${devicePath(id)}/sync-token`, 'DELETE'),
  preview: (id: string) => request<DevicePreview>(`${devicePath(id)}/preview`),
  assignLocation: (id: string, locationId: string, expectedRevision: number) =>
    request<{ assignment: Assignment }>(`${devicePath(id)}/location`, 'PUT', { locationId, expectedRevision }),
  exportLocation: (id: string) =>
    request<LocationInput & Pick<Assignment, 'source' | 'observedAt'>>(`${devicePath(id)}/location`),
  clearLocation: (id: string, expectedRevision: number) =>
    request<{ revision: number }>(`${devicePath(id)}/location`, 'PUT', { locationId: null, expectedRevision }),
  listLocations: () => request<{ locations: SavedLocation[] }>('/locations'),
  saveLocation: (location: LocationInput, id?: string) =>
    request<{ location: SavedLocation }>(id ? locationPath(id) : '/locations', id ? 'PATCH' : 'POST', location),
  deleteLocation: (id: string) => request<void>(locationPath(id), 'DELETE'),
  searchLocations: (name: string) => request<{ places: Place[] }>(`/locations/search?${new URLSearchParams({ name })}`),
};

export function downloadJson(value: unknown, filename: string): void {
  const file = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const messages: Readonly<Partial<Record<number, Localized>>> = {
  400: ['Check the values and try again.', '入力内容を確認して、もう一度お試しください。'],
  401: ['Your session expired. Sign in again.', 'セッションの有効期限が切れました。再ログインしてください。'],
  403: ['The server refused this request. Open the console from its official address.', 'リクエストが拒否されました。コンソールの正規アドレスから開いてください。'],
  404: ['This item is unavailable or has been removed.', 'この項目は利用できないか、すでに削除されています。'],
  429: ['Too many requests. Wait a moment and try again.', 'リクエストが多すぎます。しばらく待ってからお試しください。'],
  502: ['The data provider is temporarily unavailable.', 'データ提供元に一時的に接続できません。'],
  503: ['The management service is unavailable. Try again shortly.', '管理サービスを利用できません。しばらく待ってからお試しください。'],
};

export function isStatus(error: unknown, status: number): boolean {
  return error instanceof ManagementError && error.status === status;
}

export function requestMessage(error: unknown): Localized {
  return (error instanceof ManagementError ? messages[error.status] : undefined)
    ?? ['The request could not be completed. Try again.', 'リクエストを完了できませんでした。もう一度お試しください。'];
}

export function consoleError(error: unknown): Localized {
  if (isStatus(error, 401)) void goto('/login', { replace: true });
  return requestMessage(error);
}

export function formatTime(value: string | number | null | undefined, language: Language, timeZone = 'UTC'): string | null {
  if (value == null) return null;
  const date = new Date(typeof value === 'number' ? value * 1000 : value);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(language, {
      timeZone, year: 'numeric', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    }).format(date);
  } catch {
    return null;
  }
}

export function formatNumber(value: unknown, language: Language): string | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(value) : null;
}
