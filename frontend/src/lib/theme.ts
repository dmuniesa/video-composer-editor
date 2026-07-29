import { useEffect, useState } from 'react'

/**
 * Design tokens that drive the whole app via CSS custom properties.
 *
 * index.css consumes every token as var(--name); theme.ts is the single source
 * of truth for their values. applyTheme() writes the active theme's tokens onto
 * <html>, so switching themes restyles the entire app — including canvas/SVG
 * pieces that read the resolved --accent at draw time (see resolvedVar()).
 *
 * index.css keeps the DEFAULT theme (cyan) hardcoded in :root so the first
 * paint is correct before JS runs; applyTheme() overrides it when the user has
 * picked a different theme.
 *
 * To add a theme: append another entry to `themes` below.
 */
export interface ThemeTokens {
  bg: string
  bgPanel: string
  bgElevated: string
  border: string
  text: string
  textDim: string
  accent: string
  accentHover: string
  accentSoft: string
  star: string
  danger: string
  ok: string
}

/** ThemeTokens key → the CSS custom property it controls. */
const CSS_VAR: Record<keyof ThemeTokens, string> = {
  bg: '--bg',
  bgPanel: '--bg-panel',
  bgElevated: '--bg-elevated',
  border: '--border',
  text: '--text',
  textDim: '--text-dim',
  accent: '--accent',
  accentHover: '--accent-hover',
  accentSoft: '--accent-soft',
  star: '--star',
  danger: '--danger',
  ok: '--ok',
}

export interface Theme {
  name: string
  tokens: ThemeTokens
}

export const themes = {
  cyan: {
    name: 'Cyan',
    tokens: {
      bg: '#07111A',
      bgPanel: '#0D1B26',
      bgElevated: '#16273A',
      border: '#1F3A4D',
      text: '#E6F0F4',
      textDim: '#7E93A4',
      accent: '#0D9488',
      accentHover: '#14B8A6',
      accentSoft: 'rgba(13, 148, 136, 0.18)',
      star: '#f3c245',
      danger: '#e5534b',
      ok: '#4fbf67',
    },
  },
  violet: {
    name: 'Violet',
    tokens: {
      bg: '#0E0B14',
      bgPanel: '#16121F',
      bgElevated: '#221A2E',
      border: '#2E2540',
      text: '#EDEAF3',
      textDim: '#9A92AE',
      accent: '#8B5CF6',
      accentHover: '#A78BFA',
      accentSoft: 'rgba(139, 92, 246, 0.18)',
      star: '#f3c245',
      danger: '#e5534b',
      ok: '#4fbf67',
    },
  },
  classic: {
    name: 'Classic (blue)',
    tokens: {
      bg: '#16181d',
      bgPanel: '#1e2128',
      bgElevated: '#262a33',
      border: '#333845',
      text: '#e4e7ee',
      textDim: '#9aa1b0',
      accent: '#4f8cff',
      accentHover: '#6fa3ff',
      accentSoft: 'rgba(79, 140, 255, 0.18)',
      star: '#f3c245',
      danger: '#e5534b',
      ok: '#4fbf67',
    },
  },
} satisfies Record<string, Theme>

export type ThemeId = keyof typeof themes
export const DEFAULT_THEME: ThemeId = 'cyan'

const LS_KEY = 'clipgroove.theme'

/** Writes a theme's tokens onto <html> and announces the change so canvas/SVG
 * components that can't consume var() can redraw (see resolvedVar()). Returns
 * the resolved id (falls back to the default for an unknown id). */
export function applyTheme(id: ThemeId): ThemeId {
  const resolved: ThemeId = id in themes ? id : DEFAULT_THEME
  const t = themes[resolved].tokens
  const root = document.documentElement
  ;(Object.keys(t) as (keyof ThemeTokens)[]).forEach((key) => {
    root.style.setProperty(CSS_VAR[key], t[key])
  })
  root.setAttribute('data-theme', resolved)
  window.dispatchEvent(new CustomEvent('themechange', { detail: resolved }))
  return resolved
}

export function loadTheme(): ThemeId {
  try {
    const saved = localStorage.getItem(LS_KEY) as ThemeId | null
    if (saved && saved in themes) return saved
  } catch {
    /* localStorage may be unavailable (private mode / sandbox) */
  }
  return DEFAULT_THEME
}

export function saveTheme(id: ThemeId) {
  try {
    localStorage.setItem(LS_KEY, id)
  } catch {
    /* ignore */
  }
}

/** Resolved value of a CSS token under the currently-applied theme — for
 * canvas/SVG drawing that can't consume var(). Reads what the browser computed
 * on <html>, falling back to the default theme's value. */
export function resolvedVar(key: keyof ThemeTokens): string {
  const fromDom = getComputedStyle(document.documentElement).getPropertyValue(CSS_VAR[key]).trim()
  return fromDom || themes[DEFAULT_THEME].tokens[key]
}

/** React hook for the theme switcher: holds the active id, persists it, and
 * re-applies on change. The very first apply happens once in main.tsx (before
 * render) to avoid a flash; this hook keeps React state in sync afterwards. */
export function useTheme() {
  const [themeId, setThemeId] = useState<ThemeId>(loadTheme)

  useEffect(() => {
    applyTheme(themeId)
    saveTheme(themeId)
  }, [themeId])

  return { themeId, setThemeId, themes }
}
