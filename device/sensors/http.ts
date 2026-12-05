import { once } from 'node:events';
import { createServer } from 'node:http';
import { loadSensorFixture, sensorJson, sensorPrometheus } from './export.ts';

const host = '127.0.0.1';
const jsonHeaders = {
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json; charset=utf-8',
};
const metricsHeaders = {
  'Cache-Control': 'no-store',
  'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
};

export async function serveSensorFixture(fixtureRoot: string, port: number): Promise<string> {
  loadSensorFixture(fixtureRoot);
  let authorities: readonly string[] = [];
  const server = createServer({
    headersTimeout: 5000,
    requestTimeout: 5000,
    keepAliveTimeout: 1000,
    maxHeaderSize: 4096,
  }, (request, response) => {
    const hostHeaders = request.headersDistinct.host;
    if (hostHeaders?.length !== 1 || !authorities.includes(hostHeaders[0] ?? '')) {
      response.writeHead(421, jsonHeaders).end('{"error":"Unexpected request host"}');
      return;
    }
    if (request.url !== '/api/v1/sensors' && request.url !== '/metrics') {
      response.writeHead(404, jsonHeaders).end('{"error":"Not found"}');
      return;
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { ...jsonHeaders, Allow: 'GET' }).end('{"error":"Method not allowed"}');
      return;
    }

    const metrics = request.url === '/metrics';
    let body: string;
    try {
      body = metrics ? sensorPrometheus(fixtureRoot) : sensorJson(fixtureRoot);
    } catch {
      response.writeHead(503, jsonHeaders).end('{"error":"Synthetic sensor fixture unavailable"}');
      return;
    }
    response.writeHead(200, metrics ? metricsHeaders : jsonHeaders).end(body);
  });
  await once(server.listen({ host, port }), 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Unable to identify the synthetic fixture listener');
  }
  const authority = `${host}:${address.port}`;
  authorities = address.port === 80 ? [host, authority] : [authority];
  return `http://${authority}`;
}
