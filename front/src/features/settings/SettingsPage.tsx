import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { observability, tiers } from "@/api/resources";
import type { Space } from "@/api/types";
import { useKeyboardSettings } from "@/app/keyboard";
import { useSpaces } from "@/app/SpaceContext";
import { useTheme, type Theme } from "@/app/theme";
import { confirmLeave } from "@/app/unsavedGuard";
import { useIsAdmin } from "@/auth/session";
import { cn } from "@/ui/cn";
import { Checkbox, NativeSelect, Skeleton } from "@/ui/primitives";
import { SpaceMembers, Users } from "./access";
import { SpaceAwsProfiles } from "./awsProfiles";
import { GithubConnections } from "./githubConnections";
import { Section } from "./Section";
import { ServiceAccounts } from "./serviceAccounts";
import { SpaceConfiguration } from "./spaceConfig";
import { Spaces } from "./spaces";
import { Tiers } from "./tiers";

// Settings (DESIGN §5.10): one section at a time, picked in a side nav grouped by scope — you, the
// instance (admin), one space, the deployment. The section and the space are in the URL
// (`?section=users&space=demo`, DESIGN §4); preferences stay in memory (no browser storage).

type SectionKey =
  | "preferences"
  | "spaces"
  | "tiers"
  | "users"
  | "service-accounts"
  | "github"
  | "members"
  | "aws-profiles"
  | "configuration"
  | "deployment";

interface NavGroup {
  label: string;
  items: { key: SectionKey; label: string }[];
  /** The space picker sits under this group's label. */
  spacePicker?: boolean;
}

function navGroups(isAdmin: boolean, isSpaceAdmin: boolean): NavGroup[] {
  return [
    { label: "You", items: [{ key: "preferences", label: "Preferences" }] },
    ...(isAdmin
      ? [
          {
            label: "Instance",
            items: [
              { key: "spaces", label: "Spaces" },
              { key: "tiers", label: "Tiers" },
              { key: "users", label: "Users" },
              { key: "service-accounts", label: "Service accounts" },
              { key: "github", label: "GitHub" },
            ],
          } satisfies NavGroup,
        ]
      : []),
    {
      label: "Space",
      spacePicker: true,
      items: [
        ...(isSpaceAdmin ? [{ key: "members", label: "Members" } as const] : []),
        { key: "aws-profiles", label: "AWS profiles" },
        { key: "configuration", label: "Configuration" },
      ],
    },
    { label: "About", items: [{ key: "deployment", label: "Deployment" }] },
  ];
}

