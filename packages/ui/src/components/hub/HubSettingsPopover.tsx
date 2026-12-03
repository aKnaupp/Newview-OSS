import React from 'react';
import {
  useUiPreferences,
  type DefaultDiffStylePreference,
  type DiffSyntaxThemePreference,
} from '../../preferences.js';
import { KeyboardIcon } from '../../icons.js';
import { HUB_EDITOR_SCHEMES, type ThemePreference } from './hubTypes.js';

export function HubSettingsPopover({
  themePref,
  onSetThemePref,
  editorScheme,
  onEditorChange,
  onClearCache,
  onOpenShortcuts,
}: {
  themePref: ThemePreference;
  onSetThemePref: (next: ThemePreference) => void;
  editorScheme: string;
  onEditorChange: (next: string) => void;
  onClearCache: () => void;
  onOpenShortcuts: () => void;
}) {
  const {
    prefs,
    toggleWideMode,
    setDefaultDiffStyle,
    toggleWrapLines,
    setDiffSyntaxTheme,
  } = useUiPreferences();

  const diffThemes: Array<{ value: DiffSyntaxThemePreference; label: string }> = [
    { value: 'pierre', label: 'Pierre' },
    { value: 'github', label: 'GitHub' },
  ];

  return (
    <div className="nv-settings-popover" role="dialog" aria-label="Hub settings">
      <div className="nv-settings-section">
        <div className="nv-settings-section-title">Reading layout</div>
        <label className="nv-settings-row">
          <span>
            Wide mode <kbd className="nv-kbd">w</kbd>
          </span>
          <input type="checkbox" checked={prefs.wideMode} onChange={toggleWideMode} />
        </label>
        <label className="nv-settings-row">
          <span>Wrap long lines</span>
          <input type="checkbox" checked={prefs.wrapLines} onChange={toggleWrapLines} />
        </label>
        <div className="nv-settings-field">
          <span>Default diff view</span>
          <div className="nv-segmented" role="group" aria-label="Default diff layout">
            {(['auto', 'split', 'unified'] as DefaultDiffStylePreference[]).map(opt => (
              <button
                key={opt}
                type="button"
                className={`nv-chip ${prefs.defaultDiffStyle === opt ? 'active' : ''}`}
                aria-pressed={prefs.defaultDiffStyle === opt}
                onClick={() => setDefaultDiffStyle(opt)}
              >
                {opt[0].toUpperCase() + opt.slice(1)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="nv-manage-sep" />

      <div className="nv-settings-section">
        <div className="nv-settings-section-title">Appearance &amp; IDE</div>
        <label className="nv-settings-field">
          <span>Color theme</span>
          <select
            className="nv-select"
            aria-label="Color theme"
            value={themePref}
            onChange={e => onSetThemePref(e.target.value as ThemePreference)}
          >
            <option value="system">System (Auto)</option>
            <option value="dark">Dark</option>
            <option value="light">Light</option>
          </select>
        </label>
        <div className="nv-settings-field">
          <span>Diff theme</span>
          <div className="nv-segmented" role="group" aria-label="Diff syntax theme">
            {diffThemes.map(opt => (
              <button
                key={opt.value}
                type="button"
                className={`nv-chip ${prefs.diffSyntaxTheme === opt.value ? 'active' : ''}`}
                aria-pressed={prefs.diffSyntaxTheme === opt.value}
                onClick={() => setDiffSyntaxTheme(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
        <label className="nv-settings-field">
          <span>IDE deep-link target</span>
          <select
            className="nv-select"
            aria-label="IDE deep-link target"
            value={editorScheme}
            onChange={e => onEditorChange(e.target.value)}
          >
            {HUB_EDITOR_SCHEMES.map(opt => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="nv-manage-sep" />

      <div className="nv-settings-section">
        <button type="button" className="nv-manage-item" onClick={onClearCache}>
          Clear walkthrough cache
        </button>
        <button type="button" className="nv-manage-item" onClick={onOpenShortcuts}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <KeyboardIcon size={13} />
            <span>Keyboard shortcuts</span>
          </span>
          <kbd className="nv-kbd">?</kbd>
        </button>
      </div>
    </div>
  );
}
