import { api, apiBlob, apiFile, ApiError } from "./client";
import type {
  ApiToken,
  ApiTokenCreated,
  AuditEvent,
  CommentAnchor,
  ConfigDocument,
  DetectedStack,
  GithubConnection,
  GithubRepository,
  ImportReport,
  ServiceAccount,
  Environment,
  EnvOutput,
  Health,
  LogChunk,
  LogEntry,
  MentionableUser,
  PoolCreated,
  PoolLaunchConfig,
  RunComment,
  QueueEntry,
  RepoAuthKind,
  ResolvedVariable,
  Role,
  PlanOptions,
  Run,
  RunState,
  Space,
  SpaceOverview,
  SpaceMember,
  Stack,
  Tier,
  TierDef,
  Tool,
  User,
  UserNotification,
  Variable,
  VariableKind,
  VariableSet,
  WakeupProbe,
  Worker,
  WorkerLaunch,
  WorkerPool,
} from "./types";

export interface UserUpdate {
  role?: Role;
  allowed_tiers?: string[];
  can_destroy?: boolean;
  disabled?: boolean;
}

// Admin-only (server enforces require_role(admin); the UI also hides it for non-admins).
export const users = {
  list: () => api<User[]>("/users"),
  update: (id: string, body: UserUpdate) => api<User>(`/users/${id}`, { method: "PATCH", body }),
  // Minimal directory for @mention autocomplete — readable by any authenticated user.
  mentionable: () => api<MentionableUser[]>("/users/mentionable"),
};

// Configurable tier catalog (§2.4). Listing is open (forms need it); mutations are admin.
export interface NewTier {
  name: string;
  requires_four_eyes?: boolean;
  position?: number;
}

export const tiers = {
  list: () => api<TierDef[]>("/tiers"),
  create: (body: NewTier) => api<TierDef>("/tiers", { body }),
  update: (
    id: string,
    body: { requires_four_eyes?: boolean; repo_hooks_at_apply?: boolean; position?: number },
  ) => api<TierDef>(`/tiers/${id}`, { method: "PATCH", body }),
  remove: (id: string) => api<void>(`/tiers/${id}`, { method: "DELETE" }),
};

export interface StackPatch {
  name?: string;
  description?: string | null;
  repo_url?: string;
  repo_auth_kind?: RepoAuthKind;
  repo_secret?: string; // write-only; "" clears it, omit to keep
  module_repos?: string[];
  webhook_secret?: string; // write-only HMAC secret; "" clears it, omit to keep
  project_root?: string;
  trigger_paths?: string[];
  tool?: Tool;
  tool_version?: string;
  labels?: Record<string, string> | null;
}

export interface CheckRepoResult {
  ok: boolean;
  branches: string[];
  detail: string | null;
}

export interface NewStack {
  space_id?: string; // target space (§6); omit to use the bootstrap space
  name: string;
  repo_url: string;
  tool: Tool;
  tool_version: string;
  project_root?: string;
  description?: string;
}

// Spaces & per-space RBAC (§2/§6, Phase F).
export interface NewSpaceMember {
  user_id: string;
  role: Role;
  allowed_tiers: string[];
  can_destroy: boolean;
}

export const spaces = {
  list: () => api<Space[]>("/spaces"),
  create: (body: { name: string; description?: string }) => api<Space>("/spaces", { body }),
  /** Every stack and environment of the space, with the runs that decide each state (SPECS §12). */
  overview: (id: string) => api<SpaceOverview>(`/spaces/${id}/overview`),
  members: (id: string) => api<SpaceMember[]>(`/spaces/${id}/members`),
  setMember: (id: string, body: NewSpaceMember) =>
    api<SpaceMember>(`/spaces/${id}/members`, { method: "PUT", body }),
  removeMember: (id: string, userId: string) =>
    api<void>(`/spaces/${id}/members/${userId}`, { method: "DELETE" }),
  // Configuration export / import (SPECS §22) — space admin. The export is a download (attachment).
  exportConfig: (id: string) => apiFile(`/spaces/${id}/export`),
  importConfig: (id: string, doc: ConfigDocument, dryRun: boolean) =>
    api<ImportReport>(`/spaces/${id}/import?dry_run=${dryRun}`, { body: doc }),
};

// Service accounts & API tokens (SPECS §23) — instance admin. Disabling one is PATCH /users/{id}.
export interface NewServiceAccount {
  name: string;
  role: "reader" | "writer";
}

