# ARM64 Qt laboratory

The laboratory compiles an independent client, a preload observation library, and an isolated fixture reply library with Qt 5.14.2. The target architecture is ELF64 little-endian AArch64. The ABI ceilings are GLIBC 2.29, GLIBCXX 3.4.28, and CXXABI 1.3.12.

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

The integration target runs Miniflare and the ARM64 Qt lab client together on a loopback HTTPS connection. An ephemeral CA signs a certificate for the loopback IP. The Qt client queues all seven public fixture requests before waiting for replies, then compares the complete response JSON, content type, and cache control. The search scenario uses a fixture with one matching city. It exercises direct and isolated delivery, each with and without the observer. The Qt binaries come from the Ubuntu 18.04 build. The integration image uses Node.js 24 on Debian Bookworm to host workerd.

The isolated path is enabled by the independent lab executable. Its interposed `createRequest` returns an application-owned reply through Qt's ordinary GET path. Qt supplies the usual manager association, completion signals, and automatic reply deletion. A separate manager retrieves each fixture using a new HTTPS request and the lab credential. It bypasses application proxies, rejects certificates that fail Qt peer verification, and delivers only the expected JSON envelope and allowlisted response metadata. It caps the response at 1 MiB and the operation at four seconds. On failure the caller sees a Qt error without the upstream response or redirect target. The route library delegates outside the lab opt-in. [Qt network manager](https://doc.qt.io/archives/qt-5.15/qnetworkaccessmanager.html)

```sh
docker build --platform linux/arm64 --target fixture-integration -f device/build/Dockerfile -t airm-bridge-fixtures:local .
docker run --rm --network none --platform linux/arm64 airm-bridge-fixtures:local
```

These tests cover fixture delivery, parsing, and the Qt reply lifecycle. Rendering and rollback in the stock application require approved device validation.

## Protected staging fixture suite

The standalone lab client can request all seven responses through the same isolated reply library. It opts in through its own process and accepts only the dedicated fixture staging origin. The token comes from the protected two-line input used by the standalone probe. The route rebuilds the request from an allowlisted path, uses the fixed synthetic search term `Riverton` and city ID `test_bridgeville`, and accepts `weather` and `aqi_us` as forecast metrics. The fresh HTTPS request carries the independent fixture bearer. Unexpected query parameters on a selected path produce a local Qt error. Other requests use the original caller's path and transport.

```sh
LD_PRELOAD="$absolute_fixture_router" "$airm_lab" --staging-fixture-suite \
  "$fixture_origin" "$expected_fixture_directory" < "$protected_credential_file"
```

Populate the expected directory with the seven public JSON fixtures at the configured window start using `buildDisplayFixtures`, as shown in the [integration test](../tests/qt-worker.mjs). The client compares the complete JSON in all seven replies and reports a failure without printing the bearer or response data. A live staging run uses the platform trust store. The isolated Docker image sets a hostname entry inside the container and runs the test as an unprivileged user. The ephemeral lab CA is limited to this synthetic loopback hostname. The test verifies that an untrusted certificate prevents HTTP requests, an expired window produces errors, and source queries and credentials stay off the wire.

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

In the device probe's default mode, success requires verified TLS and HTTP 503 with the disabled-route response. Its success line is `result=ok security=verified category=disabled status=503`. Errors use the same fields and a nonzero exit code. A standalone staging result verifies the platform's Qt HTTPS path. The stock application's HTTPS behavior requires its own verification.

