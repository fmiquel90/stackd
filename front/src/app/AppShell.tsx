import { lazy, Suspense, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Link,
  Navigate,
  NavLink,
  Route,
  Routes,
  useLocation,
  useMatch,
  useNavigate,
  useParams,
} from "react-router-dom";
import {
  BookOpen,
  ChevronsUpDown,
  Keyboard,
  LogOut,
  Menu as MenuIcon,
  Moon,
  Search as SearchIcon,
  Sun,
} from "lucide-react";
import { ApiError } from "@/api/client";
import { observability, queue, stacks } from "@/api/resources";
import { useConnectionStatus } from "@/api/stream";
import type { User } from "@/api/types";
import { useLogout } from "@/auth/session";
import { Brand } from "./Brand";
import { DocumentTitle, PAGE_TITLES } from "./DocumentTitle";
import { NotificationBell } from "./NotificationBell";
import { useRunIdentity } from "./runIdentity";
import { Button } from "@/ui/Button";
import { cn } from "@/ui/cn";
import { RouteErrorBoundary } from "@/ui/ErrorBoundary";
import { QueryError } from "@/ui/ProblemBanner";
import {
  Dialog,
  DialogContent,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
  SheetContent,
  TooltipProvider,
} from "@/ui/overlays";
import { Kbd } from "@/ui/primitives";
import { AnnouncerProvider } from "./announcer";
import { useOnline, useSessionExpiryReason } from "./connectivity";
import { useReturnFocus } from "./returnFocus";
import { CommandPalette } from "./CommandPalette";
import { KeyboardProvider, useHotkeys, useKeyboardSettings } from "./keyboard";
import { NAV } from "./nav";
import { SpaceProvider, useEntitySpace, useSpaces } from "./SpaceContext";
import { needsYouLabel, useNeedsYouCount } from "./needsYou";
import { stuckCount } from "@/features/queue/queueModel";
import { useTheme } from "./theme";
import { confirmLeave } from "./unsavedGuard";
import { docsUrl } from "@/lib/docs";
import { shortId } from "@/lib/ids";

// Route-level code splitting: each page is its own chunk; the graph stack loads only on /graph.
const OverviewPage = lazy(() =>
  import("@/features/overview/OverviewPage").then((m) => ({ default: m.OverviewPage })),
);
const StackRoute = lazy(() => import("@/features/stacks/StackPage").then((m) => ({ default: m.StackRoute })));
const EnvPage = lazy(() => import("@/features/environments/EnvPage").then((m) => ({ default: m.EnvPage })));
const RunPage = lazy(() => import("@/features/runs/RunPage").then((m) => ({ default: m.RunPage })));
const BulkPlanPage = lazy(() =>
  import("@/features/bulkPlans/BulkPlanPage").then((m) => ({ default: m.BulkPlanPage })),
);
const BulkPlansPage = lazy(() =>
  import("@/features/bulkPlans/BulkPlanPage").then((m) => ({ default: m.BulkPlansPage })),
);
const RolloutPage = lazy(() =>
  import("@/features/rollouts/RolloutPage").then((m) => ({ default: m.RolloutPage })),
);
const RolloutsPage = lazy(() =>
  import("@/features/rollouts/RolloutPage").then((m) => ({ default: m.RolloutsPage })),
);
const QueuePage = lazy(() => import("@/features/queue/QueuePage").then((m) => ({ default: m.QueuePage })));
const WorkersPage = lazy(() =>
  import("@/features/workers/WorkersPage").then((m) => ({ default: m.WorkersPage })),
);
const AuditPage = lazy(() => import("@/features/audit/AuditPage").then((m) => ({ default: m.AuditPage })));
const GraphPage = lazy(() => import("@/features/graph/GraphPage").then((m) => ({ default: m.GraphPage })));
const SettingsPage = lazy(() =>
  import("@/features/settings/SettingsPage").then((m) => ({ default: m.SettingsPage })),
);
const ImportPage = lazy(() =>
  import("@/features/github/ImportPage").then((m) => ({ default: m.ImportPage })),
);
const GithubCallbackPage = lazy(() =>
  import("@/features/github/ReturnPages").then((m) => ({ default: m.GithubCallbackPage })),
);
const GithubInstalledPage = lazy(() =>
  import("@/features/github/ReturnPages").then((m) => ({ default: m.GithubInstalledPage })),
);
const VariableSetsPage = lazy(() =>
  import("@/features/variableSets/VariableSetsPage").then((m) => ({ default: m.VariableSetsPage })),
);
const VariableSetPage = lazy(() =>
  import("@/features/variableSets/VariableSetsPage").then((m) => ({ default: m.VariableSetPage })),
);

