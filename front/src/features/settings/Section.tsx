import type { ReactNode } from "react";

/** One settings section: its title, an optional one-paragraph help (muted, a readable measure), then
 *  its content — set apart by whitespace, no box (v2.1). */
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
    <section aria-labelledby={id} className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-section font-semibold">
          {title}
        </h2>
        {help && <p className="max-w-[72ch] text-[14px] text-muted">{help}</p>}
      </div>
      {children}
    </section>
  );
}
