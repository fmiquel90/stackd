// Regenerates docs/showcase/screens from a live dev instance (see ../README.md).
//   node capture.mjs             builds the scene, then takes every capture
//   node capture.mjs --keep      every capture again, on the scene built before
//   node capture.mjs graph rollout   only the captures whose name matches, on the scene built before
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { build, call, startLive, stopLive } from "./scene.mjs";

const HERE = import.meta.dirname;
const { chromium } = createRequire(path.join(HERE, "../../../front/package.json"))("@playwright/test");
const FRONT = process.env.SHOWCASE_FRONT_URL ?? "http://localhost:5173";
const LAUNCHER = process.env.SHOWCASE_LAUNCHER_URL ?? "http://localhost:8099/launch";
const OUT = path.join(HERE, "../screens");
const STATE = path.join(HERE, "../../../.dev/showcase/scene.json");
const only = process.argv.slice(2).filter((a) => a !== "--keep");
const rebuild = process.argv.length === 2;

// Stands for the launcher of the on-demand pool: accepts every wake-up, starts nothing.
const launcher = http.createServer((_, res) => res.writeHead(202).end()).listen(new URL(LAUNCHER).port);

if (rebuild) fs.writeFileSync(STATE, JSON.stringify(await build({ launcherUrl: LAUNCHER })));
const scene = JSON.parse(fs.readFileSync(STATE, "utf8"));
const { R } = scene;

/* ---------------- GitHub ---------------- */

// A GitHub App needs a real GitHub account: these answers of the API are made up, the screens are not.
const connection = {
  id: "g1",
  owner: "acme",
  slug: "stackd-acme",
  html_url: "https://github.com/apps/stackd-acme",
  install_url: "https://github.com/apps/stackd-acme/installations/new",
  installed: true,
  receives_webhooks: true,
  space_id: null,
  created_at: new Date().toISOString(),
};
const detected = (name, root, envs) => ({
  name,
  project_root: root,
  backend: "s3",
  tool: "opentofu",
  tool_version: "1.12",
  trigger_paths: [],
  module_repos: [],
  warnings: [],
  existing_stack: null,
  environments: envs.map((e) => ({
    name: e,
    tier: e === "production" ? "prod" : e,
    backend_config_file: `${e}.config`,
    var_files: [`${e}.tfvars`],
  })),
});
async function fakeGithub(page, connections = [connection]) {
  const json = (body) => (route) => route.fulfill({ json: body });
  await page.route("**/api/v1/github/apps", json(connections));
  await page.route("**/api/v1/github/apps/*/repositories*", (route) =>
    route.fulfill({
      json: {
        repositories: [
          { full_name: "acme/infrastructure", default_branch: "main", private: true, archived: false },
        ],
        truncated: false,
      },
    }),
  );
  await page.route("**/api/v1/github/apps/*/detect", (route) =>
    route.fulfill({
      json: {
        repository: "acme/infrastructure",
        branch: "main",
        commit_sha: "4f1c2a90d3b7e6f5a1c8d2b4e9f0a7c6b5d4e3f2",
        stacks: [
          detected("network", "src/network", ["dev", "staging", "production"]),
          detected("database", "src/database", ["staging", "production"]),
        ],
        warnings: [],
        truncated: false,
      },
    }),
  );
}

/* ---------------- The captures ---------------- */

const button = (name) => (page) => page.getByRole("button", { name }).first().click();
const menu = (name) => async (page) => {
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name }).click();
};
const envs = "/s/demo/stacks";
const VIDEO = { fixed: true }; // 1440×900 whatever the content: the intro video frames these

