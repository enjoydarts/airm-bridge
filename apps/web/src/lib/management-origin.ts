export const productionConsoleOrigin = 'https://airm-bridge.com';
export const productionManagementOrigin = 'https://api.airm-bridge.com';

type ManagementHost = `${string}.${string}` | 'localhost';
export type HttpsOrigin = `https://${ManagementHost}${'' | `:${number}`}`;

export function explicitManagementOrigin(value: string | undefined): HttpsOrigin | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && (url.hostname === 'localhost' || url.hostname.includes('.'))
      && (value === url.origin || value === `${url.origin}/`)) {
      return url.origin as HttpsOrigin;
    }
  } catch {
    // Fail the build for invalid authority configuration.
  }
  throw new Error('VITE_MANAGEMENT_API_ORIGIN must be an HTTPS origin');
}

export function managementRequestTarget(pageOrigin: string, productionBuild: boolean, configured: string, path: string) {
  const origin = productionBuild && pageOrigin === productionConsoleOrigin ? productionManagementOrigin : configured;
  return {
    url: `${origin}/api/v1${path}`,
    credentials: origin && origin !== pageOrigin ? 'include' : 'same-origin',
  } as const;
}
