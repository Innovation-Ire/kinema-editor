import { createContext } from "react";
import type { Comment } from "#shared/contract.ts";

// Only a host-authenticated owner provides edit authority; ordinary review stays unchanged.
export const EditorCommentActionsContext = createContext<{
	ask: (comment: Comment) => void;
	requestEdit?: (comment: Comment) => void;
} | null>(null);