/** [file name, persona, path, options]. `act` runs before the capture; `fixed` keeps 1440×900. */
const SHOTS = [
  ["sign-in", null, "/"],
  ["welcome", "bob", "/s/demo", { fixed: true }],

  ["overview", "alice", "/s/demo", VIDEO],
  ["overview-matrix", "alice", "/s/demo"],
  ["overview-light", "alice", "/s/demo", { theme: "light", fixed: true }],
  ["overview-empty-space", "admin", "/s/sandbox", { fixed: true }],
  [
    "command-palette",
    "alice",
    "/s/demo",
    { act: async (p) => (await p.keyboard.press("Control+k"), p.keyboard.type("net")), fixed: true },
  ],
  ["notifications", "alice", "/s/demo", { act: button(/notification/i), fixed: true }],
  ["keyboard-shortcuts", "alice", "/s/demo", { act: (p) => p.keyboard.press("?"), fixed: true }],

  ["new-stack", "admin", "/s/demo", { act: button("New stack"), fixed: true }],
  ["import-connect-github", "admin", "/s/demo/import", { before: (p) => fakeGithub(p, []) }],
  [
    "import-from-github",
    "admin",
    "/s/demo/import",
    {
      before: fakeGithub,
      act: async (p) => {
        await p.getByLabel("Repository").selectOption("acme/infrastructure");
        await p.getByRole("button", { name: "Find its stacks" }).click();
      },
    },
  ],
  ["new-environment-across-stacks", "admin", "/s/demo", { act: button(/New environment/), fixed: true }],

  ["bulk-plan-choose", "alice", "/s/demo", { act: button(/^Plan these/), fixed: true }],
  ["bulk-plan", "alice", `/bulk-plans/${R.bulk}`],

  ["stack-environments", "alice", `${envs}/network`],
  ["stack-add-environment", "admin", `${envs}/network`, { act: button("Add environment"), fixed: true }],
  ["stack-settings-general", "admin", `${envs}/network?tab=settings`],
  ["stack-settings-variables", "admin", `${envs}/app?tab=settings&sub=variables`],
  ["stack-settings-hooks", "admin", `${envs}/network?tab=settings&sub=hooks`],
  ["stack-settings-notifications", "admin", `${envs}/network?tab=settings&sub=notifications`],
  ["stack-settings-secret-sources", "admin", `${envs}/network?tab=settings&sub=secrets`],

  ["environment-runs", "alice", `${envs}/network/envs/staging`],
  ["environment-inputs", "alice", `${envs}/app/envs/prod?tab=inputs`],
  ["environment-outputs", "alice", `${envs}/network/envs/staging?tab=outputs`],
  ["environment-dependencies", "alice", `${envs}/app/envs/staging?tab=dependencies`],
  ["environment-state", "alice", `${envs}/network/envs/dev?tab=state`],
  ["environment-drift", "alice", `${envs}/app/envs/staging`],
  [
    "environment-plan-options",
    "alice",
    `${envs}/network/envs/dev`,
    { act: menu(/Plan with options/), fixed: true },
  ],
  ["environment-run-command", "alice", `${envs}/app/envs/dev`, { act: menu(/Run a command/), fixed: true }],
  ["environment-promote", "alice", `${envs}/network/envs/dev`, { act: menu(/Promote from/), fixed: true }],
  [
    "environment-plan-destroy",
    "admin",
    `${envs}/network/envs/dev`,
    { act: menu(/Plan a destroy/), fixed: true },
  ],
  ["environment-settings-general", "admin", `${envs}/network/envs/prod?tab=settings`],
  ["environment-settings-protections", "admin", `${envs}/network/envs/prod?tab=settings&sub=protections`],
  ["environment-settings-state", "admin", `${envs}/network/envs/prod?tab=settings&sub=state`],
  ["environment-settings-variables", "admin", `${envs}/network/envs/prod?tab=settings&sub=variables`],
  ["environment-settings-hooks", "admin", `${envs}/dns/envs/dev?tab=settings&sub=hooks`],
  ["environment-settings-notifications", "admin", `${envs}/network/envs/prod?tab=settings&sub=notifications`],
  ["environment-settings-cloud", "admin", `${envs}/network/envs/prod?tab=settings&sub=cloud`],
  ["environment-settings-danger", "admin", `${envs}/network/envs/prod?tab=settings&sub=danger`],

  ["run-plan-review", "alice", `/runs/${R.review}?tab=plan`, VIDEO],
  ["run-plan-review-light", "alice", `/runs/${R.review}?tab=plan`, { theme: "light", fixed: true }],
  ["run-checks", "alice", `/runs/${R.review}?tab=checks`],
  ["run-logs", "alice", `/runs/${R.review}?tab=logs`, { fixed: true }],
  ["run-inputs", "alice", `/runs/${R.cascaded}?tab=inputs`],
  ["run-discussion", "alice", `/runs/${R.review}?tab=discussion`],
  [
    "run-confirm-prod",
    "alice",
    `/runs/${R.prod}?tab=plan`,
    {
      ...VIDEO,
      act: async (p) => {
        await p
          .getByRole("button", { name: /^Confirm apply/ })
          .first()
          .click();
        await p.getByRole("dialog").getByRole("textbox").fill("network/prod");
      },
    },
  ],
  [
    "run-not-allowed",
    "bob",
    `/runs/${R.prod}?tab=plan`,
    { before: () => call("bob", "POST", "/auth/me/onboarded") },
  ],
  ["run-applied", "alice", `/runs/${R.applied}?tab=plan`],
  ["run-mocked-blocked", "alice", `/runs/${R.mocked}?tab=plan`],
  ["run-failed-check", "alice", `/runs/${R.failed}?tab=checks`],
  ["run-destroy", "alice", `/runs/${R.destroy}?tab=plan`],
  ["run-command", "alice", `/runs/${R.command}?tab=logs`],

  ["run-drift", "alice", `/runs/${R.drift}?tab=plan`],

  ["graph", "alice", "/s/demo/graph", VIDEO],
  [
    "graph-environment",
    "alice",
    "/s/demo/graph",
    { act: (p) => p.locator(".react-flow__node").nth(1).click(), fixed: true },
  ],
  ["graph-list", "alice", "/s/demo/graph?view=list"],
  ["graph-link-stacks", "alice", "/s/demo/graph", { act: button("Link stacks…"), fixed: true }],
  ["rollouts", "alice", "/s/demo/rollouts"],
  ["rollout-awaiting-approval", "alice", `/rollouts/${R.rollout}`],
  ["rollout-done", "alice", `/rollouts/${R.rolledOut}`],

  ["variable-sets", "admin", "/s/demo/variable-sets"],
  ["variable-set-variables", "admin", "/s/demo/variable-sets/datadog"],
  ["variable-set-attachments", "admin", "/s/demo/variable-sets/region-local?tab=attachments"],
  ["variable-set-settings", "admin", "/s/demo/variable-sets/datadog?tab=settings"],

  ["run-in-progress", "alice", () => liveRun().then((id) => `/runs/${id}?tab=logs`), { fixed: true }],
  ["queue", "alice", "/queue", VIDEO],
  ["workers", "admin", "/workers", VIDEO],
  ["workers-full", "admin", "/workers"],
  ["workers-launches", "admin", "/workers", { act: button(/launches/i) }],
  [
    "workers-new-on-demand-pool",
    "admin",
    "/workers",
    { act: (p) => p.getByRole("radio", { name: /On demand/ }).check() },
  ],
  ["worker-diagnostics", "admin", "/workers", { act: button("Diagnostics"), settle: 12_000, fixed: true }],
  ["audit", "admin", "/audit", VIDEO],

  ["settings-preferences", "alice", "/settings"],
  ["settings-tiers", "admin", "/settings?section=tiers"],
  ["settings-users", "admin", "/settings?section=users"],
  ["settings-service-accounts", "admin", "/settings?section=service-accounts"],
  [
    "settings-service-account-tokens",
    "admin",
    "/settings?section=service-accounts",
    { act: button(/Tokens/), fixed: true },
  ],
  ["settings-github", "admin", "/settings?section=github", { before: fakeGithub }],
  [
    "settings-github-replace",
    "admin",
    "/settings?section=github",
    { before: fakeGithub, act: button("Replace App…"), fixed: true },
  ],
  ["settings-spaces", "admin", "/settings?section=spaces"],
  ["settings-members", "admin", "/settings?section=members&space=demo"],
  ["settings-aws-profiles", "admin", "/settings?section=aws-profiles&space=demo"],
  ["settings-configuration", "admin", "/settings?section=configuration&space=demo"],
  ["settings-deployment", "admin", "/settings?section=deployment"],

  ["phone-overview", "alice", "/s/demo", { phone: true }],
  ["phone-run", "alice", `/runs/${R.review}?tab=plan`, { phone: true }],
  ["phone-menu", "alice", "/s/demo", { phone: true, act: button("Menu") }],
];

