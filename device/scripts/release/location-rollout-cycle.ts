import type { openLocationRolloutJournal } from './location-rollout-journal.ts';
import {
  confirmStockLocationRollout, recoverInterruptedLocationRollout, runLocationRollout,
} from './location-rollout.ts';
import type { LocationRevisionSnapshot, LocationRolloutOperations, LocationRolloutState } from './location-rollout.ts';

type LocationRolloutCycleOperations = Pick<LocationRolloutOperations, 'launch'> & {
  read(afterRevision: number): LocationRevisionSnapshot | null | Promise<LocationRevisionSnapshot | null>;
  verifyStock(expectedRevision: number): boolean | Promise<boolean>;
};

/** Run one cycle while holding the controller lock shared by launch and recovery. */
export async function runLocationRolloutCycle(
  journal: ReturnType<typeof openLocationRolloutJournal>,
  operations: LocationRolloutCycleOperations,
): Promise<LocationRolloutState> {
  const current = journal.load();
  if (current.status === 'stable') {
    const snapshot = await operations.read(current.attemptedThrough);
    if (snapshot === null) return current;
    return runLocationRollout(current, snapshot, {
      persist: journal.persist,
      launch: operations.launch,
    });
  }

  const recovering = recoverInterruptedLocationRollout(current);
  if (recovering.status !== 'awaiting-stock') throw new Error('Invalid recovery state');
  if (recovering !== current) journal.persist(current, recovering);
  if (!await operations.verifyStock(recovering.revision)) return recovering;
  const restored = confirmStockLocationRollout(recovering, recovering.revision);
  journal.persist(recovering, restored);
  return restored;
}