export const serviceAccounts = {
  list: () => api<ServiceAccount[]>("/service-accounts"),
  create: (body: NewServiceAccount) => api<ServiceAccount>("/service-accounts", { body }),
  tokens: (id: string) => api<ApiToken[]>(`/service-accounts/${id}/tokens`),
  /** Returns the raw token once: keep it in component state only, never in a cache or storage. */
  createToken: (id: string, body: { name: string; expires_in_days: number }) =>
    api<ApiTokenCreated>(`/service-accounts/${id}/tokens`, { body }),
  revokeToken: (id: string, tokenId: string) =>
    api<void>(`/service-accounts/${id}/tokens/${tokenId}`, { method: "DELETE" }),
};

export interface NewEnvironment {
  name: string;
  tier: Tier;
  branch: string;
  protected?: boolean;
  autodeploy?: boolean;
  managed_state?: boolean;
}

export const stacks = {
  list: () => api<Stack[]>("/stacks"),
  get: (id: string) => api<Stack>(`/stacks/${id}`),
  create: (body: NewStack) => api<Stack>("/stacks", { body }),
  update: (id: string, body: StackPatch) => api<Stack>(`/stacks/${id}`, { method: "PATCH", body }),
  remove: (id: string) => api<void>(`/stacks/${id}`, { method: "DELETE" }),
  checkRepo: (id: string) => api<CheckRepoResult>(`/stacks/${id}/check-repo`, { method: "POST" }),
  environments: (id: string) => api<Environment[]>(`/stacks/${id}/environments`),
  createEnvironment: (id: string, body: NewEnvironment) =>
    api<Environment>(`/stacks/${id}/environments`, { body }),
  // Stack-level variables (environment_id NULL — common to every env of the stack).
  variables: (id: string) => api<Variable[]>(`/stacks/${id}/variables`),
  addVariable: (id: string, body: NewVariable) => api<Variable>(`/stacks/${id}/variables`, { body }),
  updateVariable: (id: string, varId: string, body: VariablePatch) =>
    api<Variable>(`/stacks/${id}/variables/${varId}`, { method: "PATCH", body }),
  removeVariable: (id: string, varId: string) =>
    api<void>(`/stacks/${id}/variables/${varId}`, { method: "DELETE" }),
};

// GitHub connections (SPECS §18.2) and the import of a repository's stacks (§18.7).
export interface ImportedStack {
  name: string;
  project_root: string;
  tool: Tool;
  tool_version: string;
  trigger_paths: string[];
  module_repos: string[];
  environments: {
    name: string;
    tier: Tier;
    branch: string;
    managed_state: boolean;
    backend_config_file: string | null;
    var_files: string[];
  }[];
}

export const github = {
  list: () => api<GithubConnection[]>("/github/apps"),
  /** What the browser posts to GitHub to create the App. */
  start: (body: { organization: string | null; space_id?: string | null; replace_app_id?: string }) =>
    api<{ action_url: string; manifest: string }>("/github/apps/registration", { body }),
  finish: (body: { code: string; state: string }) => api<GithubConnection>("/github/apps", { body }),
  /** Ask GitHub where the App is installed. */
  sync: (id: string) => api<GithubConnection>(`/github/apps/${id}/sync`, { method: "POST" }),
  update: (id: string, body: { space_id: string | null }) =>
    api<GithubConnection>(`/github/apps/${id}`, { method: "PATCH", body }),
  remove: (id: string) => api<void>(`/github/apps/${id}`, { method: "DELETE" }),
  repositories: (id: string, spaceId: string) =>
    api<{ repositories: GithubRepository[]; truncated: boolean }>(
      `/github/apps/${id}/repositories?space_id=${encodeURIComponent(spaceId)}`,
    ),
  detect: (id: string, body: { space_id: string; repository: string; branch: string }) =>
    api<{ stacks: DetectedStack[]; truncated: boolean }>(`/github/apps/${id}/detect`, { body }),
  importStacks: (id: string, body: { space_id: string; repository: string; stacks: ImportedStack[] }) =>
    api<{ stack_ids: string[]; environments: number }>(`/github/apps/${id}/import`, { body }),
};

// Editable environment settings (PATCH) — all optional, omitted fields are left unchanged.
export interface EnvironmentPatch {
  name?: string;
  tier?: Tier;
  branch?: string;
  protected?: boolean;
  autodeploy?: boolean;
  require_second_pair_of_eyes?: boolean;
  managed_state?: boolean;
  allow_mock_apply?: boolean;
  allow_fallback_apply?: boolean;
  drift_check_enabled?: boolean;
  locked?: boolean;
  backend_config_file?: string | null;
  backend_config?: Record<string, string> | null;
  var_files?: string[];
  labels?: Record<string, string> | null;
}

