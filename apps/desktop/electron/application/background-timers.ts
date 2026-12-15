import { join } from "node:path";
import type { DesktopAppState } from "../../contracts/desktop-state";
import * as orchestration from "../orchestration/app-store-orchestration";
import type { OrchestrationOwner } from "../orchestration/app-store-orchestration";
import { isScheduledTaskInFlight } from "../scheduled-tasks/app-store-scheduled-tasks";
import { earliestScheduledWakeAt } from "../scheduled-tasks/scheduled-task-schedule";
import { writeScheduledTasksFile } from "../scheduled-tasks/scheduled-task-store";

/** What the background timers need from the app store; the store owns all of it. */
export interface BackgroundTimersHost {
  readonly orchestrationOwner: Pick<OrchestrationOwner, "reconcileDueSupervisionLoops">;
  state(): DesktopAppState;
  initialize(): Promise<void>;
  emit(): DesktopAppState;
  persistUiState(): Promise<void>;
  fireDueScheduledTasks(): Promise<DesktopAppState>;
}

// A failing tick leaves nextRunAt due, so re-arming at once would spin; retry after a doubling backoff.
const SUPERVISION_RETRY_BACKOFF_MS = 30_000;
const SUPERVISION_RETRY_BACKOFF_MAX_MS = 300_000;

/** The two wake-up timers: subagent supervision loops and due scheduled tasks (and their file). */
export class BackgroundTimers {
  readonly scheduledTasksFilePath: string;
  scheduledTasksWritable = false;
  private orchestrationSupervisionTimer: NodeJS.Timeout | undefined;
  private scheduledOrchestrationSupervisionRunAt: string | undefined;
  private supervisionTickInFlight = false;
  private supervisionRetryBackoffMs = 0;
  private supervisionNotBeforeMs = 0;
  private readonly retryBackoffBaseMs: number;
  private scheduledTaskTimer: NodeJS.Timeout | undefined;
  private scheduledTaskWakeAt: string | undefined;

  constructor(
    private readonly host: BackgroundTimersHost,
    options: { readonly userDataDir: string; readonly supervisionRetryBackoffMs?: number },
  ) {
    this.retryBackoffBaseMs = options.supervisionRetryBackoffMs ?? SUPERVISION_RETRY_BACKOFF_MS;
    this.scheduledTasksFilePath = join(options.userDataDir, "scheduled-tasks.json");
  }

  private get orchestrationOwner() {
    return this.host.orchestrationOwner;
  }
  private get state() {
    return this.host.state();
  }
  private initialize() {
    return this.host.initialize();
  }
  private emit() {
    return this.host.emit();
  }
  private persistUiState() {
    return this.host.persistUiState();
  }
  private fireDueScheduledTasks() {
    return this.host.fireDueScheduledTasks();
  }

  scheduleOrchestrationSupervision(): void {
    // A running tick has not advanced nextRunAt yet (it waits for startup first), so arming now would
    // fire a second, immediate tick. The tick re-arms from the advanced value when it settles.
    if (this.supervisionTickInFlight) {
      return;
    }
    const nextRunAt = orchestration.nextSupervisionRunAt(this.state.orchestrationChildren);
    if (
      nextRunAt &&
      nextRunAt === this.scheduledOrchestrationSupervisionRunAt &&
      this.orchestrationSupervisionTimer
    ) {
      return;
    }
    if (this.orchestrationSupervisionTimer) {
      clearTimeout(this.orchestrationSupervisionTimer);
      this.orchestrationSupervisionTimer = undefined;
    }
    this.scheduledOrchestrationSupervisionRunAt = nextRunAt;
    if (!nextRunAt) {
      return;
    }
    const delayMs = Math.max(
      0,
      Date.parse(nextRunAt) - Date.now(),
      this.supervisionNotBeforeMs - Date.now(),
    );
    this.orchestrationSupervisionTimer = setTimeout(() => {
      this.orchestrationSupervisionTimer = undefined;
      this.scheduledOrchestrationSupervisionRunAt = undefined;
      void this.runOrchestrationSupervisionTick().catch((error: unknown) => {
        console.error("[app-store] runOrchestrationSupervisionTick failed", error);
      });
    }, delayMs);
    this.orchestrationSupervisionTimer.unref?.();
  }

  scheduleScheduledTasks(): void {
    if (!this.scheduledTasksWritable) {
      if (this.scheduledTaskTimer) {
        clearTimeout(this.scheduledTaskTimer);
        this.scheduledTaskTimer = undefined;
      }
      this.scheduledTaskWakeAt = undefined;
      return;
    }
    // A task whose run is still in flight re-arms the timer when that run settles.
    const nextRunAt = earliestScheduledWakeAt(
      this.state.scheduledTasks.filter((task) => !isScheduledTaskInFlight(task.id)),
    );
    if (nextRunAt && nextRunAt === this.scheduledTaskWakeAt && this.scheduledTaskTimer) {
      return;
    }
    if (this.scheduledTaskTimer) {
      clearTimeout(this.scheduledTaskTimer);
      this.scheduledTaskTimer = undefined;
    }
    this.scheduledTaskWakeAt = nextRunAt;
    if (!nextRunAt) {
      return;
    }
    const delayMs = Math.min(Math.max(0, Date.parse(nextRunAt) - Date.now()), 2_147_483_647);
    this.scheduledTaskTimer = setTimeout(() => {
      this.scheduledTaskTimer = undefined;
      this.scheduledTaskWakeAt = undefined;
      void this.fireDueScheduledTasks().catch((error: unknown) => {
        console.error("[app-store] fireDueScheduledTasks failed", error);
        this.scheduleScheduledTasks();
      });
    }, delayMs);
    this.scheduledTaskTimer.unref?.();
  }

  async persistScheduledTasks(): Promise<void> {
    if (!this.scheduledTasksWritable) {
      return;
    }
    await writeScheduledTasksFile(this.scheduledTasksFilePath, this.state.scheduledTasks);
  }

  private async runOrchestrationSupervisionTick(): Promise<void> {
    this.supervisionTickInFlight = true;
    let succeeded = false;
    try {
      await this.initialize();
      const result = this.orchestrationOwner.reconcileDueSupervisionLoops();
      if (result.changed) {
        await this.persistUiState();
        this.emit();
      }
      succeeded = true;
    } finally {
      this.supervisionTickInFlight = false;
      this.supervisionRetryBackoffMs = succeeded
        ? 0
        : Math.min(
            this.supervisionRetryBackoffMs
              ? this.supervisionRetryBackoffMs * 2
              : this.retryBackoffBaseMs,
            Math.max(SUPERVISION_RETRY_BACKOFF_MAX_MS, this.retryBackoffBaseMs),
          );
      this.supervisionNotBeforeMs = succeeded ? 0 : Date.now() + this.supervisionRetryBackoffMs;
      this.scheduleOrchestrationSupervision();
    }
  }
}
