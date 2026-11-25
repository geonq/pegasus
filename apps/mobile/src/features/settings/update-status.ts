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
