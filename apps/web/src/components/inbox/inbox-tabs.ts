/* The inbox's URL state, apart from the page so the route's search
   validation (which runs in the entry bundle) doesn't pull the page in. */

export const INBOX_TABS = ["all", "mentions", "replies", "status"] as const;
export type InboxTab = (typeof INBOX_TABS)[number];
export type InboxSearch = { tab?: InboxTab; unread?: boolean };
