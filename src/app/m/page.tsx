import { redirect } from "next/navigation";

import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import { resolveServerAuthContext } from "@/lib/auth";
import { env } from "@/lib/env";
import { MobileTaskApp } from "@/components/mobile/mobile-task-app";

export const metadata = {
  title: "Tasks — Mobile",
  description: "Start a Task, get the result by email + push.",
};

// Settings come from data/settings.json at request time (admin-editable).
export const dynamic = "force-dynamic";

export default async function MobilePage() {
  const auth = await resolveServerAuthContext();

  if (env.AUTH_REQUIRED && !auth) {
    redirect("/login?next=/m");
  }

  await reloadAppSettings();
  const userId = auth?.userId ?? "guest";
  const isGuest = !auth || auth.isGuest;

  return (
    <main className="min-h-screen bg-background text-foreground">
      <MobileTaskApp
        defaultModel={getAppSettings().models.default}
        userId={userId}
        isGuest={isGuest}
        csrfToken="ChatInterface"
      />
    </main>
  );
}
