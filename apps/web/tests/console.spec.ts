import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

const device = {
  id: 'test-device', label: 'Synthetic device', lastSeenAt: null, revokedAt: null,
  tokenVersion: 1, syncTokenVersion: 0, syncTokenEnabled: false,
};
const home = { id: 'place-a', label: 'Synthetic home', latitude: 1, longitude: 2, timezone: 'UTC' };
const office = { id: 'place-b', label: 'Synthetic office', latitude: 3, longitude: 4, timezone: 'UTC' };

test('shows each saved location update in its own configured time zone', async ({ page }) => {
  const updatedAt = '2026-12-07T16:05:00Z';
  await page.route('**/api/v1/locations', (route) => route.fulfill({
    json: { locations: [{ ...home, updatedAt, timezone: 'Asia/Tokyo' }, { ...office, updatedAt }] },
  }));
  await page.goto('/locations');
  const saved = page.getByRole('region', { name: 'Saved locations' });
  const card = (label: string) => saved.locator('article').filter({ has: page.getByRole('heading', { name: label }) });
  await expect(card(home.label)).toContainText(/Dec 8, 2026.*1:05\s+AM.*GMT\+9/u);
  await expect(card(office.label)).toContainText(/Dec 7, 2026.*4:05\s+PM.*UTC/u);
});

test('finds a synced device location from the empty saved places list', async ({ page }) => {
  const observedAt = '2026-12-06T00:00:00.000Z';
  const activeDevice = { ...device, lastSeenAt: observedAt };
  const forecast = { data: { current: { timestamp: Date.parse(observedAt) / 1000 } },
    fetchedAt: Date.parse(observedAt) / 1000 };
  const location = { label: 'Synthetic sync', latitude: 5.125, longitude: -6.25, timezone: 'Asia/Tokyo' };
  await page.route('**/api/v1/locations', (route) => route.fulfill({ json: { locations: [] } }));
  await page.route('**/api/v1/devices', (route) => route.fulfill({ json: { devices: [activeDevice] } }));
  await page.route('**/api/v1/devices/test-device/preview', (route) => route.fulfill({
    json: {
      device: activeDevice, preview: { weather: forecast }, locationRevision: 1,
      assignment: {
        source: 'sync', locationId: null, location, revision: 1,
        lastServedRevision: null, updatedAt: observedAt, observedAt,
      },
    },
  }));

  await page.goto('/locations');
  const saved = page.getByRole('region', { name: 'Saved locations' });
  await expect(saved).toContainText('You have no manually saved locations yet.');
  await saved.getByRole('link', { name: 'View device assignments' }).click();
  await expect(page).toHaveURL(/\/devices$/u);
  const shifted = /9:00\s+AM.*GMT\+9/u;
  const card = page.locator('article').filter({ hasText: device.label });
  await expect(card.locator('dd', { hasText: shifted })).toHaveCount(2);
  await page.getByRole('link', { name: device.label, exact: true }).click();

  const status = page.getByRole('region', { name: 'Device status' });
  await expect(status.getByText(location.label, { exact: true })).toBeVisible();
  await expect(status.getByText(String(location.latitude), { exact: true })).toBeVisible();
  await expect(status.getByText(String(location.longitude), { exact: true })).toBeVisible();
  await expect(status.getByText(location.timezone, { exact: true })).toBeVisible();
  await expect(status.getByText('Location sync', { exact: true })).toBeVisible();
  await expect(status.locator('dd', { hasText: shifted })).toHaveCount(3);
  const weather = page.getByRole('region', { name: 'Weather preview' });
  await expect(weather.getByText(shifted)).toHaveCount(2);
});

test('an expired session redirects to login without placing credentials in the URL', async ({ page }) => {
  await page.route('**/api/v1/devices', (route) => route.fulfill({ status: 401, json: { error: 'unauthorized' } }));
  await page.goto('/devices');
  await expect(page).toHaveURL(/\/login$/u);
  await expect(page.getByLabel('Administrator token')).toBeVisible();
});

test('login posts the administrator token as JSON and opens the console', async ({ page }) => {
  const token = 'b'.repeat(64);
  await page.route('**/api/v1/session', (route) => {
    const request = route.request();
    expect(request.method()).toBe('POST');
    expect(request.postDataJSON()).toEqual({ token });
    return route.fulfill({ status: 204 });
  });
  await page.route('**/api/v1/devices', (route) => route.fulfill({ json: { devices: [] } }));
  await page.goto('/login');
  await page.getByLabel('Administrator token').fill(token);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/devices$/u);
  await expect(page.getByText('You have no registered devices yet.')).toBeVisible();
});