export const environments = {
  /** Every environment the viewer can reach, across spaces. */
  list: () => api<Environment[]>("/environments"),
  get: (id: string) => api<Environment>(`/environments/${id}`),
  resolvedVariables: (id: string) => api<ResolvedVariable[]>(`/environments/${id}/resolved-variables`),
  update: (id: string, body: EnvironmentPatch) =>
    api<Environment>(`/environments/${id}`, { method: "PATCH", body }),
  remove: (id: string) => api<void>(`/environments/${id}`, { method: "DELETE" }),
  // Force-refresh the tracked branch HEAD from the remote (returns the updated environment).
  refreshHead: (id: string) => api<Environment>(`/environments/${id}/refresh-head`, { method: "POST" }),
  // SPECS §19.7: accept a state change made outside Stackd (can_apply).
  acknowledgeOutOfBand: (id: string) =>
    api<Environment>(`/environments/${id}/out-of-band-change/acknowledge`, { method: "POST" }),
  outputs: (id: string) => api<EnvOutput[]>(`/environments/${id}/outputs`),
  // Introspect the repo and create the required root-module inputs as env vars with placeholders.
  discoverInputs: (id: string) =>
    api<{ created: string[]; skipped: string[]; required_total: number }>(
      `/environments/${id}/discover-inputs`,
      { method: "POST" },
    ),
  // Environment-level variables (override the stack-level value of the same name, SPECS §3.4).
  variables: (id: string) => api<Variable[]>(`/environments/${id}/variables`),
  addVariable: (id: string, body: NewVariable) => api<Variable>(`/environments/${id}/variables`, { body }),
  updateVariable: (id: string, varId: string, body: VariablePatch) =>
    api<Variable>(`/environments/${id}/variables/${varId}`, { method: "PATCH", body }),
  removeVariable: (id: string, varId: string) =>
    api<void>(`/environments/${id}/variables/${varId}`, { method: "DELETE" }),
};

export interface NewVariable {
  kind: VariableKind;
  name: string;
  value: string;
  sensitive?: boolean;
  hcl?: boolean;
}

// In-place edit of an existing variable. All fields optional — value is write-only (omit to keep
// the stored one, important for sensitive vars whose current value the API never returns).
export interface VariablePatch {
  value?: string;
  sensitive?: boolean;
  hcl?: boolean;
}

// An attachment binds a set to a stack or an environment (SPECS §3.4). `priority` orders sets at
// the same level. A set with no attachment (and auto_attach=false) applies nowhere.
export type AttachmentTarget = "stack" | "environment" | "tier";

export interface Attachment {
  id: string;
  variable_set_id: string;
  target_kind: AttachmentTarget;
  target_id: string;
  priority: number;
}

export const variableSets = {
  list: () => api<VariableSet[]>("/variable-sets"),
  create: (body: { name: string; description?: string; auto_attach?: boolean; space_id?: string }) =>
    api<VariableSet>("/variable-sets", { body }),
  update: (
    id: string,
    body: {
      name?: string;
      description?: string | null;
      auto_attach?: boolean;
      selector?: Record<string, string> | null;
    },
  ) => api<VariableSet>(`/variable-sets/${id}`, { method: "PATCH", body }),
  remove: (id: string) => api<void>(`/variable-sets/${id}`, { method: "DELETE" }),
  variables: (setId: string) => api<Variable[]>(`/variable-sets/${setId}/variables`),
  addVariable: (setId: string, body: NewVariable) =>
    api<Variable>(`/variable-sets/${setId}/variables`, { body }),
  updateVariable: (setId: string, varId: string, body: VariablePatch) =>
    api<Variable>(`/variable-sets/${setId}/variables/${varId}`, { method: "PATCH", body }),
  removeVariable: (setId: string, varId: string) =>
    api<void>(`/variable-sets/${setId}/variables/${varId}`, { method: "DELETE" }),
  attachments: (setId: string) => api<Attachment[]>(`/variable-sets/${setId}/attachments`),
  attach: (setId: string, body: { target_kind: AttachmentTarget; target_id: string; priority?: number }) =>
    api<Attachment>(`/variable-sets/${setId}/attachments`, { body }),
  detach: (setId: string, attachmentId: string) =>
    api<void>(`/variable-sets/${setId}/attachments/${attachmentId}`, { method: "DELETE" }),
};

export interface NewComment {
  body: string;
  anchor?: CommentAnchor | null;
  parent_id?: string | null;
}

export const comments = {
  list: (runId: string) => api<RunComment[]>(`/runs/${runId}/comments`),
  create: (runId: string, body: NewComment) => api<RunComment>(`/runs/${runId}/comments`, { body }),
  update: (runId: string, cid: string, body: { body?: string; resolved?: boolean }) =>
    api<RunComment>(`/runs/${runId}/comments/${cid}`, { method: "PATCH", body }),
  remove: (runId: string, cid: string) => api<void>(`/runs/${runId}/comments/${cid}`, { method: "DELETE" }),
};

