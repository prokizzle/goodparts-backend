# Pattern: Theme via useTheme

## Description

Components read palette values from `useTheme()`, never from the `Colors` constant they
were originally defined in. `Colors` is the light palette; `ColorsDark` is a separate,
hand-tuned dark palette, not a filter over the light one. `useTheme()` returns whichever
one applies right now, along with the resolved scheme and the text scale.

A component that imports `Colors` directly compiles, type-checks, and renders correctly —
in light mode. It simply never goes dark. There is no error and no test failure; the
component is just permanently light against a dark background. That silence is the reason
the rule is absolute rather than a preference.

Because styles depend on the palette, `StyleSheet.create` cannot run at module scope. The
convention is a `makeStyles(colors)` factory memoised on `colors`, so the sheet is rebuilt
when and only when the palette changes.

## When to Use

Every component that renders a colour. There is no exemption.

Two things are legitimately imported from `src/design-tokens/colors.ts` directly and are
not palette lookups:

- `ROLES`, `RoleKey`, `roleCategoryToColor` — the IFS role vocabulary (manager, exile,
  firefighter, protector, unknown). These are semantic identity colours tied to the
  backend's role output.
- `STATUS_FILTERS`, `StatusFilter` — filter labels, no colour at all.

Everything in `Colors` / `ColorsDark` proper — backgrounds, surfaces, text, error, success,
hairline — goes through `useTheme()`.

## Pattern

```tsx
const { colors } = useTheme();
const styles = useMemo(() => makeStyles(colors), [colors]);
```

with

```tsx
const makeStyles = (colors: ReturnType<typeof useTheme>['colors']) =>
  StyleSheet.create({ /* ... */ });
```

Inline colour props (icon tints, for example) take `colors.x` from the same destructured
value rather than reaching for the constant.

Supporting details in `src/theme/ThemeContext.tsx`:

- `ColorsDark` is declared `satisfies ThemeColors`, where `ThemeColors` is derived from
  `typeof Colors`. A key added to the light palette and forgotten in the dark one is a
  compile error, not a dark-on-dark surprise at runtime.
- `useTheme()` falls back to the light palette when used outside a provider, so isolated
  component usage and any pre-migration render path stay safe rather than crashing.
- The provider also pushes the resolved background into the native root view via
  `expo-system-ui`, so overscroll and screen transitions do not flash white in dark mode.
- Persisted preferences hydrate asynchronously, and per-field dirty refs stop that
  hydration from reverting a preference the user changed during startup.

## Example

The context itself — `src/theme/ThemeContext.tsx`. Resolution is one function, and the
context value is the only place the palette is selected:

```tsx
function resolveScheme(scheme: ThemeScheme, system: string | null | undefined): 'light' | 'dark' {
  if (scheme === 'system') return system === 'dark' ? 'dark' : 'light';
  return scheme;
}

const value = useMemo<ThemeContextValue>(() => {
  const resolved = resolveScheme(scheme, system);
  return {
    scheme,
    resolved,
    colors: resolved === 'dark' ? ColorsDark : Colors,
    textSize,
    textScale: TEXT_SCALE[textSize],
    ready,
    setScheme,
    setTextSize,
  };
}, [scheme, system, textSize, ready, setScheme, setTextSize]);
```

The provider-less fallback, which is why a component outside the tree renders light rather
than throwing:

```tsx
// Falls back to the light palette when used outside a provider so that isolated
// component tests and any pre-migration render path stay safe.
export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (ctx) return ctx;
  return {
    scheme: 'light',
    resolved: 'light',
    colors: Colors,
    textSize: 'medium',
    textScale: 1,
    ready: true,
    setScheme: () => {},
    setTextSize: () => {},
  };
}
```

The shape guard in `src/design-tokens/colors.ts`:

```ts
// Every theme palette shares this shape. ColorsDark is checked against it
// (`satisfies`) so a missing or renamed key is a compile error, not a runtime
// dark-on-dark surprise.
export type ThemeColors = { readonly [K in keyof typeof Colors]: string };
```

A consumer — `src/components/recording/RecordingSheet.tsx`. Hook, memoised factory, and an
inline tint, with no import of `Colors` anywhere in the file:

```tsx
export function RecordingSheet({ durationLabel, partialTranscript, promptText, onStop }: RecordingSheetProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  // ...
  <GoodPartsIcon name="stop" size={18} color={colors.white} />
```

```tsx
const makeStyles = (colors: ReturnType<typeof useTheme>['colors']) =>
  StyleSheet.create({
    sheetBackground: {
      backgroundColor: colors.surface,
    },
    liveDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: colors.error,
    },
    barTimer: {
      flex: 1,
      fontFamily: Typography.display.fontFamily,
      fontSize: 20,
      color: colors.textPrimary,
      fontVariant: ['tabular-nums'],
    },
  });
```

## Files Using This Pattern

- `src/theme/ThemeContext.tsx` — `ThemeProvider`, `useTheme`, `resolveScheme`
- `src/design-tokens/colors.ts` — `Colors`, `ColorsDark`, `ThemeColors`
- `src/services/appearancePreferences.ts` — persisted scheme and text-size preferences,
  `TEXT_SCALE`
- `app/settings/display.tsx` — the surface that writes those preferences
- Roughly 85 component and route files consume `useTheme()`. The only `.tsx` importing
  from `design-tokens/colors` are `ThemeContext.tsx` itself and files taking `ROLES` /
  `RoleKey` / `STATUS_FILTERS`: `src/components/journal/JournalFilterRail.tsx`,
  `src/components/primitives/PartChip.tsx`, `app/entry/[id].tsx`, `app/part/[id].tsx`,
  `app/mention/[id].tsx`, `app/activity/index.tsx`, `app/settings/parts.tsx`,
  `app/settings/part/[id].tsx`

## Related

- [012-design-system](../../decisions/012-design-system.md) — the token set and why dark is
  a real palette rather than an inversion
- [covered-pure-helper](covered-pure-helper.md) — the companion rule for the non-visual half
  of a component
- [config-contract-test](config-contract-test.md) — the same instinct applied to config:
  make the invariant assertable rather than commented

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
