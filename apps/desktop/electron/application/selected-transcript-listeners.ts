import type { SelectedTranscriptRecord } from "../../contracts/desktop-state";

type SelectedTranscriptListener = (payload: SelectedTranscriptRecord | null) => void;

export class SelectedTranscriptListeners {
  private readonly listeners = new Set<SelectedTranscriptListener>();

  subscribe(
    getSelectedTranscript: () => Promise<SelectedTranscriptRecord | null>,
    listener: SelectedTranscriptListener,
  ): () => void {
    let published = false;
    const forward: SelectedTranscriptListener = (payload) => {
      published = true;
      listener(payload);
    };
    this.listeners.add(forward);
    void getSelectedTranscript()
      .then((payload) => {
        if (!published) listener(payload);
      })
      .catch(() => undefined);
    return () => {
      this.listeners.delete(forward);
    };
  }

  publish(payload: SelectedTranscriptRecord | null): void {
    for (const listener of this.listeners) {
      listener(payload);
    }
  }
}