export const runs = {
  list: (envId: string) => api<Run[]>(`/environments/${envId}/runs`),
  get: (id: string) => api<Run>(`/runs/${id}`),
  /** `options`: a targeted / replace plan (SPECS §3.5) — `replace` on a tracked run only. */
  trigger: (
    envId: string,
    type: "tracked" | "destroy" = "tracked",
    withDownstream = false,
    options?: PlanOptions | null,
  ) =>
    api<Run>(`/environments/${envId}/runs`, {
      body: {
        type,
        with_downstream: withDownstream,
        ...(options?.targets?.length ? { targets: options.targets } : {}),
        ...(options?.replace?.length && type === "tracked" ? { replace: options.replace } : {}),
      },
    }),
  confirm: (id: string) => api<Run>(`/runs/${id}/confirm`, { method: "POST" }),
  discard: (id: string) => api<Run>(`/runs/${id}/discard`, { method: "POST" }),
  cancel: (id: string) => api<Run>(`/runs/${id}/cancel`, { method: "POST" }),
  logs: (id: string) => api<LogChunk[]>(`/runs/${id}/logs`),
  /** Chunks of one phase after a seq — the incremental fetch a WS log signal triggers (SPECS §5.3). */
  logsAfter: (id: string, phase: string, afterSeq: number) =>
    api<LogChunk[]>(`/runs/${id}/logs?phase=${encodeURIComponent(phase)}&after_seq=${afterSeq}`),
  command: (envId: string, command: string, args: string[]) =>
    api<Run>(`/environments/${envId}/commands`, { body: { command, args } }),
  promote: (targetEnvId: string, fromEnvId: string) =>
    api<Run>(`/environments/${targetEnvId}/promote`, { body: { from_environment_id: fromEnvId } }),
};

// Allowlisted ad-hoc subcommands (mirrors app/runs/commands.py). Mutating ones need apply rights.
export const COMMANDS_READONLY = ["output", "show", "state list", "state show", "validate", "providers"];
export const COMMANDS_MUTATING = [
  "import",
  "state rm",
  "state mv",
  "taint",
  "untaint",
  "refresh",
  "force-unlock",
];
/** Admin only, and only on an environment whose state Stackd does not manage (SPECS §4.3). */
export const COMMANDS_ADMIN_ONLY = ["force-unlock"];
/** The per-command option allowlist (SPECS §4.3): every other leading-`-` argument is refused. */
export const COMMAND_OPTIONS: Record<string, { targets?: boolean; dryRun?: boolean }> = {
  refresh: { targets: true },
  "state rm": { dryRun: true },
  "state mv": { dryRun: true },
};

export const queue = {
  list: () => api<QueueEntry[]>("/queue"),
};

// Worker pools (§7) — admin-only. Creating one mints the agent token (returned once, in cleartext).
export const pools = {
  list: () => api<WorkerPool[]>("/worker-pools"),
  create: (
    body: { name: string; space_id?: string; labels?: Record<string, unknown> | null } & PoolLaunchConfig,
  ) => api<PoolCreated>("/worker-pools", { body }),
  /** Edits the launch configuration (SPECS §7.6) and, on APIs that support it, the labels. */
  update: (id: string, body: PoolLaunchConfig & { labels?: Record<string, string> | null }) =>
    api<WorkerPool>(`/worker-pools/${id}`, { method: "PATCH", body }),
  /** A new pool token, returned once; the old one stops working (newer APIs: 404/405 elsewhere). */
  rotateToken: (id: string) => api<PoolCreated>(`/worker-pools/${id}/token`, { method: "POST" }),
  remove: (id: string) => api<void>(`/worker-pools/${id}`, { method: "DELETE" }),
  /** Rate-limited by the API (429). */
  probe: (id: string) => api<WakeupProbe>(`/worker-pools/${id}/wakeup-probe`, { method: "POST" }),
  launches: (id: string, limit = 20) => api<WorkerLaunch[]>(`/worker-pools/${id}/launches?limit=${limit}`),
};

// In-app notification center (§17) — the current user's inbox.
export const inbox = {
  list: () => api<UserNotification[]>("/notifications"),
  markRead: (ids?: string[]) =>
    api<void>("/notifications/read", { method: "POST", body: { ids: ids ?? null } }),
  remove: (id: string) => api<void>(`/notifications/${id}`, { method: "DELETE" }),
  clearRead: () => api<void>("/notifications", { method: "DELETE" }),
};

export const audit = {
  list: (params: Record<string, string> = {}) => {
    const q = new URLSearchParams(params).toString();
    return api<AuditEvent[]>(`/audit${q ? `?${q}` : ""}`);
  },
  // Admin-only CSV export of the (filtered) audit trail.
  exportCsv: (params: Record<string, string> = {}) => {
    const q = new URLSearchParams(params).toString();
    return apiBlob(`/audit/export${q ? `?${q}` : ""}`);
  },
};

