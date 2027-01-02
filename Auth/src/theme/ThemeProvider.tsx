import React, { createContext, useEffect, useMemo } from 'react';

import { buildThemeClassNames, buildThemeFromConfig, themeVarsToCss } from './theme-utils.js';
import type { Theme, ThemeClassNames } from './theme-types.js';

export type ThemeContextValue = {
  theme: Theme;
  classNames: ThemeClassNames;
  configUrl: string;
};

export const ThemeContext = createContext<ThemeContextValue | null>(null);

function withSwapDisplay(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() === 'fonts.googleapis.com' && !parsed.searchParams.has('display')) {
      parsed.searchParams.set('display', 'swap');
      return parsed.toString();
    }
  } catch {
    // Keep already-validated URL as-is.
  }
  return url;
}

export function ThemeProvider(props: {
  config: unknown;
  configUrl: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const value = useMemo<ThemeContextValue>(() => {
    const theme = buildThemeFromConfig(props.config);
    return {
      theme,
      classNames: buildThemeClassNames(theme),
      configUrl: props.configUrl,
    };
  }, [props.config, props.configUrl]);

  const cssText = useMemo(() => {
    // Scope theme vars to this subtree to avoid accidental leakage if the app is embedded.
    return `.uoa-theme{${themeVarsToCss(value.theme.vars)}}`;
  }, [value.theme.vars]);

  const fontImportUrl = value.theme.typography.fontImportUrl;

  // Load external webfont stylesheets non-blocking in <head> after initial paint instead of
  // injecting a render-blocking <link rel="stylesheet"> inside <body>.
  useEffect(() => {
    if (!fontImportUrl || typeof document === 'undefined') return;
    const href = withSwapDisplay(fontImportUrl);
    if (document.head.querySelector(`link[rel="stylesheet"][href="${CSS.escape(href)}"]`)) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    document.head.appendChild(link);
    return () => {
      link.remove();
    };
  }, [fontImportUrl]);

  return (
    <ThemeContext.Provider value={value}>
      <div className="uoa-theme">
        <style>{cssText}</style>
        {props.children}
      </div>
    </ThemeContext.Provider>
  );
}

