import React, { createContext, useContext, type ReactNode } from 'react';
import type { HostToWebviewMessage, WebviewIntent } from '@newview/engine/protocol';

export interface HostTransport {
  platform: 'vscode' | 'web';
  sendIntent(intent: WebviewIntent): void;
  subscribe(handler: (message: HostToWebviewMessage) => void): () => void;
  getState<T>(): T | undefined;
  setState<T>(state: T): void;
}

const noopTransport: HostTransport = {
  platform: 'web',
  sendIntent: () => undefined,
  subscribe: () => () => undefined,
  getState: () => undefined,
  setState: () => undefined,
};

const HostTransportContext = createContext<HostTransport>(noopTransport);

export function HostTransportProvider({
  transport,
  children,
}: {
  transport: HostTransport;
  children: ReactNode;
}) {
  return (
    <HostTransportContext.Provider value={transport}>
      {children}
    </HostTransportContext.Provider>
  );
}

export function useHostTransport(): HostTransport {
  return useContext(HostTransportContext);
}