async function liveRun() {
  const run = await startLive(scene);
  await new Promise((r) => setTimeout(r, 6000)); // some log lines
  return run.id;
}

/* ---------------- Taking them ---------------- */

const browser = await chromium.launch(
  process.env.SHOWCASE_CHROMIUM ? { executablePath: process.env.SHOWCASE_CHROMIUM } : {},
);
if (!only.length) {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
}
const failures = [];
const files = [];

// The API allows 30 session refreshes a minute per client, and each page load is one.
let nextLoad = 0;
async function turn() {
  const wait = nextLoad - Date.now();
  nextLoad = Math.max(nextLoad, Date.now()) + 2100;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

async function take(name, persona, target, o, file) {
  const width = o.phone ? 390 : 1440;
  const height = o.phone ? 844 : 900;
  const context = await browser.newContext({
    baseURL: FRONT,
    viewport: { width, height },
    deviceScaleFactor: 2,
    colorScheme: o.theme ?? "dark",
    reducedMotion: "reduce",
    locale: "en-GB",
    timezoneId: "UTC",
  });
  const page = await context.newPage();
  try {
    if (persona) await context.request.post("/api/v1/auth/dev/login", { data: { persona } });
    await o.before?.(page);
    const url = typeof target === "function" ? await target() : target;
    await turn();
    await page.goto(url);
    await page.waitForTimeout(2500);
    if (persona && (await page.getByText("Sign in with Google").count())) throw new Error("not signed in");
    if (o.act) {
      await o.act(page);
      await page.waitForTimeout(o.settle ?? 900);
    }
    if (!o.fixed && !o.phone) {
      const hidden = await page.evaluate(() => {
        const main = document.getElementById("content");
        return main ? main.scrollHeight - main.clientHeight : 0;
      });
      if (hidden > 0) {
        await page.setViewportSize({ width, height: Math.min(height + hidden, 2400) });
        await page.waitForTimeout(500);
      }
    }
    await page.screenshot({ path: file });
    files.push(file);
  } catch (e) {
    failures.push(`${name}: ${e.message.split("\n")[0]}`);
    await page.screenshot({ path: path.join(path.dirname(STATE), `failed-${name}.png`) }).catch(() => {});
  }
  await context.close();
}

const jobs = SHOTS.map((shot, i) => ({ shot, n: String(i + 1).padStart(2, "0") })).filter(
  ({ shot }) => !only.length || only.some((w) => shot[0].includes(w)),
);
// One by one, before the others: what does not last. The welcome is shown until that persona is
// onboarded, the on-demand launch until it times out, and the run in progress must not show elsewhere.
const FIRST = ["welcome", "run-in-progress", "queue"];
const one = ({ shot: [name, persona, target, o = {}], n }) =>
  take(name, persona, target, o, path.join(OUT, `${n}-${name}.png`));
for (const j of jobs.filter(({ shot }) => FIRST.includes(shot[0]))) await one(j);
await stopLive(scene);
const rest = jobs.filter(({ shot }) => !FIRST.includes(shot[0]));
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let j; (j = rest.shift());) await one(j);
  }),
);

if (files.length)
  execFileSync("uv", ["run", "--no-project", "--with", "pillow", path.join(HERE, "images.py"), ...files], {
    stdio: "inherit",
  });

await browser.close();
launcher.close();
console.log(`${files.length} captures`);
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
}
