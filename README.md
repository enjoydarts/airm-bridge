# AirM-Bridge

AirM-Bridge is an unofficial, early-stage weather and air-quality project for the Qingping Air Monitor 2 (CGS2). The initial device candidate is firmware `4.5.6_0175`. The production management console is hosted at `https://airm-bridge.com`. The production device API is hosted at `https://api.airm-bridge.com` and live device use remains disabled pending the device verification gates.

The repository provides a local fixture API, an Open-Meteo adapter, a SvelteKit management console, and an ARM64 Qt lab. Development and deployment gates are listed in the [roadmap](ROADMAP.md).

## Development

Use Node.js 24 LTS (Node.js 26 is also supported), npm, and Docker with Linux ARM64 support for the Qt lab.

```sh
npm ci
npm run typecheck
npm test
npm run check -w apps/web
npm run test:web-worker
```

Start the fixture Worker with a freshly generated local credential.

```sh
export AIRMBRIDGE_FIXTURE_TOKEN="$(openssl rand -hex 32)"
npm run dev
```

The Worker listens on `http://127.0.0.1:8787`. Send the test credential as `Authorization: Bearer <token>`. The fixture server provides synthetic data for local development. To exercise a private set of compatible captures, set `AIRMBRIDGE_FIXTURE_DIR` to its local directory before running the server or tests.

```sh
docker build --platform linux/arm64 -f device/build/Dockerfile -t airm-bridge-lab:local .
docker run --rm --network none --platform linux/arm64 airm-bridge-lab:local
```

## Repository layout

| Directory | Responsibility |
| --- | --- |
| `apps/api` | Fixture, device and management Workers, local runner, and D1 migrations |
| `apps/web` | SvelteKit management console and same-origin API proxy |
| `packages/contracts` | TypeScript types and runtime schemas |
| `packages/providers` | Synthetic and Open-Meteo data providers |
| `fixtures/synthetic` | Public, invented contract data |
| `device/build`, `device/hook`, `device/scripts` | ARM64 build, independent Qt client and observation probe, and verification scripts |
| `device/one-shot`, `device/sensors` | Isolated startup and sensor format experiments |
| `tests` | Contract, storage, and integration tests |

[Fixture API](docs/API.md) · [Management API](docs/MANAGEMENT.md) · [Deployment](docs/DEPLOYMENT.md) · [ARM64 Qt lab](docs/DEVICE_LAB.md) · [Release staging](docs/RELEASE.md) · [Sensor export](docs/SENSORS.md)

AirM-Bridge source and synthetic fixtures are available under the [MIT license](LICENSE). Third-party tools and libraries carry their own licenses.
