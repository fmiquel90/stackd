import type { PoolCreated } from "@/api/types";
import { Button } from "@/ui/Button";
import { OneTimeSecret } from "@/ui/OneTimeSecret";
import { CopyButton } from "@/ui/primitives";
import { devCommand, dockerRunCommand, workerEnv } from "./poolSetup";

// A pool token just minted (creation or rotation, DESIGN §5.9): the token once, and — for a manual
// pool — what to do with it: the worker.env to write and the command that starts an agent, so the
// next step needs no trip to the guide. Kept in component state only (OneTimeSecret).

function Snippet({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="eyebrow">{label}</span>
        <CopyButton value={value} label={`Copy: ${label}`} />
      </div>
      <pre
        tabIndex={0}
        role="region"
        aria-label={label}
        className="overflow-x-auto rounded-base border border-line bg-sunken px-3 py-2 font-data text-[13px] leading-[18px] whitespace-pre"
      >
        {value}
      </pre>
    </div>
  );
}

export function PoolToken({
  pool,
  rotated,
  production,
  onDone,
}: {
  pool: PoolCreated;
  /** A rotation (the old token stopped working) rather than a creation. */
  rotated?: boolean;
  production: boolean;
  onDone: () => void;
}) {
  // In production the API answers on the same public URL as this page (Caddy routes /worker/*);
  // in development the front's dev server proxies /api only, so a local agent talks to the API.
  const apiUrl = production ? window.location.origin : "http://localhost:8000";
  const onDemand = pool.launch_mode === "on_demand";
  return (
    <div className="flex flex-col gap-4 rounded-base border border-line p-4">
      <OneTimeSecret
        label={`Pool token for ${pool.name}`}
        value={pool.token}
        hint={
          rotated
            ? "The previous token no longer works for new registrations; agents already registered keep running."
            : undefined
        }
      />
      {onDemand ? (
        <p className="max-w-[72ch] text-[14px]">
          The launcher exchanges this token for each launch&apos;s registration token: store it on its side.
          Test the wake-up from the pool&apos;s Launch settings.
        </p>
      ) : (
        <div className="flex max-w-[760px] flex-col gap-3">
          <p className="max-w-[72ch] text-[14px]">
            Start an agent with it. On a Docker host, write <span className="font-data">worker.env</span>{" "}
            (fill in your runner images), then run the agent — or copy{" "}
            <span className="font-data">deploy/production/worker.compose.yml</span> next to that file and run{" "}
            <span className="font-data">docker compose -f worker.compose.yml up -d</span>. It appears in the
            list above within seconds.
          </p>
          <Snippet label="worker.env" value={workerEnv(apiUrl, pool.token)} />
          <Snippet label="Start the agent" value={dockerRunCommand(pool.name)} />
          {!production && (
            <Snippet label="Or, from a checkout (development)" value={devCommand(apiUrl, pool.token)} />
          )}
        </div>
      )}
      <div>
        <Button size="sm" variant="secondary" onClick={onDone}>
          I stored the token
        </Button>
      </div>
    </div>
  );
}
