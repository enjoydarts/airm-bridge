import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const script = fileURLToPath(new URL('../device/scripts/release/release.sh', import.meta.url));
const bundleScript = fileURLToPath(new URL('../device/scripts/release/bundle.ts', import.meta.url));
const shell = process.env.AIRM_RELEASE_TEST_SHELL ?? '/bin/sh';
const model = 'CGS2';
const firmware = '4.5.6_0175';
const stock = 'synthetic stock application\n';
const hook = 'libairm-observe.so';
const agent = 'airm-bridge-agent';

function sha256(contents) {
  return createHash('sha256').update(contents).digest('hex');
}

function setup(t, name = 'device') {
  const workspace = mkdtempSync(join(tmpdir(), 'airm-release-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const root = join(workspace, name);
  const stockFile = join(root, 'oem/bin/QingSnow2App');
  const firmwareFile = join(root, 'oem/etc/os-release');
  const config = join(root, 'userdata/etc/setting.ini');
  const watchdog = join(root, 'oem/bin/watchdog.sh');
  const ota = join(root, 'userdata/etc/ota-state');
  mkdirSync(join(root, 'oem/bin'), { recursive: true });
  mkdirSync(join(root, 'oem/etc'), { recursive: true });
  mkdirSync(join(root, 'userdata/etc'), { recursive: true });
  writeFileSync(stockFile, stock);
  writeFileSync(firmwareFile, `ID=synthetic-cgs2\nCLEARGRASS_VERSION=${firmware}\n`, { mode: 0o644 });
  writeFileSync(config, 'private test setting');
  writeFileSync(watchdog, 'stock watchdog');
  writeFileSync(ota, 'stock OTA metadata');
  return {
    workspace, root, stockFile, firmwareFile, config, watchdog, ota,
    managed: join(root, 'userdata/custom/airm-bridge'),
  };
}

function bundle(workspace, label, { files = { [hook]: label }, stockContents = stock } = {}) {
  const directory = join(workspace, label);
  mkdirSync(directory);
  const lines = [
    'airm-bridge-release-v1',
    `model ${model}`,
    `firmware ${firmware}`,
    `stock-sha256 ${sha256(stockContents)}`,
  ];
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(directory, name), contents);
    lines.push(`artifact ${sha256(contents)} ${name}`);
  }
  const manifest = lines.join('\n') + '\n';
  writeFileSync(join(directory, 'manifest'), manifest);
  return { directory, digest: sha256(manifest) };
}

function run(...args) {
  const shellArgs = shell.endsWith('/busybox') ? ['sh'] : [];
  const result = spawnSync(shell, [...shellArgs, script, ...args], { encoding: 'utf8', timeout: 3000 });
  assert.ifError(result.error);
  return result;
}

function install(device, release, options = {}) {
  return run('install', device.root, options.model ?? model, options.firmware ?? firmware,
    release.directory, options.digest ?? release.digest);
}

function success(result) {
  assert.equal(result.status, 0, result.stderr);
}

function failure(result, message) {
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, message);
}

function assertState(device, current, previous = '') {
  assert.equal(readFileSync(join(device.managed, 'state'), 'utf8'),
    `enabled=false\ncurrent=${current.digest}\nprevious=${previous}\n`);
}

function assertMode(path, expected) {
  assert.equal(statSync(path).mode & 0o777, expected, path);
}

