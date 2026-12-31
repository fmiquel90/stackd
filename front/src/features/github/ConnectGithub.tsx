import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Github } from "lucide-react";
import { github } from "@/api/resources";
import type { Space } from "@/api/types";
import { Button } from "@/ui/Button";
import { Field, Input, NativeSelect } from "@/ui/primitives";
import { fieldError, ProblemBanner } from "@/ui/ProblemBanner";

/** Leave for GitHub with the App's manifest. GitHub reads it from a form POST, never from a URL. */
export function postManifest({ action_url, manifest }: { action_url: string; manifest: string }) {
  const form = document.createElement("form");
  form.method = "post";
  form.action = action_url;
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = manifest;
  form.append(input);
  document.body.append(form);
  form.submit();
}

/**
 * Connect a GitHub account (DESIGN §5.12) — instance admin. One field and one button: GitHub then
 * asks to create the App, and to choose the repositories it may read.
 */
export function ConnectGithub({ spaces, space }: { spaces: Space[]; space?: Space }) {
  const [organization, setOrganization] = useState("");
  const [spaceId, setSpaceId] = useState(space?.id ?? "");
  const connect = useMutation({
    mutationFn: () => github.start({ organization: organization.trim() || null, space_id: spaceId || null }),
    onSuccess: postManifest,
  });
  return (
    <form
      className="flex max-w-[560px] flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        connect.mutate();
      }}
    >
      <Field
        label="GitHub organization"
        error={fieldError(connect.error, "organization")}
        help="As in its URL, github.com/<name>. Leave empty for your personal account."
      >
        <Input
          value={organization}
          onChange={(e) => setOrganization(e.target.value)}
          placeholder="acme"
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
        />
      </Field>
      <Field label="Available to" help="Who can import from it, and which stacks can use it.">
        <NativeSelect value={spaceId} onChange={(e) => setSpaceId(e.target.value)}>
          {spaces.map((s) => (
            <option key={s.id} value={s.id}>
              Space {s.name}
            </option>
          ))}
          <option value="">Every space</option>
        </NativeSelect>
      </Field>
      {connect.error && <ProblemBanner error={connect.error} title="GitHub was not connected" />}
      <div>
        <Button
          type="submit"
          variant="primary"
          loading={connect.isPending || connect.isSuccess}
          icon={<Github size={14} aria-hidden />}
        >
          Connect GitHub
        </Button>
      </div>
    </form>
  );
}