export const observability = {
  health: () => api<Health>("/health"),
  logs: (params: Record<string, string> = {}) => {
    const q = new URLSearchParams(params).toString();
    return api<{ total: number; items: LogEntry[] }>(`/logs${q ? `?${q}` : ""}`);
  },
};

export interface Diagnostics {
  status: "none" | "pending" | "sent" | "done" | "failed";
  result: Record<string, unknown> | null;
  requested_at?: string;
  completed_at?: string | null;
}

export const workers = {
  list: () => api<Worker[]>("/workers"),
  requestDiagnostics: (id: string) =>
    api<{ command_id: string }>(`/workers/${id}/diagnostics`, { method: "POST" }),
  diagnostics: (id: string) => api<Diagnostics>(`/workers/${id}/diagnostics`),
};

export type HookStage =
  "before_init" | "after_init" | "before_plan" | "after_plan" | "before_apply" | "after_apply";

export interface Hook {
  id: string;
  target_kind: string;
  target_id: string;
  stage: HookStage;
  name: string;
  command: string;
  on_failure: "fail" | "warn";
  position: number;
}

export type HookScope = "stacks" | "environments";

export const hooksApi = {
  list: (scope: HookScope, id: string) => api<Hook[]>(`/${scope}/${id}/hooks`),
  create: (
    scope: HookScope,
    id: string,
    body: { stage: HookStage; name: string; command: string; on_failure: "fail" | "warn" },
  ) => api<Hook>(`/${scope}/${id}/hooks`, { body }),
  update: (
    scope: HookScope,
    id: string,
    hookId: string,
    body: Partial<{ stage: HookStage; name: string; command: string; on_failure: "fail" | "warn" }>,
  ) => api<Hook>(`/${scope}/${id}/hooks/${hookId}`, { method: "PATCH", body }),
  remove: (scope: HookScope, id: string, hookId: string) =>
    api<void>(`/${scope}/${id}/hooks/${hookId}`, { method: "DELETE" }),
};

export type NotificationKind = "slack" | "webhook";
export type NotificationState = "unconfirmed" | "finished" | "failed";

export interface NotificationTarget {
  id: string;
  target_kind: string;
  target_id: string;
  name: string;
  kind: NotificationKind;
  url: string;
  on_states: NotificationState[];
  enabled: boolean;
}

export interface NotificationCreate {
  name: string;
  kind: NotificationKind;
  url: string;
  on_states: NotificationState[];
}

// Reuses HookScope ("stacks" | "environments") — notifications attach exactly like platform hooks.
export const notificationsApi = {
  list: (scope: HookScope, id: string) => api<NotificationTarget[]>(`/${scope}/${id}/notifications`),
  create: (scope: HookScope, id: string, body: NotificationCreate) =>
    api<NotificationTarget>(`/${scope}/${id}/notifications`, { body }),
  update: (
    scope: HookScope,
    id: string,
    targetId: string,
    body: Partial<NotificationCreate> & { enabled?: boolean },
  ) => api<NotificationTarget>(`/${scope}/${id}/notifications/${targetId}`, { method: "PATCH", body }),
  remove: (scope: HookScope, id: string, targetId: string) =>
    api<void>(`/${scope}/${id}/notifications/${targetId}`, { method: "DELETE" }),
  test: (scope: HookScope, id: string, targetId: string) =>
    api<{ ok: boolean }>(`/${scope}/${id}/notifications/${targetId}/test`, { method: "POST" }),
};

export interface Dependency {
  id: string;
  upstream_env_id: string;
  trigger_policy: string;
  references: { output_name: string; input_name: string; has_mock: boolean }[];
}

export interface NewDependency {
  upstream_env_id: string;
  trigger_policy: string;
  references: { output_name: string; input_name: string; mock_value?: string | null }[];
}

export const dependenciesApi = {
  list: (envId: string) => api<Dependency[]>(`/environments/${envId}/dependencies`),
  create: (envId: string, body: NewDependency) =>
    api<{ id: string }>(`/environments/${envId}/dependencies`, { body }),
  remove: (depId: string) => api<void>(`/dependencies/${depId}`, { method: "DELETE" }),
  // Auto-wire every matching upstream output → input by name, across a whole upstream stack.
  linkByName: (stackId: string, body: { upstream_stack_id: string; trigger_policy?: string }) =>
    api<{ created: number }>(`/stacks/${stackId}/dependencies/link-by-name`, { body }),
};

export interface GraphNode {
  id: string;
  name: string;
  stack_id: string;
  tier: string;
}
export interface GraphEdge {
  id: string;
  upstream: string;
  downstream: string;
  policy: string;
  references: number;
  has_mock: boolean;
}

