import { json } from '@sveltejs/kit';
import { env } from 'cloudflare:workers';
import type { RequestHandler } from './$types';

const routes: readonly [path: RegExp, methods: readonly string[]][] = [
  [/^\/api\/v1\/session$/u, ['POST', 'DELETE']],
  [/^\/api\/v1\/health$/u, ['GET']],
  [/^\/api\/v1\/devices$/u, ['GET', 'POST']],
  [/^\/api\/v1\/devices\/[A-Za-z0-9_-]{1,128}$/u, ['PATCH', 'DELETE']],
  [/^\/api\/v1\/devices\/[A-Za-z0-9_-]{1,128}\/rotate-token$/u, ['POST']],
  [/^\/api\/v1\/devices\/[A-Za-z0-9_-]{1,128}\/sync-token$/u, ['POST', 'DELETE']],
  [/^\/api\/v1\/devices\/[A-Za-z0-9_-]{1,128}\/location$/u, ['GET', 'PUT']],
  [/^\/api\/v1\/devices\/[A-Za-z0-9_-]{1,128}\/location-sync$/u, ['PUT']],
  [/^\/api\/v1\/devices\/[A-Za-z0-9_-]{1,128}\/preview$/u, ['GET']],
  [/^\/api\/v1\/locations$/u, ['GET', 'POST']],
  [/^\/api\/v1\/locations\/search$/u, ['GET']],
  [/^\/api\/v1\/locations\/[A-Za-z0-9_-]{1,128}$/u, ['PATCH', 'DELETE']],
];

function failure(error: string, status: number, headers: Record<string, string> = {}) {
  return json({ error }, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

const forward: RequestHandler = async ({ request, url }) => {
  const route = routes.find(([path]) => path.test(url.pathname));
  if (!route) return failure('not_found', 404);
  if (!route[1].includes(request.method)) {
    return failure('method_not_allowed', 405, { Allow: route[1].join(', ') });
  }
  try {
    const service = env.MANAGEMENT_API;
    if (!service) return failure('management_unavailable', 503);
    return await service.fetch(request);
  } catch {
    return failure('management_unavailable', 503);
  }
};

export const GET = forward;
export const HEAD = forward;
export const POST = forward;
export const PATCH = forward;
export const PUT = forward;
export const DELETE = forward;
export const fallback = forward;
