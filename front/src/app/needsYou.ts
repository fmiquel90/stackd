import type { User } from "@/api/types";
import { useSpaceEnvs } from "@/features/data/spaceEnvs";
import { useQueryHealth } from "@/features/overview/queryHealth";
import { useSpaces } from "./SpaceContext";

// The "needs you" count of the sidebar and the tab title. Environments whose stack list or run list
// failed to load cannot be counted: rather than an undercount said with confidence, `incomplete`
// marks the number as a floor ("2?"). Read from the query cache the overview also uses — no request.

export interface NeedsYouCount {
  count: number;
  /** Some of the space's environments failed to load: there may be more. */
  incomplete: boolean;
}

export function useNeedsYouCount(user: User | undefined): NeedsYouCount {
  const { current } = useSpaces();
  const { needsYou, stacks, entries } = useSpaceEnvs(current?.id, user);
  const health = useQueryHealth(stacks, entries);
  const incomplete = !!health.stacksError || health.failedStacks.size > 0 || health.failedEnvs.size > 0;
  return { count: needsYou.length, incomplete };
}

/** `2`, `2?` (at least two), `?` (none counted, some unknown), or "" (nothing to show). */
export function needsYouLabel({ count, incomplete }: NeedsYouCount): string {
  if (incomplete) return `${count || ""}?`;
  return count > 0 ? String(count) : "";
}