function Preferences() {
  const { theme, overridden, setOverride } = useTheme();
  const keys = useKeyboardSettings();
  const choice: Theme | "system" = overridden ? theme : "system";
  return (
    <Section
      id="prefs"
      title="Preferences"
      help="For this tab only: Stackd keeps no preference in your browser, so a reload returns to the defaults."
    >
      <div className="flex max-w-[560px] flex-col gap-6">
        <fieldset className="flex flex-col gap-1.5">
          <legend className="eyebrow mb-1.5">Theme</legend>
          <div className="flex flex-wrap gap-4">
            {(["system", "dark", "light"] as const).map((t) => (
              <label key={t} className="flex items-center gap-2 text-ui">
                <input
                  type="radio"
                  name="theme"
                  className="size-4 accent-ring"
                  checked={choice === t}
                  onChange={() => setOverride(t === "system" ? null : t)}
                />
                {t === "system" ? "Follow the system" : t === "dark" ? "Dark" : "Light"}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset className="flex flex-col gap-1.5">
          <legend className="eyebrow mb-1.5">Keyboard</legend>
          <label className="flex items-center gap-2 text-ui">
            <Checkbox checked={keys.enabled} onChange={(e) => keys.setEnabled(e.target.checked)} />
            <span>
              Single-key shortcuts (<span className="font-data">c</span>,{" "}
              <span className="font-data">g o</span>, <span className="font-data">?</span>…) —{" "}
              <span className="font-data">⌘K</span> always works
            </span>
          </label>
        </fieldset>
      </div>
    </Section>
  );
}

function Deployment() {
  const { data } = useQuery({ queryKey: ["health"], queryFn: observability.health });
  const rows: [string, string | undefined][] = [
    ["Environment", data?.env],
    ["Version", data?.version],
    ["Database", data?.checks.database],
  ];
  return (
    <Section id="deployment" title="Deployment" help="This Stackd instance, as its API reports it.">
      <dl className="grid max-w-[560px] grid-cols-[max-content_1fr] gap-x-8 gap-y-2.5">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted">{k}</dt>
            <dd className={k === "Version" ? "font-data text-[13px] leading-[22px]" : ""}>{v ?? "—"}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

function SettingsNav({
  groups,
  active,
  spaces,
  space,
  hrefFor,
  onSpace,
}: {
  groups: NavGroup[];
  active: SectionKey;
  spaces: Space[];
  space: Space | undefined;
  hrefFor: (key: SectionKey) => string;
  onSpace: (name: string) => void;
}) {
  return (
    <nav
      aria-label="Settings sections"
      className="flex flex-col gap-5 max-md:flex-row max-md:flex-wrap max-md:gap-x-6"
    >
      {groups.map((g) => (
        <div key={g.label} className="flex flex-col gap-1">
          <span className="eyebrow px-3 pb-0.5">{g.label}</span>
          {g.spacePicker && spaces.length > 1 && space && (
            <NativeSelect
              aria-label="Space"
              className="mx-3 mb-1"
              value={space.name}
              onChange={(e) => onSpace(e.target.value)}
            >
              {spaces.map((s) => (
                <option key={s.id} value={s.name}>
                  {s.name}
                </option>
              ))}
            </NativeSelect>
          )}
          {g.spacePicker && spaces.length === 1 && space && (
            <span className="px-3 text-[14px] font-medium">{space.name}</span>
          )}
          <ul className="flex flex-col gap-0.5">
            {g.items.map((it) => (
              <li key={it.key}>
                <Link
                  to={hrefFor(it.key)}
                  replace
                  aria-current={it.key === active ? "page" : undefined}
                  className={cn(
                    "flex h-8 items-center rounded-base px-3 text-ui",
                    it.key === active
                      ? "bg-raised font-medium text-primary"
                      : "text-muted hover:bg-raised hover:text-primary",
                  )}
                >
                  {it.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

export function SettingsPage() {
  const isAdmin = useIsAdmin();
  const [params, setParams] = useSearchParams();
  const { list: spaces, current } = useSpaces();
  const catalog = useQuery({ queryKey: ["tiers"], queryFn: tiers.list });
  const tierNames = [...(catalog.data ?? [])].sort((a, b) => a.position - b.position).map((t) => t.name);

  const space = spaces.find((s) => s.name === params.get("space")) ?? current ?? spaces[0];
  const groups = navGroups(isAdmin, space?.my_role === "admin");
  const keys = groups.flatMap((g) => g.items.map((i) => i.key));
  const active = keys.find((k) => k === params.get("section")) ?? "preferences";

  const hrefFor = (key: SectionKey) => {
    const next = new URLSearchParams(params);
    if (key === "preferences") next.delete("section");
    else next.set("section", key);
    const q = next.toString();
    return q ? `/settings?${q}` : "/settings";
  };
  const onSpace = (name: string) => {
    if (!confirmLeave()) return;
    const next = new URLSearchParams(params);
    next.set("space", name);
    setParams(next, { replace: true });
  };

  const spaceSection = ["members", "aws-profiles", "configuration"].includes(active);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-title font-semibold">Settings</h1>
      <div className="grid gap-x-10 gap-y-6 md:grid-cols-[200px_minmax(0,1fr)]">
        <SettingsNav
          groups={groups}
          active={active}
          spaces={spaces}
          space={space}
          hrefFor={hrefFor}
          onSpace={onSpace}
        />
        <div className="min-w-0">
          {active === "preferences" && <Preferences />}
          {active === "spaces" && <Spaces />}
          {active === "tiers" && (
            <Tiers
              catalog={catalog.data ?? []}
              loading={catalog.isLoading}
              error={catalog.isError ? catalog.error : undefined}
              onRetry={() => catalog.refetch()}
            />
          )}
          {active === "users" && <Users tierNames={tierNames} />}
          {active === "service-accounts" && <ServiceAccounts />}
          {active === "github" && <GithubConnections />}
          {spaceSection && !space && <Skeleton className="h-32 w-full max-w-[720px]" />}
          {active === "members" && space && (
            <SpaceMembers key={space.id} tierNames={tierNames} space={space} />
          )}
          {active === "aws-profiles" && space && <SpaceAwsProfiles key={space.id} space={space} />}
          {active === "configuration" && space && <SpaceConfiguration key={space.id} space={space} />}
          {active === "deployment" && <Deployment />}
          {!isAdmin && active === "preferences" && (
            <p className="mt-8 max-w-[72ch] text-[14px] text-muted">
              Spaces, tiers, users, service accounts and GitHub connections are managed by instance
              administrators.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
