import React from 'react';
import { createRoot } from 'react-dom/client';
import '@newview/ui/styles/tokens.css';
import '@newview/ui/styles/base.css';
import { HubApp } from '@newview/ui';
import { createHubClientApi } from './hubTransport.js';

const rootEl = document.getElementById('root');
if (rootEl) {
  const api = createHubClientApi();
  createRoot(rootEl).render(<HubApp api={api} />);
}
