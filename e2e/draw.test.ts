import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Map as MlMap } from "maplibre-gl";
import type { Feature, FeatureCollection, LineString, Polygon } from "geojson";
import { CreateDraw, PreserveDrawLayers, type Draw, type FinishEvent } from "@kazamap/draw";
import { At, Click, CloseMap, Drag, EMPTY_STYLE, Idle, Mouse, OpenMap, PastDoubleClick } from "./map";

// The core on a real map: what the fake map of the unit tests cannot show (MapLibre's own handlers, real rendering,
// trusted input)

const SQUARE: FeatureCollection<Polygon> = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: "square",
      properties: {},
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [139.73, 35.67],
            [139.77, 35.67],
            [139.77, 35.69],
            [139.73, 35.69],
            [139.73, 35.67],
          ],
        ],
      },
    },
  ],
};

let map: MlMap;
let draw: Draw;
let finishes: FinishEvent[];

beforeEach(async () => {
  map = await OpenMap();
  draw = CreateDraw(map, { value: SQUARE, mode: "select" });
  finishes = [];
  draw.on("finish", (e) => finishes.push(e));
  await Idle(map);
});

afterEach(() => {
  draw.destroy();
  CloseMap(map);
});

const Enter = () =>
  Mouse([
    { type: "key", key: "down", name: "Enter" },
    { type: "key", key: "up", name: "Enter" },
  ]);

const Ring = (value: unknown, feature = 0) => ((value as FeatureCollection).features[feature] as Feature<Polygon>).geometry.coordinates[0]!;

