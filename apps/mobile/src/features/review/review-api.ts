import { useMemo } from "react";
import { usePegasusStore } from "../../state/PegasusProvider";
import type {
  ChangeReviewFileStageResult,
  DraftGitTextResult,
  GetReviewInput,
  GitActionInput,
  GitActionResult,
  GitActionStateResult,
  ReviewFileResult,
  ReviewResult,
  SendReviewCommentsResult,
  SessionRef,
  SetReviewFileReviewedResult,
  TurnChangesResult,
} from "./types";

/** Typed calls to the PC's review and git methods (POST /v1/invoke, one input object each). */
/** What review calls need: one remote method by name. */
type Invoker = { readonly invoke: <T>(method: string, ...args: readonly unknown[]) => Promise<T> };

export function reviewApi(client: Invoker) {
  return {
    turnChanges: (target: SessionRef) =>
      client.invoke<TurnChangesResult>("getTurnChanges", { target }),
    review: (input: GetReviewInput) => client.invoke<ReviewResult>("getReview", input),
    file: (reviewId: string, fileId: string) =>
      client.invoke<ReviewFileResult>("getReviewFile", { reviewId, fileId }),
    setReviewed: (reviewId: string, fileId: string, reviewed: boolean) =>
      client.invoke<SetReviewFileReviewedResult>("setReviewFileReviewed", {
        reviewId,
        fileId,
        reviewed,
      }),
    stage: (reviewId: string, fileId: string, action: "stage" | "unstage") =>
      client.invoke<ChangeReviewFileStageResult>("changeReviewFileStage", {
        reviewId,
        fileId,
        action,
      }),
    gitState: (reviewId: string) =>
      client.invoke<GitActionStateResult>("getGitActions", { reviewId }),
    draft: (reviewId: string, kind: "commit" | "pr") =>
      client.invoke<DraftGitTextResult>("draftGitText", { reviewId, kind }),
    runGit: (input: GitActionInput) => client.invoke<GitActionResult>("runGitAction", input),
    sendComments: (target: SessionRef, text: string) =>
      client.invoke<SendReviewCommentsResult>("sendReviewComments", { target, text }),
  };
}

export type ReviewApi = ReturnType<typeof reviewApi>;

export function useReviewApi(): ReviewApi | null {
  const store = usePegasusStore();
  return useMemo(
    () => reviewApi({ invoke: (method, ...args) => store.call(method, args) }),
    [store],
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
