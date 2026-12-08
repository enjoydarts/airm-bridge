import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const lock = fileURLToPath(new URL('../device/scripts/release/location-rollout-lock.sh', import.meta.url));
const linux = { skip: process.platform !== 'linux' };

function workspace(t) {
  const path = mkdtempSync(join(realpathSync(tmpdir()), 'airm-rollout-lock-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function invoke(directory, ...command) {
  return spawnSync('/bin/sh', [lock, directory, '--', ...command], { encoding: 'utf8' });
}

async function until(check) {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    if (check()) return;
    await setTimeout(20);
  }
  assert.fail('Timed out waiting for fixture');
}

test('runs a command under one private directory lock and returns its status', linux, (t) => {
  const path = workspace(t);
  const result = invoke(path, '/bin/sh', '-c', 'printf "fixture-ran\\n"; exit 17');
  assert.equal(result.status, 17);
  assert.equal(result.stdout, 'fixture-ran\n');
  assert.equal(invoke(path, '/bin/sh', '-c', 'exit 0').status, 0);
});

test('refuses nonprivate, missing, symlinked and untrusted parent directories before executing', linux, (t) => {
  const path = workspace(t);
  const symlink = join(path, 'symlink');
  const permissive = join(path, 'permissive');
  const parent = join(path, 'shared');
  const nested = join(parent, 'nested');
  symlinkSync(path, symlink);
  mkdirSync(permissive, { mode: 0o755 });
  mkdirSync(parent);
  chmodSync(parent, 0o777);
  mkdirSync(nested, { mode: 0o700 });
  for (const directory of [symlink, permissive, join(path, 'missing'), nested]) {
    const result = invoke(directory, '/bin/sh', '-c', 'printf "fixture-ran\\n"');
    assert.equal(result.status, 64);
    assert.equal(result.stdout, '');
  }
});

test('a surviving child inherits FD 8 from Node and keeps the lock while using FD 9 separately',
  { ...linux, timeout: 7000 }, async (t) => {
    const path = workspace(t);
    const release = join(path, 'release');
    const ready = join(path, 'ready');
    const installerFile = join(path, 'fixture-fd9');
    writeFileSync(installerFile, 'fixture fd 9\n', { mode: 0o600 });
    const alive = `
      const assert = require('node:assert/strict');
      const { existsSync, fstatSync, readFileSync, writeFileSync } = require('node:fs');
      const [ready, release] = process.argv.slice(1);
      assert(fstatSync(8).isDirectory());
      assert.equal(readFileSync(9, 'utf8'), 'fixture fd 9\\n');
      writeFileSync(ready, 'ready');
      setInterval(() => { if (existsSync(release)) process.exit(0); }, 20);
      setTimeout(() => process.exit(1), 4500);
    `;
    const controllerSource = `
      const { spawn } = require('node:child_process');
      const [installerFile, ...args] = process.argv.slice(1);
      const stdio = Array(9).fill('ignore');
      stdio[8] = 8;
      const child = spawn('/bin/sh', ['-c', 'exec 9< "$1"; shift; exec "$@"', 'fixture', installerFile,
        process.execPath, '-e', ...args], { stdio });
      child.on('exit', (code) => process.exit(code ?? 1));
    `;
    const controller = spawn('/bin/sh', [lock, path, '--', process.execPath, '-e', controllerSource,
      installerFile, alive, ready, release], { stdio: 'ignore' });
    const exited = once(controller, 'exit');
    t.after(async () => {
      controller.kill('SIGKILL');
      if (existsSync(path)) writeFileSync(release, 'release');
      await exited;
    });
    await until(() => existsSync(ready) || controller.exitCode !== null || controller.signalCode !== null);
    assert.ok(existsSync(ready), 'The controller exited before readiness');
    controller.kill('SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);

    const refused = invoke(path, '/bin/sh', '-c', 'printf "fixture-ran\\n"');
    assert.equal(refused.status, 75);
    assert.equal(refused.stdout, '');
    writeFileSync(release, 'release');
    await until(() => invoke(path, '/bin/sh', '-c', 'exit 0').status === 0);
  });