describe("on a real map", () => {
  it("drags a vertex of a selected shape, and the map does not pan", async () => {
    const center = map.getCenter();
    await Click(At(map, [139.75, 35.68])); // selects the shape (inside it)
    await PastDoubleClick();
    await Drag(At(map, [139.77, 35.69]), At(map, [139.78, 35.7]));
    expect(finishes.map((e) => e.action)).toEqual(["moveVertices"]);
    // The pointer moves in whole px, about 0.00002° here
    const [lng, lat] = Ring(finishes[0]!.after)[2]!;
    expect(lng).toBeCloseTo(139.78, 4);
    expect(lat).toBeCloseTo(35.7, 4);
    expect(map.getCenter()).toEqual(center);
  });

  it("linked (on by default): dragging a corner shared with a neighbour drags the neighbour's corner with it", async () => {
    const neighbour = structuredClone(SQUARE.features[0]!);
    neighbour.id = "east";
    neighbour.geometry.coordinates[0] = [
      [139.77, 35.67],
      [139.81, 35.67],
      [139.81, 35.69],
      [139.77, 35.69],
      [139.77, 35.67],
    ];
    draw.setValue({ type: "FeatureCollection", features: [SQUARE.features[0]!, neighbour] });
    await Idle(map);
    await Click(At(map, [139.75, 35.68])); // selects the west square (inside it)
    await PastDoubleClick();
    await Drag(At(map, [139.77, 35.69]), At(map, [139.78, 35.7]));
    expect(finishes.map((e) => e.action)).toEqual(["moveVertices"]);
    const after = finishes[0]!.after;
    const [lng, lat] = Ring(after, 0)[2]!;
    expect(lng).toBeCloseTo(139.78, 4);
    expect(lat).toBeCloseTo(35.7, 4);
    // The neighbour's corner is exactly where the dragged one went: the border stays closed
    expect(Ring(after, 1)[3]).toEqual(Ring(after, 0)[2]);
    expect(Ring(after, 1)[0]).toEqual([139.77, 35.67]);
  });

  it("with editShapes off, a click on an edge selects the whole shape, and a drag on its vertex pans the map", async () => {
    draw.setEditShapes(false);
    await Click(At(map, [139.75, 35.67]));
    expect(draw.getSelection()).toEqual([{ kind: "feature", featureId: "square", path: [] }]);
    await PastDoubleClick();
    const center = map.getCenter();
    await Drag(At(map, [139.77, 35.69]), At(map, [139.78, 35.7]));
    expect(finishes).toEqual([]);
    expect(draw.getValue()).toBe(SQUARE);
    expect(map.getCenter()).not.toEqual(center);
  });

  it("selects an edge of any shape in one click, and drags it with both ends", async () => {
    await Click(At(map, [139.75, 35.67]));
    expect(draw.getSelection()).toEqual([{ featureId: "square", kind: "segment", path: [0, 0] }]);
    await PastDoubleClick();
    await Drag(At(map, [139.74, 35.67]), At(map, [139.74, 35.66])); // off the midpoint, which inserts a vertex
    expect(finishes.map((e) => e.action)).toEqual(["moveSegment"]);
    const ring = Ring(finishes[0]!.after);
    expect(ring[0]![1]).toBeCloseTo(35.66, 4);
    expect(ring[1]![1]).toBeCloseTo(35.66, 4);
    expect(ring[2]).toEqual([139.77, 35.69]);
  });

  it("inserts a vertex by pressing a midpoint", async () => {
    await Click(At(map, [139.75, 35.68]));
    await Idle(map);
    await Click(At(map, [139.75, 35.67]));
    expect(finishes.map((e) => e.action)).toEqual(["insertVertex"]);
    expect(Ring(finishes[0]!.after)).toHaveLength(6);
  });

  it("moves the selection with the arrow keys, and MapLibre's keyboard does not pan", async () => {
    await Click(At(map, [139.75, 35.68])); // also focuses the map's canvas
    const center = map.getCenter();
    await Mouse([
      { type: "key", key: "down", name: "ArrowRight" },
      { type: "key", key: "up", name: "ArrowRight" },
    ]);
    expect(finishes.map((e) => e.action)).toEqual(["moveFeature"]);
    expect(map.getCenter()).toEqual(center);
  });

  it("draws a polygon with clicks and Enter", async () => {
    draw.setMode("polygon");
    await Click({ x: 100, y: 100 });
    await Click({ x: 200, y: 100 });
    await Click({ x: 150, y: 200 });
    await Enter();
    expect(finishes.map((e) => e.action)).toEqual(["drawFeature"]);
    expect((finishes[0]!.after as FeatureCollection).features).toHaveLength(2);
  });

  it("places a point with Shift + click in line mode (MapLibre's box zoom does not take it)", async () => {
    draw.setMode("line");
    await Click({ x: 100, y: 500 });
    await Mouse([{ type: "key", key: "down", name: "Shift" }, { type: "move", x: 300, y: 500 }, { type: "down" }, { type: "up" }, { type: "key", key: "up", name: "Shift" }]);
    expect(draw.getState().sketchPoints).toBe(2);
  });

  it("a double click on a blade's vertex starts no blade there", async () => {
    draw.setMode("split");
    await Click({ x: 100, y: 300 });
    await Click({ x: 700, y: 300 });
    await Enter();
    expect(draw.getState()).toMatchObject({ blades: 1, sketchPoints: 0 });
    await PastDoubleClick();
    await Mouse([{ type: "move", x: 700, y: 300 }, { type: "down" }, { type: "up" }, { type: "down" }, { type: "up" }]);
    await PastDoubleClick();
    expect(draw.getState()).toMatchObject({ blades: 1, sketchPoints: 0 });
  });

  it("draws a road between the ends of two lines, joining them into one", async () => {
    const lines: FeatureCollection<LineString> = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "west",
          properties: {},
          geometry: {
            type: "LineString",
            coordinates: [
              [139.72, 35.68],
              [139.74, 35.68],
            ],
          },
        },
        {
          type: "Feature",
          id: "east",
          properties: {},
          geometry: {
            type: "LineString",
            coordinates: [
              [139.76, 35.68],
              [139.78, 35.68],
            ],
          },
        },
      ],
    };
    draw.setValue(lines);
    draw.setJoinOnSnap(true);
    draw.setMode("line");
    await Idle(map);
    const start = At(map, [139.74, 35.68]);
    await Click({ x: start.x + 2, y: start.y - 1 });
    await PastDoubleClick();
    await Click(At(map, [139.75, 35.69]));
    await PastDoubleClick();
    const end = At(map, [139.76, 35.68]);
    await Click({ x: end.x - 2, y: end.y + 1 });
    await Enter();
    expect(finishes.map((e) => e.action)).toEqual(["joinLines"]);
    const after = finishes[0]!.after as FeatureCollection<LineString>;
    expect(after.features.map((f) => f.id)).toEqual(["west"]);
    const line = after.features[0]!.geometry.coordinates;
    expect(line).toHaveLength(5);
    expect(line[1]).toEqual([139.74, 35.68]); // snapped onto the ends: exactly them
    expect(line[3]).toEqual([139.76, 35.68]);
  });

  it("selects vertices with Shift + drag instead of zooming", async () => {
    const zoom = map.getZoom();
    await Mouse([
      { type: "key", key: "down", name: "Shift" },
      { type: "move", ...At(map, [139.76, 35.685]) },
      { type: "down" },
      { type: "move", ...At(map, [139.78, 35.695]), steps: 8 },
      { type: "up" },
      { type: "key", key: "up", name: "Shift" },
    ]);
    expect(draw.getSelection()).toEqual([{ featureId: "square", kind: "vertex", path: [0, 2] }]);
    expect(map.getZoom()).toBe(zoom);
  });

  it("boxSelect: a drag without Shift selects vertices instead of panning, and a click on nothing still deselects", async () => {
    draw.setBoxSelect(true);
    const center = map.getCenter();
    await Drag(At(map, [139.76, 35.685]), At(map, [139.78, 35.695]));
    expect(draw.getSelection()).toEqual([{ featureId: "square", kind: "vertex", path: [0, 2] }]);
    expect(map.getCenter()).toEqual(center);
    await PastDoubleClick();
    await Click(At(map, [139.79, 35.7]));
    expect(draw.getSelection()).toEqual([]);
  });

  it("draws a circle with two clicks: a polygon of circleSteps vertices", async () => {
    draw.setCircleSteps(12);
    draw.setMode("circle");
    await Click({ x: 200, y: 200 });
    await Click({ x: 260, y: 200 });
    expect(finishes.map((e) => e.action)).toEqual(["drawFeature"]);
    expect(Ring(finishes[0]!.after, 1)).toHaveLength(13);
  });
});

