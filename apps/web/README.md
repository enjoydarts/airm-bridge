# Web administration

The SvelteKit console manages devices, credentials, and saved locations. Builds marked with `CLOUDFLARE_ENV=production` use `https://api.airm-bridge.com/api/v1` when opened at `https://airm-bridge.com`. Deploy the API route before publishing such a build. Existing sessions on the console host require a fresh sign-in because the API host sets its own session cookie.

Local and staging builds use the same-origin proxy by default. Set the build-time `VITE_MANAGEMENT_API_ORIGIN` to a bare HTTPS origin to opt into a separate management API that is configured to accept the console origin.

```sh
npm run check -w apps/web
npm exec -w apps/web -- playwright install chromium
npm run test:browser -w apps/web
npm run test:web-worker
```

The browser suite uses synthetic responses. The Worker integration test builds the console and sends requests to the bound management Worker using a local D1 database. [Deployment](../../docs/DEPLOYMENT.md)
