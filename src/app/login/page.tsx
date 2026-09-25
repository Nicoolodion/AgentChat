import { redirect } from "next/navigation";

import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import { resolveServerAuthContext } from "@/lib/auth";
import { env } from "@/lib/env";
import { AuthCard } from "@/components/auth-card";
import { AuthShell } from "@/components/auth-shell";

// Registration availability is admin-editable at runtime.
export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const auth = await resolveServerAuthContext();

  if (!env.AUTH_REQUIRED || auth) {
    redirect("/chat/new-chat");
  }

  await reloadAppSettings();

  return (
    <AuthShell>
      <AuthCard mode="login" registrationEnabled={getAppSettings().registrationEnabled} />
    </AuthShell>
  );
}
