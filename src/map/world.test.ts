import { describe, expect, it } from "vitest";
import { FirstLng, UnwrapLng, UnwrapPosition, WrapLng } from "./world.js";

describe("world copies", () => {
  it("UnwrapLng: the same place nearest to the reference", () => {
    expect(UnwrapLng(-179.5, 179.9)).toBe(180.5);
    expect(UnwrapLng(499.6, 139)).toBeCloseTo(139.6, 9);
    expect(UnwrapLng(10, 10)).toBe(10);
    expect(UnwrapLng(-0, 0)).toBe(0);
  });

  it("UnwrapPosition: keeps the rest, and the same array when nothing changes", () => {
    const p = [10, 5, 3];
    expect(UnwrapPosition(p, 0)).toBe(p);
    expect(UnwrapPosition([-170, 5, 3], 175)).toEqual([190, 5, 3]);
  });

  it("WrapLng: into ±180, 180 and -180 stay", () => {
    expect(WrapLng(370)).toBe(10);
    expect(WrapLng(-190)).toBe(170);
    expect(WrapLng(180)).toBe(180);
    expect(WrapLng(-180)).toBe(-180);
    expect(WrapLng(540)).toBe(-180);
  });

  it("FirstLng: of any geometry", () => {
    expect(FirstLng({ coordinates: [3, 4] })).toBe(3);
    expect(FirstLng({ coordinates: [[[[7, 8]]]] })).toBe(7);
    expect(FirstLng({ coordinates: [] })).toBeUndefined();
  });
});
