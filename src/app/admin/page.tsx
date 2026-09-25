import { notFound, redirect } from "next/navigation";

import { isAdminIdentity } from "@/lib/admin";
import { resolveServerAuthContext } from "@/lib/auth";
import { env } from "@/lib/env";
import { MatrixAdmin } from "@/components/admin/matrix-admin";

export const metadata = {
  title: "Admin — Matrix Oversight",
  description: "Personas, tasks, memory, and logs for the Matrix agent.",
};

export default async function AdminPage() {
  const auth = await resolveServerAuthContext();

  if (env.AUTH_REQUIRED && !auth) {
    redirect("/login?next=/admin");
  }

  // Admin-only: the Matrix dashboard exposes personas, tasks, memory, and logs.
  if (!auth || !isAdminIdentity(auth)) {
    notFound();
  }

  const matrixEnabled = Boolean(env.MATRIX_HOMESERVER_URL);

  return (
    <main className="min-h-screen bg-background text-foreground">
      <MatrixAdmin matrixEnabled={matrixEnabled} />
    </main>
  );
}
