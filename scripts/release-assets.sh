#!/usr/bin/env bash
# Builds what a GitHub release carries besides its images: the deployment bundle and the notes.
# The release workflow runs it with the digests it has just pushed; CI runs it with `--check`, so a
# renamed setting or a missing changelog entry fails a pull request rather than a release.
#
#   scripts/release-assets.sh 1.4.0 DIGESTS_DIR   # writes ./dist and ./notes.md
#   scripts/release-assets.sh --check             # the current version, made-up digests, no output
#
# DIGESTS_DIR holds one file per image (api, front, worker, opentofu): "<image>@sha256:…<TAB><tag>".
set -euo pipefail
cd "$(dirname "$0")/.."

repo="${GITHUB_REPOSITORY:-fmiquel90/stackd}"
server="${GITHUB_SERVER_URL:-https://github.com}"
out="."

if [[ "${1:-}" == "--check" ]]; then
  version="$(sed -n 's/^version = "\(.*\)"$/\1/p' api/pyproject.toml | head -n1)"
  out="$(mktemp -d)"
  trap 'rm -rf "$out"' EXIT
  digests="$out/digests"
  mkdir "$digests"
  tool="$(sed -n 's/^ARG OPENTOFU_VERSION=//p' deploy/images/opentofu.Dockerfile | head -n1)"
  for name in api front worker opentofu; do
    tag="$version"
    [[ "$name" == opentofu ]] && tag="$tool"
    printf 'ghcr.io/%s/%s@sha256:%064d\t%s\n' "$repo" "$name" 0 "$tag" >"$digests/$name"
  done
else
  version="${1:?usage: scripts/release-assets.sh X.Y.Z DIGESTS_DIR | --check}"
  version="${version#v}"
  digests="${2:?usage: scripts/release-assets.sh X.Y.Z DIGESTS_DIR | --check}"
fi

die() {
  echo "release-assets: $*" >&2
  exit 1
}

# The changelog entry of the version. A pre-release uses the entry of the version it prepares.
entry="$(awk -v v="${version%%-*}" '
  /^## / { on = (index($0, "## " v " ") == 1 || $0 == "## " v); next }
  on { print }' CHANGELOG.md)"
[[ -n "${entry//[[:space:]]/}" ]] || die "CHANGELOG.md has no entry for ${version%%-*}"

ref() {
  local value
  value="$(cut -f1 "$digests/$1")"
  [[ "$value" =~ ^[^@[:space:]]+@sha256:[0-9a-f]{64}$ ]] || die "no digest for $1 in $digests"
  printf '%s' "$value"
}
api="$(ref api)" front="$(ref front)" worker="$(ref worker)" opentofu="$(ref opentofu)"
tool="$(cut -f2 "$digests/opentofu")"

# set_key FILE KEY VALUE → replaces the KEY= line, which must exist exactly once.
set_key() {
  [[ "$(grep -c "^$2=" "$1")" == 1 ]] || die "$1 must hold exactly one $2= line"
  sed -i "s|^$2=.*|$2=$3|" "$1"
}

# deploy/production as released, its examples pointing at this release's images, pinned by digest:
# `./init-env.sh` copies them as usual.
bundle="stackd-deploy-$version"
mkdir -p "$out/dist"
rm -rf "$out/dist/$bundle"
mkdir "$out/dist/$bundle"
# Tracked files only: never an operator's own .env.
git ls-files -z deploy/production | xargs -0 -I{} cp -p {} "$out/dist/$bundle/"
set_key "$out/dist/$bundle/.env.example" STACKD_API_IMAGE "$api"
set_key "$out/dist/$bundle/.env.example" STACKD_FRONT_IMAGE "$front"
set_key "$out/dist/$bundle/.env.example" STACKD_WORKER_IMAGE "$worker"
set_key "$out/dist/$bundle/worker.env.example" STACKD_RUNNER_IMAGES "{\"opentofu:$tool\": \"$opentofu\"}"
tar -C "$out/dist" -czf "$out/dist/$bundle.tar.gz" "$bundle"
(cd "$out/dist" && sha256sum "$bundle.tar.gz" >SHA256SUMS)

cat >"$out/notes.md" <<EOF
$entry

## Install or upgrade

Download \`$bundle.tar.gz\`: it is \`deploy/production\` of this release, its \`.env.example\` and
\`worker.env.example\` already pointing at the images below. Then follow
[Installing in production]($server/$repo/blob/v$version/docs/guide/installing.md), or its
[Upgrading]($server/$repo/blob/v$version/docs/guide/installing.md#upgrading) section.

## Images

For \`linux/amd64\` and \`linux/arm64\`, signed with cosign (keyless), with SBOM and provenance
attestations. Pin them by digest:

| Image | Reference |
|---|---|
| api | \`$api\` |
| front | \`$front\` |
| worker | \`$worker\` |
| OpenTofu $tool runner | \`$opentofu\` |

Runner image setting, in \`worker.env\`:

\`\`\`
STACKD_RUNNER_IMAGES={"opentofu:$tool": "$opentofu"}
\`\`\`

Verify a signature:

\`\`\`bash
cosign verify $api \\
  --certificate-identity-regexp '^$server/$repo/\.github/workflows/release\.yml@refs/tags/v' \\
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
\`\`\`
EOF
echo "release-assets: $version OK"