export const graphApi = {
  get: () => api<{ nodes: GraphNode[]; edges: GraphEdge[] }>("/graph"),
};

export interface StateVersion {
  id: string;
  serial: number;
  lineage: string | null;
  size_bytes: number;
  created_by_run_id: string | null;
  created_at: string;
}

/** The held state lock (SPECS §11.2) — not `Environment.locked`, the env's admin lock. */
export interface StateLock {
  lock_id: string;
  /** The run whose job took it; null for a run-less holder (an import session). */
  run_id: string | null;
  locked_at: string;
  /** From tofu's lock info. */
  operation: string | null;
  who: string | null;
  version: string | null;
  created: string | null;
  info: string | null;
}

export const stateApi = {
  versions: (envId: string) => api<StateVersion[]>(`/environments/${envId}/state/versions`),
  lock: (envId: string) => api<StateLock | null>(`/environments/${envId}/state/lock`),
  forceUnlock: (envId: string) => api<void>(`/environments/${envId}/state/lock`, { method: "DELETE" }),
};

export interface CloudIntegration {
  id: string;
  provider: string;
  /** The default roles: both, or `null` when the integration only defines profiles (SPECS §10.6). */
  plan_role_arn: string | null;
  apply_role_arn: string | null;
  region: string | null;
  session_duration: number;
  /** Named AWS profiles (SPECS §10.6): the profile name the Terraform code uses → its roles. */
  profiles: Record<string, CloudProfile>;
  /** The state backend identity (SPECS §10.6): one of `profiles`, used by an unmanaged backend. */
  state_profile: string | null;
  /** Configuration warnings (SPECS §10.5) — e.g. static AWS credentials the roles replace. */
  warnings: { code: string; variables: string[]; detail: string }[];
}

export interface CloudProfile {
  plan_role_arn: string;
  apply_role_arn: string;
  region: string | null;
}

/** The whole object a PUT replaces (SPECS §10). */
export interface CloudIntegrationPut {
  provider: "aws";
  plan_role_arn: string | null;
  apply_role_arn: string | null;
  region: string | null;
  session_duration: number;
  profiles: Record<string, CloudProfile>;
  state_profile: string | null;
}

/** One plan role's AssumeRoleWithWebIdentity (SPECS §10.4): `ok` with the assumed role, or the STS error verbatim. */
export interface CloudTestResult {
  /** `default` or a profile name. */
  target: string;
  state_backend: boolean;
  /** A profile of the space, not redefined by the environment (SPECS §10.6). */
  inherited: boolean;
  role_arn: string;
  region: string;
  ok: boolean;
  assumed_role?: string;
  error?: string;
}

/** `POST …/cloud-integration/test`: every plan role, never an apply role. */
export interface CloudTestReport {
  /** Every plan role of the environment's own was assumed; an inherited one refused is not counted. */
  ok: boolean;
  results: CloudTestResult[];
}

/** A JSON IAM policy document, as generated by the API. */
export type IamPolicy = Record<string, unknown>;

export type CredentialPhase = "plan" | "apply";

/** `GET …/cloud-integration/aws-setup` (SPECS §10.3): the IAM documents the integration needs. */
export interface AwsSetup {
  issuer: string;
  audience: string;
  tier: string;
  subjects: Record<CredentialPhase, string>;
  providers: { partition: string; account_id: string; arn: string }[];
  roles: {
    role_arn: string;
    partition: string;
    account_id: string;
    phases: CredentialPhase[];
    state_backend: boolean;
    used_by: { target: string; phase: CredentialPhase; state_backend: boolean }[];
    trust_policy: IamPolicy;
  }[];
  /** The state profile's permission policy templates, placeholders unfilled. */
  state_backend: {
    profile: string;
    placeholders: string[];
    roles: {
      phase: CredentialPhase;
      role_arn: string;
      policy: IamPolicy;
      optional: { id: string; title: string; statement: IamPolicy }[];
    }[];
  } | null;
  warnings: { code: string; detail: string; role_arn?: string }[];
  notes: string[];
}

/** `GET /spaces/{id}/aws-profiles/aws-setup`: the same documents, for the tiers asked for. */
export type SpaceAwsSetup = Omit<AwsSetup, "tier" | "subjects" | "state_backend"> & {
  tiers: string[];
  subjects: Record<CredentialPhase, string[]>;
};

