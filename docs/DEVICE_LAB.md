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
- The observer resolves the Qt 5 GET symbol with the Linux loader and delegates with the same request and manager. Only the marker exported by the standalone client enables an observation line. The observer examines no request contents and changes no request.
- The audit uses `readelf` headers, dynamic dependencies and version needs, and the container loader's `--list`. The test container receives no host mounts and runs without external network access.

The CGS2 loader, vendor Qt build, stock process lifetime, and device HTTPS trust store are separate verification gates. Device work requires approval and a recovery plan that preserves the stock binary and watchdog. The laboratory has no device installer or startup integration. [Linux dynamic loader](https://man7.org/linux/man-pages/man8/ld.so.8.html) · [Qt network manager](https://doc.qt.io/archives/qt-5.15/qnetworkaccessmanager.html)
