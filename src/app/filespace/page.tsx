import { redirect } from "next/navigation";

import { FilespaceApp } from "@/components/filespace/filespace-app";
import { resolveServerAuthContext } from "@/lib/auth";
import { env } from "@/lib/env";

export const metadata = {
  title: "Filespace — encrypted shared files",
  description:
    "Zero-knowledge shared file workspaces. Files and names are encrypted in the browser; the server only stores ciphertext.",
};

export const dynamic = "force-dynamic";

export default async function FilespacePage() {
  const auth = await resolveServerAuthContext();

  if (env.AUTH_REQUIRED && !auth) {
    redirect("/login?next=/filespace");
  }

  return (
    <main className="min-h-screen bg-background text-foreground">
      <FilespaceApp />
    </main>
  );
}
