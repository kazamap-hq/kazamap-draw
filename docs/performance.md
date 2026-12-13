# Performance

The guideline is **50,000 vertices**: one move within two frames (33 ms at 60 Hz), selecting within about 40 ms, holes
or not. This page has the measurements behind it and the design choices they led to.

## How it was measured

A minimal version of the draw's design and terra-draw (1.35.0 with its MapLibre adapter 1.4.1) were loaded with the
same shape on one page (MapLibre 5.24.0, a 120 Hz display). Vertex 0 of the outer ring was grabbed and moved 2 px at a
time, 20 times, and the median taken.

- **sync**: the synchronous time of dispatching the event
- **E2E**: from dispatch until the map has finished drawing (`idle`), so it comes in whole frames (8.3 ms). terra-draw
  defers redrawing to `requestAnimationFrame`, so its sync time comes out small: compare E2E
- The map has `fadeDuration: 0` and the style `transition: { duration: 0 }`: `idle` otherwise waits for the default
  300 ms paint transition, and even a click that does nothing measures as 300 ms

## Moving and selecting

One pointermove and one selection, each as "sync / E2E" in ms, written "move; select". terra-draw does not accept
holes, so it is compared against a polygon without holes of the same vertex count.

| Vertices | This design (no holes) | This design (2 holes) | Vertex markers as a MultiPoint feature | terra-draw default | terra-draw, validation off | terra-draw, validation and markers off |
|---|---|---|---|---|---|---|
| 1,000 | 0.1 / 8.4; 2.7 / 19.6 | 0.1 / 8.3; 0.8 / 16.7 | 0.1 / 8.3; 0.8 / 16.7 | 11.5 / 33.5; 29.8 / 58.7 | 4.5 / 33.3; 12.8 / 41.6 | 1.5 / 25; 7.5 / 24.9 |
| 10,000 | 0.1 / 8.4; 2.7 / 16.9 | 0 / 8.3; 1.2 / 16.8 | 0.2 / 16.7; 1.9 / 25 | 847 / 1,033; 1,581 / 1,767 | 51.5 / 224; 699 / 892 | 14.3 / 108; 296 / 391 |
| 20,000 | 0 / 16.7; 5.5 / 25 | 0.1 / 16.7; 4.2 / 25 | 0.4 / 33.3; 2.6 / 33.4 | (not measured) | 106 / 442; 1,504 / 1,867 | 29.1 / 217; 321 / 500 |
| 50,000 | 0.1 / 33.4; 4.4 / 41.7 | 0.1 / 33.4; 5.2 / 40.9 | 0.7 / 67.5; 5.3 / 83.5 | (not measured) | 278 / 1,158; 7,145 / 8,133 | 76.5 / 517; 1,814 / 2,317 |

The cost comes from validating on every move and from making every marker a feature, not from MapLibre.

## Hit testing

One query on a polygon with 2 holes:

| Vertices | `project` every vertex | flatbush | Building the flatbush index (vertices and midpoints) |
|---|---|---|---|
| 1,000 | 0.30 ms | 0.004 ms | 0.3 ms |
| 10,000 | 1.6 ms | 0.006 ms | 2.1 ms |
| 20,000 | 2.3 ms | 0.002 ms | 4.0 ms |
| 50,000 | 5.4 ms | 0.004 ms | 6.4 ms |

The index is in longitude/latitude and is searched with the bounding box of the four `unproject`ed corners of the
hit-tolerance square; only the candidates are `project`ed to measure the distance. On the globe (50° pitch, 30°
bearing) it gives the same hits as projecting everything.

## `updateData` and `setData`

Moving a 1,000-vertex shape (E2E): with no other shapes, 8.3 ms either way; with 400 other shapes (40,000 vertices),
`updateData` 8.4 ms and `setData` 25 ms. `updateData` costs only as much as the features that changed, so the draw
sends only changed features to MapLibre.

## What the design takes from this

- Vertices are drawn by a circle layer on the shapes' own source: no feature per vertex, so selecting and moving do not
  grow with the vertex count (as one MultiPoint feature, E2E doubles at 50,000)
- Midpoints are one MultiPoint, hidden while dragging, and shown only while their edge is at least twice the hit
  tolerance long on screen
- Hits come from a flatbush spatial index
- Only changed features are sent, with `updateData`
- The self-intersection check that runs while dragging takes about 23 ms at 50,000 vertices
