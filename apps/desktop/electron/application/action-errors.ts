import { AsyncLocalStorage } from "node:async_hooks";

const currentAction = new AsyncLocalStorage<string[]>();

export function recordActionError(message: string): void {
  currentAction.getStore()?.push(message);
}

export async function runReportingErrors<T>(action: () => Promise<T>): Promise<T> {
  const errors: string[] = [];
  const result = await currentAction.run(errors, action);
  if (errors[0] !== undefined) throw new Error(errors[0]);
  return result;
}
