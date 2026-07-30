# 012 — Design System: tokens plus a theme context

## Context

GoodParts is a journaling app for private, often difficult material. The visual
language is warm and low-contrast on purpose — a sage-and-clay palette rather than the
blue-and-white default — and it has to hold up in both light and dark appearance,
because people write in bed at night. The app also carries a semantic colour vocabulary:
IFS parts are typed (manager, exile, firefighter, protector, unknown) and each type has a
colour that must mean the same thing on every screen.

Two constraints follow:

1. A colour cannot be written literally in a component, or dark mode is a per-component
   bug hunt.
2. The dark palette cannot be derived by filtering the light one — inverting a warm sage
   and a clay accent produces muddy, unreadable results — so it is authored by hand, and
   the two palettes must be kept structurally identical.

## Decision

Three token modules under `src/design-tokens/`, plus a theme context that is the only
sanctioned way a component obtains colours.

### Tokens

- **`colors.ts`** — `Colors` (light) and `ColorsDark` (dark). `ThemeColors` is derived
  from the light palette as a mapped type, and `ColorsDark` is declared
  `satisfies ThemeColors`, so a missing or renamed key is a **compile error**, not a
  dark-on-dark surprise at runtime. Also exports the IFS role vocabulary (`ROLES`,
  `roleCategoryToColor`, `RoleKey`) and `STATUS_FILTERS`.
- **`typography.ts`** — `Typography`, a `StyleSheet.create` of named text roles (`display`,
  `title`, `title2`, `headline`, `body`, `subheadline`, `footnote`, `caption`,
  `captionBold`, `sectionEyebrow`, `tabLabel`, `journalBody`, `journalTime`) built on DM
  Serif Display for headings and DM Sans for body. The fonts are loaded once in
  `app/_layout.tsx` via `useFonts`.
- **`spacing.ts`** — `Spacing`, `Radius`, `HitTarget` (44), and `Shadow` presets. These
  mirror the shared Feeling Mindful design system's CSS custom properties
  (`--space-*`, `--radius-*`, `--shadow-*`, `--hit-target`) so the mobile app and the web
  surface stay recognisably the same product. `Shadow.cardWarm` is a forest-ink shadow
  shared by `SurfaceCard` and `PressableSurface` specifically so those two cannot drift.

### Theme

`src/theme/ThemeContext.tsx` provides `ThemeProvider` (mounted in `app/_layout.tsx`,
inside `GestureHandlerRootView` and above everything else) and the `useTheme()` hook,
which returns:

| Field | Meaning |
|---|---|
| `scheme` | the user's stored choice: `light` \| `dark` \| `system` |
| `resolved` | what `system` currently resolves to |
| `colors` | `Colors` or `ColorsDark` — **the palette every component must use** |
| `textSize` / `textScale` | `small` \| `medium` \| `large`, and its multiplier |
| `ready` | false until persisted preferences have loaded |
| `setScheme` / `setTextSize` | optimistic setters that also persist |

Preferences are persisted by `src/services/appearancePreferences.ts` under one AsyncStorage
key. Both setters do a read-modify-write on that key, so they are serialised through a
single promise chain — otherwise a theme change and a text-size change made in quick
succession could read the same base object and clobber each other. The lock recovers
after a rejected write.

`ThemeProvider` also calls `SystemUI.setBackgroundColorAsync(palette.background)` whenever
the resolved scheme changes, so overscroll and screen transitions do not flash white in
dark mode.

### The consumption rule

**Components read colours from `useTheme()`, never from the raw `Colors` import.** The
established shape is a `makeStyles(colors)` factory:

```tsx
// src/components/CollectionStatsCard.tsx
export function CollectionStatsCard({ stats }: CollectionStatsCardProps) {
  const { colors } = useTheme();
  const styles = makeStyles(colors);
  return ( /* … */ );
}

const makeStyles = (colors: ReturnType<typeof useTheme>['colors']) =>
  StyleSheet.create({
    value: { fontFamily: Typography.title2.fontFamily, fontSize: 20, color: colors.textPrimary },
    label: { ...Typography.caption, color: colors.textMuted, textTransform: 'uppercase' },
  });
```

Note the second line: `Typography.caption` carries a baked-in light-mode colour, so text
roles are spread and then **overridden** with a `colors.*` value. Typography supplies the
family, size, and rhythm; the theme supplies the colour.

## Rationale

