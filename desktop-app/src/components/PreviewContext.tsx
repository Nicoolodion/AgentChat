import { createContext, useContext } from "react";

export type PreviewTarget = {
  path: string;
  name?: string;
  mimeType?: string;
  size?: number;
  base64?: string;
  chatId?: string | null;
  cloudAttachmentId?: string;
};

export type PreviewContextValue = {
  openPreview: (target: PreviewTarget) => void;
  resolveLocalFileUrl: (path: string) => Promise<string | null>;
};

const PreviewContext = createContext<PreviewContextValue | null>(null);

export function PreviewProvider({
  value,
  children,
}: {
  value: PreviewContextValue;
  children: React.ReactNode;
}) {
  return <PreviewContext.Provider value={value}>{children}</PreviewContext.Provider>;
}

export function usePreview(): PreviewContextValue | null {
  return useContext(PreviewContext);
}
