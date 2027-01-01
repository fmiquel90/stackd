export type Role = "reader" | "writer" | "approver" | "admin";
// Tiers are a configurable catalog now (no fixed dev/staging/prod) — a tier is referenced by name.
export type Tier = string;

export interface TierDef {
  id: string;
  name: string;
  requires_four_eyes: boolean;
  /** Whether repo hooks (`.stackd.yml`) may run at before_apply/after_apply on this tier (SPECS §8.3). */
  repo_hooks_at_apply: boolean;
  position: number;
  created_at: string;
}

/** A person signing in with Google, or a service account authenticating with an API token (SPECS §23). */
export type UserKind = "human" | "service";

export interface User {
  id: string;
  kind: UserKind;
  email: string;
  display_name: string | null;
  avatar_url: string | null;
  role: Role;
  allowed_tiers: string[];
  can_destroy: boolean;
  disabled: boolean;
  onboarded: boolean;
  last_login_at: string | null;
}

export interface Session {
  access_token: string;
  user: User;
}

export interface DevPersona {
  key: string;
  email: string;
  role: Role;
}

export interface MentionableUser {
  id: string;
  email: string;
  display_name: string | null;
}

export type RepoAuthKind = "none" | "token" | "deploy_key" | "github_app";
export type Tool = "opentofu" | "terraform";
export type VariableKind = "terraform" | "environment";

export interface Space {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
  /** The caller's effective role in the space: their membership's, `admin` for an instance admin. */
  my_role: Role;
}

export interface SpaceMember {
  user_id: string;
  kind: UserKind;
  email: string;
  display_name: string | null;
  role: Role;
  allowed_tiers: string[];
  can_destroy: boolean;
}

