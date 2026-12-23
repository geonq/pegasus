import type { SessionTranscriptDelta } from "../../contracts/desktop-state";

interface TranscriptFollowerOptions {
  /** Applies the delta to the shown transcript; false when it does not fit. */
  readonly apply: (delta: SessionTranscriptDelta) => boolean;
  /** Replaces the shown transcript with the whole current one; false when that failed. */
  readonly pull: () => Promise<boolean>;
}

/** Keeps the shown transcript current: deltas in order, and a whole pull after a missed one. */
export class TranscriptFollower {
  // null: the next delta continues from a pulled transcript, whatever its number.
  private sequence: number | null = 0;
  private recovery: { again: boolean } | null = null;

  constructor(private readonly options: TranscriptFollowerOptions) {}

  /** A whole transcript was pushed: deltas count from 1 again. */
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
    else void this.recover();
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
    // NaN fits no delta, so the next one pulls again.
    this.sequence = pulled ? null : Number.NaN;
  }
}
