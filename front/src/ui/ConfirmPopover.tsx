import { type ReactNode } from "react";
import { Button } from "./Button";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "./overlays";

// Light confirmation anchored to its trigger (DESIGN §5.7: deleting a variable, a hook, an attachment,
// removing a member; discarding or canceling a run on a protected / four-eyes environment, or someone
// else's run). The confirm button names exactly what goes ("Remove bob from demo", "Discard plan").

export function ConfirmPopover({
  trigger,
  question,
  confirmLabel,
  cancelLabel = "Keep",
  onConfirm,
}: {
  trigger: ReactNode;
  question: ReactNode;
  confirmLabel: string;
  /** The button that closes without acting. */
  cancelLabel?: string;
  onConfirm: () => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="end" aria-label={confirmLabel} className="flex w-72 flex-col gap-2">
        <p className="text-[13px]">{question}</p>
        <div className="flex justify-end gap-2">
          <PopoverClose asChild>
            <Button size="sm" variant="ghost">
              {cancelLabel}
            </Button>
          </PopoverClose>
          <PopoverClose asChild>
            <Button size="sm" variant="danger" onClick={onConfirm}>
              {confirmLabel}
            </Button>
          </PopoverClose>
        </div>
      </PopoverContent>
    </Popover>
  );
}
