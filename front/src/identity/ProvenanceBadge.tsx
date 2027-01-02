import { Badge } from "@/ui/primitives";

// Variable provenance (SPECS §3.4, §15.2 / DESIGN §5.2): where a resolved variable came from. A mock
// is "not real" (magenta); a fallback or a break-glass override is not the real secret and gates the
// apply (amber, SPECS §15.5). Everything else is neutral.

export type Provenance =
  | { kind: "set"; name: string }
  | { kind: "stack" }
  | { kind: "env" }
  | { kind: "dependency"; name: string }
  | { kind: "mock" }
  | { kind: "secret"; name: string }
  | { kind: "secret_fallback"; name: string }
  | { kind: "secret_override"; name: string }
  // A static cloud credential the OIDC integration replaced: resolved, never passed (SPECS §10.5).
  | { kind: "shadowed"; name: string }
  // A secret a pull request's plan does not get (SPECS §13).
  | { kind: "withheld"; name: string };

/** Parse the API provenance string. Longer prefixes first (`secret_fallback:` before `secret:`). */
export function parseProvenance(s: string): Provenance {
  if (s.startsWith("shadowed:")) return { kind: "shadowed", name: s.slice(9) };
  if (s.startsWith("withheld:")) return { kind: "withheld", name: s.slice(9) };
  if (s.startsWith("set:")) return { kind: "set", name: s.slice(4) };
  if (s.startsWith("dependency:")) return { kind: "dependency", name: s.slice(11) };
  if (s.startsWith("secret_fallback:")) return { kind: "secret_fallback", name: s.slice(16) };
  if (s.startsWith("secret_override:")) return { kind: "secret_override", name: s.slice(16) };
  if (s.startsWith("secret:")) return { kind: "secret", name: s.slice(7) };
  if (s === "mock") return { kind: "mock" };
  if (s === "env") return { kind: "env" };
  return { kind: "stack" };
}

/** Plain-words label (v2.1: sentence case, "Kind · name"), for text contexts and accessible names. */
export function provenanceLabel(p: Provenance): string {
  const [kind, name] = provenanceParts(p);
  return name ? `${kind} · ${name}` : kind;
}

/** The provenance as [kind in words, source name or null]: the badge sets the name in mono. */
export function provenanceParts(p: Provenance): [string, string | null] {
  switch (p.kind) {
    case "set":
      return ["Variable set", p.name];
    case "dependency":
      return ["Dependency", p.name];
    case "mock":
      return ["Mock", null];
    case "secret":
      return ["Secret", p.name];
    case "secret_fallback":
      return ["Fallback", p.name];
    case "secret_override":
      return ["Override", p.name];
    case "shadowed":
      return ["Not passed (OIDC)", p.name];
    case "withheld":
      return ["Secret not passed", p.name];
    case "env":
      return ["Environment", null];
    default:
      return ["Stack", null];
  }
}

/** True for values that are missing or not the real thing (listed first on the Inputs tab). */
export function isNotReal(p: Provenance): boolean {
  return (
    p.kind === "mock" || p.kind === "secret_fallback" || p.kind === "secret_override" || p.kind === "withheld"
  );
}

export function ProvenanceBadge({ provenance }: { provenance: Provenance }) {
  const tone =
    provenance.kind === "mock"
      ? "mock"
      : provenance.kind === "secret_fallback" || provenance.kind === "secret_override"
        ? "decision"
        : "neutral";
  const glyph = provenance.kind === "mock" ? "◆" : tone === "decision" ? "◈" : undefined;
  const [kind, name] = provenanceParts(provenance);
  return (
    <Badge tone={tone} glyph={glyph} className={tone === "neutral" ? "font-normal text-muted" : undefined}>
      {kind}
      {name && (
        <>
          <span aria-hidden>·</span>
          <span className="font-data text-[12px] text-primary">{name}</span>
        </>
      )}
    </Badge>
  );
}