describe("its own layers", () => {
  it("puts them back after setStyle (diff), and editing goes on", async () => {
    map.setStyle({ ...EMPTY_STYLE, layers: [{ id: "background", type: "background", paint: { "background-color": "#fee" } }] });
    await Idle(map);
    expect(map.getLayer(`${draw.idPrefix}-fill`)).toBeDefined();
    await Click(At(map, [139.75, 35.67]));
    await PastDoubleClick();
    await Drag(At(map, [139.74, 35.67]), At(map, [139.74, 35.66])); // off the midpoint, which inserts a vertex
    expect(finishes.map((e) => e.action)).toEqual(["moveSegment"]);
  });

  it("keeps them through setStyle with PreserveDrawLayers", async () => {
    map.setStyle(EMPTY_STYLE, { transformStyle: PreserveDrawLayers(draw.idPrefix) });
    await Idle(map);
    expect(map.getLayer(`${draw.idPrefix}-fill`)).toBeDefined();
  });
});

describe("world copies on a real map", () => {
  // MapLibre does not wrap what it unprojects: on the copy 360° east, the screen's longitudes are 499.7…
  it("selects and drags a vertex of a shape seen on a world copy", async () => {
    map.jumpTo({ center: [139.75 + 360, 35.68] });
    await Idle(map);
    await Click(At(map, [139.75 + 360, 35.68]));
    await PastDoubleClick();
    await Drag(At(map, [139.77 + 360, 35.69]), At(map, [139.78 + 360, 35.7]));
    expect(finishes.map((e) => e.action)).toEqual(["moveVertices"]);
    const [lng, lat] = Ring(finishes[0]!.after)[2]!;
    expect(lng).toBeCloseTo(139.78, 4);
    expect(lat).toBeCloseTo(35.7, 4);
  });

  it("draws a line across the antimeridian continuously, also when the view's center is wrapped in between", async () => {
    draw.setMode("line");
    map.jumpTo({ center: [180, 35.68] });
    await Idle(map);
    await Click(At(map, [179.99, 35.68]));
    await PastDoubleClick();
    // The same view, its center wrapped (as MapLibre does after a pan): 180.01 is now on screen as -179.99
    map.jumpTo({ center: [-180, 35.68] });
    await Idle(map);
    await Click(At(map, [-179.99, 35.68]));
    expect(draw.finishSketch().ok).toBe(true);
    const line = (draw.getValue() as FeatureCollection).features.at(-1)!.geometry as { coordinates: number[][] };
    // The pointer moves in whole px (about 0.0001° here)
    const [first, second] = line.coordinates.map((p) => p[0]!);
    expect(first).toBeCloseTo(179.99, 3);
    expect(second).toBeCloseTo(180.01, 3);
  });
});