test('a device token is visible once and stays out of browser storage', async ({ page }) => {
  let created = false;
  const token = 'a'.repeat(64);
  await page.route('**/api/v1/devices', (route) => {
    if (route.request().method() === 'POST') {
      created = true;
      return route.fulfill({ status: 201, json: { device, token } });
    }
    return route.fulfill({ json: { devices: created ? [device] : [] } });
  });
  await page.route('**/api/v1/devices/test-device/preview', (route) => route.fulfill({
    json: { device, assignment: null, preview: null },
  }));
  await page.goto('/devices');
  await page.getByLabel('Device name').fill(device.label);
  await page.getByRole('button', { name: 'Register device' }).click();
  await expect(page.getByText(token, { exact: true })).toBeVisible();
  await expect(page).not.toHaveURL(new RegExp(token));
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(token);
  await page.reload();
  await expect(page.getByRole('link', { name: device.label })).toBeVisible();
  await expect(page.getByText(token, { exact: true })).toHaveCount(0);
});

test('shows the location response revision alongside the stock display check', async ({ page }) => {
  let lastServedRevision: number | null = null;
  await page.route('**/api/v1/locations', (route) => route.fulfill({ json: { locations: [home] } }));
  await page.route('**/api/v1/devices/test-device/preview', (route) => route.fulfill({
    json: { device, assignment: {
      source: 'manual', locationId: home.id, location: home, revision: 3, lastServedRevision,
      updatedAt: '2026-01-01T00:00:00Z', observedAt: null,
    }, preview: null },
  }));

  await page.goto('/devices/test-device');
  await expect(page.getByText('No location response recorded')).toBeVisible();
  lastServedRevision = 2;
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByText('Revision 2 served')).toBeVisible();
  lastServedRevision = 3;
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByText('Current revision served')).toBeVisible();
  await expect(page.getByText('Check on the CGS2 directly')).toBeVisible();
});

