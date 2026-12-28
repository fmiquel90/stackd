import { useState } from "react";
import { AppShell } from "@/app/AppShell";
import { LoginPage } from "@/app/LoginPage";
import { SessionUnavailable } from "@/app/SessionUnavailable";
import { Walkthrough } from "@/app/Walkthrough";
import { useCompleteOnboarding, useSession } from "@/auth/session";

function Splash() {
  return (
    <div className="flex min-h-full items-center justify-center bg-base" role="status">
      <span className="font-data text-[13px] text-muted">Loading…</span>
    </div>
  );
}

export default function App() {
  const { data: user, isLoading, isFetching, error, refetch } = useSession();
  const [signIn, setSignIn] = useState(false);
  const onboarding = useCompleteOnboarding();
  if (isLoading) return <Splash />;
  // `null` = the API refused the session; `undefined` = no answer yet, which is not a sign-out.
  if (user === undefined && !signIn)
    return (
      <SessionUnavailable
        error={error}
        retrying={isFetching}
        onRetry={() => void refetch()}
        onSignIn={() => setSignIn(true)}
      />
    );
  if (!user) return <LoginPage />;
  return (
    <>
      <AppShell user={user} />
      {/* First-login walkthrough; dismissal is persisted server-side (no browser storage). */}
      {!user.onboarded && <Walkthrough onDone={() => onboarding.mutate()} />}
    </>
  );
}
