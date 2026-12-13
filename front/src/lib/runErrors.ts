// A run's `error` is a machine code ("missing_upstream_output:demo-network/dev:network_name") or a
// worker's message. Users get a sentence; the raw code stays available (title attribute, logs).

export interface RunErrorText {
  title: string;
  detail?: string;
}

export function describeRunError(error: string | null | undefined): RunErrorText | null {
  if (!error) return null;
  const [code, ...rest] = error.split(":");
  const arg = rest.join(":").trim();
  switch (code) {
    case "missing_upstream_output": {
      const [upstream, output] = [arg.slice(0, arg.lastIndexOf(":")), arg.slice(arg.lastIndexOf(":") + 1)];
      return {
        title: `Output ${output || "?"} is missing on ${upstream || "the upstream environment"}`,
        detail:
          "The dependency maps an output the upstream does not produce (a typo, or it was never applied). Fix the mapping in Dependencies, or define a mock to bootstrap.",
      };
    }
    case "job_build_failed":
      return {
        title: "Stackd could not prepare the job",
        detail: `An internal error (${arg || "unknown"}) happened while building the job. Try again; if it persists, check the API logs.`,
      };
    case "commit_mismatch":
      return {
        title: "The worker checked out another commit",
        detail: arg || "The apply must run on the commit that was planned. Plan again.",
      };
    case "canceled_during_apply":
      return {
        title: "Canceled during apply",
        detail: "Some resources may have been changed. Plan again to see where the infrastructure stands.",
      };
    case "wakeup_unanswered":
      return {
        title: "No worker answered",
        detail: arg || "The pool's launcher did not start a worker in time. Check the Workers page.",
      };
    default:
      return { title: error };
  }
}
