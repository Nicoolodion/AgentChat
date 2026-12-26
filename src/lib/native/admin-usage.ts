/** Admin usage + device overview helpers for the "Desktop app" admin section. */
import { prisma } from "@/lib/prisma";
import type { UserDeviceListItem } from "@native-protocol";

export function utcDayKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export type NativeAdminUsage = {
  since: string;
  totals: { promptTokens: number; completionTokens: number; requests: number };
  days: Array<{
    dayKey: string;
    userId: string;
    username: string;
    promptTokens: number;
    completionTokens: number;
    requestCount: number;
  }>;
  byDevice: Array<{
    deviceId: string;
    deviceName: string;
    userId: string;
    username: string;
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    requests: number;
  }>;
};

export type NativeAdminDevice = UserDeviceListItem & {
  userId: string;
  username: string;
  revokedAt: string | null;
  activeTokens: number;
};

export async function getNativeUsageOverview(days = 30): Promise<NativeAdminUsage> {
  const sinceDate = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);
  const sinceKey = utcDayKey(sinceDate);

  const [daily, grouped, users] = await Promise.all([
    prisma.nativeUsageDaily.findMany({
      where: { dayKey: { gte: sinceKey } },
      orderBy: [{ dayKey: "desc" }, { userId: "asc" }],
      take: 5000,
    }),
    prisma.nativeUsageEvent.groupBy({
      by: ["deviceId"],
      where: { createdAt: { gte: sinceDate } },
      _sum: { promptTokens: true, completionTokens: true, cachedTokens: true },
      _count: { _all: true },
    }),
    prisma.user.findMany({ select: { id: true, username: true } }),
  ]);

  const usernameById = new Map(users.map((u) => [u.id, u.username]));
  const deviceIds = grouped.map((g) => g.deviceId);
  const devices = deviceIds.length
    ? await prisma.nativeDevice.findMany({
        where: { id: { in: deviceIds } },
        select: { id: true, name: true, userId: true },
      })
    : [];
  const deviceById = new Map(devices.map((d) => [d.id, d]));

  const totalPrompt = daily.reduce((sum, d) => sum + d.promptTokens, 0);
  const totalCompletion = daily.reduce((sum, d) => sum + d.completionTokens, 0);
  const totalRequests = daily.reduce((sum, d) => sum + d.requestCount, 0);

  return {
    since: sinceDate.toISOString(),
    totals: {
      promptTokens: totalPrompt,
      completionTokens: totalCompletion,
      requests: totalRequests,
    },
    days: daily.map((d) => ({
      dayKey: d.dayKey,
      userId: d.userId,
      username: usernameById.get(d.userId) ?? "unknown",
      promptTokens: d.promptTokens,
      completionTokens: d.completionTokens,
      requestCount: d.requestCount,
    })),
    byDevice: grouped
      .map((g) => {
        const device = deviceById.get(g.deviceId);
        return {
          deviceId: g.deviceId,
          deviceName: device?.name ?? "deleted device",
          userId: device?.userId ?? "",
          username: device ? (usernameById.get(device.userId) ?? "unknown") : "unknown",
          promptTokens: g._sum.promptTokens ?? 0,
          completionTokens: g._sum.completionTokens ?? 0,
          cachedTokens: g._sum.cachedTokens ?? 0,
          requests: g._count._all,
        };
      })
      .sort((a, b) => b.promptTokens + b.completionTokens - (a.promptTokens + a.completionTokens)),
  };
}

export async function listNativeDevicesForAdmin(): Promise<NativeAdminDevice[]> {
  const devices = await prisma.nativeDevice.findMany({
    include: {
      user: { select: { username: true } },
      _count: { select: { tokens: true } },
    },
    orderBy: { lastSeenAt: "desc" },
    take: 200,
  });

  const now = new Date();
  const activeCounts = await prisma.nativeToken.groupBy({
    by: ["deviceId"],
    where: { revokedAt: null, accessExpiresAt: { gt: now } },
    _count: { _all: true },
  });
  const activeByDevice = new Map(activeCounts.map((c) => [c.deviceId, c._count._all]));

  return devices.map((d) => ({
    id: d.id,
    userId: d.userId,
    username: d.user.username,
    name: d.name,
    platform: d.platform,
    appVersion: d.appVersion,
    installId: d.installId,
    createdAt: d.createdAt.toISOString(),
    lastSeenAt: d.lastSeenAt.toISOString(),
    revokedAt: d.revokedAt ? d.revokedAt.toISOString() : null,
    activeTokens: activeByDevice.get(d.id) ?? 0,
  }));
}
