import type { ScheduledTaskRecord } from "../../../contracts/desktop-state";
import { formatScheduledTaskRowMeta } from "../../../contracts/scheduled-tasks";

interface ScheduledTaskChipProps {
  readonly task: ScheduledTaskRecord | undefined;
  readonly onOpen: (taskId: string) => void;
}

export function ScheduledTaskChip({ task, onOpen }: ScheduledTaskChipProps) {
  if (!task) return null;
  return (
    <div className="scheduled-task-chip" data-testid="scheduled-task-chip">
      <span>{formatScheduledTaskRowMeta(task)}</span>
      <button className="button button--secondary" type="button" onClick={() => onOpen(task.id)}>
        Open
      </button>
    </div>
  );
}
