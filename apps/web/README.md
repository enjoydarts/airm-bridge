# Web administration

The SvelteKit console manages devices, credentials, and saved locations. It uses a same-origin proxy for the management Worker. The production console is hosted at `https://airm-bridge.com` and requires an administrator credential.

```sh
npm run check -w apps/web
npm exec -w apps/web -- playwright install chromium
npm run test:browser -w apps/web
npm run test:web-worker
```

The browser suite uses synthetic responses. The Worker integration test builds the console and sends requests to the bound management Worker using a local D1 database. [Deployment](../../docs/DEPLOYMENT.md)
