import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, readSync,
  realpathSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  confirmStockLocationRollout, createLocationRollout, finishLocationRollout, startLocationRollout,
} from './location-rollout.ts';
import type { LocationRolloutState } from './location-rollout.ts';

const checkpointName = /^checkpoint-([0-9]{12})$/u;
const pendingName = /^\.pending-([0-9]{12})-[a-f0-9]{32}$/u;
const maximumSerial = 999_999_999_999;
const maximumBytes = 256;

function invalid(): never {
  throw new Error('Invalid location rollout journal');
}

function isFsError(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function privateDirectory(info: BigIntStats, owner: bigint): boolean {
  return info.isDirectory() && info.uid === owner && (info.mode & 0o7777n) === 0o700n;
}

function privateFile(info: BigIntStats, owner: bigint, filesystem: bigint): boolean {
  return info.isFile() && info.uid === owner && info.dev === filesystem && (info.mode & 0o7777n) === 0o600n;
}

function optionalStat(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (!isFsError(error, 'ENOENT')) throw error;
    return undefined;
  }
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function canonicalState(input: unknown): LocationRolloutState {
  if (input === null || typeof input !== 'object' || !('status' in input)) return invalid();
  let state: LocationRolloutState;
  if (input.status === 'stable' && 'activeRevision' in input && 'attemptedThrough' in input) {
    const { activeRevision, attemptedThrough } = input;
    if ((attemptedThrough !== 0 && !isRevision(attemptedThrough))
      || (activeRevision !== null && (!isRevision(activeRevision) || activeRevision !== attemptedThrough))) return invalid();
    state = { status: 'stable', activeRevision, attemptedThrough };
  } else if ((input.status === 'starting' || input.status === 'awaiting-stock')
    && 'revision' in input && isRevision(input.revision)) {
    state = { status: input.status, revision: input.revision };
  } else return invalid();
  if (!isDeepStrictEqual(input, state)) return invalid();
  return state;
}

function verifyTransition(before: LocationRolloutState, next: LocationRolloutState): void {
  let permitted: LocationRolloutState;
  if (next.status === 'starting') {
    permitted = startLocationRollout(before, { locationRevision: next.revision, weatherRevision: next.revision });
  } else if (next.status === 'awaiting-stock') {
    permitted = finishLocationRollout(before, next.revision, 'unresolved');
  } else if (next.activeRevision === null) {
    permitted = confirmStockLocationRollout(before, next.attemptedThrough);
  } else {
    permitted = finishLocationRollout(before, next.activeRevision, 'applied');
  }
  if (permitted === before || !isDeepStrictEqual(next, permitted)) invalid();
}

function readState(path: string, owner: bigint, filesystem: bigint, linked: (info: BigIntStats) => boolean): LocationRolloutState {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd, { bigint: true });
    const bytes = Buffer.alloc(maximumBytes + 1);
    if (!privateFile(info, owner, filesystem) || info.size <= 0n || info.size > maximumBytes || !linked(info)) return invalid();
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    const after = fstatSync(fd, { bigint: true });
    if (BigInt(length) !== info.size || after.size !== info.size || after.mtimeNs !== info.mtimeNs
      || !privateFile(after, owner, filesystem) || !linked(after)
      || !sameFile(after, lstatSync(path, { bigint: true }))) return invalid();
    const content = bytes.subarray(0, length);
    let parsed: unknown;
    try {
      parsed = JSON.parse(content.toString('utf8'));
    } catch {
      return invalid();
    }
    const state = canonicalState(parsed);
    if (!content.equals(Buffer.from(JSON.stringify(state) + '\n'))) return invalid();
    return state;
  } finally {
    closeSync(fd);
  }
}

