# Device release staging

The release lifecycle stages artifacts under the managed directory in a supplied filesystem root. The operator confirms the model. Install and rollback verify the firmware version in `oem/etc/os-release` inside the supplied root, the stock application digest, the manifest digest, and the declared artifacts. They publish a disabled selector atomically. Uninstall removes owned artifacts and preserves unowned content, including when an OTA has changed the stock firmware. The disabled selector is currently local test state.

## Usage

The repository's source and synthetic fixtures are provided under the MIT license. Device trials are scoped to an owner's approved Qingping Air Monitor 2 (CGS2), firmware `4.5.6_0175`, and a verified stock application digest. AirM-Bridge is an unofficial project. Model forecasts and air quality estimates are for general information. Use official alerts for safety decisions. [AirM-Bridge license](../LICENSE) · [Forecast provider terms and attribution](PROVIDER.md#service-use-and-data-attribution)

## Recover an interrupted operation

On Linux with `flock` and procfs, the installer locks the managed directory and reserves the lock path used by older versions. If installation is interrupted, retry the command after its processes exit. The installer can discard its recognized staging directory and validate the published release selector before proceeding. An unrecognized or legacy lock requires inspection. The portable directory lock is used on hosts without the Linux facilities. [Linux flock](https://man7.org/linux/man-pages/man2/flock.2.html)

## Prepare and verify a signed bundle

Build the device-scoped observer with the privately approved stock application SHA-256. Audit the resulting `build-output/device-observer/libairm-device-observe.so` in the ARM64 toolchain, and copy it to a private input directory as `libairm-observe.so`. The directory can also contain an audited `airm-bridge-agent` when available. Keep the matching stock digest, binaries, and manifest private. [Device-scoped observation build](DEVICE_LAB.md#device-scoped-observation-build)

Run the bundle tool with the project's supported Node.js version. It creates a new directory with the project artifacts, a canonical manifest, and a detached Ed25519 signature. The signing key is an owner-only Ed25519 PEM private key. Keep the key offline and outside the bundle. [Node.js signature API](https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptosignalgorithm-data-key-callback)

```sh
node device/scripts/release/bundle.ts create \
  "$build_dir" "$bundle_dir" "$stock_sha256" "$release_private_pem"
```

Obtain the Ed25519 public key in PEM format and the expected fingerprint from a source trusted by the owner and independent of the bundle. The fingerprint is the 64-character lowercase hexadecimal SHA-256 digest of the public key's DER-encoded SubjectPublicKeyInfo. The owner can calculate the fingerprint for distribution with Bash and OpenSSL. [OpenSSL pkey](https://docs.openssl.org/3.5/man1/openssl-pkey/) · [OpenSSL dgst](https://docs.openssl.org/3.5/man1/openssl-dgst/)

```bash
(
  set -o pipefail
  openssl pkey -pubin -in "$independently_trusted_public_pem" -pubout -outform DER |
    openssl dgst -sha256
)
```

```sh
manifest_sha256=$(node device/scripts/release/bundle.ts verify \
  "$bundle_dir" "$independently_trusted_public_pem" "$expected_public_key_sha256")
```

Verification compares the supplied fingerprint with the parsed public key before checking the signature, supported target, exact file list, and contents. A successful verification prints just the manifest SHA-256 pin for the installer. The installer checks that pin and the artifact digests again during staging. Keep each verified bundle and its pin together when transferring it to the staging environment.

## Exercise the lifecycle in a disposable device root

Run the lifecycle tests with a fake device root on your development machine.

```sh
node --test tests/device-release.test.mjs
```

To exercise the CLI against a disposable fake root, create a regular `oem/etc/os-release` file with `CLEARGRASS_VERSION=4.5.6_0175` and mode `0644`. The installer accepts the stock quoted value and the device's root-owned, root-group-writable file. It rejects missing, ambiguous, and unsupported version metadata before creating staging directories. Generate a manifest with the model, firmware, stock and artifact digests below. Supply its independently verified SHA-256 digest to the installer. The optional agent uses a separate `artifact` line. See the test file for complete fixture construction.

```text
airm-bridge-release-v1
model CGS2
firmware 4.5.6_0175
stock-sha256 <approved stock application SHA-256>
artifact <library SHA-256> libairm-observe.so
```

```sh
sh device/scripts/release/release.sh install "$fixture_root" CGS2 4.5.6_0175 "$fixture_bundle" "$manifest_sha256"
sh device/scripts/release/release.sh rollback "$fixture_root" CGS2 4.5.6_0175
sh device/scripts/release/release.sh uninstall "$fixture_root"
```

Device release gates include ABI and loader audits, the approved CGS2 runtime and UI checks, stock startup after rollback, and regressions for OTA, login, MQTT, clock synchronization and indoor sensors. The fake-root tests and the [synthetic startup harness](../device/one-shot/README.md) verify staging and overlay behavior locally. Physical installation and OTA verification remain open.

The local location rollout cycle uses the durable checkpoint to poll only for newer location revisions. It saves the start before invoking the launcher and waits for confirmed stock recovery after an interrupted or unresolved start. Launch and recovery share one Linux controller lock held from before reading the checkpoint until the operation ends. The [lock wrapper](../device/scripts/release/location-rollout-lock.sh) holds file descriptor 8 on an existing private directory dedicated to the controller. Node must explicitly pass descriptor 8 in the `stdio` array to a short-lived subprocess that can keep applying a change after its controller exits. The long-running stock app must start without the descriptor. The rollout tests use simulated launch and recovery operations. Continuous operation on the CGS2 still requires wiring and device verification.

The [continuous lease policy](../device/hook/continuous-lease.h) accepts ordered updates for one verified process generation and location revision. Each accepted deadline is at most 30 seconds from the device's boot clock. Expiry, revocation, and clock reversal end that lease for the generation. The caller must verify the generation and serialize updates. ARM Linux CI covers the policy with a synthetic clock.

## Prepare a source archive

Use a reviewed public commit. The archive includes tracked files and the MIT license. Record the full commit ID and the archive SHA-256 with the release. Run the lifecycle tests from an extracted copy on Linux with `flock` to exercise the interruption and lock tests.

```sh
revision=$(git rev-parse HEAD)
name=airm-bridge-$(git rev-parse --short=12 "$revision")
git archive --format=tar --prefix="$name/" --output="$name.tar" "$revision"
gzip -n "$name.tar"
sha256sum "$name.tar.gz"
```

## Prepare redistribution notices

An observer-only signed device bundle contains the project's compiled ARM64 `libairm-observe.so`, `manifest`, and `manifest.sig`. Place distribution notices and any corresponding source materials alongside the bundle. For the exact build candidate, record the full reviewed source commit and source archive SHA-256, toolchain image digest, Qt source version and archive SHA-256, build profile, and the SHA-256 of each compiled artifact copied into the bundle. Keep the ELF architecture, shared library dependencies, required symbol versions, and loader audit results with the build record. Exclude private device information from published checksums and provenance.

Qt Core, Qt Network, and the C and C++ runtimes are shared libraries supplied by the target runtime. Use the candidate's ELF and loader results to identify the libraries it needs. Review the license texts, notices, corresponding source, and library replacement requirements for the planned distribution. Check replacement in the supported runtime with an ABI-compatible build of the library. The fixture integration image ships Qt 5.14.2 and OpenSSL 1.1 libraries. A container distribution needs its own inventory of packages and corresponding source. [AirM-Bridge license](../LICENSE) · [Qt 5.14.2 LGPLv3 text](https://github.com/qt/qtbase/blob/v5.14.2/LICENSE.LGPL3) · [Qt open-source obligations](https://www.qt.io/development/open-source-lgpl-obligations) · [GCC runtime exception](https://gcc.gnu.org/onlinedocs/libstdc%2B%2B/manual/license.html) · [OpenSSL licensing](https://openssl-library.org/source/license/)

## Verify an extracted distribution

Check that the license, redistribution notices, provenance, and corresponding source archive are alongside the signed bundle directory. The signed directory contains the declared artifacts, `manifest`, and `manifest.sig`. From a trusted checkout, use the public key, expected fingerprint, and expected manifest SHA-256 obtained independently of the bundle. Use the full reviewed source commit and expected source archive SHA-256 from the reviewed build record.

```sh
(
  set -e
  manifest_sha256=$(node device/scripts/release/bundle.ts verify \
    "$bundle_dir" "$independently_trusted_public_pem" "$expected_public_key_sha256")
  test "$manifest_sha256" = "$expected_manifest_sha256"
  source_sha256=$(sha256sum < "$source_archive")
  test "${source_sha256%% *}" = "$expected_source_sha256"
  source_tar=$(mktemp)
  trap 'rm -f "$source_tar"' EXIT
  gzip -dc "$source_archive" > "$source_tar"
  test "$(git get-tar-commit-id < "$source_tar")" = "$expected_source_commit"
)
```

The bundle verifier checks the artifact SHA-256 values in the signed manifest. The remaining checks compare the manifest pin and the corresponding source against the separately obtained values.
