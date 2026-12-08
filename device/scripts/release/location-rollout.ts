export type LocationRolloutState =
  | Readonly<{ status: 'stable'; activeRevision: number | null; attemptedThrough: number }>
  | Readonly<{ status: 'starting'; revision: number }>
  | Readonly<{ status: 'awaiting-stock'; revision: number }>;

export type LocationRevisionSnapshot = Readonly<{ locationRevision: number; weatherRevision: number }>;
export type LocationRolloutOutcome = 'applied' | 'failed' | 'unresolved';
export type LocationRolloutOperations = {
  /** Atomically replace the matching persisted state. Reject a mismatch and resolve only after durable storage. */
  persist(expected: LocationRolloutState, next: LocationRolloutState): void | Promise<void>;
  launch(expectedRevision: number): LocationRolloutOutcome | Promise<LocationRolloutOutcome>;
};

function isRevision(revision: number): boolean {
  return Number.isSafeInteger(revision) && revision > 0;
}

export function createLocationRollout(activeRevision: number | null = null): LocationRolloutState {
  if (activeRevision !== null && !isRevision(activeRevision)) throw new RangeError('Invalid active location revision');
  return { status: 'stable', activeRevision, attemptedThrough: activeRevision ?? 0 };
}

export function startLocationRollout(state: LocationRolloutState, snapshot: LocationRevisionSnapshot): LocationRolloutState {
  const { locationRevision, weatherRevision } = snapshot;
  if (state.status !== 'stable' || !isRevision(locationRevision) || locationRevision !== weatherRevision
      || locationRevision <= state.attemptedThrough) return state;
  return { status: 'starting', revision: locationRevision };
}

export function finishLocationRollout(
  state: LocationRolloutState, revision: number, outcome: LocationRolloutOutcome,
): LocationRolloutState {
  if (state.status !== 'starting' || state.revision !== revision) return state;
  if (outcome === 'applied') return { status: 'stable', activeRevision: revision, attemptedThrough: revision };
  return { status: 'awaiting-stock', revision };
}

/** Use after taking the controller lock, when the previous launcher can no longer act. */
export function recoverInterruptedLocationRollout(state: LocationRolloutState): LocationRolloutState {
  return state.status === 'starting' ? { status: 'awaiting-stock', revision: state.revision } : state;
}

export async function runLocationRollout(
  state: LocationRolloutState, snapshot: LocationRevisionSnapshot, operations: LocationRolloutOperations,
): Promise<LocationRolloutState> {
  const starting = startLocationRollout(state, snapshot);
  if (starting === state || starting.status !== 'starting') return state;

  await operations.persist(state, starting);
  let outcome: LocationRolloutOutcome;
  try {
    outcome = await operations.launch(starting.revision);
  } catch {
    outcome = 'unresolved';
  }
  const finished = finishLocationRollout(starting, starting.revision, outcome);
  await operations.persist(starting, finished);
  return finished;
}

export function confirmStockLocationRollout(state: LocationRolloutState, revision: number): LocationRolloutState {
  if (state.status !== 'awaiting-stock' || state.revision !== revision) return state;
  // Retain the attempt boundary after confirmed recovery so the same revision cannot restart.
  return { status: 'stable', activeRevision: null, attemptedThrough: revision };
}