function readJournal(directory: string, owner: bigint, filesystem: bigint): { serial: number; state: LocationRolloutState } {
  const checkpoints: string[] = [];
  const pending = new Map<string, string[]>();
  for (const name of readdirSync(directory)) {
    if (checkpointName.test(name)) {
      checkpoints.push(name);
      continue;
    }
    const serial = pendingName.exec(name)?.[1];
    if (!serial || serial === '000000000000') return invalid();
    const path = join(directory, name);
    const info = optionalStat(path);
    if (!info) continue;
    if (!privateFile(info, owner, filesystem) || info.nlink > 2n) return invalid();
    if (info.nlink === 2n) {
      const published = optionalStat(join(directory, `checkpoint-${serial}`));
      if (!published || !sameFile(info, published)) return invalid();
    }
    const names = pending.get(serial) ?? [];
    names.push(path);
    pending.set(serial, names);
  }

  let state = createLocationRollout();
  for (const [index, name] of checkpoints.sort().entries()) {
    const serial = String(index + 1).padStart(12, '0');
    if (name !== `checkpoint-${serial}`) return invalid();
    const path = join(directory, name);
    const next = readState(path, owner, filesystem, (info) => {
      if (info.nlink === 1n) return true;
      if (info.nlink !== 2n) return false;
      for (const scratch of pending.get(serial) ?? []) {
        const candidate = optionalStat(scratch);
        if (candidate && privateFile(candidate, owner, filesystem) && sameFile(info, candidate)) return true;
      }
      // Another writer may have retired its temporary link since fstat.
      const current = lstatSync(path, { bigint: true });
      return sameFile(info, current) && current.nlink === 1n;
    });
    verifyTransition(state, next);
    state = next;
  }
  return { serial: checkpoints.length, state };
}

function verifyAncestors(directory: string, owner: bigint): void {
  for (let path = dirname(directory); ; path = dirname(path)) {
    const info = lstatSync(path, { bigint: true });
    if (!info.isDirectory() || (info.uid !== 0n && info.uid !== owner)
      || ((info.mode & 0o022n) !== 0n && (info.mode & 0o1000n) === 0n)) invalid();
    if (dirname(path) === path) return;
  }
}

export function openLocationRolloutJournal(directory: string) {
  if (!process.getuid) return invalid();
  const owner = BigInt(process.getuid());
  const path = resolve(directory);
  if (realpathSync(path) !== path) return invalid();
  verifyAncestors(path, owner);
  const pinned = lstatSync(path, { bigint: true });
  if (!privateDirectory(pinned, owner)) return invalid();

  function withDirectory<T>(use: (anchor: string, fd: number) => T): T {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const info = fstatSync(fd, { bigint: true });
      if (!privateDirectory(info, owner) || !sameFile(pinned, info)) return invalid();
      const anchor = process.platform === 'linux' ? `/proc/self/fd/${fd}` : path;
      if (!sameFile(info, statSync(anchor, { bigint: true }))) return invalid();
      const result = use(anchor, fd);
      const named = lstatSync(path, { bigint: true });
      if (!privateDirectory(named, owner) || !sameFile(info, named)) return invalid();
      return result;
    } finally {
      closeSync(fd);
    }
  }

  function load(): LocationRolloutState {
    return withDirectory((anchor) => readJournal(anchor, owner, pinned.dev).state);
  }

  function persist(expected: LocationRolloutState, next: LocationRolloutState): void {
    const state = canonicalState(next);
    withDirectory((anchor, directoryFd) => {
      const current = readJournal(anchor, owner, pinned.dev);
      if (!isDeepStrictEqual(current.state, expected)) throw new Error('Location rollout checkpoint changed');
      verifyTransition(current.state, state);
      if (current.serial === maximumSerial) return invalid();
      const serial = String(current.serial + 1).padStart(12, '0');
      const temporary = join(anchor, `.pending-${serial}-${randomBytes(16).toString('hex')}`);
      const published = join(anchor, `checkpoint-${serial}`);
      const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        try {
          if (!privateFile(fstatSync(fd, { bigint: true }), owner, pinned.dev)) return invalid();
          writeFileSync(fd, JSON.stringify(state) + '\n', 'utf8');
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        try {
          linkSync(temporary, published);
        } catch (error) {
          if (isFsError(error, 'EEXIST')) throw new Error('Location rollout checkpoint changed');
          throw error;
        }
      } finally {
        unlinkSync(temporary);
        fsyncSync(directoryFd);
      }
    });
  }

  return { load, persist };
}
