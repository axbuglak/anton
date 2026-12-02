import type { ConversationDto } from "@anton/shared";

/** Conversations fetched per list page. */
export const LIST_PAGE_SIZE = 30;

/** The outcome of a rename, archive or restore: the list never throws for an expected failure. */
export type ActionResult = { readonly ok: true } | { readonly ok: false; readonly message: string };

export interface UseConversationListResult {
  readonly status: "loading" | "ready" | "error";
  readonly items: readonly ConversationDto[];
  readonly hasMore: boolean;
  readonly isLoadingMore: boolean;
  readonly loadMoreFailed: boolean;
  readonly refresh: () => void;
  readonly retry: () => void;
  readonly loadMore: () => void;
  readonly rename: (id: string, title: string) => Promise<ActionResult>;
  readonly archive: (id: string) => Promise<ActionResult>;
  readonly restore: (id: string) => Promise<ActionResult>;
}