For an active [time-limited fixture staging window](DEPLOYMENT.md#time-limited-fixture-staging), run `airm-staging-tls --fixture "$fixture_origin" < "$protected_credential_file"`. The file should have mode `0600` and contain the exact fixture origin on the first line and the independent 64-character bearer on the second line, both terminated by a newline. The probe accepts only `https://airm-bridge-fixtures-staging.<subdomain>.workers.dev`, requires the origin bound to the supplied credential, and sends one authenticated `GET /daily/locate`. `result=ok security=verified category=fixture status=200` confirms delivery of the synthetic location. The lab also verifies that a self-signed certificate is rejected before any HTTP request reaches the server.

The CGS2 loader, vendor Qt build, stock process lifetime, and device HTTPS trust store are separate verification gates. Device work requires approval and a recovery plan that preserves the stock binary and watchdog. The laboratory has no device installer or startup integration. [Linux dynamic loader](https://man7.org/linux/man-pages/man8/ld.so.8.html) · [Qt network manager](https://doc.qt.io/archives/qt-5.15/qnetworkaccessmanager.html)

## Device resource measurements

Record the stock application's resource baseline on the approved device under normal operation. Repeat with the same sampling interval and compare a representative workload during the approved trial and after recovery. Compare executable and boot identity locally, and retain aggregated measurements in the private device record.

- Compute the application's CPU share as the change in its user and system CPU ticks from `/proc/<pid>/stat` divided by the change in total machine CPU ticks from `/proc/stat`. Use non-overlapping machine counters and report this as a share of all cores. [Linux process statistics](https://man7.org/linux/man-pages/man5/proc_pid_stat.5.html) · [Linux system statistics](https://man7.org/linux/man-pages/man5/proc_stat.5.html)
- Sample the application's resident memory from `VmRSS` and system available memory from `MemAvailable`. Record the range and the process high-water mark `VmHWM` separately. Compare available space in `/userdata` and `/oem` before and after the trial.
- For a standalone Qt probe, BusyBox `time` can report user CPU time, system CPU time, peak RSS in KiB, and elapsed seconds. Its process peak describes the independent probe. Measure the stock process during the integration trial to determine the in-process cost. [Linux resource usage](https://man7.org/linux/man-pages/man2/getrusage.2.html)

```sh
busybox time -f 'user_s=%U system_s=%S max_rss_kib=%M elapsed_s=%e' \
  "$approved_probe" "$allowed_origin"
```

## Device-scoped observation build

Build the separate observer in the audited ARM64 toolchain using the owner's approved executable SHA-256. The default laboratory library uses the independent test executable's marker. The device build instead checks the current process and the private operator permit. Keep the approved digest and the corresponding build in the owner's private workspace.

```sh
AIRM_DEVICE_STOCK_SHA256="$approved_stock_sha256" make -C device/hook observe-device
```

The build writes `build-output/device-observer/libairm-device-observe.so` with mode `0600` in the ignored build-output directory. The observer requires the running executable to resolve to `/oem/bin/QingSnow2App` and match the pinned digest. It reads the `CLEARGRASS_VERSION` field from `/oem/etc/os-release` and requires `4.5.6_0175`. The `model CGS2` line in the permit records operator identification of the physical unit. The permit also names one PID and an absolute `CLOCK_BOOTTIME` expiry with at most 30 seconds remaining. [Running executable path on Linux](https://man7.org/linux/man-pages/man5/proc_pid_exe.5.html) · [Qt cryptographic hashing](https://doc.qt.io/archives/qt-5.15/qcryptographichash.html)

The private tmpfs directory `/tmp/airm-bridge-observe` has mode `0700` and two root-owned regular files with mode `0600`. `permit` contains the four lines below, each terminated by a newline. `events` starts empty. The observer records up to 64 fixed path labels and boot-relative timestamps. Removing either file, changing its permissions, or letting the permit expire stops observation. The original Qt request continues through the same network manager with its original options.

```text
airm-bridge-observe-v1
model CGS2
pid <approved process ID>
expires_ms <absolute milliseconds on CLOCK_BOOTTIME>
```

When the device observer starts with its dedicated library as the sole `LD_PRELOAD` value, it clears that value from the process environment. Child processes started by the application therefore do not inherit the observer. The synthetic lab checks this behavior along with exact request delegation, identity and permit checks, log isolation, revocation, and expiry. The device build does not arrange a process restart or install the library. Verify the real launch and recovery during the approved device trial.

## Current-weather display trial build

The display trial has its own ARM64 build and permit. Use the private approved SHA-256 in the same toolchain as the observation build.

```sh
AIRM_DEVICE_STOCK_SHA256="$approved_stock_sha256" make -C device/hook fixture-device
```

The build writes `build-output/device-fixture/libairm-device-fixture.so` with mode `0600`. It requires the same executable and firmware identity checks as the observer. It reads the permit in the root-owned `0700` tmpfs directory `/tmp/airm-bridge-fixture-display`. The permit uses `airm-bridge-fixture-display-v1` on its first line. A separate root-owned `0600` file named `fixture` contains the dedicated staging origin and independent bearer, each terminated by a newline.

The trial forwards only `GET /daily/weatherNow` with one valid city ID on the exact Qingping weather origin. It constructs a new request with the fixed synthetic city ID `test_bridgeville` and the independent bearer. Qt handles other requests with their original transport. The permit and credential must still be present with the original permissions when a trial request starts and when the reply completes. The library clears its dedicated preload value from the app's process environment.

The synthetic test maps both names to loopback inside a network-disabled container. It tests delegation, isolation of vendor headers, the fixed query, TLS errors, and revocation during a request. App rendering and cache isolation on the owner device require separate verification.

## Live weather route trial

Build the separate opt-in library in the ARM64 Qt 5.14.2 toolchain with the privately approved stock SHA-256.

```sh
AIRM_DEVICE_STOCK_SHA256="$approved_stock_sha256" make -C device/hook live-device
```

The `libairm-device-live.so` build requires the pinned stock executable on CGS2 firmware `4.5.6_0175`. An approved trial uses the root-owned `0700` tmpfs directory `/tmp/airm-bridge-live-weather`. Its `permit` and `device` files are root-owned regular files with mode `0600`. The permit names one process and expires within 30 seconds on `CLOCK_BOOTTIME`. Terminate every line with a newline.

```text
airm-bridge-live-weather-v1
model CGS2
pid <approved process ID>
expires_ms <absolute milliseconds on CLOCK_BOOTTIME>
```

The `device` file has the exact origin on the first line and the independent registered-device bearer as 64 lowercase hexadecimal characters on the second. Accepted origins are `https://airm-bridge-device-staging.<subdomain>.workers.dev` and `https://api.airm-bridge.com`. Use a staging registration with a synchronized synthetic location for validation. Keep the bearer in the protected file and install both files before the first eligible request in the approved process.

The route handles HTTPS GET requests to the Qingping origin `https://qing.cleargrass.com` for `/daily/weatherNow`, `/daily/hourlyForecasts`, and `/daily/dailyForecasts`. It validates one `city_id` and, for forecasts, one `metric` of `weather` or `aqi_us`. The new request sends `city_id=current` with the independent bearer. The authenticated device's latest synchronized location supplies the forecast. The current-weather reply restores the original city ID locally for the stock caller. Location lookup, settings, and other traffic continue through the original Qt path. [Device API](API.md)

The alternate request uses the platform trust store, verifies the server certificate and hostname, requires TLS 1.2 or later, and leaves redirects unfollowed. Vendor authentication, cookies, client certificates, and the original city ID stay off the alternate request. Inactive permits and ineligible requests use the original Qt path. The route checks authorization before starting the alternate request and before releasing its reply. An alternate request has a four-second timeout. TLS, network, response validation, and authorization failures are delivered to the caller as Qt errors. Check that removing or replacing the permit or credential revokes the route.

Run synthetic checks for request selection, fixed-city substitution, credential isolation, and rejection of invalid TLS and revoked permits. Verify the ELF and its dependencies with `device/scripts/verify-abi.py` in the build container, then confirm loader resolution on the approved target. A separately approved temporary device trial must verify native display, cache behavior, and recovery. Production enablement follows the separate [production gate](DEPLOYMENT.md#production-gate).

### Optional deferred current-weather trial

Build the single-request trial variant with the same approved stock SHA-256 and toolchain.

```sh
AIRM_DEVICE_STOCK_SHA256="$approved_stock_sha256" make -C device/hook live-trial-device
```

The output is `build-output/device-live-trial/libairm-device-live.so`. Install the existing `permit` and `device` files before launching the approved process. Once its identity is verified, atomically publish a root-owned regular `activate` file with mode `0600` and a single link in the same private tmpfs directory. Use the same PID and exactly the same absolute `CLOCK_BOOTTIME` deadline as the permit. End each line with a newline.

```text
airm-bridge-live-activation-v1
pid <approved process ID>
expires_ms <same absolute milliseconds as permit>
```

The trial allows one eligible `GET /daily/weatherNow` per process. Before activation and after that request is claimed, Qt handles requests through the original route. Forecast requests always use the original route in this variant. Removing or replacing `activate` during the alternate request cancels the reply. The existing permit deadline still limits the trial to at most 30 seconds. The marker starts no request, so the trial depends on the app issuing an eligible request before that deadline.

The local ARM64 Qt 5.14.2 loopback test verified delegation before activation, one alternate current-weather request in the same process, cancellation on revocation, and rejection of mismatched or invalid deadlines. An approved CGS2 trial verified the current temperature on the native LCD and recovery to stock operation.

### Optional deferred weather and forecast trial

Build the forecast-capable variant with the same approved stock SHA-256 and toolchain.

```sh
AIRM_DEVICE_STOCK_SHA256="$approved_stock_sha256" make -C device/hook live-deferred-device
```

The output is `build-output/device-live-deferred/libairm-device-live.so`. Use the same `permit`, `device`, and root-owned `activate` files and publication sequence described above. Qt follows the original route before activation. After activation, `/daily/weatherNow`, `/daily/hourlyForecasts`, and `/daily/dailyForecasts` are eligible while the permit remains valid. Repeated current-weather requests are eligible during the same window. Removing or replacing the activation marker cancels alternate replies still in progress.

The synthetic ARM64 Qt client verified delegation before activation, repeated current-weather requests, hourly weather and daily AQI requests, and cancellation on revocation. In one approved CGS2 trial, two current-weather requests returned HTTP 200 and the native LCD displayed the staging current temperature. The 55-second startup observation captured only current-weather requests. Stock operation resumed and the temporary trial files were removed. The marker starts no request. In a later approved CGS2 staging trial with a synthetic location, the hourly and daily weather requests both returned HTTP 200. The native 24-Hour screen showed time labels matching the reference response, and the 15-day screen showed matching dates and daily highs and lows for three days at the LCD’s integer precision. Validation of every displayed point, AQI forecasts, and production forecast delivery remains pending.
