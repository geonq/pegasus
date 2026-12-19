// Fails the desktop typecheck when crates/pegasus-core/src/state*.rs and the hand-written contracts
// drift apart. The generated file is rewritten by `corepack pnpm protocol:emit`.
import type * as Rust from "../../../packages/host-protocol/src/state/generated";
import type * as Ts from "./desktop-state";
import type { ModelSettingsSnapshot, RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import type { SessionUsageSnapshot } from "@pi-gui/session-driver";
import type { TaskWorkbenchTemplate } from "./workbench";

type Mutable<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? Mutable<U>[]
    : T extends object
      ? { -readonly [K in keyof T]: Mutable<T[K]> }
      : T;
type Same<A, B> = [Mutable<A>] extends [Mutable<B>]
  ? [Mutable<B>] extends [Mutable<A>]
    ? true
    : false
  : false;
type Check<T extends true> = T;

export type StateRustParity = [
  Check<Same<Rust.DesktopAppState, Ts.DesktopAppState>>,
  Check<Same<Rust.WorkspaceRecord, Ts.WorkspaceRecord>>,
  Check<Same<Rust.SessionRecord, Ts.SessionRecord>>,
  Check<Same<Rust.WorktreeRecord, Ts.WorktreeRecord>>,
  Check<Same<Rust.OrchestrationChildThread, Ts.OrchestrationChildThread>>,
  Check<Same<Rust.SessionExtensionUiStateRecord, Ts.SessionExtensionUiStateRecord>>,
  Check<Same<Rust.QueuedComposerMessage, Ts.QueuedComposerMessage>>,
  Check<Same<Rust.ScheduledTaskRecord, Ts.ScheduledTaskRecord>>,
  Check<Same<Rust.ModelSettingsSnapshot, ModelSettingsSnapshot>>,
  Check<Same<Rust.RuntimeSnapshot, RuntimeSnapshot>>,
  Check<Same<Rust.SessionUsageSnapshot, SessionUsageSnapshot>>,
  Check<Same<Rust.TaskWorkbenchTemplate, TaskWorkbenchTemplate>>,
];
