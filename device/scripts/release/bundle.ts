import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync,
  rmSync, rmdirSync, writeFileSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { basename, join } from 'node:path';

const hook = 'libairm-observe.so';
const agent = 'airm-bridge-agent';
const header = 'airm-bridge-release-v1\nmodel CGS2\nfirmware 4.5.6_0175\n';
const manifestPattern = /^stock-sha256 ([a-f0-9]{64})\nartifact ([a-f0-9]{64}) libairm-observe\.so\n(?:artifact ([a-f0-9]{64}) airm-bridge-agent\n)?$/u;
const signatureBytes = 64;
const manifestLimit = 1024;
const keyLimit = 16 * 1024;
const publicPemHeader = Buffer.from('-----BEGIN PUBLIC KEY-----');

function withFile<T>(path: string, read: (fd: number, status: Stats) => T): T {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Error(`Unable to open regular file ${basename(path)}`);
  }
  try {
    const status = fstatSync(fd);
    if (!status.isFile()) throw new Error(`Expected a regular file for ${basename(path)}`);
    return read(fd, status);
  } finally {
    closeSync(fd);
  }
}

function readMetadata(path: string, maximum: number, privateKey = false): Buffer {
  return withFile(path, (fd, status) => {
    if (privateKey && ((status.mode & 0o077) !== 0 || status.uid !== process.getuid?.())) {
      throw new Error('Release private key permissions must limit access to its owner');
    }
    if (status.size === 0 || status.size > maximum) throw new Error(`Invalid size for ${basename(path)}`);
    const bytes = Buffer.alloc(maximum + 1);
    const length = readSync(fd, bytes, 0, bytes.length, null);
    if (length !== status.size) throw new Error(`Unable to read stable metadata from ${basename(path)}`);
    return bytes.subarray(0, length);
  });
}

function loadKey(path: string, privateKey: boolean): KeyObject {
  const contents = readMetadata(path, keyLimit, privateKey);
  try {
    if (!privateKey && !contents.subarray(0, publicPemHeader.length).equals(publicPemHeader)) {
      throw new Error('Supply a PEM public key from a trusted source');
    }
    const key = privateKey ? createPrivateKey(contents) : createPublicKey(contents);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Release keys must use Ed25519');
    return key;
  } finally {
    contents.fill(0);
  }
}

function digestArtifact(path: string, output?: number): string {
  return withFile(path, (fd, status) => {
    if (status.size === 0) throw new Error(`Empty artifact ${basename(path)}`);
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let total = 0;
    let length = readSync(fd, buffer, 0, buffer.length, null);
    while (length !== 0) {
      total += length;
      if (total > status.size) throw new Error(`Artifact ${basename(path)} grew during reading`);
      const chunk = buffer.subarray(0, length);
      hash.update(chunk);
      if (output !== undefined) writeFileSync(output, chunk);
      length = readSync(fd, buffer, 0, buffer.length, null);
    }
    if (total !== status.size) throw new Error(`Artifact ${basename(path)} changed size during reading`);
    return hash.digest('hex');
  });
}

function createBundle(source: string, bundle: string, stockDigest: string, keyPath: string): void {
  if (!/^[a-f0-9]{64}$/u.test(stockDigest) || stockDigest.length !== 64) {
    throw new Error('Supply the approved stock application SHA-256 in lowercase hexadecimal');
  }
  const key = loadKey(keyPath, true);
  const names = [hook];
  if (lstatSync(join(source, agent), { throwIfNoEntry: false })) names.push(agent);
  mkdirSync(bundle, { mode: 0o700 });
  const created: string[] = [];
  function createFile<T>(name: string, write: (fd: number) => T): T {
    const path = join(bundle, name);
    const fd = openSync(path, 'wx', 0o600);
    created.push(path);
    try {
      return write(fd);
    } finally {
      closeSync(fd);
    }
  }
  try {
    let manifest = `${header}stock-sha256 ${stockDigest}\n`;
    for (const name of names) {
      const digest = createFile(name, (fd) => digestArtifact(join(source, name), fd));
      if (digest === stockDigest) throw new Error('The stock application cannot be included in the release');
      manifest += `artifact ${digest} ${name}\n`;
    }
    const bytes = Buffer.from(manifest, 'ascii');
    const signature = sign(null, bytes, key);
    createFile('manifest', (fd) => writeFileSync(fd, bytes));
    createFile('manifest.sig', (fd) => writeFileSync(fd, signature));
  } catch (error) {
    for (const path of created) rmSync(path, { force: true });
    rmdirSync(bundle);
    throw error;
  }
}

function verifyBundle(bundle: string, keyPath: string, expectedFingerprint: string): string {
  if (expectedFingerprint.length !== 64 || !/^[a-f0-9]+$/u.test(expectedFingerprint)) {
    throw new Error('Supply the trusted public key fingerprint as 64 lowercase hexadecimal characters');
  }
  if (!lstatSync(bundle).isDirectory()) throw new Error('Expected a regular bundle directory');
  const key = loadKey(keyPath, false);
  const fingerprint = createHash('sha256').update(key.export({ format: 'der', type: 'spki' })).digest('hex');
  if (fingerprint !== expectedFingerprint) throw new Error('Release public key fingerprint mismatch');
  const manifest = readMetadata(join(bundle, 'manifest'), manifestLimit);
  const signature = readMetadata(join(bundle, 'manifest.sig'), signatureBytes);
  if (signature.length !== signatureBytes || !verify(null, manifest, key, signature)) {
    throw new Error('Release manifest signature verification failed');
  }

  const text = manifest.toString('latin1');
  const contents = text.slice(header.length);
  const match = manifestPattern.exec(contents);
  if (!text.startsWith(header) || !match || match[0] !== contents || !match[1] || !match[2]) {
    throw new Error('Unsupported release manifest');
  }
  const [, stockDigest, hookDigest, agentDigest] = match;
  const artifacts: [name: string, digest: string][] = [[hook, hookDigest]];
  if (agentDigest !== undefined) artifacts.push([agent, agentDigest]);
  const expected = new Set(['manifest', 'manifest.sig', ...artifacts.map(([name]) => name)]);
  const entries = readdirSync(bundle);
  if (entries.length !== expected.size || entries.some((name) => !expected.has(name))) {
    throw new Error('Missing or unexpected entries in the release bundle');
  }
  for (const [name, digest] of artifacts) {
    if (digest === stockDigest) throw new Error('The stock application cannot be included in the release');
    if (digestArtifact(join(bundle, name)) !== digest) throw new Error(`Artifact digest mismatch for ${name}`);
  }
  return createHash('sha256').update(manifest).digest('hex');
}

try {
  const [action, first, second, third, fourth, ...extra] = process.argv.slice(2);
  if (action === 'create' && first && second && third && fourth && extra.length === 0) {
    createBundle(first, second, third, fourth);
  } else if (action === 'verify' && first && second && third !== undefined && fourth === undefined) {
    console.log(verifyBundle(first, second, third));
  } else {
    throw new Error('Usage: bundle.ts create BUILD_DIR BUNDLE STOCK_SHA256 PRIVATE_KEY | verify BUNDLE TRUSTED_PUBLIC_KEY TRUSTED_PUBLIC_KEY_SHA256');
  }
} catch (error) {
  const message = error instanceof Error ? error.message : 'Release bundle operation failed';
  console.error(`airm-bridge: ${message}`);
  process.exitCode = 1;
}
