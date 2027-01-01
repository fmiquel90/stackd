import { useQuery } from "@tanstack/react-query";
import { environments } from "@/api/resources";

/**
 * Every environment the viewer can reach, across spaces, by stack name then position: what a page
 * uses to name the environment of any run, attachment or audit event. One request, never one per
 * stack. Under the `environments` key, so `refreshEnvironments` refetches it with the others.
 */
export function useAllEnvironments(enabled = true) {
  return useQuery({ queryKey: ["environments", "all"], queryFn: environments.list, enabled });
}
