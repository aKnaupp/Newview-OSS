import { useEffect, useState } from 'react';

function detectNvThemeType(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'dark';
  const rootAttr =
    document.documentElement?.getAttribute('data-nv-theme') ??
    document.body?.getAttribute('data-nv-theme');
  if (rootAttr === 'light' || rootAttr === 'dark') {
    return rootAttr;
  }
  const cl = document.body?.classList;
  if (cl) {
    if (cl.contains('vscode-light') || cl.contains('vscode-high-contrast-light')) {
      return 'light';
    }
    if (cl.contains('vscode-dark') || cl.contains('vscode-high-contrast')) {
      return 'dark';
    }
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    if (window.matchMedia('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
  }
  return 'dark';
}

/**
 * Host-agnostic theme detector (`R2-A3`): observes `[data-nv-theme]` on `<html>`/`<body>`,
 * VS Code body theme classes (`.vscode-light` / `.vscode-high-contrast-light`), and OS
 * `prefers-color-scheme` so `@pierre/diffs` / Shiki always matches the host workbench or browser.
 */
export function useNvThemeType(): 'light' | 'dark' {
  const [themeType, setThemeType] = useState<'light' | 'dark'>(detectNvThemeType);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    setThemeType(detectNvThemeType());

    const observers: MutationObserver[] = [];
    if (typeof MutationObserver !== 'undefined') {
      const update = () => setThemeType(detectNvThemeType());
      if (document.documentElement) {
        const obsRoot = new MutationObserver(update);
        obsRoot.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['data-nv-theme', 'class'],
        });
        observers.push(obsRoot);
      }
      if (document.body) {
        const obsBody = new MutationObserver(update);
        obsBody.observe(document.body, {
          attributes: true,
          attributeFilter: ['data-nv-theme', 'class'],
        });
        observers.push(obsBody);
      }
    }

    let mediaQuery: MediaQueryList | null = null;
    const onMediaChange = () => setThemeType(detectNvThemeType());
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      mediaQuery = window.matchMedia('(prefers-color-scheme: light)');
      mediaQuery.addEventListener?.('change', onMediaChange);
    }

    return () => {
      for (const obs of observers) obs.disconnect();
      mediaQuery?.removeEventListener?.('change', onMediaChange);
    };
  }, []);

  return themeType;
}