/* ---------------- Navigation ---------------- */

function NavLinks({ user, onNavigate }: { user: User; onNavigate?: () => void }) {
  const { spacePath } = useSpaces();
  const { pathname } = useLocation();
  return (
    <ul className="flex flex-col gap-0.5">
      {NAV.filter((n) => !n.adminOnly || user.role === "admin").map((n) => {
        const active = n.match(pathname);
        return (
          <li key={n.label}>
            <NavLink
              to={n.to(spacePath)}
              onClick={onNavigate}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex h-9 items-center gap-2.5 rounded-base border-l-2 px-2.5 text-ui",
                active
                  ? "border-ring bg-raised text-primary"
                  : "border-transparent text-muted hover:bg-raised hover:text-primary",
              )}
            >
              <n.icon size={17} strokeWidth={1.5} aria-hidden />
              {n.label}
              {n.label === "Queue" && <StuckCount />}
              {n.label === "Workers" && <WorkersCount />}
              {n.label === "Overview" && <NeedsYouCount user={user} />}
            </NavLink>
          </li>
        );
      })}
    </ul>
  );
}

/** Decisions that need the viewer in the current space (DESIGN §4) — the reserved human signal. */
function NeedsYouCount({ user }: { user: User }) {
  const needs = useNeedsYouCount(user);
  const label = needsYouLabel(needs);
  if (!label) return null;
  const n = needs.count;
  return (
    <span
      title={needs.incomplete ? "The environments could not be refreshed: there may be more." : undefined}
      className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-badge bg-st-decision px-1.5 text-[12px] font-medium tabular-nums text-onfill"
    >
      <span aria-hidden>{label}</span>
      <span className="sr-only">
        {n} decision{n === 1 ? "" : "s"} need you
        {needs.incomplete ? " — the environments could not be refreshed, there may be more" : ""}
      </span>
    </span>
  );
}

/** Runs waiting for a worker for over 2 minutes (DESIGN §5.5) — neutral: a wait is not a failure. */
function StuckCount() {
  const { data } = useQuery({ queryKey: ["queue"], queryFn: queue.list, refetchInterval: 15_000 });
  const n = stuckCount(data ?? []);
  if (!n) return null;
  return (
    <span className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-badge bg-raised px-1.5 text-[12px] font-medium tabular-nums text-primary">
      {n}
      <span className="sr-only"> run{n > 1 ? "s" : ""} waiting over 2 minutes</span>
    </span>
  );
}

function WorkersCount() {
  const { data, isError } = useQuery({
    queryKey: ["health"],
    queryFn: observability.health,
    refetchInterval: 15_000,
  });
  if (!data && !isError) return null;
  const none = isError || (data && data.workers.online === 0);
  return (
    <span className={cn("ml-auto text-[13px] tabular-nums", none ? "text-st-failed" : "text-muted")}>
      {isError ? "API down" : `${data!.workers.online}/${data!.workers.total}`}
      <span className="sr-only"> workers online</span>
    </span>
  );
}

