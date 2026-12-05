# AirM-Bridge

**Your air monitor. Your location. Your data.**

AirM-Bridge is an unofficial, early-stage weather and air-quality project for the Qingping Air Monitor 2 (CGS2). The initial device candidate is firmware `4.5.6_0175`. The project domain is `airm-bridge.com` and the planned device API origin is `https://api.airm-bridge.com`.

The repository provides a local fixture API, typed compatibility contracts, and a standalone Qt laboratory. Device and production deployment work require separate approval.

## Development

Use Node.js 24 LTS (Node.js 26 is also supported), npm, and Docker with Linux ARM64 support for the Qt lab.

```sh
npm ci
npm run typecheck
npm test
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
| `apps/api` | Fixture Worker and Miniflare runner |
| `apps/web` | Planned web administration application |
| `packages/contracts` | TypeScript types and runtime schemas |
| `packages/providers` | Fixed data provider for the fixture Worker |
| `fixtures/synthetic` | Public, invented contract data |
| `device/build`, `device/hook`, `device/scripts` | ARM64 build, independent Qt client and observation probe, and verification scripts |
| `tests` | Worker contract tests |

See the [fixture API](docs/API.md), [ARM64 Qt lab](docs/DEVICE_LAB.md), [design decisions](docs/ADR-0001.md), and [roadmap](ROADMAP.md).

AirM-Bridge source and synthetic fixtures are available under the [MIT license](LICENSE). Third-party tools and libraries carry their own licenses.
