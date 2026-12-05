# Device release staging

The release lifecycle stages artifacts under the managed directory in a supplied filesystem root. The operator confirms the model. Install and rollback verify the firmware version in `oem/etc/os-release` inside the supplied root, the stock application digest, the manifest digest, and the declared artifacts. They publish a disabled selector atomically. Uninstall removes owned artifacts and preserves unowned content, including when an OTA has changed the stock firmware. The disabled selector is currently local test state.

## Prepare and verify a signed bundle

Run the bundle tool on a development machine with the project's supported Node.js version. Use an audited build output directory containing `libairm-observe.so` and, when available, `airm-bridge-agent`. Supply the approved stock application SHA-256. The tool creates a new directory with the declared project artifacts, a canonical manifest, and a detached Ed25519 signature. The output directory must be new. The signing key is an owner-only Ed25519 PEM private key. Keep the key offline and outside the bundle. [Node.js signature API](https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptosignalgorithm-data-key-callback)

```sh
node device/scripts/release/bundle.ts create \
  "$build_dir" "$bundle_dir" "$stock_sha256" "$release_private_pem"

manifest_sha256=$(node device/scripts/release/bundle.ts verify \
  "$bundle_dir" "$independently_trusted_public_pem")
```

The release operator obtains the PEM public key through a trusted channel independently of the bundle. Verification checks the signature, supported target, exact file list, and contents. A successful verification prints just the SHA-256 pin for the installer. The installer checks that pin and the artifact digests again during staging. Keep each verified bundle and its pin together when transferring it to the staging environment.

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

Before distributing a device binary or container, publish build provenance and checksums, verify the release signature through an independent channel, and meet the applicable linked-library source and notice obligations. [AirM-Bridge license](../LICENSE) · [Qt open-source obligations](https://www.qt.io/development/open-source-lgpl-obligations)
