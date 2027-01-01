import type { User } from "@/api/types";
import { useSpaceEnvs } from "@/features/data/spaceEnvs";
import { useSpaces } from "./SpaceContext";

// The "needs you" count of the sidebar and the tab title. When the space could not be read, or read
// again, the count may miss decisions: rather than an undercount said with confidence, `incomplete`
// marks the number as a floor ("2?"). The same query as the overview's: no request of its own there.

export interface NeedsYouCount {
  count: number;
  /** The last read of the space failed: there may be more. */
  incomplete: boolean;
}

export function useNeedsYouCount(user: User | undefined): NeedsYouCount {
  const { current } = useSpaces();
  const { needsYou, error } = useSpaceEnvs(current?.id, user);
  return { count: needsYou.length, incomplete: error !== null };
}

/** `2`, `2?` (at least two), `?` (none counted, some unknown), or "" (nothing to show). */
export function needsYouLabel({ count, incomplete }: NeedsYouCount): string {
  if (incomplete) return `${count || ""}?`;
  return count > 0 ? String(count) : "";
}
