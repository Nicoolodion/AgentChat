import { redirect } from "next/navigation";

import { resolveServerAuthContext } from "@/lib/auth";
import { env } from "@/lib/env";
import { AuthCard } from "@/components/auth-card";
import { AuthShell } from "@/components/auth-shell";

export default async function RegisterPage() {
  const auth = await resolveServerAuthContext();

  if (!env.AUTH_REQUIRED || auth) {
    redirect("/chat/new-chat");
  }

  return (
    <AuthShell>
      <AuthCard mode="register" registrationEnabled={env.REGISTRATION_ENABLED} />
    </AuthShell>
  );
}
