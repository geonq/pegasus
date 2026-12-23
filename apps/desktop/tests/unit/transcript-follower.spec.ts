import { expect, test } from "@playwright/test";
import type { SessionTranscriptDelta } from "../../contracts/desktop-state";
import { TranscriptFollower } from "../../src/app/transcript-follower";

const delta = (sequence: number): SessionTranscriptDelta => ({
  version: 1,
  sequence,
  workspaceId: "w",
  sessionId: "s",
  patches: [],
});
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

function follow() {
  const applied: number[] = [];
  const answers: ((ok: boolean) => void)[] = [];
  const follower = new TranscriptFollower({
    apply: (next) => {
      applied.push(next.sequence);
      return true;
    },
    pull: () => new Promise((resolve) => answers.push(resolve)),
  });
  return { follower, applied, answers };
}

test("after a missed delta one pull recovers and later deltas apply again", async () => {
  const { follower, applied, answers } = follow();
  follower.receive(delta(1));
  follower.receive(delta(4));
  expect(answers).toHaveLength(1);
  answers[0]!(true);
  await settle();
  follower.receive(delta(5));
  follower.receive(delta(6));
  expect(applied).toEqual([1, 5, 6]);
  expect(answers).toHaveLength(1);
});

test("a delta that arrives during the pull causes one more pull", async () => {
  const { follower, applied, answers } = follow();
  follower.receive(delta(3));
  follower.receive(delta(4));
  answers[0]!(true);
  await settle();
  expect(answers).toHaveLength(2);
  answers[1]!(true);
  await settle();
  follower.receive(delta(5));
  expect(applied).toEqual([5]);
});

test("a failed pull is tried again on the next delta", async () => {
  const { follower, applied, answers } = follow();
  follower.receive(delta(3));
  answers[0]!(false);
  await settle();
  follower.receive(delta(4));
  expect(applied).toEqual([]);
  expect(answers).toHaveLength(2);
});

test("a whole transcript pushed during a pull restarts the count", async () => {
  const { follower, applied, answers } = follow();
  follower.receive(delta(3));
  follower.restarted();
  follower.receive(delta(1));
  answers[0]!(true);
  await settle();
  follower.receive(delta(2));
  expect(applied).toEqual([1, 2]);
});