/** The named AWS profiles every environment of a space inherits (SPECS §10.6). */
export const spaceAwsProfiles = {
  get: (spaceId: string) =>
    api<{ profiles: Record<string, CloudProfile> }>(`/spaces/${spaceId}/aws-profiles`).then(
      (r) => r.profiles,
    ),
  /** Replaces the whole set (instance admin); a 409 when `expected` is no longer the stored one. */
  put: (spaceId: string, profiles: Record<string, CloudProfile>, expected: Record<string, CloudProfile>) =>
    api<{ profiles: Record<string, CloudProfile> }>(`/spaces/${spaceId}/aws-profiles`, {
      method: "PUT",
      body: { profiles, expected },
    }).then((r) => r.profiles),
  awsSetup: (spaceId: string, tierNames: string[]) =>
    api<SpaceAwsSetup>(
      `/spaces/${spaceId}/aws-profiles/aws-setup?${new URLSearchParams(tierNames.map((t) => ["tier", t]))}`,
    ),
};

export const cloudApi = {
  /** `null` when the environment has no cloud integration (the API's 404). */
  get: (envId: string) =>
    api<CloudIntegration>(`/environments/${envId}/cloud-integration`).catch((e: unknown) => {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }),
  put: (envId: string, body: CloudIntegrationPut) =>
    api<CloudIntegration>(`/environments/${envId}/cloud-integration`, { method: "PUT", body }),
  remove: (envId: string) => api<void>(`/environments/${envId}/cloud-integration`, { method: "DELETE" }),
  test: (envId: string) =>
    api<CloudTestReport>(`/environments/${envId}/cloud-integration/test`, { method: "POST" }),
  awsSetup: (envId: string) => api<AwsSetup>(`/environments/${envId}/cloud-integration/aws-setup`),
};

// External secret sources (SPECS §15) — space-scoped connections to a secrets manager.
export type SecretProvider = "proton_pass";

