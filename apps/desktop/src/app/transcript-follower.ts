import type { SessionTranscriptDelta } from "../../contracts/desktop-state";

interface TranscriptFollowerOptions {
  readonly apply: (delta: SessionTranscriptDelta) => boolean;
  readonly pull: () => Promise<boolean>;
}

export class TranscriptFollower {
  // why: null accepts any next number, because a pulled transcript carries none.
  private sequence: number | null = 0;
  private recovery: { again: boolean } | null = null;

  constructor(private readonly options: TranscriptFollowerOptions) {}

  restarted(): void {
    this.sequence = 0;
    this.recovery = null;
  }

  receive(delta: SessionTranscriptDelta): void {
    if (this.recovery) {
      // why: the pull under way may have been read before this change.
      this.recovery.again = true;
      return;
    }
    const inOrder = this.sequence === null || delta.sequence === this.sequence + 1;
    if (inOrder && this.options.apply(delta)) this.sequence = delta.sequence;
    else
      this.recover().catch((error: unknown) =>
        console.error("[transcript] recovery failed", error),
      );
  }

  private async recover(): Promise<void> {
    const recovery = { again: false };
    this.recovery = recovery;
    let pulled: boolean;
    do {
      recovery.again = false;
      pulled = await this.options.pull();
    } while (pulled && recovery.again && this.recovery === recovery);
    if (this.recovery !== recovery) return;
    this.recovery = null;
    // why: NaN fits no delta, so the next one pulls again.
    this.sequence = pulled ? null : Number.NaN;
  }
}
