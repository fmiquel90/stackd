import type { ReactNode } from "react";

/** One settings section: its title, an optional one-paragraph help, then its content. */
export function Section({
  id,
  title,
  help,
  children,
}: {
  id: string;
  title: ReactNode;
  help?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-section font-semibold">
          {title}
        </h2>
        {help && <p className="max-w-[720px] text-[12px] text-muted">{help}</p>}
      </div>
      {children}
    </section>
  );
}
