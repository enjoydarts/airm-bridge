# Device release staging

The release lifecycle stages artifacts under the managed directory in a supplied filesystem root. It verifies the model, firmware, stock application digest, manifest digest and complete artifact list before publishing a disabled selector. Releases are published atomically. Rollback verifies the saved prior release and current stock digest. Uninstall removes owned artifacts and preserves unowned content. The disabled selector is currently local test state.

Run the lifecycle tests with a fake device root on your development machine.

```sh
node --test tests/device-release.test.mjs
```

To exercise the CLI against a disposable fake root, generate a manifest with the model, firmware, stock and artifact digests below. Supply its independently verified SHA-256 digest to the installer. The optional agent uses a separate `artifact` line. See the test file for complete fixture construction.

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
