// The demo data behind the captures: real stacks, runs and decisions, made through the public API as
// the three dev personas and executed by the dev worker. Run on a throwaway dev instance.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../..");
export const API = process.env.SHOWCASE_API_URL ?? "http://localhost:8000";
const REPOS = path.join(ROOT, ".dev/repos");
const WORKER_VIEW = process.env.SHOWCASE_WORKER_DEV ?? "/stackd-dev"; // the worker's view of .dev
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- API ---------------- */

const tokens = {};
export async function call(who, method, url, body) {
  tokens[who] ??= (
    await (
      await fetch(`${API}/api/v1/auth/dev/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ persona: who }),
      })
    ).json()
  ).access_token;
  const r = await fetch(`${API}/api/v1${url}`, {
    method,
    headers: { authorization: `Bearer ${tokens[who]}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${who} ${method} ${url} → ${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
const get = (url) => call("admin", "GET", url);

export async function until(what, probe, seconds = 90) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) {
    const v = await probe();
    if (v) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}
const DONE = ["finished", "failed", "discarded", "canceled"];
export const reached = (id, ...states) =>
  until(`run ${id} → ${states}`, async () => {
    const run = await get(`/runs/${id}`);
    if (states.includes(run.state)) return run;
    if (DONE.includes(run.state)) throw new Error(`run ${id} ended ${run.state}: ${run.error}`);
    return null;
  });

/* ---------------- Repositories ---------------- */

function commit(repo, author, message, files) {
  const dir = path.join(REPOS, repo);
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    git("init", "-q", "-b", "main");
  }
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  git("add", "-A");
  const who = ["-c", `user.name=${author}`, "-c", `user.email=${author.toLowerCase()}@dev.local`];
  git(...who, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message);
}

const data = (name, attrs) =>
  `resource "terraform_data" "${name}" {\n  input = {\n${Object.entries(attrs)
    .map(([k, v]) => `    ${k} = ${v}`)
    .join("\n")}\n  }\n}\n`;
const vars = (...names) => names.map((n) => `variable "${n}" {\n  type = string\n}\n`).join("\n");

const network = ({ publicCidr = "10.20.0.0/24", nat = true, db = false }) =>
  [
    vars("org", "region"),
    data("network", { name: '"${var.org}-net"', cidr: '"10.20.0.0/16"' }),
    data("subnet_public", { cidr: `"${publicCidr}"`, zone: '"${var.region}a"', tier: '"public"' }),
    data("subnet_private", { cidr: '"10.20.1.0/24"', zone: '"${var.region}b"', tier: '"private"' }),
    nat ? data("nat_gateway", { name: '"${var.org}-nat"', zone: '"${var.region}a"' }) : "",
    db ? data("subnet_db", { cidr: '"10.20.20.0/24"', zone: '"${var.region}c"', tier: '"database"' }) : "",
    'output "network_name" {\n  value = terraform_data.network.output.name\n}\n',
    'output "private_cidr" {\n  value = terraform_data.subnet_private.output.cidr\n}\n',
    'output "vpn_key" {\n  value     = "example-only"\n  sensitive = true\n}\n',
  ]
    .filter(Boolean)
    .join("\n");

// A real file, so that deleting it is a real drift.
const app = [
  vars("org", "network_name", "environment", "replicas"),
  data("service", { name: '"${var.org}-api"', network: "var.network_name", replicas: "var.replicas" }),
  data("alarm", { name: '"${var.org}-api-5xx"', threshold: '"5"' }),
  `resource "local_file" "config" {\n  filename = "${WORKER_VIEW}/showcase/\${var.environment}.conf"\n  content  = "network=\${var.network_name}\\n"\n}\n`,
  'output "service_url" {\n  value = "https://${var.environment}.api.example.com"\n}\n',
].join("\n");

const dns = [
  vars("org"),
  data("zone", { name: '"${var.org}.example.com"' }),
  data("record_api", { name: '"api"', type: '"CNAME"' }),
  data("record_www", { name: '"www"', type: '"CNAME"' }),
].join("\n");

const jobs = [
  vars("org"),
  data("nightly_report", { name: '"${var.org}-nightly"', schedule: '"0 3 * * *"' }),
].join("\n");

/* ---------------- The scene ---------------- */

export async function build({ launcherUrl }) {
  for (const who of ["admin", "alice", "bob"]) await call(who, "GET", "/auth/me");
  const space = (await get("/spaces")).find((s) => s.name === "demo");
  const existing = (await get("/stacks")).filter((s) => s.space_id === space.id);
  if (existing.some((s) => s.name === "network"))
    throw new Error("the scene is already there: start again from `task reset && task dev`");
  for (const s of existing) await call("admin", "DELETE", `/stacks/${s.id}`);
  for (const r of ["network", "app", "dns", "jobs"])
    fs.rmSync(path.join(REPOS, r), { recursive: true, force: true });
  fs.mkdirSync(path.join(ROOT, ".dev/showcase"), { recursive: true });

  commit("network", "Bob", "feat: network with public and private subnets", { "main.tf": network({}) });
  commit("app", "Bob", "feat: api service", { "main.tf": app });
  commit("dns", "Alice", "feat: public zone", { "main.tf": dns });
  commit("jobs", "Bob", "feat: nightly report", { "main.tf": jobs });

  /* --- configuration --- */
  const stack = (name, description) =>
    call("admin", "POST", "/stacks", {
      space_id: space.id,
      name,
      description,
      repo_url: `file://${WORKER_VIEW}/repos/${name}`,
      tool_version: "1.12",
    });
  const S = {
    network: await stack("network", "Shared network: subnets and NAT"),
    app: await stack("app", "Public API service"),
    dns: await stack("dns", "Public DNS zone"),
    jobs: await stack("jobs", "Scheduled jobs"),
  };
  const E = {};
  const env = async (s, name, tier, extra = {}) => {
    E[`${s}/${name}`] = await call("admin", "POST", `/stacks/${S[s].id}/environments`, {
      name,
      tier,
      branch: "main",
      ...extra,
    });
  };
  const guarded = { protected: true, require_second_pair_of_eyes: true };
  for (const s of ["network", "app"]) {
    await env(s, "dev", "dev", { drift_check_enabled: false });
    await env(s, "staging", "staging", { drift_check_enabled: false });
    await env(s, "prod", "prod", guarded);
  }
  await env("dns", "dev", "dev");
  await env("dns", "staging", "staging", { drift_check_enabled: false });
  await env("jobs", "dev", "dev");
  await env("jobs", "staging", "staging", { labels: { lane: "on-demand" } });

  const variable = (target, name, value, extra = {}) =>
    call("admin", "POST", `${target}/variables`, { kind: "terraform", name, value, ...extra });
  const sets = await get("/variable-sets");
  const region = sets.find((s) => s.name === "region-local");
  await call("admin", "POST", `/variable-sets/${region.id}/attachments`, {
    target_kind: "stack",
    target_id: S.network.id,
    priority: 0,
  });
  const datadog = await call("admin", "POST", "/variable-sets", {
    space_id: space.id,
    name: "datadog",
    description: "Monitoring credentials, for the environments labelled monitored",
    selector: { monitored: "true" },
  });
  await variable(`/variable-sets/${datadog.id}`, "DD_SITE", "datadoghq.eu", { kind: "environment" });
  await variable(`/variable-sets/${datadog.id}`, "DD_API_KEY", "example-only", {
    kind: "environment",
    sensitive: true,
  });
  await variable(`/stacks/${S.app.id}`, "replicas", "2");
  for (const [name, replicas] of [["dev"], ["staging"], ["prod", "6"]]) {
    await variable(`/environments/${E[`app/${name}`].id}`, "environment", name);
    if (replicas) await variable(`/environments/${E[`app/${name}`].id}`, "replicas", replicas);
    await call("admin", "POST", `/environments/${E[`app/${name}`].id}/dependencies`, {
      upstream_env_id: E[`network/${name}`].id,
      trigger_policy: "on_output_change",
      references: [{ output_name: "network_name", input_name: "network_name", mock_value: "mock-net" }],
    });
  }

  const hook = (target, stage, name, command, on_failure = "fail") =>
    call("admin", "POST", `${target}/hooks`, { stage, name, command, on_failure });
  await hook(`/stacks/${S.network.id}`, "after_plan", "cost estimate", "echo 'Monthly cost: +12.40 USD'");
  await hook(
    `/environments/${E["network/staging"].id}`,
    "after_plan",
    "naming convention",
    "echo 'subnet_public: prefer the net- prefix'; exit 1",
    "warn",
  );
  await hook(
    `/environments/${E["dns/dev"].id}`,
    "after_plan",
    "policy: require owner tag",
    "echo 'terraform_data.zone has no owner tag'; exit 1",
  );
  await hook(
    `/environments/${E["jobs/dev"].id}`,
    "before_plan",
    "refresh the dataset",
    'for i in $(seq 1 60); do echo "partition $i of 60 checked"; sleep 1; done',
  );
  await call("admin", "POST", "/worker-pools", {
    space_id: space.id,
    name: "aws-on-demand",
    labels: { lane: "on-demand" },
    launch_mode: "on_demand",
    wakeup_url: launcherUrl,
    wakeup_api_key: "example-only",
    max_launches: 3,
    tools: { opentofu: ["1.12.2"] },
  });

  /* --- runs --- */
  const plan = async (who, key, body = {}, ...states) => {
    const run = await call(who, "POST", `/environments/${E[key].id}/runs`, body);
    return states.length ? reached(run.id, ...states) : run;
  };
  const apply = async (who, id) => {
    await call(who, "POST", `/runs/${id}/confirm`);
    return reached(id, "finished");
  };
  const R = {};

  // dev: both stacks, approved once and rolled out in dependency order.
  const rollout = async (body) =>
    (await call("bob", "POST", "/rollouts", { space_id: space.id, ...body })).id;
  R.rolledOut = await rollout({ environment_ids: [E["network/dev"].id, E["app/dev"].id] });
  await call("alice", "POST", `/rollouts/${R.rolledOut}/approve`);
  await until("the dev rollout", async () => (await get(`/rollouts/${R.rolledOut}`)).state === "succeeded");

  // staging: one apply, which triggers the next plan with its real output.
  R.applied = (await plan("bob", "network/staging", {}, "unconfirmed")).id;
  await apply("alice", R.applied);
  const cascaded = await until(
    "the cascade",
    async () => (await get(`/environments/${E["app/staging"].id}/runs`))[0],
  );
  await reached(cascaded.id, "unconfirmed");
  R.cascaded = (await apply("alice", cascaded.id)).id;

  R.command = (
    await call("alice", "POST", `/environments/${E["app/dev"].id}/commands`, { command: "state list" })
  ).id;
  await reached(R.command, "finished");

  // Delete what app/staging created: a scheduled check finds it while the rest goes on.
  fs.rmSync(path.join(ROOT, ".dev/showcase/staging.conf"));
  await call("admin", "PATCH", `/environments/${E["app/staging"].id}`, { drift_check_enabled: true });

  R.mocked = (await plan("bob", "app/prod", {}, "unconfirmed")).id;
  R.behind = (await plan("bob", "app/prod")).id;
  R.prod = (await plan("bob", "network/prod", {}, "unconfirmed")).id;
  R.failed = (await plan("bob", "dns/dev", {}, "failed")).id;
  await apply("alice", (await plan("bob", "dns/staging", {}, "unconfirmed")).id);
  R.destroy = (await plan("admin", "dns/staging", { type: "destroy" }, "unconfirmed")).id;

  commit("network", "Bob", "feat: database subnet, wider public subnet, no NAT", {
    "main.tf": network({ publicCidr: "10.20.0.0/23", nat: false, db: true }),
  });
  R.review = (await plan("bob", "network/staging", {}, "unconfirmed")).id;
  const thread = await call("alice", "POST", `/runs/${R.review}/comments`, {
    body: "Does anything still go out through this NAT gateway?",
    anchor: { kind: "resource", address: "terraform_data.nat_gateway", action: "delete" },
  });
  await call("bob", "POST", `/runs/${R.review}/comments`, {
    body: "No: the last job moved to a private endpoint last week.",
    parent_id: thread.id,
  });
  await call("bob", "POST", `/runs/${R.review}/comments`, {
    body: "@alice@dev.local could you confirm before the release on Thursday?",
  });
  commit("network", "Alice", "docs: describe the subnets", { "README.md": "# Network\n" });
  for (const n of ["dev", "staging", "prod"])
    await call("bob", "POST", `/environments/${E[`network/${n}`].id}/refresh-head`);

  /* --- a new environment across stacks, rolled out in order --- */
  await call("admin", "POST", `/spaces/${space.id}/environment-clones`, {
    reference_name: "staging",
    name: "qa",
    stack_ids: [S.network.id, S.app.id],
  });
  for (const e of await get(`/stacks/${S.app.id}/environments`))
    if (e.name === "qa") {
      const v = (await get(`/environments/${e.id}/variables`)).find((x) => x.name === "environment");
      await call("admin", "PATCH", `/environments/${e.id}/variables/${v.id}`, { value: "qa" });
    }
  R.rollout = await rollout({ env_name: "qa" });

  // One plan of each kind: what destroys, what changes, a mock, no change, a failed check.
  const all = await Promise.all(Object.values(S).map((s) => get(`/stacks/${s.id}/environments`)));
  const wanted = ["network/dev", "network/qa", "app/dev", "app/qa", "app/staging", "dns/dev"];
  const named = Object.keys(S).flatMap((s, i) => all[i].map((e) => [`${s}/${e.name}`, e.id]));
  R.bulk = (
    await call("bob", "POST", "/bulk-plans", {
      space_id: space.id,
      environment_ids: named.filter(([name]) => wanted.includes(name)).map(([, id]) => id),
    })
  ).id;
  await until("the bulk plan", async () => {
    const { counts } = await get(`/bulk-plans/${R.bulk}`);
    return counts.waiting + counts.running === 0;
  });

  /* --- what only shows in settings: added last, so that no run uses it --- */
  await call("admin", "PATCH", `/environments/${E["network/prod"].id}`, { labels: { monitored: "true" } });
  await call("admin", "PUT", `/environments/${E["network/prod"].id}/cloud-integration`, {
    provider: "aws",
    plan_role_arn: "arn:aws:iam::123456789012:role/stackd-network-plan",
    apply_role_arn: "arn:aws:iam::123456789012:role/stackd-network-apply",
    region: "eu-west-1",
  });
  const role = (account, name) => ({
    plan_role_arn: `arn:aws:iam::${account}:role/stackd-${name}-plan`,
    apply_role_arn: `arn:aws:iam::${account}:role/stackd-${name}-apply`,
  });
  await call("admin", "PUT", `/spaces/${space.id}/aws-profiles`, {
    profiles: {
      "dev-admin": role("111122223333", "dev-admin"),
      "prod-admin": role("123456789012", "prod-admin"),
      tfstates: { ...role("210987654321", "tfstates"), region: "eu-west-1" },
    },
  });
  await call("admin", "POST", `/stacks/${S.network.id}/notifications`, {
    name: "#infra-releases",
    kind: "slack",
    url: "https://hooks.slack.com/services/T000/B000/EXAMPLE",
    on_states: ["failed"],
    enabled: false,
  });
  await call("admin", "POST", `/spaces/${space.id}/secret-sources`, {
    name: "team-vault",
    provider: "proton_pass",
    config: {},
    bootstrap_secret: "example-only",
  });
  await call("admin", "POST", "/spaces", { name: "sandbox", description: "Nothing here yet" });
  const ci = await call("admin", "POST", "/service-accounts", { name: "ci-github", role: "writer" });
  await call("admin", "POST", `/service-accounts/${ci.id}/tokens`, {
    name: "github-actions",
    expires_in_days: 90,
  });
  await call("admin", "PUT", `/spaces/${space.id}/members`, {
    user_id: ci.id,
    role: "writer",
    allowed_tiers: [],
    can_destroy: false,
  });
  await until(
    "the drift (is STACKD_DRIFT_INTERVAL_SECONDS=120 set on the API?)",
    async () => (await get(`/environments/${E["app/staging"].id}`)).drift_status === "drifted",
    240,
  );
  R.drift = (await get(`/environments/${E["app/staging"].id}`)).drift_run_id;
  R.onDemand = (await plan("bob", "jobs/staging")).id;
  for (const who of ["admin", "alice"]) await call(who, "POST", "/auth/me/onboarded");

  return { R, live: E["jobs/dev"].id };
}

/** A run that stays in progress for a minute, for the live screens. */
export async function startLive(scene) {
  await stopLive(scene);
  return reached((await call("bob", "POST", `/environments/${scene.live}/runs`, {})).id, "planning");
}

export async function stopLive(scene) {
  const active = (await get(`/environments/${scene.live}/runs`)).find((r) => !DONE.includes(r.state));
  if (!active) return;
  await call("bob", "POST", `/runs/${active.id}/${active.state === "unconfirmed" ? "discard" : "cancel"}`);
  await until("the live run to stop", async () => DONE.includes((await get(`/runs/${active.id}`)).state));
}