function SpaceSwitcher() {
  const { list, current, setCurrentId } = useSpaces();
  if (list.length <= 1) return null;
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className="flex h-9 w-full items-center gap-2 rounded-base border border-control px-2.5 text-left text-ui hover:bg-raised"
        >
          <span className="eyebrow text-muted">Space</span>
          <span className="truncate font-medium">{current?.name ?? "…"}</span>
          <ChevronsUpDown size={14} aria-hidden className="ml-auto text-muted" />
        </button>
      </MenuTrigger>
      <MenuContent align="start">
        <MenuLabel>Switch space</MenuLabel>
        {list.map((s) => (
          <MenuItem
            key={s.id}
            onSelect={() => setCurrentId(s.id)}
            aria-current={s.id === current?.id ? "true" : undefined}
          >
            <span>{s.name}</span>
            {s.id === current?.id && <span className="ml-auto text-[13px] text-muted">current</span>}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

function UserMenu({ user, onHelp }: { user: User; onHelp: () => void }) {
  const logout = useLogout();
  const { theme, toggle } = useTheme();
  const { enabled, setEnabled } = useKeyboardSettings();
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className="flex w-full flex-col items-start rounded-base px-2.5 py-1.5 text-left hover:bg-raised"
        >
          <span className="truncate text-[13px]">{user.email}</span>
          <span className="text-[12px] text-muted">
            {user.role} · {user.allowed_tiers.join(" ") || "no tiers"}
          </span>
        </button>
      </MenuTrigger>
      <MenuContent align="start" side="top">
        <MenuLabel>
          {user.email} · {user.role}
        </MenuLabel>
        <MenuItem onSelect={toggle}>
          {theme === "dark" ? <Sun size={14} aria-hidden /> : <Moon size={14} aria-hidden />}
          Switch to {theme === "dark" ? "light" : "dark"} theme
        </MenuItem>
        <MenuItem onSelect={onHelp}>
          <Keyboard size={14} aria-hidden /> Keyboard shortcuts <Kbd>?</Kbd>
        </MenuItem>
        <MenuItem onSelect={() => setEnabled(!enabled)}>
          <Keyboard size={14} aria-hidden /> {enabled ? "Turn off" : "Turn on"} single-key shortcuts
        </MenuItem>
        <MenuItem asChild>
          {/* The user guide (DESIGN §7, Help): a real link, in a new tab. */}
          <a href={docsUrl("guide")} target="_blank" rel="noopener noreferrer">
            <BookOpen size={14} aria-hidden /> Documentation
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </MenuItem>
        <MenuSeparator />
        <MenuItem onSelect={() => logout.mutate()}>
          <LogOut size={14} aria-hidden /> Sign out
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

function SideNav({
  user,
  onHelp,
  onNavigate,
  className,
}: {
  user: User;
  onHelp: () => void;
  onNavigate?: () => void;
  className?: string;
}) {
  return (
    <nav
      aria-label="Primary"
      className={cn("flex w-52 shrink-0 flex-col gap-3 border-r border-line bg-surface p-2", className)}
    >
      <Link to="/" className="flex items-center px-2 pt-1" aria-label="StackD home" onClick={onNavigate}>
        <Brand />
      </Link>
      <NavLinks user={user} onNavigate={onNavigate} />
      <div className="mt-auto flex flex-col gap-2 border-t border-line pt-2">
        <SpaceSwitcher />
        <UserMenu user={user} onHelp={onHelp} />
      </div>
    </nav>
  );
}

function BottomBar({ onMenu }: { onMenu: () => void }) {
  const { spacePath } = useSpaces();
  const { pathname } = useLocation();
  return (
    <nav
      aria-label="Primary (mobile)"
      className="box-content flex h-14 shrink-0 items-stretch border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      {NAV.filter((n) => n.mobile).map((n) => (
        <NavLink
          key={n.label}
          to={n.to(spacePath)}
          aria-current={n.match(pathname) ? "page" : undefined}
          className={cn(
            "-mt-px flex flex-1 flex-col items-center justify-center gap-0.5 border-t-2 text-[12px]",
            n.match(pathname) ? "border-ring font-medium text-primary" : "border-transparent text-muted",
          )}
        >
          <n.icon size={18} strokeWidth={1.5} aria-hidden />
          {n.label}
        </NavLink>
      ))}
      <button
        type="button"
        onClick={onMenu}
        className="-mt-px flex flex-1 flex-col items-center justify-center gap-0.5 border-t-2 border-transparent text-[12px] text-muted"
      >
        <MenuIcon size={18} strokeWidth={1.5} aria-hidden />
        Menu
      </button>
    </nav>
  );
}

/* ---------------- Top bar ---------------- */

function Crumb({ to, children, last }: { to?: string; children: ReactNode; last?: boolean }) {
  return (
    <li className="flex min-w-0 items-center gap-1.5">
      <span aria-hidden className="text-muted">
        /
      </span>
      {to && !last ? (
        <Link to={to} className="truncate text-muted hover:text-primary">
          {children}
        </Link>
      ) : (
        <span className={cn("truncate", last && "font-medium")} aria-current={last ? "page" : undefined}>
          {children}
        </span>
      )}
    </li>
  );
}

function RunCrumbs({ runId }: { runId: string }) {
  const { env, stack, space } = useRunIdentity(runId);
  // The run's space, so the breadcrumb and the nav follow the entity, not the last selection.
  useEntitySpace(stack?.space_id);
  const base = space ? `/s/${encodeURIComponent(space.name)}` : undefined;
  return (
    <>
      {space && <Crumb to={base}>{space.name}</Crumb>}
      {stack && <Crumb to={`${base}/stacks/${encodeURIComponent(stack.name)}`}>{stack.name}</Crumb>}
      {stack && env && (
        <Crumb to={`${base}/stacks/${encodeURIComponent(stack.name)}/envs/${encodeURIComponent(env.name)}`}>
          {env.name}
        </Crumb>
      )}
      <Crumb last>run {shortId(runId)}</Crumb>
    </>
  );
}

function Breadcrumb() {
  const { pathname } = useLocation();
  const { current } = useSpaces();
  const runMatch = useMatch("/runs/:runId");
  const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
  let crumbs: ReactNode;
  if (runMatch?.params.runId) crumbs = <RunCrumbs runId={runMatch.params.runId} />;
  else if (parts[0] === "s" && parts[1]) {
    const base = `/s/${encodeURIComponent(parts[1])}`;
    const rest = parts.slice(2);
    crumbs = (
      <>
        <Crumb to={base} last={rest.length === 0}>
          {parts[1]}
        </Crumb>
        {rest[0] === "stacks" && rest[1] && (
          <Crumb to={`${base}/stacks/${encodeURIComponent(rest[1])}`} last={!rest[3]}>
            {rest[1]}
          </Crumb>
        )}
        {rest[0] === "stacks" && rest[2] === "envs" && rest[3] && <Crumb last>{rest[3]}</Crumb>}
        {rest[0] !== "stacks" && rest[0] && (
          <Crumb to={rest[1] ? `${base}/${rest[0]}` : undefined} last={!rest[1]}>
            {PAGE_TITLES[rest[0]] ?? rest[0]}
          </Crumb>
        )}
        {rest[0] === "variable-sets" && rest[1] && <Crumb last>{rest[1]}</Crumb>}
      </>
    );
  } else {
    crumbs = (
      <>
        {current && <Crumb to={`/s/${encodeURIComponent(current.name)}`}>{current.name}</Crumb>}
        {parts[0] && <Crumb last>{PAGE_TITLES[parts[0]] ?? parts[0]}</Crumb>}
      </>
    );
  }
  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      {/* < 768 px only the last two crumbs: the page header repeats the rest, and four truncated
          crumbs ("de… / demo-net… / pr…") say nothing. */}
      <ol className="flex min-w-0 items-center gap-1.5 text-[14px] [&>li:first-child>span:first-child]:hidden max-md:[&>li:nth-last-child(2)>span:first-child]:hidden max-md:[&>li:not(:nth-last-child(-n+2))]:hidden">
        {crumbs}
      </ol>
    </nav>
  );
}

function ConnectionIndicator() {
  const status = useConnectionStatus();
  const online = useOnline();
  if (online && status === "idle") return null;
  const live = online && status === "live";
  const label = !online
    ? "Offline"
    : live
      ? "Live"
      : status === "connecting"
        ? "connecting…"
        : "reconnecting…";
  return (
    <span
      className={cn("items-center gap-1.5 text-[13px] sm:flex", online ? "hidden text-muted" : "flex")}
      title="Real-time updates"
    >
      <span aria-hidden className={live ? "text-st-finished" : !online ? "text-st-failed" : undefined}>
        {live ? "●" : !online ? "✕" : "◌"}
      </span>
      {label}
    </span>
  );
}

/**
 * Offline, or the real-time socket reconnecting: one bar laid over the top of the content (it does
 * not push the page down while it comes and goes), announced politely.
 */
function ConnectivityBar() {
  const status = useConnectionStatus();
  const online = useOnline();
  const show = !online || status === "reconnecting";
  return (
    <div role="status" className="pointer-events-none absolute inset-x-0 top-12 z-30">
      {show && (
        <div
          className={cn(
            "pointer-events-auto border-b px-4 py-1.5 text-[13px]",
            online ? "border-line bg-raised text-muted" : "border-st-failed bg-tint-failed text-primary",
          )}
        >
          {online ? (
            <>
              <span aria-hidden>◌ </span>Reconnecting… the page keeps polling meanwhile; real-time updates
              resume on reconnect.
            </>
          ) : (
            <>
              <span aria-hidden>✕ </span>
              <span className="font-semibold">You are offline.</span> What you see may be out of date, and
              nothing can be saved until the connection is back.
            </>
          )}
        </div>
      )}
    </div>
  );
}

function TopBar({ user, onMenu, onPalette }: { user: User; onMenu: () => void; onPalette: () => void }) {
  return (
    <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-surface px-3 lg:px-4">
      <Button
        variant="ghost"
        size="sm"
        className="lg:hidden max-md:hidden"
        onClick={onMenu}
        icon={<MenuIcon size={16} aria-hidden />}
      >
        Menu
      </Button>
      <DocumentTitle user={user} />
      <Breadcrumb />
      <div className="ml-auto flex shrink-0 items-center gap-3">
        <ConnectionIndicator />
        <Button
          variant="secondary"
          size="sm"
          onClick={onPalette}
          // Starts with the visible label (WCAG 2.5.3: "click Search" works with voice control).
          aria-label="Search, open the command palette"
          aria-keyshortcuts="Meta+K Control+K"
          icon={<SearchIcon size={14} aria-hidden />}
        >
          <span className="max-sm:hidden">Search</span>
          <span className="max-sm:hidden">
            <Kbd>⌘K</Kbd>
          </span>
        </Button>
        <NotificationBell userId={user.id} />
      </div>
    </header>
  );
}

/* ---------------- Help ---------------- */

const SHORTCUTS: [string, string][] = [
  ["⌘K / Ctrl-K", "Command palette"],
  ["g o · g q · g g · g a", "Go to Overview · Queue · Graph · Audit"],
  ["/", "Focus the filter or search"],
  ["j / k · h / l", "Move in lists and the matrix"],
  ["] / [", "Next / previous run that needs you"],
  ["c · Shift+D · Shift+X", "Confirm · Discard · Cancel (run page; each keeps its confirmation)"],
  ["f · t · w · e", "Logs: full screen · timestamps · wrap · first error"],
  ["?", "This help"],
];

function KeyboardHelp({
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onCloseAutoFocus: (e: Event) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        title="Keyboard shortcuts"
        description="Single-key shortcuts never fire while you type, and can be turned off from your user menu."
      >
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
          {SHORTCUTS.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="font-data text-[13px] whitespace-nowrap">{k}</dt>
              <dd className="text-muted">{v}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- Routes ---------------- */

function RootRedirect() {
  const { fallback, loading, error, retry } = useSpaces();
  if (loading) return <PageLoading />;
  if (error) return <QueryError error={error} title="Your spaces could not be loaded" onRetry={retry} />;
  if (!fallback)
    return (
      <p className="text-muted">You are not a member of any space yet. Ask an administrator to add you.</p>
    );
  return <Navigate to={`/s/${encodeURIComponent(fallback.name)}`} replace />;
}

/** Old `/stacks/:uuid` links keep working (DESIGN §4.1): redirect to the name-based route. */
function LegacyStackRedirect() {
  const { stackId = "" } = useParams();
  const { list } = useSpaces();
  const stack = useQuery({ queryKey: ["stack", stackId], queryFn: () => stacks.get(stackId), retry: false });
  const space = list.find((s) => s.id === stack.data?.space_id);
  if (stack.isError && stack.error instanceof ApiError && [403, 404].includes(stack.error.status))
    return <NotFound />;
  if (stack.isError)
    return (
      <QueryError
        error={stack.error}
        title="This stack could not be loaded"
        onRetry={() => stack.refetch()}
      />
    );
  if (!stack.data || !space) return <PageLoading />;
  return (
    <Navigate
      to={`/s/${encodeURIComponent(space.name)}/stacks/${encodeURIComponent(stack.data.name)}`}
      replace
    />
  );
}

function SpaceRedirect({ to }: { to: string }) {
  const { spacePath, loading, current } = useSpaces();
  if (loading || !current) return <PageLoading />;
  return <Navigate to={spacePath(to)} replace />;
}

/**
 * Every `/s/:space/…` page: rendered only once the space is known. A failed spaces query is an
 * error with a retry — never "no space named demo" — and an unknown space shows only "not found",
 * not also the default space's page underneath.
 */
function SpaceGate({ children }: { children: ReactNode }) {
  const { space = "" } = useParams();
  const { list, loading, error, retry } = useSpaces();
  if (error) return <QueryError error={error} title="Your spaces could not be loaded" onRetry={retry} />;
  if (loading && !list.length) return <PageLoading />;
  if (!list.some((s) => s.name === space))
    return <NotFound what={`No space named ${space}, or you are not a member.`} />;
  return <>{children}</>;
}

function NotFound({ what = "This page does not exist." }: { what?: string }) {
  return (
    <div className="flex flex-col items-start gap-2">
      <h1 className="text-title font-semibold">Not found</h1>
      <p className="text-muted">{what}</p>
      <Link to="/" className="link">
        Go to the overview
      </Link>
    </div>
  );
}

function PageLoading() {
  return (
    <p role="status" className="text-[14px] text-muted">
      Loading…
    </p>
  );
}

function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<RootRedirect />} />
      <Route
        path="/s/:space"
        element={
          <SpaceGate>
            <OverviewPage />
          </SpaceGate>
        }
      />
      <Route
        path="/s/:space/stacks/:stack"
        element={
          <SpaceGate>
            <StackRoute />
          </SpaceGate>
        }
      />
      <Route
        path="/s/:space/stacks/:stack/envs/:env"
        element={
          <SpaceGate>
            <EnvPage />
          </SpaceGate>
        }
      />
      <Route
        path="/s/:space/graph"
        element={
          <SpaceGate>
            <GraphPage />
          </SpaceGate>
        }
      />
      <Route
        path="/s/:space/rollouts"
        element={
          <SpaceGate>
            <RolloutsPage />
          </SpaceGate>
        }
      />
      <Route
        path="/s/:space/import"
        element={
          <SpaceGate>
            <ImportPage />
          </SpaceGate>
        }
      />
      {/* Where GitHub sends the browser back after creating, then installing, the App. */}
      <Route path="/github/callback" element={<GithubCallbackPage />} />
      <Route path="/github/installed" element={<GithubInstalledPage />} />
      <Route path="/rollouts/:rolloutId" element={<RolloutPage />} />
      <Route
        path="/s/:space/bulk-plans"
        element={
          <SpaceGate>
            <BulkPlansPage />
          </SpaceGate>
        }
      />
      <Route path="/bulk-plans/:bulkPlanId" element={<BulkPlanPage />} />
      <Route
        path="/s/:space/variable-sets"
        element={
          <SpaceGate>
            <VariableSetsPage />
          </SpaceGate>
        }
      />
      <Route
        path="/s/:space/variable-sets/:set"
        element={
          <SpaceGate>
            <VariableSetPage />
          </SpaceGate>
        }
      />
      <Route path="/runs/:runId" element={<RunPage />} />
      <Route path="/queue" element={<QueuePage />} />
      <Route path="/workers" element={<WorkersPage />} />
      <Route path="/audit" element={<AuditPage />} />
      <Route path="/settings" element={<SettingsPage />} />
      {/* v1 URLs */}
      <Route path="/stacks" element={<SpaceRedirect to="" />} />
      <Route path="/stacks/:stackId" element={<LegacyStackRedirect />} />
      <Route path="/graph" element={<SpaceRedirect to="/graph" />} />
      <Route path="/variable-sets" element={<SpaceRedirect to="/variable-sets" />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

/* ---------------- Shell ---------------- */

export function AppShell({ user }: { user: User }) {
  return (
    <SpaceProvider>
      <KeyboardProvider>
        <AnnouncerProvider>
          <TooltipProvider>
            <Shell user={user} />
          </TooltipProvider>
        </AnnouncerProvider>
      </KeyboardProvider>
    </SpaceProvider>
  );
}

function Shell({ user }: { user: User }) {
  const navigate = useNavigate();
  const { spacePath } = useSpaces();
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  const paletteFocus = useReturnFocus();
  const helpFocus = useReturnFocus();
  useSessionExpiryReason();

  const openPalette = () => {
    paletteFocus.capture();
    setPalette(true);
  };
  const openHelp = () => {
    helpFocus.capture();
    setHelp(true);
  };

  const go = (to: string) => {
    if (confirmLeave()) navigate(to);
  };

  useHotkeys({
    "mod+k": () => (palette ? setPalette(false) : openPalette()),
    "?": openHelp,
    "g o": () => go(spacePath()),
    "g q": () => go("/queue"),
    "g g": () => go(spacePath("/graph")),
    "g a": () => go("/audit"),
  });

  return (
    <div className="flex h-full">
      <a
        href="#content"
        className="sr-only z-50 rounded-base bg-primary px-3 py-2 text-onfill focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        Go to content
      </a>
      <SideNav user={user} onHelp={openHelp} className="max-lg:hidden" />
      <Dialog open={drawer} onOpenChange={setDrawer}>
        <SheetContent title="Menu" side="right" className="w-64 p-0">
          <SideNav
            user={user}
            onHelp={openHelp}
            onNavigate={() => setDrawer(false)}
            className="h-full w-full border-r-0"
          />
        </SheetContent>
      </Dialog>
      <div className="relative flex min-w-0 flex-1 flex-col">
        <TopBar user={user} onMenu={() => setDrawer(true)} onPalette={openPalette} />
        <ConnectivityBar />
        <main id="content" tabIndex={-1} className="min-h-0 flex-1 overflow-auto outline-none">
          <div className="mx-auto w-full max-w-[1440px] p-4 lg:p-6">
            <RouteErrorBoundary>
              <Suspense fallback={<PageLoading />}>
                <AppRoutes />
              </Suspense>
            </RouteErrorBoundary>
          </div>
        </main>
        <BottomBar onMenu={() => setDrawer(true)} />
      </div>
      <CommandPalette
        open={palette}
        onOpenChange={setPalette}
        onCloseAutoFocus={paletteFocus.onCloseAutoFocus}
        user={user}
      />
      <KeyboardHelp open={help} onOpenChange={setHelp} onCloseAutoFocus={helpFocus.onCloseAutoFocus} />
    </div>
  );
}
