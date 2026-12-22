# @kazamap/draw

[![CI](https://github.com/kazamap-hq/kazamap-draw/actions/workflows/ci.yml/badge.svg)](https://github.com/kazamap-hq/kazamap-draw/actions/workflows/ci.yml)
[![CodeQL](https://github.com/kazamap-hq/kazamap-draw/actions/workflows/codeql.yml/badge.svg)](https://github.com/kazamap-hq/kazamap-draw/actions/workflows/codeql.yml)

The headless core of [react-maplibre-draw](https://github.com/kazamap-hq/react-maplibre-draw): edit GeoJSON shapes on
MapLibre GL JS — polygons with holes and Multi\* geometries as they are, path editing (select vertices or segments and
pull them), snapping to your own and other layers, joining, combining and splitting, undo / redo, and no silent
failures. No React, no DOM UI: modes, shapes, events and styles only.

**[Try the demo](https://kazamap-hq.github.io/react-maplibre-draw/)** (its `headless.html` page uses this package alone)

```bash
npm install @kazamap/draw maplibre-gl
```

```ts
import { Map } from "maplibre-gl";
import { CreateDraw, PreserveDrawLayers } from "@kazamap/draw";

const map = new Map({ container: "map", style });
map.once("load", () => {
  const draw = CreateDraw(map, { value: initial, mode: "select" });
  draw.on("finish", (e) => save(e.after)); // one per operation: action, before, after, issues
  draw.on("state", (s) => updateButtons(s)); // mode, selection, canUndo, canUnion, …
  draw.on("reject", (e) => console.warn(e.action, e.reason, e.detail));

  // Its layers come back after a setStyle on their own; this keeps them from being removed at all
  map.setStyle(nextStyle, { transformStyle: PreserveDrawLayers(draw.idPrefix) });
});
```

With React, use [`@kazamap/react-maplibre-draw`](https://www.npmjs.com/package/@kazamap/react-maplibre-draw) instead:
it re-exports all of this package and adds a hook and a default toolbar.

With Vite and maplibre-gl 6 (6.13 or later), give maplibre-gl the address of its worker once, before the first map. Vite
does not copy that file by itself, neither for the dev server nor into a build ("Worker failed to load"):

```ts
import { setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";

setWorkerUrl(workerUrl);
```

## Documentation

- [Guide](https://github.com/kazamap-hq/react-maplibre-draw/blob/main/docs/guide.md): every input, option and rule
  (this package and the React layer)
- [Overview](https://github.com/kazamap-hq/react-maplibre-draw#readme): what it does and how it differs from terra-draw
- [Performance](docs/performance.md): the measurements behind the 50,000-vertex guideline

## Development

```bash
npm install
npm test                  # vitest: golden tests of the pure operations, the draw on a fake map, the API report
UPDATE_GOLDEN=1 npm test  # rewrite the golden tests' expected output with the current results (check the diff)
npx playwright install chromium  # once, for the next line
npm run test:e2e          # the draw on a real map in Chromium (vitest browser mode)
npm run typecheck         # type-check the package, the tests and e2e
npm run build             # ESM and .d.ts with tsc (dist)
```

The public API is written to [`api-report.md`](api-report.md) (every export with its type) by
`scripts/api-report.test.ts`. A change of the API fails the test until it is accepted with `npx vitest run -u`, so it
shows in the diff.

### Checks on GitHub

- **CI** ([`ci.yml`](.github/workflows/ci.yml)): format, build, types, the tests and E2E in Chromium on each push to
  `main` and each pull request
- **Release** ([`release.yml`](.github/workflows/release.yml)): on a version tag, runs CI on it and stages the version
  on npm
- **CodeQL** ([`codeql.yml`](.github/workflows/codeql.yml)): GitHub's static security analysis of the code and the
  workflows
- **Security review** ([`security-review.yml`](.github/workflows/security-review.yml)): an AI review for security only,
  by Claude on Amazon Bedrock, on the changed code **with its comments removed**, so text written in a pull request
  cannot steer it ([`scripts/security-review.ts`](scripts/security-review.ts)). Needs the `AWS_BEARER_TOKEN_BEDROCK`
  secret (a Bedrock API key); pull requests from forks are skipped
- Copilot's code review reads [`.github/copilot-instructions.md`](.github/copilot-instructions.md)

### Releasing

Releases go through npm's [staged publishing](https://docs.npmjs.com/staged-publishing): GitHub Actions stages the
version with trusted publishing (no npm token anywhere), and it is public only once a maintainer approves it.
[`scripts/release.sh`](scripts/release.sh) drives it from an up-to-date `main`:

```bash
scripts/release.sh prepare minor  # patch (the default), minor or major: opens the pull request "Release vX.Y.Z"
scripts/release.sh publish        # once that is merged: pushes the tag vX.Y.Z
# the Release workflow runs CI on the tag and stages the version: approve it on npmjs.com (2FA), then
scripts/release.sh publish        # again: creates the GitHub release
```

`prepare` also raises any `@kazamap/*` dependency to its latest version on npm. `publish` stops unless CI passed on
main's commit, and skips what is already done, so the same command goes on from where it stopped.

react-maplibre-draw takes up a new version of this package in its own `scripts/release.sh prepare`.

## License

[Apache-2.0](LICENSE)