- **`satisfies ThemeColors` turns palette drift into a build failure.** The realistic
  failure mode for a hand-authored dark palette is not "the wrong shade" — it is "someone
  added `colors.warningSubtle` to the light palette and forgot the dark one", which
  renders as `undefined` and silently falls back. The `satisfies` check makes that
  impossible to merge.
- **A hand-authored dark palette, not a computed inversion.** `ColorsDark` keeps the light
  brand's hues and inverts lightness, lifts `primary` and `accent` for legibility as both
  fills and text, and flips `textOnPrimary` to dark because `primary` becomes a light sage.
  Role hues stay recognisable but brightened. None of that survives an automatic
  transform.
- **`useTheme` rather than the raw constant, enforced by convention.** A component that
  imports `Colors` directly compiles, renders correctly in light mode, and is invisible in
  review — it simply stays light-on-light in dark mode. This is the single most repeated
  instruction in the project's `CLAUDE.md` for exactly that reason.
- **A safe fallback outside the provider.** `useTheme()` returns a light-palette default
  when no provider is present, so isolated component tests and any pre-migration render
  path do not crash. That is a deliberate compromise: it removes the crash that would
  otherwise flag a missing provider, in exchange for tests that do not need a wrapper.
- **Optimistic setters with dirty-tracking.** `setScheme` updates state immediately and
  persists in the background. Because persisted preferences hydrate asynchronously at
  startup, a `schemeDirtyRef` / `sizeDirtyRef` pair prevents late hydration from reverting a
  fast user change. The refs are tracked per field so changing the scheme early does not
  also block hydrating the text size.
- **`textScale` as a multiplier, not a second set of tokens.** `medium` is exactly 1.0, so
  the design tokens render at their authored size by default and the accessibility sizes
  are a single multiplication rather than three parallel typography scales.
- **Mirroring the web design system's token names** means a value can be changed in one
  vocabulary and applied to both surfaces. `spacing.ts` says so explicitly, and notes that
  components still inline some of these values today — migration to the tokens is
  incremental.

## Alternatives Considered

- **A styling library (styled-components, Tamagui, NativeWind).** Rejected: each adds a
  runtime, a build step, or a new authoring language on top of React Native's
  `StyleSheet`, to solve a problem that a `makeStyles(colors)` factory already solves. The
  React Compiler is enabled (see [001-tech-stack](001-tech-stack.md)), so the memoisation
  argument for those libraries is weaker here than usual.
- **Deriving `ColorsDark` programmatically** by inverting lightness or applying a filter.
  Rejected on output quality — the warm sage/clay palette is the product's identity and
  does not survive a mechanical transform.
- **`useColorScheme()` directly in each component.** Rejected: it gives the system
  appearance only, so a user who wants dark while their phone is light has no way to say
  so, and it puts the light/dark branch in every component instead of one place.
- **Baking theme-aware colours into `Typography`** (e.g. `Typography.body` resolving its
  own colour). Rejected: `StyleSheet.create` runs at module load, before any theme exists.
  The current split — static text roles, theme-supplied colour — is the consequence.
- **A lint rule banning `design-tokens/colors` imports in components.** Not implemented;
  the rule is enforced by convention and review. Direct imports of `Colors` are legitimate
  in non-rendering code (`roleCategoryToColor` is used in the store to stamp a colour onto
  a part record), so a blanket ban would need exceptions.

## Outcomes

- Both appearances are first-class: light and dark are separately authored palettes with a
  compiler-checked shape.
- Appearance and text size are user-controlled and persisted, exposed at
  `app/settings/theme.tsx` and `app/settings/display.tsx`.
- Adding a colour means adding it to **both** palettes — the build enforces it.
- The failure mode to watch for is a component that imports `Colors` instead of calling
  `useTheme()`. It looks correct in light mode and is broken only in dark.
- Token adoption is partial: some components still inline spacing and radius values that
  `spacing.ts` names. That is known and being migrated incrementally, not an oversight.

## Related

- [project-intent](../intent/project-intent.md)
- [feature-ifs-parts](../intent/feature-ifs-parts.md) — the role colour vocabulary
- [feature-pipeline-visibility](../intent/feature-pipeline-visibility.md)
- [001-tech-stack](001-tech-stack.md)
- [006-navigation-expo-router](006-navigation-expo-router.md) — the custom tab bar themes
  itself through `useTheme`
- [013-recording-surface](013-recording-surface.md)
- [theme-via-usetheme](../knowledge/patterns/theme-via-usetheme.md) — the consumption
  pattern in detail
- [covered-pure-helper](../knowledge/patterns/covered-pure-helper.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
