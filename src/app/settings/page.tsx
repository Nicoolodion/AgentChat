import { notFound, redirect } from "next/navigation";

import { isAdminIdentity, isAdminUnlocked } from "@/lib/admin";
import { resolveServerAuthContext } from "@/lib/auth";
import { env } from "@/lib/env";
import { AdminSettingsPanel } from "@/components/admin/admin-settings";

export const metadata = {
  title: "Admin settings",
  robots: { index: false, follow: false },
};

export default async function SettingsPage() {
  const auth = await resolveServerAuthContext();

  if (env.AUTH_REQUIRED && !auth) {
    redirect("/login?next=/settings");
  }

  // Hide the page entirely from everyone but the configured admin account.
  if (!auth || !isAdminIdentity(auth)) {
    notFound();
  }

  const unlocked = await isAdminUnlocked(auth.userId);

  return (
    <main className="min-h-screen bg-background text-foreground">
      <AdminSettingsPanel adminUsername={auth.username} initiallyUnlocked={unlocked} />
    </main>
  );
}
