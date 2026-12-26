/** Auth + device DTOs for /api/native/v1/auth/*. */

import type { NativePlatform } from "./constants";

export type NativeUserSummary = {
  id: string;
  username: string;
  isAdmin: boolean;
};

export type NativeDeviceInfo = {
  id: string;
  installId: string;
  name: string;
  platform: NativePlatform;
  appVersion: string;
  createdAt: string;
  lastSeenAt: string;
  revokedAt?: string | null;
};

export type NativeTokenPair = {
  tokenType: "Bearer";
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: string;
  refreshExpiresAt: string;
};

export type NativeLoginRequest = {
  username: string;
  password: string;
  installId: string;
  deviceName: string;
  platform: NativePlatform;
  appVersion: string;
};

export type NativeLoginResponse = {
  user: NativeUserSummary;
  device: NativeDeviceInfo;
  tokens: NativeTokenPair;
  protocolVersion: number;
  /** Policy hint returned with login so the app can show a disabled/update screen immediately. */
  native: {
    enabled: boolean;
    minAppVersion: string;
    allowedModes: string[];
  };
};

export type NativeRefreshRequest = {
  refreshToken: string;
};

export type NativeRefreshResponse = {
  deviceId: string;
  tokens: NativeTokenPair;
};

export type NativeLogoutResponse = {
  ok: true;
};

/** Cookie-authed user device management (GET/DELETE /api/devices). */
export type UserDeviceListItem = {
  id: string;
  name: string;
  platform: string;
  appVersion: string;
  installId: string;
  createdAt: string;
  lastSeenAt: string;
  activeTokens: number;
  revokedAt?: string | null;
};