function prepareSignedBundle(t) {
  const device = setup(t);
  const artifacts = join(device.workspace, 'build');
  const directory = join(device.workspace, 'signed');
  const secret = join(device.workspace, 'release-key.pem');
  const trusted = join(device.workspace, 'release-public.pem');
  const keys = generateKeyPairSync('ed25519');
  mkdirSync(artifacts);
  writeFileSync(secret, keys.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  writeFileSync(trusted, keys.publicKey.export({ format: 'pem', type: 'spki' }));
  writeFileSync(join(artifacts, hook), Buffer.alloc(130_000, 0x41));
  const fingerprint = sha256(keys.publicKey.export({ format: 'der', type: 'spki' }));
  return { device, artifacts, directory, secret, trusted, keys, fingerprint };
}

function bundleCommand(...args) {
  const result = spawnSync(process.execPath, [bundleScript, ...args], { encoding: 'utf8', timeout: 3000 });
  assert.ifError(result.error);
  return result;
}

function createBundle(fixture, output = fixture.directory) {
  return bundleCommand('create', fixture.artifacts, output, sha256(stock), fixture.secret);
}

test('a verified Ed25519 bundle supplies the digest for a disabled staged install', (t) => {
  const fixture = prepareSignedBundle(t);
  const { artifacts, directory, device, trusted, secret, fingerprint } = fixture;
  writeFileSync(join(artifacts, agent), 'optional synthetic agent');
  writeFileSync(join(artifacts, 'QingSnow2App'), stock);
  writeFileSync(join(artifacts, 'device-token.txt'), 'synthetic secret');
  success(createBundle(fixture));
  assert.deepEqual(readdirSync(directory).sort(), [agent, hook, 'manifest', 'manifest.sig'].sort());

  const manifest = readFileSync(join(directory, 'manifest'));
  const verified = bundleCommand('verify', directory, trusted, fingerprint);
  success(verified);
  const digest = sha256(manifest);
  assert.equal(verified.stdout, `${digest}\n`);

  // Check the shell installer still verifies the staged bytes after host verification.
  writeFileSync(join(directory, hook), 'changed after bundle verification');
  failure(install(device, { directory, digest }), /Artifact digest mismatch/);
  writeFileSync(join(directory, hook), readFileSync(join(artifacts, hook)));
  success(install(device, { directory, digest }));
  assertState(device, { digest });
  const installed = join(device.managed, 'releases', digest);
  assert.deepEqual(readFileSync(join(installed, 'lib', hook)), readFileSync(join(artifacts, hook)));
  assert.equal(readFileSync(join(installed, 'bin', agent), 'utf8'), 'optional synthetic agent');

  const second = join(device.workspace, 'second');
  success(bundleCommand('create', artifacts, second, sha256(stock), secret));
  assert.deepEqual(readFileSync(join(second, 'manifest')), manifest);
  assert.deepEqual(readFileSync(join(second, 'manifest.sig')), readFileSync(join(directory, 'manifest.sig')));
});

test('verification rejects a different key and changes to the signed metadata or payload', (t) => {
  const fixture = prepareSignedBundle(t);
  const { directory, device, trusted, fingerprint } = fixture;
  success(createBundle(fixture));
  const different = join(device.workspace, 'different.pem');
  const { publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(different, publicKey.export({ format: 'pem', type: 'spki' }));
  for (const key of [different, fixture.secret]) {
    const result = bundleCommand('verify', directory, key, fingerprint);
    failure(result, /fingerprint mismatch|public key/iu);
    assert.equal(result.stdout, '');
  }
  const path = join(directory, 'manifest');
  const manifest = readFileSync(path);
  writeFileSync(path, Buffer.concat([manifest, Buffer.from('extra\n')]));
  failure(bundleCommand('verify', directory, trusted, fingerprint), /signature/iu);
  writeFileSync(path, manifest);
  writeFileSync(join(directory, hook), 'modified content');
  failure(bundleCommand('verify', directory, trusted, fingerprint), /artifact.*digest/iu);
});

test('verification requires the independently trusted public key fingerprint', (t) => {
  const fixture = prepareSignedBundle(t);
  const { device, directory, trusted, fingerprint } = fixture;
  success(createBundle(fixture));

  const other = generateKeyPairSync('ed25519');
  const otherPem = join(device.workspace, 'other-public.pem');
  const otherFingerprint = sha256(other.publicKey.export({ format: 'der', type: 'spki' }));
  writeFileSync(otherPem, other.publicKey.export({ format: 'pem', type: 'spki' }));
  const manifest = readFileSync(join(directory, 'manifest'));
  writeFileSync(join(directory, 'manifest.sig'), sign(null, manifest, other.privateKey));

  const mismatch = bundleCommand('verify', directory, otherPem, fingerprint);
  failure(mismatch, /public key fingerprint mismatch/iu);
  assert.equal(mismatch.stdout, '');
  success(bundleCommand('verify', directory, otherPem, otherFingerprint));

  const omitted = bundleCommand('verify', directory, trusted);
  failure(omitted, /TRUSTED_PUBLIC_KEY_SHA256/u);
  assert.equal(omitted.stdout, '');
  for (const malformed of ['', 'A'.repeat(64), 'g'.repeat(64), `${fingerprint}\n`]) {
    const result = bundleCommand('verify', directory, otherPem, malformed);
    failure(result, /fingerprint.*lowercase hexadecimal/iu);
    assert.equal(result.stdout, '');
  }
});

test('verification rejects signed unsupported manifests and unexpected bundle entries', (t) => {
  const fixture = prepareSignedBundle(t);
  const { directory, keys, trusted, fingerprint } = fixture;
  success(createBundle(fixture));
  const path = join(directory, 'manifest');
  const signature = join(directory, 'manifest.sig');
  const manifest = readFileSync(path, 'utf8');
  const unsupported = Buffer.from(manifest.replace(firmware, '9.9.9_0000'));
  writeFileSync(path, unsupported);
  writeFileSync(signature, sign(null, unsupported, keys.privateKey));
  failure(bundleCommand('verify', directory, trusted, fingerprint), /unsupported.*manifest/iu);
  writeFileSync(path, manifest);
  writeFileSync(signature, sign(null, Buffer.from(manifest), keys.privateKey));
  writeFileSync(join(directory, 'extra'), 'not declared');
  failure(bundleCommand('verify', directory, trusted, fingerprint), /unexpected.*bundle/iu);
});

test('bundle creation preserves existing paths and refuses symlinks, exposed keys, and renamed stock', (t) => {
  const fixture = prepareSignedBundle(t);
  const { artifacts, directory, secret } = fixture;
  mkdirSync(directory);
  writeFileSync(join(directory, 'existing'), 'keep');
  failure(createBundle(fixture), /already exists/iu);
  assert.equal(readFileSync(join(directory, 'existing'), 'utf8'), 'keep');
  rmSync(directory, { recursive: true });

  chmodSync(secret, 0o644);
  failure(createBundle(fixture), /private key.*permissions/iu);
  chmodSync(secret, 0o600);
  rmSync(join(artifacts, hook));
  symlinkSync(fixture.device.stockFile, join(artifacts, hook));
  failure(createBundle(fixture), /regular file/iu);
  assert.equal(existsSync(directory), false);

  rmSync(join(artifacts, hook));
  writeFileSync(join(artifacts, hook), stock);
  failure(createBundle(fixture), /stock application/iu);
  assert.equal(existsSync(directory), false);
});

test('stages only the declared files with private modes and a disabled selector', (t) => {
  const device = setup(t);
  const release = bundle(device.workspace, 'first', {
    files: { [hook]: 'synthetic shared library', [agent]: 'synthetic executable' },
  });
  writeFileSync(join(release.directory, 'extra'), 'outside the payload allowlist');
  chmodSync(join(release.directory, hook), 0o777);
  chmodSync(join(release.directory, agent), 0o777);

  success(install(device, release));
  assertState(device, release);
  const installed = join(device.managed, 'releases', release.digest);
  assert.deepEqual(readdirSync(installed).sort(), ['bin', 'lib', 'manifest']);
  assert.equal(readFileSync(join(installed, 'lib', hook), 'utf8'), 'synthetic shared library');
  assert.equal(readFileSync(join(installed, 'bin', agent), 'utf8'), 'synthetic executable');
  for (const directory of [device.managed, join(device.managed, 'releases'), installed,
    join(installed, 'lib'), join(installed, 'bin')]) assertMode(directory, 0o700);
  for (const file of [join(device.managed, 'state'), join(installed, 'manifest'),
    join(installed, 'lib', hook)]) assertMode(file, 0o600);
  assertMode(join(installed, 'bin', agent), 0o700);
  assert.equal(readFileSync(device.stockFile, 'utf8'), stock);
  assert.equal(readFileSync(device.config, 'utf8'), 'private test setting');
  assert.equal(readFileSync(device.watchdog, 'utf8'), 'stock watchdog');
  assert.equal(readFileSync(device.ota, 'utf8'), 'stock OTA metadata');
});

test('rejects unknown model, firmware, and stock binary', (t) => {
  const device = setup(t);
  const release = bundle(device.workspace, 'first');
  failure(install(device, release, { model: 'CGS1' }), /Unsupported device model/);
  failure(install(device, release, { firmware: '4.5.7_0175' }), /Unsupported firmware/);
  writeFileSync(device.stockFile, 'synthetic OTA changed the application');
  failure(install(device, release), /Stock application digest mismatch/);
  assert.equal(existsSync(device.managed), false);
});

test('checks stock firmware metadata before staging, even when the stock application hash matches', (t) => {
  const device = setup(t);
  const release = bundle(device.workspace, 'first');
  for (const metadata of [
    'CLEARGRASS_VERSION=4.5.7_0175\n',
    `CLEARGRASS_VERSION=${firmware}\nCLEARGRASS_VERSION=4.5.7_0175\n`,
    `CLEARGRASS_VERSION=${firmware}\nCLEARGRASS_VERSION=${firmware}\n`,
    'ID=missing-version\n',
    `CLEARGRASS_VERSION=${firmware}\u0000unknown\n`,
    `CLEARGRASS_VERSION=${firmware}\n${'x'.repeat(4096)}\n`,
  ]) {
    writeFileSync(device.firmwareFile, metadata);
    failure(install(device, release), /firmware metadata|firmware version/);
    assert.equal(existsSync(join(device.root, 'userdata/custom')), false);
  }
  rmSync(device.firmwareFile);
  failure(install(device, release), /firmware metadata/);
  const external = join(device.workspace, 'outside-release');
  const quotedRelease = `ID=synthetic-cgs2\nCLEARGRASS_VERSION="${firmware}"\n`;
  writeFileSync(external, quotedRelease);
  symlinkSync(external, device.firmwareFile);
  failure(install(device, release), /firmware metadata/);
  assert.equal(readFileSync(external, 'utf8'), quotedRelease);
  rmSync(device.firmwareFile);
  writeFileSync(device.firmwareFile, quotedRelease, { mode: 0o666 });
  chmodSync(device.firmwareFile, 0o666);
  failure(install(device, release), /firmware metadata/);
  chmodSync(device.firmwareFile, process.getuid?.() === 0 && process.getgid?.() === 0 ? 0o664 : 0o644);
  success(install(device, release));
  assertState(device, release);
});

test('resolves device and bundle paths without silently dropping a trailing newline', (t) => {
  const device = setup(t, 'device\n');
  const release = bundle(device.workspace, 'bundle\n');
  success(install(device, release));
  assertState(device, release);
  success(run('uninstall', device.root));
  assert.equal(existsSync(device.managed), false);
});

test('rejects an unpinned manifest, unknown or duplicate artifact names, and changed payload', (t) => {
  const device = setup(t);
  const release = bundle(device.workspace, 'first');
  failure(install(device, release, { digest: '0'.repeat(64) }), /Manifest digest mismatch/);
  const unknown = bundle(device.workspace, 'unknown', { files: { [hook]: 'lab', 'stock.bin': 'unknown' } });
  failure(install(device, unknown), /Unsupported artifact name/);

  const manifestFile = join(release.directory, 'manifest');
  const original = readFileSync(manifestFile, 'utf8');
  const duplicate = original + `artifact ${sha256('first')} ${hook}\n`;
  writeFileSync(manifestFile, duplicate);
  failure(install(device, release, { digest: sha256(duplicate) }), /Duplicate artifact/);
  const wrongFirmware = original.replace(firmware, '9.9.9_0000');
  writeFileSync(manifestFile, wrongFirmware);
  failure(install(device, release, { digest: sha256(wrongFirmware) }), /Invalid manifest firmware/);
  writeFileSync(manifestFile, original);
  writeFileSync(join(release.directory, hook), 'modified content');
  failure(install(device, release), /Artifact digest mismatch/);
  assert.equal(existsSync(join(device.managed, 'state')), false);
  assert.equal(existsSync(join(device.managed, '.lock')), false);
});

test('does not publish a failed update, allows retry, and rolls back atomically', (t) => {
  const device = setup(t);
  const first = bundle(device.workspace, 'first');
  const second = bundle(device.workspace, 'second');
  success(install(device, first));
  assertState(device, first);
  failure(run('rollback', device.root, model, firmware), /No previous release/);

  writeFileSync(join(second.directory, hook), 'broken update');
  failure(install(device, second), /Artifact digest mismatch/);
  assertState(device, first);
  assert.deepEqual(readdirSync(join(device.managed, 'releases')), [first.digest]);
  writeFileSync(join(second.directory, hook), 'second');
  success(install(device, second));
  assertState(device, second, first.digest);
  success(install(device, second));
  assertState(device, second, first.digest);
  success(run('rollback', device.root, model, firmware));
  assertState(device, first, second.digest);
  success(run('rollback', device.root, model, firmware));
  assertState(device, second, first.digest);
});

test('refuses rollback when the saved release or current stock has changed', (t) => {
  const device = setup(t);
  const first = bundle(device.workspace, 'first');
  const second = bundle(device.workspace, 'second');
  success(install(device, first));
  success(install(device, second));
  writeFileSync(device.stockFile, 'changed stock');
  failure(run('rollback', device.root, model, firmware), /Stock application digest mismatch/);
  writeFileSync(device.stockFile, stock);
  writeFileSync(join(device.managed, 'releases', first.digest, 'lib', hook), 'changed release');
  failure(run('rollback', device.root, model, firmware), /Artifact digest mismatch/);
  assertState(device, second, first.digest);
});

test('refuses rollback after a firmware-only update and keeps uninstall available', (t) => {
  const device = setup(t);
  const first = bundle(device.workspace, 'first');
  const second = bundle(device.workspace, 'second');
  success(install(device, first));
  success(install(device, second));
  const nextFirmware = 'CLEARGRASS_VERSION="4.5.7_0175"\n';
  writeFileSync(device.firmwareFile, nextFirmware);
  failure(run('rollback', device.root, model, firmware), /firmware version/);
  assertState(device, second, first.digest);
  assert.equal(readFileSync(device.stockFile, 'utf8'), stock);
  success(run('uninstall', device.root));
  assert.equal(existsSync(device.managed), false);
  assert.equal(readFileSync(device.firmwareFile, 'utf8'), nextFirmware);
  assert.equal(readFileSync(device.stockFile, 'utf8'), stock);
  assert.equal(readFileSync(device.ota, 'utf8'), 'stock OTA metadata');
});

test('keeps a held lock and refuses symlinked bundle and managed paths', (t) => {
  const device = setup(t);
  const release = bundle(device.workspace, 'first');
  mkdirSync(join(device.root, 'userdata/custom'));
  const external = join(device.workspace, 'external');
  mkdirSync(external);
  rmSync(join(device.root, 'userdata/custom'), { recursive: true });
  symlinkSync(external, join(device.root, 'userdata/custom'));
  failure(install(device, release), /Invalid device data directory/);
  assert.deepEqual(readdirSync(external), []);
  rmSync(join(device.root, 'userdata/custom'));
  mkdirSync(join(device.root, 'userdata/custom'));
  symlinkSync(external, device.managed);
  failure(install(device, release), /Invalid managed directory/);
  failure(run('uninstall', device.root), /Invalid managed directory/);
  assert.deepEqual(readdirSync(external), []);
  rmSync(device.managed);

  const payload = join(release.directory, hook);
  const target = join(external, 'untouched');
  rmSync(payload);
  writeFileSync(target, 'first');
  symlinkSync(target, payload);
  failure(install(device, release), /Invalid artifact source/);
  rmSync(payload);
  writeFileSync(payload, 'first');
  success(install(device, release));

  const lock = join(device.managed, '.lock');
  mkdirSync(lock);
  failure(install(device, release), /Another release operation/);
  failure(run('uninstall', device.root), /Another release operation/);
  assert.equal(existsSync(lock), true);
  assertState(device, release);
});

test('recovers a killed staging transaction after all release processes exit', {
  skip: process.platform !== 'linux' || spawnSync('flock', ['--help']).error !== undefined,
}, async (t) => {
  const device = setup(t);
  const first = bundle(device.workspace, 'first');
  const second = bundle(device.workspace, 'second');
  success(install(device, first));
  const note = join(device.managed, 'operator-notes');
  writeFileSync(note, 'preserve this file');
  const tools = join(device.workspace, 'tools');
  const paused = join(device.workspace, 'ready');
  mkdirSync(tools);
  writeFileSync(join(tools, 'cp'), `#!/bin/sh
case "$2" in
    */stage/lib/libairm-observe.so)
        printf 'staging\n' > "$AIRM_RELEASE_TEST_READY"
        exec /bin/sleep 60 ;;
esac
exec /bin/cp "$@"
`, { mode: 0o700 });

  const shellArgs = shell.endsWith('/busybox') ? ['sh'] : [];
  const child = spawn(shell, [...shellArgs, script, 'install', device.root, model, firmware,
    second.directory, second.digest], {
    detached: true, stdio: 'ignore',
    env: { ...process.env, AIRM_RELEASE_TEST_READY: paused, PATH: `${tools}:${process.env.PATH}` },
  });
  const exited = once(child, 'exit');
  try {
    for (let attempt = 0; attempt < 100 && !existsSync(paused); attempt++) await delay(20);
    assert.equal(existsSync(paused), true, 'installer reached its private staging directory');
    assertState(device, first);
    failure(install(device, second), /Another release operation/);
    failure(run('uninstall', device.root), /Another release operation/);
    assert.equal(child.kill('SIGKILL'), true);
    await exited;
    failure(install(device, second), /Another release operation/);
  } finally {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    await exited;
  }
  assertState(device, first);

  let retried = install(device, second);
  for (let attempt = 0; attempt < 10 && /Another release operation/u.test(retried.stderr); attempt++) {
    await delay(20);
    retried = install(device, second);
  }
  success(retried);
  assertState(device, second, first.digest);
  assert.equal(lstatSync(join(device.managed, '.lock'), { throwIfNoEntry: false }), undefined);
  assert.equal(existsSync(join(device.managed, '.release-transaction')), false);
  success(run('rollback', device.root, model, firmware));
  assertState(device, first, second.digest);
  success(run('uninstall', device.root));
  assert.equal(readFileSync(note, 'utf8'), 'preserve this file');
  assert.equal(readFileSync(device.stockFile, 'utf8'), stock);
  assert.equal(readFileSync(device.ota, 'utf8'), 'stock OTA metadata');
});

test('preserves an unrecognized transaction directory', {
  skip: process.platform !== 'linux' || spawnSync('flock', ['--help']).error !== undefined,
}, (t) => {
  const device = setup(t);
  const release = bundle(device.workspace, 'first');
  success(install(device, release));
  const unowned = join(device.managed, '.release-transaction');
  mkdirSync(unowned, { mode: 0o700 });
  const note = join(unowned, 'notes');
  writeFileSync(note, 'unowned transaction directory');
  failure(install(device, release), /Unrecognized release transaction/);
  assert.equal(readFileSync(note, 'utf8'), 'unowned transaction directory');
  rmSync(note);
  const ownerRecord = join(unowned, 'pid');
  writeFileSync(ownerRecord, 'unowned record');
  symlinkSync('.release-transaction\n', join(device.managed, '.lock'));
  failure(install(device, release), /Another release operation/);
  assert.equal(readFileSync(ownerRecord, 'utf8'), 'unowned record');
  assertState(device, release);
});

test('preserves unowned files inside the managed directory and a release tree', (t) => {
  const device = setup(t);
  const release = bundle(device.workspace, 'first');
  success(install(device, release));
  const releaseDirectory = join(device.managed, 'releases', release.digest);
  const note = join(releaseDirectory, 'lib', 'notes');
  writeFileSync(note, 'user note');
  const existingDirectory = join(device.managed, 'releases', '0'.repeat(64));
  mkdirSync(existingDirectory, { mode: 0o700 });
  writeFileSync(join(existingDirectory, 'manifest'), 'unowned');

  success(run('uninstall', device.root));
  assert.equal(existsSync(join(device.managed, 'state')), false);
  assert.equal(existsSync(join(releaseDirectory, 'lib', hook)), false);
  assert.equal(readFileSync(note, 'utf8'), 'user note');
  assert.equal(readFileSync(join(existingDirectory, 'manifest'), 'utf8'), 'unowned');
});

test('retains only the current and previous releases after a successful third update', (t) => {
  const device = setup(t);
  const first = bundle(device.workspace, 'first');
  const second = bundle(device.workspace, 'second');
  const third = bundle(device.workspace, 'third');
  success(install(device, first));
  success(install(device, second));
  success(install(device, third));
  assertState(device, third, second.digest);
  assert.deepEqual(readdirSync(join(device.managed, 'releases')).sort(),
    [second.digest, third.digest].sort());
});

test('uninstalls after a stock update while preserving user files and unowned directories', (t) => {
  const device = setup(t);
  const release = bundle(device.workspace, 'first');
  const sibling = join(device.root, 'userdata/custom/other-service');
  mkdirSync(sibling, { recursive: true });
  mkdirSync(device.managed, { mode: 0o700 });
  const unknown = join(device.managed, 'my-settings');
  writeFileSync(unknown, 'unowned preexisting configuration');
  failure(run('uninstall', device.root), /Unrecognized managed directory/);
  failure(install(device, release), /Unrecognized managed directory/);
  rmSync(unknown);
  success(run('uninstall', device.root));
  assert.equal(existsSync(device.managed), true);

  success(install(device, release));
  writeFileSync(unknown, 'user-managed configuration');
  writeFileSync(device.stockFile, 'new OTA application');
  success(run('uninstall', device.root));
  assert.equal(existsSync(join(device.managed, 'state')), false);
  assert.equal(existsSync(join(device.managed, 'releases', release.digest)), false);
  assert.equal(existsSync(sibling), true);
  assert.equal(readFileSync(unknown, 'utf8'), 'user-managed configuration');
  assert.equal(readFileSync(device.config, 'utf8'), 'private test setting');
  assert.equal(readFileSync(device.watchdog, 'utf8'), 'stock watchdog');
  assert.equal(readFileSync(device.ota, 'utf8'), 'stock OTA metadata');
  assert.equal(readFileSync(device.stockFile, 'utf8'), 'new OTA application');
  success(run('uninstall', device.root));
  rmSync(unknown);
  success(run('uninstall', device.root));
  assert.equal(existsSync(device.managed), false);
  success(run('uninstall', device.root));
});
