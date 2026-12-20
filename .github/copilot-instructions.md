# Reviewing pull requests in this repository

`@kazamap/draw` is the headless core of a library for editing GeoJSON shapes on MapLibre GL JS (polygons with holes
and Multi\* geometries included). It depends on neither React nor any DOM UI; the React hooks and the default toolbar
are a separate package, `@kazamap/react-maplibre-draw`, built only on this package's public API and `state`.

## What to look for, most important first

1. **Bugs.** Wrong results, crashes, state left half-changed after a refused operation, events fired twice or not at
   all, listeners or map layers not removed on `destroy()`, stale state across `setValue` or `setStyle`
2. **Silent failures.** Every refused operation must say why: a `false` / `{ ok: false, reason }` result, an
   `onReject` event or an entry in `issues`. An input that is dropped or changed without a reason is a bug, even if
   nothing crashes
3. **The user owns the value (controlled).** The draw never keeps edits of its own that the caller did not accept; it
   proposes a new value and shows what it was given. Mutating the caller's GeoJSON in place is a bug
4. **Its own layers are guarded**: the draw's layers and sources survive the app's `setStyle` (`PreserveDrawLayers`)
   and are never confused with the app's
5. **The public API is frozen** in `api-report.md`. A change there must be additive; point out anything that removes
   or narrows an export, an option or a type
6. **Dependencies.** Shape operations use turf v7's per-function packages (never all of `@turf/turf`, no geometry
   written by hand where turf has it). Nothing MapLibre already does is rebuilt. New dependencies need a reason
7. **Boundaries.** No React, no DOM UI (`src/boundary.test.ts` checks the imports)
8. **Tests.** Pure operations are covered by golden fixtures (`fixtures/`), the draw by the fake map, interactions on
   a real map by `e2e/`. A behaviour change without a test, or a fixture changed without a reason in the pull request,
   is worth a comment

## Conventions (do not flag these as problems)

- Function names in PascalCase (`EnsureLayers`, `PreserveDrawLayers`) are this repository's style
- Everything is in English. Code comments explain the code as it is, not how it came to be
- Dependency versions are pinned exactly and are at least two weeks old on purpose
- Coordinates are rounded to `precision` instead of being rejected: rounding is not data loss here

## Security

A separate workflow reviews security on the code without comments (`.github/workflows/security-review.yml`). Still
point out anything that loads or runs code from data, feeds data into `innerHTML` or URLs, adds network requests, or
widens the permissions of a workflow (releases use npm trusted publishing: `id-token: write` must never be reachable
from a pull request).