test('assignment conflicts refresh the revision and wait for a second confirmation', async ({ page }) => {
  let revision = 3;
  let assigned = home;
  const writes: unknown[] = [];
  const assignment = () => ({
    source: 'manual', locationId: assigned.id, location: assigned, revision,
    updatedAt: '2026-01-01T00:00:00Z', observedAt: null,
  });

  await page.route('**/api/v1/locations', (route) => route.fulfill({ json: { locations: [home, office] } }));
  await page.route('**/api/v1/devices/test-device/preview', (route) => route.fulfill({
    json: { device, assignment: assignment(), preview: null },
  }));
  await page.route('**/api/v1/devices/test-device/location', (route) => {
    writes.push(route.request().postDataJSON());
    revision += 1;
    if (writes.length === 1) return route.fulfill({ status: 409, json: { error: 'conflict', revision } });
    assigned = office;
    return route.fulfill({ json: { status: 'applied', assignment: assignment() } });
  });

  await page.goto('/devices/test-device');
  await page.getByLabel('Saved location').selectOption(office.id);
  await page.getByRole('button', { name: 'Assign location' }).click();
  await expect(page.getByRole('alert')).toContainText('changed while you were editing');
  expect(writes).toEqual([{ locationId: office.id, expectedRevision: 3 }]);
  await expect(page.getByRole('button', { name: 'Assign location' })).toBeEnabled();
  await page.getByRole('button', { name: 'Assign location' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Location assigned' })).toBeVisible();
  expect(writes).toEqual([
    { locationId: office.id, expectedRevision: 3 }, { locationId: office.id, expectedRevision: 4 },
  ]);
});

test('exports a synced location and requires a fresh confirmation after a clear conflict', async ({ page }) => {
  const observedAt = '2026-12-06T00:00:00.000Z';
  const synced = { label: 'Synthetic GPS fix', latitude: 5, longitude: 6, timezone: 'UTC' };
  let locationRevision = 3;
  let current = synced;
  const writes: unknown[] = [];
  await page.route('**/api/v1/locations', (route) => route.fulfill({ json: { locations: [home] } }));
  await page.route('**/api/v1/devices/test-device/preview', (route) => route.fulfill({
    json: {
      device: { ...device, syncTokenEnabled: true }, locationRevision, preview: null,
      assignment: locationRevision < 5 ? {
        source: 'sync', locationId: null, location: current, revision: locationRevision,
        lastServedRevision: null, updatedAt: observedAt, observedAt,
      } : null,
    },
  }));
  await page.route('**/api/v1/devices/test-device/location', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { ...current, source: 'sync', observedAt } });
    }
    expect(route.request().method()).toBe('PUT');
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) {
      locationRevision = 4;
      current = { ...synced, label: 'New synthetic GPS fix' };
      return route.fulfill({ status: 409, json: { error: 'conflict', revision: locationRevision } });
    }
    locationRevision = 5;
    return route.fulfill({ json: { status: 'applied', assignment: null, revision: locationRevision } });
  });

  await page.goto('/devices/test-device');
  const exportLocation = page.getByRole('button', { name: 'Export current location JSON' });
  await expect(exportLocation).toBeEnabled();
  await expect(page.getByText(synced.label, { exact: true })).toBeVisible();
  current = { ...synced, label: 'New synthetic GPS fix' };
  locationRevision = 4;
  const [download] = await Promise.all([page.waitForEvent('download'), exportLocation.click()]);
  expect(download.suggestedFilename()).toBe('airm-bridge-current-location.json');
  expect(JSON.parse(await readFile(await download.path(), 'utf8'))).toEqual({
    ...current, source: 'sync', observedAt,
  });
  await page.getByRole('button', { name: 'Clear assigned location' }).click();
  expect(writes).toEqual([]);
  const confirmation = page.getByRole('region', { name: 'Clear assigned location?' });
  await expect(confirmation).toContainText(synced.label);
  await confirmation.getByRole('button', { name: 'Confirm removal' }).click();
  await expect(page.getByRole('alert')).toContainText('changed while you were editing');
  await expect(page.getByText('New synthetic GPS fix')).toBeVisible();
  await expect(confirmation).toHaveCount(0);
  expect(writes).toEqual([{ locationId: null, expectedRevision: 3 }]);

  await page.getByRole('button', { name: 'Clear assigned location' }).click();
  await expect(confirmation).toContainText('New synthetic GPS fix');
  await confirmation.getByRole('button', { name: 'Confirm removal' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Assigned location cleared' })).toBeVisible();
  await expect(page.getByText('Unassigned', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export current location JSON' })).toHaveCount(0);
  expect(writes).toEqual([{ locationId: null, expectedRevision: 3 }, { locationId: null, expectedRevision: 4 }]);
});

test('GPS denial still allows manual coordinates to be reviewed and saved on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'geolocation', {
      value: { getCurrentPosition: (_success: unknown, fail: PositionErrorCallback) => fail({
        code: 1, message: 'Denied', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3,
      }) },
    });
  });
  let saved = false;
  await page.route('**/api/v1/locations', (route) => {
    if (route.request().method() === 'POST') {
      saved = true;
      expect(route.request().postDataJSON()).toMatchObject({
        label: 'Synthetic home', latitude: 0, longitude: -180, timezone: 'UTC',
      });
      return route.fulfill({ status: 201, json: { location: { ...home, latitude: 0, longitude: -180 } } });
    }
    return route.fulfill({ json: { locations: saved ? [home] : [] } });
  });

  await page.goto('/locations');
  await page.getByRole('button', { name: 'Use my location' }).click();
  await expect(page.getByRole('alert')).toContainText('permission was denied');
  await page.getByLabel('Location name').fill(home.label);
  await page.getByLabel('Latitude').fill('0');
  await page.getByLabel('Longitude').fill('-180');
  await page.getByLabel('Time zone').fill('UTC');
  await page.getByRole('button', { name: 'Review location' }).click();
  expect(saved).toBe(false);
  await expect(page.getByRole('heading', { name: 'Confirm location' })).toBeVisible();
  await page.getByRole('button', { name: 'Save location' }).click();
  await expect(page.getByRole('heading', { name: home.label })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

for (const { scenario, longitude, moved, editBeforeGps, gpsBeforeReturn, manualOnly } of [
  {
    scenario: 'preserves saved coordinates and geographic names at the same GPS position',
    longitude: 2.123457, moved: false, editBeforeGps: false,
  },
  {
    scenario: 'clears geographic names when GPS changes only longitude',
    longitude: 2.123458, moved: true, editBeforeGps: false,
  },
  {
    scenario: 'clears geographic names when GPS matches a manually moved draft',
    longitude: 2.123458, moved: true, editBeforeGps: true,
  },
  {
    scenario: 'restores exact saved coordinates and geographic names when GPS returns to a saved position',
    longitude: 2.123457, moved: false, editBeforeGps: true,
  },
  {
    scenario: 'restores exact saved coordinates and geographic names after two GPS fixes',
    longitude: 2.123457, moved: false, gpsBeforeReturn: 2.123458,
  },
  {
    scenario: 'clears geographic names when new coordinates are entered manually',
    longitude: 2.123458, moved: true, editBeforeGps: true, manualOnly: true,
  },
]) {
  test(scenario, async ({ page, context }) => {
    const saved = {
      ...home, latitude: 1.1234567, longitude: 2.1234567,
      country: 'Japan', nameEn: 'Synthetic district', nameJa: '試験地区',
    };
    const { id, ...original } = saved;
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ latitude: 1.123457, longitude });
    await page.route('**/api/v1/locations', (route) => route.fulfill({ json: { locations: [saved] } }));
    await page.route(`**/api/v1/locations/${id}`, (route) => route.fulfill({
      json: { location: { id, ...route.request().postDataJSON() } },
    }));

    await page.goto('/locations');
    await page.getByRole('button', { name: `Edit ${saved.label}` }).click();
    if (editBeforeGps) await page.getByLabel('Longitude').fill('2.123458');
    if (gpsBeforeReturn !== undefined) {
      await context.setGeolocation({ latitude: 1.123457, longitude: gpsBeforeReturn });
      await page.getByRole('button', { name: 'Use my location' }).click();
      await expect(page.getByLabel('Longitude')).toHaveValue(String(gpsBeforeReturn));
      await context.setGeolocation({ latitude: 1.123457, longitude });
    }
    if (!manualOnly) {
      await page.getByRole('button', { name: 'Use my location' }).click();
      await expect(page.getByText(/Coordinates filled in/u)).toBeVisible();
    }
    await page.getByRole('button', { name: 'Review location' }).click();
    await expect(page.getByRole('heading', { name: 'Confirm location' })).toBeVisible();
    const request = page.waitForRequest((event) =>
      event.method() === 'PATCH' && new URL(event.url()).pathname === `/api/v1/locations/${id}`);
    await page.getByRole('button', { name: 'Save location' }).click();
    expect((await request).postDataJSON()).toEqual(moved ? {
      ...original, latitude: manualOnly ? original.latitude : 1.123457, longitude,
      country: null, nameEn: null, nameJa: null,
    } : original);
    await expect(page.getByText('Location saved.')).toBeVisible();
  });
}

