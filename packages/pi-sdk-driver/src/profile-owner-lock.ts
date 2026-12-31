import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  acquireLeaseFile,
  currentLeaseIdentity,
  DEFAULT_LEASE_HEARTBEAT_MS,
  DEFAULT_LEASE_TTL_MS,
  defaultIsPidAlive,
  recordLeaseProcessStartTime,
  refreshLeaseFile,
  releaseLeaseFile,
  type LeaseIdentity,
  type LeaseInfo,
} from "./session-lease.js";
import { readProcessStartTime } from "./process-start-time.js";

export const PROFILE_OWNER_LEASE_FILE = ".pi-gui-profile.lease";

export class ProfileLeasedError extends Error {
  readonly code = "PROFILE_LEASED";
  readonly holder: LeaseInfo;

  constructor(profileDir: string, holder: LeaseInfo) {
    super(
      `Profile ${profileDir} is held by ${holder.surface} (pid ${holder.pid} on ${holder.hostname}, since ${holder.startedAt}).`,
    );
    this.name = "ProfileLeasedError";
    this.holder = holder;
  }
}

export function profileOwnerLeasePath(profileDir: string): string {
  return join(profileDir, PROFILE_OWNER_LEASE_FILE);
}

export interface ProfileOwnerLockOptions {
  readonly heartbeatMs?: number;
  readonly ttlMs?: number;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly readProcessStartTime?: (pid: number) => Promise<string | undefined>;
  readonly onLost?: () => void;
}

export interface ProfileOwnerLock {
  readonly leasePath: string;
  readonly identity: LeaseIdentity;
  isLost(): boolean;
  release(): Promise<void>;
}

export async function acquireProfileOwnerLock(
  profileDir: string,
  options: ProfileOwnerLockOptions = {},
): Promise<ProfileOwnerLock> {
  await mkdir(profileDir, { recursive: true });
  const leasePath = profileOwnerLeasePath(profileDir);
  const identity = currentLeaseIdentity();
  const ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_LEASE_HEARTBEAT_MS;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const readStartTime = options.readProcessStartTime ?? readProcessStartTime;
  const result = await acquireLeaseFile(leasePath, {
    now: Date.now(),
    ttlMs,
    self: identity,
    isPidAlive,
    readProcessStartTime: readStartTime,
  });
  if (result.status === "held") {
    throw new ProfileLeasedError(profileDir, result.holder);
  }
  let lost = false;
  let released = false;
  let inFlight: Promise<void> | undefined;
  let startTimeRecorded = false;
  let recording: Promise<void> | undefined;
  const recordStartTime = async () => {
    const startedAt = await readStartTime(identity.pid);
    if (!startedAt || released || lost || recording) return;
    recording = recordLeaseProcessStartTime(leasePath, identity, startedAt)
      .then(() => {
        startTimeRecorded = true;
      })
      .catch(reportStartTime)
      .finally(() => {
        recording = undefined;
      });
  };
  const reportStartTime = (error: unknown) => {
    console.error("[pi-gui] profile lease start time was not recorded", error);
  };
  const markLost = () => {
    if (released || lost) return;
    lost = true;
    clearInterval(heartbeat);
    options.onLost?.();
  };
  const heartbeat = setInterval(() => {
    if (released || lost || inFlight) return;
    if (!startTimeRecorded) recordStartTime().catch(reportStartTime);
    inFlight = refreshLeaseFile(leasePath, identity, Date.now())
      .then((state) => {
        if (state === "lost") markLost();
      })
      .catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          markLost();
          return;
        }
        console.error("[pi-gui] profile lease heartbeat failed", error);
      })
      .finally(() => {
        inFlight = undefined;
      });
  }, heartbeatMs);
  heartbeat.unref?.();
  recordStartTime().catch(reportStartTime);
  return {
    leasePath,
    identity,
    isLost: () => lost,
    async release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      if (inFlight) await inFlight.catch(() => undefined);
      await recording;
      await releaseLeaseFile(leasePath, identity);
    },
  };
}
