export interface UpdateStatusInput {
  readonly enabled: boolean;
  readonly pending: boolean;
  readonly downloaded: boolean;
  readonly checking: boolean;
  readonly downloading: boolean;
  readonly downloadError: boolean;
  readonly downloadErrorAtCheck: number | null;
  readonly lastCheckAt: number | null;
  readonly checkError: boolean;
  readonly available: boolean;
  readonly checked: boolean;
}

export function isDownloadErrorCurrent(
  state: Pick<
    UpdateStatusInput,
    "downloadError" | "downloadErrorAtCheck" | "lastCheckAt" | "checking" | "checkError"
  >,
): boolean {
  return (
    state.downloadError &&
    !(
      !state.checking &&
      !state.checkError &&
      state.downloadErrorAtCheck !== null &&
      state.lastCheckAt !== null &&
      state.lastCheckAt > state.downloadErrorAtCheck
    )
  );
}

export function runningVersion(input: {
  readonly createdAt: Date | null;
  readonly embedded: boolean;
  readonly runtimeVersion: string | null;
}): { detail: string; description: string } {
  const build = input.runtimeVersion ? `Build ${input.runtimeVersion}` : "Development build";
  const detail = input.createdAt
    ? input.createdAt.toLocaleString(undefined, {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "Unknown";
  return {
    detail,
    description: input.embedded ? `${build}, as installed` : `${build}, updated from your PC`,
  };
}

export function updateStatusLabel(state: UpdateStatusInput): string {
  if (!state.enabled) return "Off in this build";
  if (state.pending || state.downloaded) return "Ready";
  if (state.checking) return "Checking…";
  if (state.downloading) return "Downloading…";
  if (isDownloadErrorCurrent(state)) return "Could not download";
  if (state.checkError) return "Could not check";
  if (state.available) return "Update available";
  return state.checked ? "Up to date" : "Not checked yet";
}
