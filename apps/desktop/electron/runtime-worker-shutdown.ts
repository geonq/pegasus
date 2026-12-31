export interface RuntimeWorkerShutdownStore {
  pauseRunsForUpdate(keep: string | undefined): Promise<unknown>;
  flushPersistence(): Promise<void>;
}

export interface RuntimeWorkerShutdownLock {
  isLost(): boolean;
}

export async function pauseAndFlushWorkerStore(
  store: RuntimeWorkerShutdownStore,
  lock: RuntimeWorkerShutdownLock | undefined,
): Promise<boolean> {
  if (!lock || lock.isLost()) return false;
  await store.pauseRunsForUpdate(undefined);
  if (lock.isLost()) return false;
  await store.flushPersistence();
  return !lock.isLost();
}
