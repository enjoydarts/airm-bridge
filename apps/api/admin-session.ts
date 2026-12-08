import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export type AdminSessionOptions = {
  ownerId: string;
  loginDigest: string;
  signingKey: string;
  allowLogin: (request: Request) => Promise<boolean> | boolean;
  trustedWebOrigin?: string;
  now?: () => number;
};

const cookieName = '__Host-airm-session';
const hexKey = /^[0-9a-f]{64}$/u;
const cookieParts = /^([0-9]{1,12})\.([0-9a-f]{32})\.([0-9a-f]{64})$/u;
const cookieFlags = '; Path=/; HttpOnly; Secure; SameSite=Strict';
const ageSeconds = 8 * 60 * 60;
const loginBytes = 512;

function authError(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

function cookieResponse(value: string, maxAge: number): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'Cache-Control': 'no-store',
      'Set-Cookie': `${cookieName}=${value}${cookieFlags}; Max-Age=${maxAge}`,
    },
  });
}

export function allowsManagementWriteOrigin(request: Request, trustedWebOrigin?: string): boolean {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  return url.protocol === 'https:' && (origin === url.origin || origin === trustedWebOrigin);
}

async function loginToken(request: Request): Promise<string | Response> {
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    return authError(415, 'unsupported_media_type');
  }
  if (!request.body) return authError(400, 'invalid_request');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > loginBytes) {
        await reader.cancel().catch(() => {});
        return authError(413, 'payload_too_large');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const data: unknown = JSON.parse(text);
    if (typeof data === 'object' && data !== null && 'token' in data
        && typeof data.token === 'string' && hexKey.test(data.token)
        && Object.keys(data).length === 1) return data.token;
  } catch {
    return authError(400, 'invalid_request');
  } finally {
    reader.releaseLock();
  }
  return authError(400, 'invalid_request');
}

export function createAdminSession({
  ownerId, loginDigest, signingKey, allowLogin, trustedWebOrigin, now = Date.now,
}: AdminSessionOptions) {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(ownerId)
      || !hexKey.test(loginDigest) || !hexKey.test(signingKey)) {
    throw new Error('Invalid administrative session configuration');
  }

  const signing = Buffer.from(signingKey, 'hex');
  const loginHash = Buffer.from(loginDigest, 'hex');
  const clock = () => Math.floor(now() / 1000);
  const sign = (origin: string, issued: string, nonce: string) =>
    createHmac('sha256', signing)
      .update(`airm-bridge:admin:v1\n${origin}\n${ownerId}\n${issued}\n${nonce}`)
      .digest();

  return {
    async login(request: Request): Promise<Response> {
      if (request.method !== 'POST') return authError(405, 'method_not_allowed');
      if (!allowsManagementWriteOrigin(request, trustedWebOrigin)) return authError(403, 'forbidden_origin');
      if (!await allowLogin(request)) return authError(429, 'rate_limited');
      const token = await loginToken(request);
      if (token instanceof Response) return token;
      if (!timingSafeEqual(createHash('sha256').update(token).digest(), loginHash)) {
        return authError(401, 'unauthorized');
      }

      const origin = new URL(request.url).origin;
      const issued = String(clock());
      const nonce = randomBytes(16).toString('hex');
      const signature = sign(origin, issued, nonce).toString('hex');
      return cookieResponse(`${issued}.${nonce}.${signature}`, ageSeconds);
    },

    sessionOwner(request: Request): string | null {
      const url = new URL(request.url);
      if (url.protocol !== 'https:') return null;
      const prefix = `${cookieName}=`;
      const matches = request.headers.get('Cookie')?.split(';')
        .map((cookie) => cookie.trim()).filter((cookie) => cookie.startsWith(prefix));
      if (matches?.length !== 1) return null;
      const [, issued, nonce, hex] = cookieParts.exec(matches[0]?.slice(prefix.length) ?? '') ?? [];
      if (!issued || !nonce || !hex) return null;

      const age = clock() - Number(issued);
      if (age < 0 || age >= ageSeconds
          || !timingSafeEqual(sign(url.origin, issued, nonce), Buffer.from(hex, 'hex'))) return null;
      return ownerId;
    },

    logout(request: Request): Response {
      if (request.method !== 'DELETE') return authError(405, 'method_not_allowed');
      return allowsManagementWriteOrigin(request, trustedWebOrigin) ? cookieResponse('', 0) : authError(403, 'forbidden_origin');
    },
  };
}
