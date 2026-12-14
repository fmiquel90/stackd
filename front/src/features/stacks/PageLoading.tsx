import { cn } from "@/ui/cn";
import { Skeleton } from "@/ui/primitives";

/** A loading placeholder that says so to assistive technology (the skeleton itself is hidden). */
export function PageLoading({ label, className }: { label: string; className?: string }) {
  return (
    <div aria-busy="true" role="status" className="flex flex-col gap-3">
      <span className="sr-only">{label}</span>
      <Skeleton className={cn("h-64 w-full", className)} />
    </div>
  );
}
