import assert from 'node:assert/strict';
import test from 'node:test';
import {
  explicitManagementOrigin, managementRequestTarget, productionConsoleOrigin, productionManagementOrigin,
} from '../apps/web/src/lib/management-origin.ts';

test('production build on the official console selects the canonical authenticated API', () => {
  for (const path of ['/session', '/devices', '/locations/search?name=North']) {
    assert.deepEqual(managementRequestTarget(productionConsoleOrigin, true, '', path), {
      url: `${productionManagementOrigin}/api/v1${path}`, credentials: 'include',
    });
  }
});

test('nonproduction builds and preview or local hosts keep the proxy by default', () => {
  for (const [page, build] of [[productionConsoleOrigin, false], ['https://stage.example', true], ['http://127.0.0.1:4175', false]]) {
    assert.deepEqual(managementRequestTarget(page, build, '', '/devices'), {
      url: '/api/v1/devices', credentials: 'same-origin',
    });
  }
});

test('an explicitly configured HTTPS origin must be an authority alone', () => {
  const origin = explicitManagementOrigin('https://management.example/');
  assert.deepEqual(managementRequestTarget('https://stage.example', false, origin, '/session'), {
    url: 'https://management.example/api/v1/session', credentials: 'include',
  });
  for (const invalid of ['http://management.example', 'https://user@management.example', 'https://management.example/api', 'https://management.example/?query', 'https://management.example/#fragment']) {
    assert.throws(() => explicitManagementOrigin(invalid), Error);
  }
});