test('independent forecasts distinguish stale model estimates from missing AQI values', async ({ page }) => {
  await page.route('**/api/v1/locations', (route) => route.fulfill({ json: { locations: [home] } }));
  await page.route('**/api/v1/devices/test-device/preview', (route) => route.fulfill({ json: {
    device: { ...device, lastSeenAt: '2026-01-01T01:00:00Z' },
    assignment: { location: home, source: 'manual', locationId: home.id, updatedAt: '2026-01-01T00:00:00Z', revision: 1 },
    preview: {
      weather: { data: { current: { temperature: 0, skycon: 'SNOW', timestamp: 1767225600 } }, freshness: 'stale', fetchedAt: 1767225900 },
      airQuality: { data: { current: { value: null, timestamp: 1767225600 } }, freshness: 'fresh', fetchedAt: 1767225900 },
    },
  } }));

  await page.goto('/devices/test-device');
  const weather = page.getByRole('region', { name: 'Weather preview' });
  await expect(weather).toContainText('0 °C');
  await expect(weather).toContainText('Stale');
  await expect(weather).toContainText('Model forecast');
  await expect(weather).toContainText('adapted from');
  await expect(weather.getByRole('link', { name: 'Open-Meteo' })).toHaveAttribute('href', 'https://open-meteo.com/');
  await expect(weather.getByRole('link', { name: 'CC BY 4.0' })).toHaveAttribute('href', 'https://creativecommons.org/licenses/by/4.0/');
  await expect(weather).toContainText('Valid');
  await expect(weather).toContainText('Fetched');
  const air = page.getByRole('region', { name: 'Air quality preview' });
  await expect(air).toContainText('US AQI');
  await expect(air).toContainText('Unavailable');
  await expect(air).toContainText('adapted from');
  await expect(air.getByRole('link', { name: 'CAMS' })).toBeVisible();
  await expect(air.getByRole('link', { name: 'CC BY 4.0' })).toHaveAttribute('href', 'https://creativecommons.org/licenses/by/4.0/');
  await expect(page.getByText('Check on the CGS2 directly')).toBeVisible();
});