export interface Stack {
  id: string;
  space_id: string;
  name: string;
  description: string | null;
  repo_url: string;
  repo_auth_kind: RepoAuthKind;
  has_repo_secret: boolean;
  has_webhook_secret: boolean;
  project_root: string;
  trigger_paths: string[]; // repo-root globs that also concern the stack (SPECS §3.1)
  module_repos: string[]; // github_app: other repositories of the account `init` reads (§18.2)
  tool: Tool;
  tool_version: string;
  labels: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

/** A GitHub account connected through its own GitHub App (SPECS §18.2). Never carries a secret. */
export interface GithubConnection {
  id: string;
  owner: string;
  slug: string;
  html_url: string;
  /** Where the App is installed, or the repositories it may read are changed — on GitHub. */
  install_url: string;
  installed: boolean;
  receives_webhooks: boolean;
  /** The only space it serves; null = every space. */
  space_id: string | null;
  created_at: string;
}

export interface GithubRepository {
  full_name: string;
  default_branch: string;
  private: boolean;
  archived: boolean;
}

export interface DetectedEnvironment {
  name: string;
  /** Suggested from the name; null when nothing in it points to a tier. */
  tier: Tier | null;
  backend_config_file: string | null;
  var_files: string[];
}

/** A stack the repository seems to hold (SPECS §18.7): a proposal, nothing is created. */
export interface DetectedStack {
  name: string;
  project_root: string;
  backend: string;
  tool: Tool;
  tool_version: string;
  trigger_paths: string[];
  module_repos: string[];
  warnings: string[];
  /** The space's stack that already covers this folder. */
  existing_stack: string | null;
  environments: DetectedEnvironment[];
}

/** `GET /spaces/{id}/overview`: a whole space in one read (SPECS §12). */
export interface SpaceOverview {
  stacks: Stack[];
  /** `runs`, newest first: those not over, the last real outcome, the last finished tracked run. */
  environments: (Environment & { runs: Run[] })[];
}

export interface Environment {
  id: string;
  stack_id: string;
  name: string;
  tier: Tier;
  branch: string;
  autodeploy: boolean;
  protected: boolean;
  require_second_pair_of_eyes: boolean;
  managed_state: boolean;
  allow_mock_apply: boolean;
  allow_fallback_apply: boolean;
  backend_config_file: string | null;
  backend_config: Record<string, unknown> | null;
  /** The repo's tfvars files (SPECS §3.4), relative to the project root, in `-var-file` order. */
  var_files: string[];
  head_sha: string | null;
  commits_ahead: number | null;
  affects_project_root: boolean | null;
  stale: boolean;
  drift_status: "unknown" | "in_sync" | "drifted" | "error";
  last_drift_checked_at: string | null;
  drift_run_id: string | null;
  drift_check_enabled: boolean;
  /** Unmanaged state (SPECS §19.7): the last state serial/lineage Stackd observed. */
  state_serial: number | null;
  state_lineage: string | null;
  state_observed_at: string | null;
  /** The state was written outside Stackd since its last observation; null when not flagged. */
  out_of_band_change: OutOfBandChange | null;
  locked: boolean;
  labels: Record<string, unknown> | null;
  position: number;
}

export interface OutOfBandChange {
  detected_at: string;
  run_id: string | null;
  expected_serial: number | null;
  expected_lineage: string | null;
  observed_serial: number | null;
  observed_lineage: string | null;
}

export interface ResolvedVariable {
  name: string;
  injected_name: string;
  /** "dependency": an upstream output (or its mock) the next run adds at claim time (SPECS §12). */
  kind: VariableKind | "dependency";
  sensitive: boolean;
  hcl: boolean;
  /** "set:<name>" | "stack" | "env" | "dependency:<stack/env>" | "mock". */
  provenance: string;
  /** A layer's value is a string (masked when sensitive); a dependency input's is the output's JSON
   * value (any JSON type) or the mock's; null when there is none (missing, sensitive). */
  value: unknown;
  /** Overridden: the next run does not inject this entry. */
  shadowed?: boolean;
  /** The provenance of the value injected instead ("oidc": dropped for the cloud integration). */
  shadowed_by?: string | null;
  /** Dependency entries: the upstream environment, as "stack/env". */
  upstream?: string | null;
  upstream_environment_id?: string | null;
  /** Dependency entries: the upstream output read. */
  output_name?: string | null;
  /** Dependency entries: the upstream has no real value yet; `value` holds the mock. */
  mock?: boolean;
  /** Dependency entries: no output and no mock — the next run fails at its claim. */
  missing?: boolean;
  /** Why the next run fails on this input: "missing_upstream_output" | "sensitive_output". */
  error?: string | null;
}

export interface VariableSet {
  id: string;
  space_id: string;
  name: string;
  description: string | null;
  auto_attach: boolean;
  selector: Record<string, unknown> | null;
}

export type SecretFallbackMode = "error" | "static" | "break_glass";

export interface Variable {
  id: string;
  kind: VariableKind;
  name: string;
  sensitive: boolean;
  hcl: boolean;
  value: string | null; // masked ("•••") for sensitive / reference variables
  secret_source_id: string | null;
  secret_ref: string | null;
  secret_fallback_mode: SecretFallbackMode | null;
}

export type RunState =
  | "queued"
  | "preparing"
  | "planning"
  | "checking"
  | "unconfirmed"
  | "confirmed"
  | "applying"
  | "running"
  | "finished"
  | "failed"
  | "discarded"
  | "canceled";

/** One hook check (SPECS §8.3): `stage` is the hook stage it ran at (before_init … after_apply). */
export type CheckResult = {
  name: string;
  status: string; // "ok" | "warn" | "fail"
  detail?: string | null;
  stage?: string;
  /** Tail of the hook's output (stdout/stderr), when the API records it. */
  output?: string | null;
  /** `platform` (DB hook) or `repo` (`.stackd.yml`), when known. */
  source?: string | null;
  hook_id?: string | null;
  /** Platform hooks: where the hook is defined (`stack` or `environment`). */
  hook_scope?: string | null;
};

export type RunType = "tracked" | "proposed" | "destroy" | "command";
export type TriggeredBy = "manual" | "webhook" | "dependency" | "api" | "schedule" | "rollout";

/** Mirrors the API's `RunOut` (api/app/runs/schemas.py). */
/** Plan options of a run (SPECS §3.5): only the non-empty keys are present. */
export interface PlanOptions {
  targets?: string[];
  replace?: string[];
}

export interface Run {
  id: string;
  environment_id: string;
  type: RunType;
  state: RunState;
  /** Command runs only: the allowlisted subcommand and its args (SPECS §4.3). */
  command: { name: string; args: string[] } | null;
  /** A targeted / replace plan (SPECS §3.5): `-target=` / `-replace=` addresses; null for a full plan. */
  plan_options?: PlanOptions | null;
  commit_sha: string | null;
  commit_message: string | null;
  commit_author: string | null;
  triggered_by: TriggeredBy;
  trigger_user_id: string | null;
  /** A stop was asked of the worker executing the run (SPECS §4.1); it ends when the worker reports. */
  cancel_requested_at?: string | null;
  confirmed_by_user_id: string | null;
  /** The cascade group the run belongs to (SPECS §9.2/§9.4). */
  run_group_id?: string | null;
  parent_run_id?: string | null;
  run_group?: { id: string; status: "running" | "partial_failure" | "succeeded" } | null;
  /** GET /runs/{id} only: who confirmed — `rollout` = the system under a rollout's approval, the
   * confirmer being its approver, who never saw this plan (SPECS §21.5). */
  confirmed_via?: "user" | "autodeploy" | "rollout" | null;
  /** The environment rollout the run belongs to (SPECS §21). */
  rollout_id?: string | null;
  /** The bulk plan the run belongs to (SPECS §24): a read-only plan of the env's branch. */
  bulk_plan_id?: string | null;
  worker_id: string | null;
  plan_summary: { add?: number; change?: number; destroy?: number } | null;
  // `results`: every hook check result (ok/warn/fail) with its stage; `checks`: the warn/fail ones.
  check_results: { checks?: CheckResult[]; results?: CheckResult[] } | null;
  used_mocks: boolean;
  used_secret_fallback: boolean;
  variable_provenance: Record<string, string> | null;
  error: string | null;
  claimed_at: string | null;
  /** Set by a human confirm and by the system auto-confirm alike: "an apply was decided". */
  confirmed_at: string | null;
  finished_at: string | null;
  created_at: string;
  /** Who discarded or canceled the run (null: the system, or not recorded). */
  ended_by_user_id?: string | null;
  /** Runs this run triggered downstream (cascade), once it finished. */
  triggered_run_ids?: string[];
  /** A queued run: the run holding its environment. */
  blocked_by_run_id?: string | null;
  /** Runs queued behind this one on its environment. */
  waiting_run_ids?: string[];
}

export interface LogChunk {
  phase: string;
  section: string | null;
  seq: number;
  lines: { t: string; msg: string }[];
}

export type NotificationKindInbox =
  | "approval_request"
  | "run_finished"
  | "run_failed"
  | "comment_reply"
  | "mention"
  | "drift_detected"
  | "out_of_band_change"
  | "rollout_paused"
  | "rollout_succeeded"
  | "rollout_failed"
  | "rollout_upstream_changed";

export interface UserNotification {
  id: string;
  kind: NotificationKindInbox;
  run_id: string | null;
  comment_id: string | null;
  context: Record<string, unknown> | null;
  read: boolean;
  created_at: string;
  /** The run's current state, when the API sends it (newer APIs). */
  run_state?: string | null;
  /** A decision request whose run no longer waits for anyone (newer APIs). */
  resolved?: boolean;
}

// Plan-review comment (SPECS §16). `anchor` is null for a general thread, or pins it to the plan.
export interface CommentAnchor {
  kind: "plan_line" | "resource";
  phase?: string;
  seq?: number;
  line_start?: number;
  line_end?: number;
  snippet?: string;
  address?: string;
  action?: string;
}

export interface RunComment {
  id: string;
  run_id: string;
  parent_id: string | null;
  author_user_id: string | null;
  author_email: string | null;
  body: string;
  anchor: CommentAnchor | null;
  resolved: boolean;
  resolved_by_user_id: string | null;
  created_at: string;
  edited_at: string | null;
}

export interface AuditEvent {
  id: string;
  actor_kind: string;
  actor_email: string | null;
  action: string;
  target_kind: string | null;
  target_id: string | null;
  /** Who acted, in words (an email, `worker <name>`, `system`), when the API sends it (newer APIs). */
  actor_label?: string | null;
  /** The target in words ("demo-app/prod", "pool prod-aws"), when the API sends it (newer APIs). */
  target_label?: string | null;
  context: Record<string, unknown> | null;
  created_at: string;
}

// An environment's published Terraform outputs (sensitive ones masked: value === null).
export interface EnvOutput {
  name: string;
  value: string | null;
  sensitive: boolean;
}

export type LaunchMode = "manual" | "on_demand";
/** Tool → exact versions an on-demand pool's launched worker has (`{"opentofu": ["1.12.2"]}`). */
export type PoolTools = Partial<Record<Tool, string[]>>;

export interface WorkerPool {
  id: string;
  /** The only space whose runs its workers take (SPECS §3.7). */
  space_id: string;
  name: string;
  labels: Record<string, unknown> | null;
  /** SPECS §7.6: an `on_demand` pool gets one disposable worker per job, started through `wakeup_url`. */
  launch_mode: LaunchMode;
  wakeup_url: string | null;
  /** The wake-up key is write-only: only whether one is stored. */
  wakeup_api_key_set: boolean;
  max_launches: number;
  tools: PoolTools | null;
  created_at: string;
}

/** The launch fields of `POST /worker-pools` and `PATCH /worker-pools/{id}` (a field left out is kept). */
export interface PoolLaunchConfig {
  launch_mode?: LaunchMode;
  wakeup_url?: string | null;
  /** Omitted = keep the stored key; `null` = clear it (the pool must end up manual). */
  wakeup_api_key?: string | null;
  max_launches?: number;
  tools?: PoolTools | null;
}

/** `POST /worker-pools/{id}/wakeup-probe`: `GET {wakeup_url}/probe` with the key — never its body. */
export interface WakeupProbe {
  ok: boolean;
  status: number | null;
  error: string | null;
}

export type LaunchState = "pending" | "launched" | "registered" | "done" | "failed";

/** An on-demand worker launch (SPECS §7.6), as the pool's admins see it. */
export interface WorkerLaunch {
  id: string;
  state: LaunchState;
  /** The run that motivated it (informational: the worker claims whatever it can). */
  run_id: string | null;
  wakeups: number;
  created_at: string;
  launched_at: string | null;
  registered_at: string | null;
  finished_at: string | null;
  /** The launcher's handle, e.g. the ECS task ARN. */
  external_id: string | null;
  worker_id: string | null;
  /** `failed`: why. */
  error: string | null;
  /** The last wake-up's failure, if any; cleared once the launcher accepted one. */
  last_wakeup_error: string | null;
}

/** `GET /workers`. */
export interface Worker {
  id: string;
  pool_id: string;
  /** Its pool's space: the only one whose runs it takes (SPECS §3.7). */
  space_id: string;
  name: string;
  status: string;
  labels: Record<string, unknown> | null;
  version: string | null;
  runner: string | null;
  tools: Record<string, unknown> | null;
  last_heartbeat_at: string | null;
  /** Set on a one-shot worker: the on-demand launch it registered for (SPECS §7.6). */
  launch_id: string | null;
}

// Pool creation returns the agent token in cleartext exactly once — never retrievable again.
export interface PoolCreated extends WorkerPool {
  token: string;
}

// Service accounts & API tokens (SPECS §23) — instance admin.
export interface ServiceAccount {
  id: string;
  name: string;
  email: string;
  /** Instance role: reader or writer only (no instance-admin token). */
  role: Role;
  disabled: boolean;
  created_at: string;
  /** Tokens neither revoked nor expired. */
  active_tokens: number;
}

export interface ApiToken {
  id: string;
  name: string;
  /** Display prefix only (`stkd_ab12…`): the token itself is stored hashed. */
  prefix: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

/** Token creation returns the raw token exactly once — never retrievable again. */
export interface ApiTokenCreated extends ApiToken {
  token: string;
}

// Configuration export / import of a space (SPECS §22). The document is opaque to the UI: it is
// read from a file and posted back as is (the API validates it strictly).
export type ConfigDocument = Record<string, unknown>;

export type ImportOp = "created" | "updated" | "unchanged";

export interface ImportChange {
  op: ImportOp;
  kind: string;
  path: string;
  fields?: string[];
}

export interface ImportSkipped {
  kind: string;
  path: string;
  reason: string;
  [extra: string]: unknown;
}

export interface ImportMissingSecret {
  path: string;
  item: string;
  [extra: string]: unknown;
}

export interface ImportWarning {
  kind: string;
  path?: string;
  reason?: string;
  fields?: string[];
  [extra: string]: unknown;
}

export interface ImportReport {
  dry_run: boolean;
  summary: { created: number; updated: number; unchanged: number; skipped: number };
  changes: ImportChange[];
  skipped: ImportSkipped[];
  missing_secrets: ImportMissingSecret[];
  warnings: ImportWarning[];
  id_map: { stacks: Record<string, string>; environments: Record<string, string> };
  /** Tokens of the worker pools the import created — once, never in a dry run. */
  worker_pool_tokens: { name: string; token: string }[];
}

export interface QueueEntry {
  run_id: string;
  environment_id: string;
  type: RunType;
  /** Part of a bulk plan (SPECS §24): it runs after everyone else's. */
  bulk_plan_id?: string | null;
  state: string;
  created_at: string;
  claimed_at: string | null;
  worker_id: string | null;
  blocking_reason: string | null;
  /** `launch_failed`: the failed launch's error; `launching`: its last wake-up failure, if any (SPECS §7.6). */
  launch_error?: string | null;
  /** Claim backoff (SPECS §7.2): not claimed before this, after `claim_attempts` transient failures. */
  claimable_after: string | null;
  claim_attempts: number;
}

export interface HealthWorker {
  id: string;
  name: string;
  pool_id: string;
  pool: string | null;
  pool_labels: Record<string, unknown> | null;
  labels: Record<string, unknown> | null;
  status: string;
  online: boolean;
  last_heartbeat_at: string | null;
  seconds_since_heartbeat: number | null;
  version: string | null;
  /** Execution runner the agent declared (SPECS §7.4): `docker` (prod), `isolated` (one uid per
   * command, no Docker daemon) or `local` (trusted dev). */
  runner: string | null;
  /** Set on a one-shot worker: the launch it registered for (SPECS §7.6). */
  launch_id: string | null;
}

export interface Health {
  status: string;
  env: string;
  version: string;
  checks: { database: string };
  workers: { total: number; online: number; items: HealthWorker[] };
  runs: { active: number; queued: number };
  log_buffer: { size: number; recent_warn_error: number };
}

export interface LogEntry {
  ts: string;
  level: string;
  logger: string;
  msg: string;
  event?: string;
  run_id?: string;
  worker_id?: string;
  request_id?: string;
  // http.request access logs carry these (see the API access-log middleware).
  method?: string;
  path?: string;
  status?: number;
  duration_ms?: number;
  [key: string]: unknown;
}
