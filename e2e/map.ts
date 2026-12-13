import "maplibre-gl/dist/maplibre-gl.css";
import { Map as MlMap, type StyleSpecification } from "maplibre-gl";
import { commands } from "vitest/browser";
import type { MouseStep } from "./commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    mouse: (steps: MouseStep[]) => Promise<void>;
  }
}

/** A style that needs no network: a background only */
export const EMPTY_STYLE: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: "background", type: "background", paint: { "background-color": "#eef" } }],
};

/** A map filling an 800 × 600 box at the top left of the page, loaded */
export async function OpenMap(style: StyleSpecification = EMPTY_STYLE): Promise<MlMap> {
  document.body.style.margin = "0";
  const container = document.createElement("div");
  container.style.cssText = "position:absolute;left:0;top:0;width:800px;height:600px";
  document.body.append(container);
  const map = new MlMap({ container, style, center: [139.75, 35.68], zoom: 12, fadeDuration: 0 });
  await map.once("load");
  return map;
}

export function CloseMap(map: MlMap): void {
  const container = map.getContainer();
  map.remove();
  container.remove();
}

/** Resolves when the map has drawn everything (sources loaded, no animation) */
export function Idle(map: MlMap): Promise<void> {
  const idle = new Promise<void>((resolve) => map.once("idle", () => resolve()));
  map.triggerRepaint(); // with nothing to draw, "idle" would not come
  return idle;
}

/** Waits longer than a double click takes, so the next press is not the second click of one */
export const PastDoubleClick = () => new Promise((resolve) => setTimeout(resolve, 600));

/** The css px of a position on the map's container (which is at the page's top left) */
export function At(map: MlMap, lngLat: [number, number]): { x: number; y: number } {
  const p = map.project(lngLat);
  return { x: p.x, y: p.y };
}

export const Mouse = (steps: MouseStep[]) => commands.mouse(steps);

export const Click = (p: { x: number; y: number }) => Mouse([{ type: "move", ...p }, { type: "down" }, { type: "up" }]);

export const Drag = (from: { x: number; y: number }, to: { x: number; y: number }) =>
  Mouse([{ type: "move", ...from }, { type: "down" }, { type: "move", ...to, steps: 8 }, { type: "up" }]);