test('place search credits GeoNames alongside the results', async ({ page }) => {
  await page.route('**/api/v1/locations', (route) => route.fulfill({ json: { locations: [] } }));
  await page.route(/\/api\/v1\/locations\/search\?/u, (route) => route.fulfill({
    json: {
      places: [{ id: 1, name: home.label, latitude: 1, longitude: 2, timezone: 'UTC', country: null, region: null }],
    },
  }));

  await page.goto('/locations');
  await page.getByLabel('Search by place name').fill(home.label);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Search results' })).toContainText(home.label);
  const attribution = page.locator('#geocoding-provider');
  await expect(attribution.getByRole('link', { name: 'Open-Meteo' })).toHaveAttribute('href', 'https://open-meteo.com/en/docs/geocoding-api');
  await expect(attribution.getByRole('link', { name: 'GeoNames' })).toHaveAttribute('href', 'https://www.geonames.org/');
  await expect(attribution.getByRole('link', { name: 'CC BY 4.0' })).toHaveAttribute('href', 'https://creativecommons.org/licenses/by/4.0/');
});

test('returning to a searched place keeps its precise coordinates and country after renaming', async ({ page, context }) => {
  const place = {
    id: 1, name: home.label, latitude: 1.1234567, longitude: 2.1234567,
    timezone: 'UTC', country: 'Japan', region: null,
  };
  await context.grantPermissions(['geolocation']);
  await page.route(/\/api\/v1\/locations\/search\?/u, (route) => route.fulfill({ json: { places: [place] } }));
  await page.route('**/api/v1/locations', (route) => route.request().method() === 'POST'
    ? route.fulfill({ status: 201, json: { location: { id: home.id, ...route.request().postDataJSON() } } })
    : route.fulfill({ json: { locations: [] } }));

  await page.goto('/locations');
  await page.getByLabel('Search by place name').fill(place.name);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByRole('button', { name: /Synthetic home/u }).click();
  await page.getByLabel('Location name').fill('Renamed synthetic home');
  const useLocation = page.getByRole('button', { name: 'Use my location' });
  await context.setGeolocation({ latitude: 1.123457, longitude: 2.123458 });
  await useLocation.click();
  await expect(page.getByLabel('Longitude')).toHaveValue('2.123458');
  await context.setGeolocation({ latitude: 1.123457, longitude: 2.123457 });
  await useLocation.click();
  await page.getByRole('button', { name: 'Review location' }).click();
  const request = page.waitForRequest((event) =>
    event.method() === 'POST' && new URL(event.url()).pathname === '/api/v1/locations');
  await page.getByRole('button', { name: 'Save location' }).click();
  expect((await request).postDataJSON()).toEqual({
    label: 'Renamed synthetic home', latitude: place.latitude, longitude: place.longitude,
    timezone: place.timezone, country: place.country, nameEn: null, nameJa: null,
  });
});

test('Japanese preference persists while the public navigation remains usable in landscape', async ({ page }) => {
  await page.setViewportSize({ width: 667, height: 375 });
  await page.goto('/');
  await page.getByRole('button', { name: '日本語' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await page.getByRole('link', { name: '導入ガイドを読む' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '導入ガイド' })).toBeVisible();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(667);
});

test('the same-origin proxy rejects paths and methods outside its allowlist', async ({ request }) => {
  const outside = await request.get('/api/v2/devices');
  expect(outside.status()).toBe(404);
  const wrongMethod = await request.head('/api/v1/locations/search');
  expect(wrongMethod.status()).toBe(405);
  expect(wrongMethod.headers().allow).toBe('GET');
  expect(wrongMethod.headers()['cache-control']).toBe('no-store');
});
