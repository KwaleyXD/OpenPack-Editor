import { afterEach, describe, expect, it, vi } from "vitest";
import { CANVAS_ANCHORS, resizeLayer, resizeLayerNearestNeighbor } from "./canvasResize";
import type { PixelColor } from "../engine/canvasEngine";

describe("anchored canvas resizing", () => {
  const source = [["#ff000080", "#00ff00"], [null, "#0000ff"]];

  it.each(CANVAS_ANCHORS)("pads using the %s anchor without modifying source pixels", (anchor) => {
    const index = CANVAS_ANCHORS.indexOf(anchor);
    const x = index % 3, y = Math.floor(index / 3);
    const resized = resizeLayer(source, 4, 4, anchor, false);
    expect(resized[y][x]).toBe("#ff000080");
    expect(resized[y + 1][x + 1]).toBe("#0000ff");
    expect(resized.flat().filter((color) => color !== null)).toHaveLength(3);
    resized[y][x] = null;
    expect(source[0][0]).toBe("#ff000080");
  });

  it.each(CANVAS_ANCHORS)("crops using the %s anchor", (anchor) => {
    const data: PixelColor[][] = Array.from({ length: 4 }, (_, y) =>
      Array.from({ length: 4 }, (_, x) => `#${y}${x}0000`));
    const index = CANVAS_ANCHORS.indexOf(anchor);
    const x = index % 3, y = Math.floor(index / 3);
    const resized = resizeLayer(data, 2, 2, anchor, false);
    expect(resized).toEqual([data[y].slice(x, x + 2), data[y + 1].slice(x, x + 2)]);
  });

  it("defines centered odd-sized padding/cropping with floor offsets", () => {
    expect(resizeLayer([["#ffffff"]], 2, 2, "center", false))
      .toEqual([["#ffffff", null], [null, null]]);
    expect(resizeLayer(source, 1, 1, "center", false)).toEqual([["#0000ff"]]);
  });

  it("scales rectangular layers independently in each dimension and ignores anchors", () => {
    const resized = resizeLayer(source, 4, 6, "bottom-right", true);
    expect(resized).toEqual([
      ["#ff000080", "#ff000080", "#00ff00", "#00ff00"],
      ["#ff000080", "#ff000080", "#00ff00", "#00ff00"],
      ["#ff000080", "#ff000080", "#00ff00", "#00ff00"],
      [null, null, "#0000ff", "#0000ff"],
      [null, null, "#0000ff", "#0000ff"],
      [null, null, "#0000ff", "#0000ff"],
    ]);
    expect(resizeLayer(resized, 2, 2, "top-left", true)).toEqual(source);
  });

  it("supports custom sizes larger than 64 with no shared rows", () => {
    const resized = resizeLayer([["#ffffff"]], 80, 65, "center", true);
    expect(resized).toHaveLength(65);
    expect(resized.every((row) => row.length === 80 && row.every((color) => color === "#ffffff"))).toBe(true);
    resized[0][0] = null;
    expect(resized[1][0]).toBe("#ffffff");
  });

  it("uses canvas nearest-neighbor sampling without smoothing", () => {
    let sourceImage: ImageData | null = null;
    let sampled: ImageData | null = null;
    const sourceContext = {
      imageSmoothingEnabled: true,
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      putImageData: (image: ImageData) => { sourceImage = image; },
    } as unknown as CanvasRenderingContext2D;
    const targetContext = {
      imageSmoothingEnabled: true,
      clearRect: vi.fn(),
      drawImage: (_canvas: HTMLCanvasElement, _x: number, _y: number, oldWidth: number, oldHeight: number,
        _dx: number, _dy: number, newWidth: number, newHeight: number) => {
        const output = new Uint8ClampedArray(newWidth * newHeight * 4);
        for (let y = 0; y < newHeight; y++) {
          for (let x = 0; x < newWidth; x++) {
            const sourceX = Math.floor(x * oldWidth / newWidth);
            const sourceY = Math.floor(y * oldHeight / newHeight);
            const from = (sourceY * oldWidth + sourceX) * 4;
            const to = (y * newWidth + x) * 4;
            output.set(sourceImage!.data.subarray(from, from + 4), to);
          }
        }
        sampled = { data: output } as ImageData;
      },
      getImageData: () => sampled!,
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValueOnce(sourceContext)
      .mockReturnValueOnce(targetContext);
    expect(resizeLayerNearestNeighbor(source, 4, 6)).toEqual([
      ["#ff000080", "#ff000080", "#00ff00", "#00ff00"],
      ["#ff000080", "#ff000080", "#00ff00", "#00ff00"],
      ["#ff000080", "#ff000080", "#00ff00", "#00ff00"],
      [null, null, "#0000ff", "#0000ff"],
      [null, null, "#0000ff", "#0000ff"],
      [null, null, "#0000ff", "#0000ff"],
    ]);
    expect(sourceContext.imageSmoothingEnabled).toBe(false);
    expect(targetContext.imageSmoothingEnabled).toBe(false);
  });

  it.each([0, -1, 0.5, NaN, Infinity])("rejects invalid dimension %s", (size) => {
    expect(() => resizeLayer(source, size, 4, "center", false)).toThrow(RangeError);
    expect(() => resizeLayer(source, 4, size, "center", true)).toThrow(RangeError);
    expect(source[0][0]).toBe("#ff000080");
  });

  it("rejects ragged or empty grids", () => {
    expect(() => resizeLayer([], 2, 2, "center", false)).toThrow("rectangular");
    expect(() => resizeLayer([[null], []], 2, 2, "center", true)).toThrow("rectangular");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });
});
