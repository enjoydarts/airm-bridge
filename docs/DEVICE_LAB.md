# ARM64 Qt laboratory

The laboratory compiles an independent client and a preload observation library with Qt 5.14.2. The target artifact is ELF64 little-endian AArch64. The ABI ceilings are GLIBC 2.29, GLIBCXX 3.4.28, and CXXABI 1.3.12.

The build uses a digest-pinned Ubuntu 18.04 ARM64 base, glibc 2.27, GCC 7, OpenSSL 1.1, and the upstream Qt 5.14.2 source archive checked against its published SHA-256 digest. Ubuntu supplies toolchain packages through its signed package repositories. The container is a development compatibility environment. [Ubuntu 18.04](https://ubuntu.com/18-04) · [Qt 5.14.2 download metadata](https://download.qt.io/archive/qt/5.14/5.14.2/submodules/qtbase-everywhere-src-5.14.2.tar.xz.mirrorlist)

Run from the repository root.

```sh
docker build --platform linux/arm64 -f device/build/Dockerfile -t airm-bridge-lab:local .
docker run --rm --network none --platform linux/arm64 airm-bridge-lab:local
```

The lab verifies the following.

- The five selected HTTPS GET paths on the exact source host are eligible for construction of a new loopback-only request. The lab compares paths as represented by Qt and validates and rebuilds the query. The new request uses the fixture credential and a fresh TLS configuration with peer verification, no client key, and controls that disable cookie and authentication reuse. The lab exercises nearby paths, alternate source hosts, unsupported metrics, duplicate parameters, and the unchanged request case.
- An ephemeral test CA is trusted by the standalone client for its loopback test only. Qt verifies the expected server identity and rejects the wrong host, expired, and self-signed certificates. HTTP redirects are left unfollowed.
- The observer resolves the Qt 5 GET symbol with the Linux loader and delegates with the same request and manager. A marker exported by the independent client enables fixed observation labels for the five allowlisted paths. An in-memory test checks request delegation and verifies that unrelated methods, hosts, and paths produce no labels. Observation excludes query values and authentication data.
- The loader trace compares the standalone client's versioned GET binding with and without the observer. The expected targets are Qt Network and the observer, respectively. The trace must end without application initialization or transfer of control. Separate runtime tests then exercise the client.
- The audit uses `readelf` headers, dynamic dependencies and version needs, and the container loader's `--list`. The test container receives no host mounts and runs without external network access.

## Fixture Worker integration

The integration target runs Miniflare and the ARM64 Qt lab client together on a loopback HTTPS connection. An ephemeral CA signs a certificate for the loopback IP. The Qt client parses all seven public fixture responses and compares their complete JSON contents, content type, and cache control. The search scenario uses a fixture with one matching city. The test runs with and without the observer and checks that loopback calls produce no observation labels. The Qt binaries still come from the Ubuntu 18.04 build. The integration image uses Node.js 24 on Debian Bookworm to host workerd.

```sh
docker build --platform linux/arm64 --target fixture-integration -f device/build/Dockerfile -t airm-bridge-fixtures:local .
docker run --rm --network none --platform linux/arm64 airm-bridge-fixtures:local
```

This test covers delivery and parsing. Rendering, rejection of invalid TLS by the stock application's network path, and device rollback require the approved device-validation phase.

## Standalone staging TLS probe

`airm-staging-tls` takes one origin in the form `https://airm-bridge-device-staging.<subdomain>.workers.dev`. Run it as a standalone binary with the platform's existing trust store. It sends one anonymous `GET /daily/locate` with peer and hostname verification, TLS 1.2 or later, and an eight-second deadline. The request bypasses proxies and disables redirect following and credential reuse. [Qt request controls](https://doc.qt.io/archives/qt-5.15/qnetworkrequest.html) · [Qt TLS configuration](https://doc.qt.io/qt-6/qsslconfiguration.html)

The lab image builds the probe alongside the lab client. Audit it and test a stalled handshake in an isolated container. The host entry belongs to the container and sends the synthetic origin to the loopback fixture.

```sh
docker run --rm --network none --platform linux/arm64 airm-bridge-lab:local \
  python3 scripts/verify-abi.py airm-staging-tls
docker run --rm --network none --platform linux/arm64 \
  --add-host airm-bridge-device-staging.fixture.workers.dev:127.0.0.1 \
  airm-bridge-lab:local python3 scripts/test-lab.py --staging-tls-stall
```

The probe exits zero only after verifying TLS and receiving HTTP 503 with the disabled-route response. Its success line is `result=ok security=verified category=disabled status=503`. Other results use the same fields and a nonzero exit code. A standalone staging result verifies the platform's Qt HTTPS path. The stock application's HTTPS behavior requires its own verification.

The CGS2 loader, vendor Qt build, stock process lifetime, and device HTTPS trust store are separate verification gates. Device work requires approval and a recovery plan that preserves the stock binary and watchdog. The laboratory has no device installer or startup integration. [Linux dynamic loader](https://man7.org/linux/man-pages/man8/ld.so.8.html) · [Qt network manager](https://doc.qt.io/archives/qt-5.15/qnetworkaccessmanager.html)