export interface SecretSource {
  id: string;
  space_id: string;
  name: string;
  provider: SecretProvider;
  config: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface NewSecretSource {
  name: string;
  provider: SecretProvider;
  config?: Record<string, unknown>;
  bootstrap_secret: string; // write-only
}

export const secretSourcesApi = {
  list: (spaceId: string) => api<SecretSource[]>(`/spaces/${spaceId}/secret-sources`),
  create: (spaceId: string, body: NewSecretSource) =>
    api<SecretSource>(`/spaces/${spaceId}/secret-sources`, { body }),
  rotate: (spaceId: string, srcId: string, bootstrap_secret: string) =>
    api<SecretSource>(`/spaces/${spaceId}/secret-sources/${srcId}`, {
      method: "PATCH",
      body: { bootstrap_secret },
    }),
  remove: (spaceId: string, srcId: string) =>
    api<void>(`/spaces/${spaceId}/secret-sources/${srcId}`, { method: "DELETE" }),
};

// Environment clones (SPECS §21.2): one environment declared across a space's stacks.
export interface CloneOverrides {
  tier?: string;
  branch?: string;
  labels?: Record<string, string>;
  protected?: boolean;
}

export interface CloneRequest {
  reference_name: string;
  name: string;
  stack_ids?: string[];
  overrides?: CloneOverrides;
  copy_cloud_integration?: boolean;
  dry_run?: boolean;
}

export interface CloneResult {
  dry_run: boolean;
  environments: {
    id: string;
    stack_id: string;
    stack_name: string;
    name: string;
    tier: string;
    autodeploy: boolean;
    /** Why autodeploy was forced off although the model (or an override) had it on. */
    autodeploy_off_reason: "protected" | "left_to_fill" | null;
    /** Sets its labels select; `new` when the model is not selected by it. */
    label_sets: { name: string; new: boolean }[];
  }[];
  /** `cloned`: both ends are new; `shared`: a genuinely shared env (no model of that name in its
   * stack, or another space); `reference_of_uncloned_stack`: the model of a stack left out of
   * `stack_ids` — the new env reads the old one's outputs (flagged in `warnings`). */
  edges: { upstream_env_id: string; downstream_env_id: string; upstream_kind: CloneUpstreamKind }[];
  /** `falls_back_to`: the provenance the unset input resolves to meanwhile (`stack`, `set:<name>`). */
  missing_secrets: { stack: string; environment: string; name: string; falls_back_to: string | null }[];
  to_configure: { stack: string; environment: string; item: string }[];
  /** Items of the model left out because they would shadow a key of a set the labels attach. */
  not_copied: {
    stack: string;
    environment: string;
    item: "variable" | "variable_set";
    name: string;
    reason: "shadows_label_set";
    keys: string[];
    label_sets: string[];
  }[];
  /** What the user should check before creating (SPECS §21.2). */
  warnings: CloneWarning[];
}

export type CloneUpstreamKind = "cloned" | "shared" | "reference_of_uncloned_stack";

export type CloneWarning =
  | {
      stack: string;
      environment: string;
      kind: "reference_upstream";
      /** `stack/env` of the model it will depend on. */
      upstream: string;
      upstream_env_id: string;
    }
  | {
      stack: string;
      environment: string;
      kind: "tier_changed";
      reference_tier: string;
      tier: string;
      /** What the model's tier set up and the clone keeps. */
      secret_references: string[];
      variable_sets: string[];
      cloud_integration: boolean;
    };

export const environmentClones = {
  create: (spaceId: string, body: CloneRequest) =>
    api<CloneResult>(`/spaces/${spaceId}/environment-clones`, { body }),
};

// Environment rollouts (SPECS §21): one approval, the dependency graph applied level by level.
export type RolloutState = "awaiting_approval" | "running" | "paused" | "succeeded" | "failed" | "canceled";
export type RolloutMemberStatus =
  "pending" | "planning" | "needs_confirmation" | "applying" | "done" | "failed" | "skipped" | "canceled";

export interface RolloutMember {
  environment_id: string;
  stack_name: string;
  env_name: string;
  tier: string;
  protected: boolean;
  level: number;
  status: RolloutMemberStatus;
  run_id: string | null;
  run_state: string | null;
  /** add/change/destroy/import/forget, plus any counter a newer tool reports (SPECS §3.5). */
  plan_summary: {
    add?: number;
    change?: number;
    destroy?: number;
    import?: number;
    [k: string]: number | undefined;
  } | null;
  auto_confirmed: boolean;
  waiting_reason: string | null;
  expected_mocks: string[];
}

export interface Rollout {
  id: string;
  space_id: string;
  name: string;
  state: RolloutState;
  pause_reason:
    | "needs_confirmation"
    | "approval_expired"
    | "approver_lost_rights"
    | "member_changed_since_approval"
    | null;
  created_by: { id: string; email: string };
  approved_by: { id: string; email: string } | null;
  approved_at: string | null;
  approval_expires_at: string | null;
  created_at: string;
  finished_at: string | null;
  members: RolloutMember[];
  edges: { upstream_env_id: string; downstream_env_id: string }[];
  can_approve: { allowed: boolean; reason: string | null };
  /** An approval is what it waits for: the first one, or a re-approval reopening its gate. */
  approvable: boolean;
  /** How long an approval lasts (SPECS §21.6, operator setting). */
  approval_ttl_seconds: number;
}

export interface RolloutSummary {
  id: string;
  space_id: string;
  name: string;
  state: RolloutState;
  pause_reason: Rollout["pause_reason"];
  members: number;
  done: number;
  created_at: string;
}

export const rollouts = {
  list: (spaceId: string) => api<RolloutSummary[]>(`/rollouts?space_id=${spaceId}`),
  get: (id: string) => api<Rollout>(`/rollouts/${id}`),
  create: (spaceId: string, envName: string) =>
    api<Rollout>("/rollouts", { body: { space_id: spaceId, env_name: envName } }),
  approve: (id: string) => api<Rollout>(`/rollouts/${id}/approve`, { method: "POST" }),
  retry: (id: string) => api<Rollout>(`/rollouts/${id}/retry`, { method: "POST" }),
  cancel: (id: string) => api<Rollout>(`/rollouts/${id}/cancel`, { method: "POST" }),
};

// Bulk plans (SPECS §24): read-only plans of many environments, and what came out of them.
export type BulkOutcome = "waiting" | "running" | "review" | "failed" | "unchanged" | "canceled";

export interface BulkPlanRun {
  run_id: string;
  environment_id: string;
  stack_name: string;
  env_name: string;
  tier: string;
  /** A normal plan of this environment applies by itself (SPECS §4.2). */
  autodeploy: boolean;
  state: RunState;
  outcome: BulkOutcome;
  /** Null until planned. True with every counter at 0: only outputs change. */
  has_changes: boolean | null;
  plan_summary: RolloutMember["plan_summary"];
  used_mocks: boolean;
  used_secret_fallback: boolean;
  warned_checks: (string | null)[];
  error: string | null;
  commit_sha: string | null;
  finished_at: string | null;
}

export interface BulkPlanSummary {
  id: string;
  space_id: string;
  created_by: { id: string; email: string };
  created_at: string;
  counts: Record<BulkOutcome, number>;
}

export interface BulkPlan extends BulkPlanSummary {
  runs: BulkPlanRun[];
}

export const bulkPlans = {
  list: (spaceId: string) => api<BulkPlanSummary[]>(`/bulk-plans?space_id=${spaceId}`),
  get: (id: string) => api<BulkPlan>(`/bulk-plans/${id}`),
  create: (spaceId: string, environmentIds: string[]) =>
    api<BulkPlan>("/bulk-plans", { body: { space_id: spaceId, environment_ids: environmentIds } }),
  cancel: (id: string) => api<BulkPlan>(`/bulk-plans/${id}/cancel`, { method: "POST" }),
};
