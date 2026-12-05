# Synthetic sensor exports

Phase 8 explores how AirM-Bridge could represent indoor measurements. The local tool reads explicitly selected synthetic fixtures and writes JSON, Prometheus text, an MQTT publish descriptor, or newline-delimited JSON to stdout. The same snapshot and metrics formats are available from a local HTTP listener. It uses Node.js 24 or 26 and built-in modules.

**Prior device observation.** The owner's CGS2 on firmware `4.5.6_0175` exposed small files named `temperature`, `humidity`, `co2`, `pm25`, `pm10`, `tvoc`, `etvoc`, `noise`, `pmv`, `light`, and `battery`. Physical units, scaling, calibration, update rates, and file consistency are unverified. The synthetic decimal format below is a local fixture contract.

## Create a fixture

Choose a directory for synthetic inputs and put hand-written test values under `readings`. The metadata marker and both paths are required. The metadata accepts exactly `format` and `capturedAt`. Use a UTC timestamp with millisecond precision and a trailing `Z`. The timestamp identifies the synthetic snapshot supplied by the caller. Device sampling time and file modification time remain outside the fixture contract.

```sh
fixture_dir=$(mktemp -d)
mkdir "$fixture_dir/readings"
printf '%s\n' '{"format":"airm-bridge-synthetic-sensors-v1","capturedAt":"2026-12-05T03:04:05.000Z"}' > "$fixture_dir/snapshot.json"
printf '%s\n' '12.5' > "$fixture_dir/readings/temperature"
printf '%s\n' '0' > "$fixture_dir/readings/pm25"
```

Each of the eleven supported files is optional. Inputs accept signed decimal numbers with up to twelve digits on each side of the decimal point and optional ASCII whitespace. Files may contain up to 64 bytes and metadata up to 512 bytes. The reader uses only the fixed paths in the supplied fixture directory and accepts regular files with a single hard link. Keep the selected fixture directory stable during a read.

## Export a snapshot

```sh
node device/sensors/cli.ts json --fixture-root "$fixture_dir"
node device/sensors/cli.ts prometheus --fixture-root "$fixture_dir"
node device/sensors/cli.ts mqtt --fixture-root "$fixture_dir"
```

- `json` emits `source: "synthetic-fixture"`, `capturedAt`, and readings with `name`, `status`, `value`, and `unit`. Units are `null`. Missing and invalid readings have their respective statuses and a `null` value. A numeric zero is an `ok` reading.
- `prometheus` emits the `airm_bridge_fixture_sensor_raw` gauge in Prometheus text format 0.0.4 with the fixed `sensor` label. Only `ok` samples are emitted. Sample timestamps are omitted. [Prometheus exposition formats](https://prometheus.io/docs/instrumenting/exposition_formats/)
- `mqtt` emits an offline descriptor for topic `airm-bridge/fixtures/sensors/v1` with QoS 0, `retain: false`, and a JSON payload string limited to 4,096 bytes. The command ends after writing the descriptor to stdout. [MQTT Version 5.0](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)

The functions in `device/sensors/export.ts` expose the same operations to local TypeScript callers.

## Serve JSON and scrape metrics

```sh
node device/sensors/cli.ts serve --fixture-root "$fixture_dir" --port 9109
```

The server prints its URL when ready. It listens on IPv4 loopback and accepts the exact bound loopback host. The default port is 9109. Port 0 asks the operating system to choose an available port.

| Request | Response |
| --- | --- |
| `GET /api/v1/sensors` | The same snapshot as the `json` command, including missing and invalid reading statuses. |
| `GET /metrics` | Prometheus exposition text 0.0.4 with the same samples as the `prometheus` command. |

The server reads the selected fixture for each request. Keep that fixture directory stable during a read. An invalid snapshot returns HTTP 503. The HTTP response uses `Cache-Control: no-store`.

From the same host, read a snapshot with `curl --fail http://127.0.0.1:9109/api/v1/sensors`. Run Prometheus in the same network namespace and use this scrape configuration. [Prometheus getting started](https://prometheus.io/docs/prometheus/latest/getting_started/)

```yaml
scrape_configs:
  - job_name: airm-bridge-fixture
    static_configs:
      - targets: ["127.0.0.1:9109"]
```

## Publish a synthetic snapshot to a local MQTT broker

Start a local test broker on IPv4 loopback. The command uses `mosquitto_pub` from Eclipse Mosquitto 2.1 or later on `PATH`. Run the subscriber in one terminal and the publisher in another. [mosquitto_sub](https://mosquitto.org/man/mosquitto_sub-1.html) · [mosquitto_pub](https://mosquitto.org/man/mosquitto_pub-1.html)

```sh
mosquitto_sub -o /dev/null -h 127.0.0.1 -p 1883 -t airm-bridge/fixtures/sensors/v1 -q 0 -C 1
```

```sh
node device/sensors/cli.ts publish-mqtt --fixture-root "$fixture_dir" --port 1883
```

The publisher sends one synthetic JSON snapshot to `airm-bridge/fixtures/sensors/v1` at QoS 0 without retention. The broker host is `127.0.0.1` and the default port is 1883. The client receives the payload on standard input and reads an empty configuration. A failed publish or a five-second timeout exits with an error.

## Export selected snapshots

```sh
node device/sensors/cli.ts history \
  --fixture-root "$fixture_dir" \
  --fixture-root /tmp/another-synthetic-snapshot
```

Create each fixture separately and pass its directory explicitly. History accepts 1 to 32 roots and streams one JSON record per line in argument order. If a later fixture fails validation, the command exits with an error after any earlier records written to stdout. Fixture discovery and persistent collection are outside this workflow.

## Verification

```sh
node --test tests/sensor-export.test.mjs
./node_modules/.bin/tsc -p device/sensors/tsconfig.json
```

**Local result.** Synthetic tests exercise the filename allowlist, fallback statuses, input bounds, all output formats, and both HTTP routes through the CLI. An isolated Prometheus instance scraped a zero reading, omitted an invalid reading, and observed an updated fixture value. An isolated Mosquitto subscriber received the expected synthetic JSON at QoS 0. A later subscriber received no retained message.

Live sensor reads, polling, SQLite access, delivery of live samples, and storage require separate owner approval and physical validation. The next device gate is to verify the actual byte format, units, scale, cadence, and concurrent-read behavior on the scoped device before defining a live export contract.
