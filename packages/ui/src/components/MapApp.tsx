import React, { useEffect, useState } from 'react';
import type { WalkthroughViewModel } from '@newview/engine/protocol';
import { WalkthroughMap } from './WalkthroughMap.js';
import { ArchitectureMap } from './ArchitectureMap.js';
import { useHostTransport } from '../transport.js';
import { SpinnerIcon } from '../icons.js';

export function MapApp({
  onBackToWalkthrough,
  initialTab,
  onTabChange,
}: {
  onBackToWalkthrough?: () => void;
  initialTab?: 'walkthrough' | 'architecture';
  onTabChange?: (tab: 'walkthrough' | 'architecture') => void;
} = {}) {
  const transport = useHostTransport();
  const [model, setModel] = useState<WalkthroughViewModel | null>(null);
  const [tab, setTab] = useState<'walkthrough' | 'architecture'>(() => {
    if (initialTab === 'architecture' || initialTab === 'walkthrough') return initialTab;
    const saved = transport.getState<{ tab?: 'walkthrough' | 'architecture' }>();
    return saved?.tab === 'architecture' ? 'architecture' : 'walkthrough';
  });

  useEffect(() => {
    if (initialTab === 'architecture' || initialTab === 'walkthrough') {
      setTab(initialTab);
      transport.setState({ tab: initialTab });
    }
  }, [initialTab, transport]);

  const updateTab = (next: 'walkthrough' | 'architecture', notifyHost = true) => {
    setTab(next);
    transport.setState({ tab: next });
    if (notifyHost) {
      onTabChange?.(next);
      if (transport.platform === 'web') {
        transport.sendIntent({ type: 'setHubStage', stage: 'map', mapTab: next });
      }
    }
  };

  useEffect(() => {
    const unsubscribe = transport.subscribe(msg => {
      if (msg.type === 'mapState') {
        setModel(msg.model);
        if (msg.initialTab === 'architecture' || msg.initialTab === 'walkthrough') {
          updateTab(msg.initialTab, false);
        }
      }
    });
    transport.sendIntent({ type: 'ready' });
    return unsubscribe;
  }, [transport]);

  if (!model) {
    return (
      <main className="nv-shell">
        <div className="nv-loader-card" role="status" aria-live="polite">
          <SpinnerIcon size={18} />
          <strong>Loading map…</strong>
        </div>
      </main>
    );
  }

  return (
    <main className="nv-shell">
      <header className="nv-topbar">
        <div>
          <h1 className="nv-title">{model.guideTitle} — Map</h1>
          <p className="nv-subtitle">{model.guidePurpose}</p>
        </div>
        <div className="nv-actions">
          {(onBackToWalkthrough || transport.platform === 'web' || model.returnTarget) && (
            <button
              type="button"
              className="nv-btn nv-btn-secondary"
              onClick={() => {
                if (onBackToWalkthrough) onBackToWalkthrough();
                if (model.returnTarget) transport.sendIntent({ type: 'returnBack' });
              }}
            >
              ← {model.returnTarget ? `Back to ${model.returnTarget.label}` : 'Back to walkthrough'}
            </button>
          )}
          <button
            className={`nv-btn ${tab === 'walkthrough' ? '' : 'nv-btn-secondary'}`}
            onClick={() => updateTab('walkthrough')}
          >
            Walkthrough map
          </button>
          {model.architectureMap && (
            <button
              className={`nv-btn ${tab === 'architecture' ? '' : 'nv-btn-secondary'}`}
              onClick={() => updateTab('architecture')}
            >
              Architecture map
            </button>
          )}
        </div>
      </header>

      {tab === 'architecture' && model.architectureMap ? (
        <ArchitectureMap graph={model.architectureMap} tall />
      ) : (
        <section className="nv-card">
          <WalkthroughMap graph={model.walkthroughMap} repoLegend={model.repoLegend} />
        </section>
      )}
    </main>
  );
}
