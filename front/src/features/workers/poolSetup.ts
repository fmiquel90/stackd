// Pool onboarding (DESIGN §5.9, docs/guide/installing.md): the labels a pool routes on, and what an
// agent needs to start with a new token. The variable names are the worker's own (worker/agent
// settings, deploy/production/worker.env.example): STACKD_API_URL, STACKD_POOL_TOKEN, and for the
// docker runner STACKD_RUNNER_IMAGES (a runner image per tool version, pinned by digest).

/** `tier=prod, region=eu-west-3` → `{tier: "prod", region: "eu-west-3"}`, the STACKD_WORKER_LABELS form. */
export function parseLabels(text: string): { labels: Record<string, string>; error: string | null } {
  const labels: Record<string, string> = {};
  const parts = text
    .split(/[,\n]/)
    .map((p) => p.trim())
    .filter(Boolean);
  for (const part of parts) {
    const eq = part.indexOf("=");
    const key = eq > 0 ? part.slice(0, eq).trim() : "";
    const value = eq > 0 ? part.slice(eq + 1).trim() : "";
    if (!key || !value) return { labels, error: `“${part}” is not key=value.` };
    if (key.length > 128 || value.length > 128)
      return { labels, error: `“${part}” is longer than 128 characters.` };
    if (key in labels) return { labels, error: `“${key}” is given twice.` };
    labels[key] = value;
  }
  if (Object.keys(labels).length > 32) return { labels, error: "At most 32 labels." };
  return { labels, error: null };
}

export function formatLabels(labels: Record<string, unknown> | null | undefined): string {
  return Object.entries(labels ?? {})
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(", ");
}

/** The `worker.env` of a new agent: the API URL and the pool token (the images left to fill in). */
export function workerEnv(apiUrl: string, token: string): string {
  return [
    `STACKD_API_URL=${apiUrl}`,
    `STACKD_POOL_TOKEN=${token}`,
    "# A runner image per tool version, pinned by digest (deploy/images/):",
    'STACKD_RUNNER_IMAGES={"opentofu:1.12.2": "registry.example.com/stackd/opentofu@sha256:<digest>"}',
  ].join("\n");
}

/** One agent on a Docker host, reading that `worker.env` (the docker runner, as worker.compose.yml). */
export function dockerRunCommand(poolName: string): string {
  const ws = "/var/lib/stackd/workspaces";
  const name = `stackd-worker-${poolName.replace(/[^a-zA-Z0-9_.-]/g, "-")}`;
  return [
    `docker run -d --name ${name} --init --restart unless-stopped \\`,
    "  --env-file worker.env -e STACKD_RUNNER=docker \\",
    `  -e STACKD_WORKSPACE_ROOT=${ws} \\`,
    "  -v /var/run/docker.sock:/var/run/docker.sock \\",
    `  -v ${ws}:${ws} \\`,
    "  stackd/worker:latest",
  ].join("\n");
}

/** A local agent from a checkout of the repository (development: the local runner). */
export function devCommand(apiUrl: string, token: string): string {
  return [
    "cd worker",
    `STACKD_API_URL=${apiUrl} STACKD_POOL_TOKEN=${token} \\`,
    "  uv run python -m agent.main",
  ].join("\n");
}
