import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';

export type DefaultDiffStylePreference = 'auto' | 'split' | 'unified';
export type DiffSyntaxThemePreference = 'pierre' | 'github';

export interface UiPreferences {
  wideMode: boolean;
  defaultDiffStyle: DefaultDiffStylePreference;
  wrapLines: boolean;
  diffSyntaxTheme: DiffSyntaxThemePreference;
}

export interface UiPreferencesContextValue {
  prefs: UiPreferences;
  setWideMode: (wide: boolean) => void;
  toggleWideMode: () => void;
  setDefaultDiffStyle: (style: DefaultDiffStylePreference) => void;
  cycleDefaultDiffStyle: () => void;
  setWrapLines: (wrap: boolean) => void;
  toggleWrapLines: () => void;
  setDiffSyntaxTheme: (theme: DiffSyntaxThemePreference) => void;
}

export const UI_PREFERENCES_STORAGE_KEY = 'newview.ui.preferences.v1';

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  wideMode: false,
  defaultDiffStyle: 'auto',
  wrapLines: false,
  diffSyntaxTheme: 'pierre',
};

function loadUiPreferences(): UiPreferences {
  if (typeof window === 'undefined') return DEFAULT_UI_PREFERENCES;
  try {
    const raw = window.localStorage.getItem(UI_PREFERENCES_STORAGE_KEY);
    if (!raw) return DEFAULT_UI_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<UiPreferences> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_UI_PREFERENCES;
    const defaultDiffStyle: DefaultDiffStylePreference =
      parsed.defaultDiffStyle === 'split' || parsed.defaultDiffStyle === 'unified'
        ? parsed.defaultDiffStyle
        : 'auto';
    const diffSyntaxTheme: DiffSyntaxThemePreference =
      parsed.diffSyntaxTheme === 'github' ? 'github' : 'pierre';
    return {
      wideMode: parsed.wideMode === true,
      defaultDiffStyle,
      wrapLines: parsed.wrapLines === true,
      diffSyntaxTheme,
    };
  } catch {
    return DEFAULT_UI_PREFERENCES;
  }
}

function saveUiPreferences(next: UiPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(UI_PREFERENCES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

const noop = () => {};

const UiPreferencesContext = createContext<UiPreferencesContextValue>({
  prefs: DEFAULT_UI_PREFERENCES,
  setWideMode: noop,
  toggleWideMode: noop,
  setDefaultDiffStyle: noop,
  cycleDefaultDiffStyle: noop,
  setWrapLines: noop,
  toggleWrapLines: noop,
  setDiffSyntaxTheme: noop,
});

export function UiPreferencesProvider({ children }: { children: React.ReactNode }) {
  const [prefs, setPrefs] = useState<UiPreferences>(loadUiPreferences);

  const updatePrefs = useCallback((updater: (prev: UiPreferences) => UiPreferences) => {
    setPrefs(prev => {
      const next = updater(prev);
      saveUiPreferences(next);
      return next;
    });
  }, []);

  const setWideMode = useCallback((wide: boolean) => {
    updatePrefs(prev => ({ ...prev, wideMode: wide }));
  }, [updatePrefs]);

  const toggleWideMode = useCallback(() => {
    updatePrefs(prev => ({ ...prev, wideMode: !prev.wideMode }));
  }, [updatePrefs]);

  const setDefaultDiffStyle = useCallback((style: DefaultDiffStylePreference) => {
    updatePrefs(prev => ({ ...prev, defaultDiffStyle: style }));
  }, [updatePrefs]);

  const cycleDefaultDiffStyle = useCallback(() => {
    updatePrefs(prev => ({
      ...prev,
      defaultDiffStyle:
        prev.defaultDiffStyle === 'auto'
          ? 'split'
          : prev.defaultDiffStyle === 'split'
            ? 'unified'
            : 'auto',
    }));
  }, [updatePrefs]);

  const setWrapLines = useCallback((wrap: boolean) => {
    updatePrefs(prev => ({ ...prev, wrapLines: wrap }));
  }, [updatePrefs]);

  const toggleWrapLines = useCallback(() => {
    updatePrefs(prev => ({ ...prev, wrapLines: !prev.wrapLines }));
  }, [updatePrefs]);

  const setDiffSyntaxTheme = useCallback((theme: DiffSyntaxThemePreference) => {
    updatePrefs(prev => ({ ...prev, diffSyntaxTheme: theme }));
  }, [updatePrefs]);

  const value = useMemo<UiPreferencesContextValue>(
    () => ({
      prefs,
      setWideMode,
      toggleWideMode,
      setDefaultDiffStyle,
      cycleDefaultDiffStyle,
      setWrapLines,
      toggleWrapLines,
      setDiffSyntaxTheme,
    }),
    [
      prefs,
      setWideMode,
      toggleWideMode,
      setDefaultDiffStyle,
      cycleDefaultDiffStyle,
      setWrapLines,
      toggleWrapLines,
      setDiffSyntaxTheme,
    ],
  );

  return <UiPreferencesContext.Provider value={value}>{children}</UiPreferencesContext.Provider>;
}

export function useUiPreferences(): UiPreferencesContextValue {
  return useContext(UiPreferencesContext);
}
