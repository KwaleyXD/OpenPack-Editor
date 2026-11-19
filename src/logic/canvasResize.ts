import type { PixelColor } from "../engine/canvasEngine";

export const CANVAS_ANCHORS = [
  "top-left", "top", "top-right",
  "left", "center", "right",
  "bottom-left", "bottom", "bottom-right",
] as const;

export type CanvasAnchor = typeof CANVAS_ANCHORS[number];

export function resizeLayer(
  data: PixelColor[][],
  newWidth: number,
  newHeight: number,
  anchor: CanvasAnchor,
  resizeContent: boolean,
): PixelColor[][] {
  if (!Number.isSafeInteger(newWidth) || newWidth <= 0 ||
    !Number.isSafeInteger(newHeight) || newHeight <= 0) {
    throw new RangeError("Canvas width and height must be positive integers.");
  }
  const anchorIndex = CANVAS_ANCHORS.indexOf(anchor);
  if (anchorIndex === -1) {
    throw new RangeError("Choose one of the nine canvas anchors.");
  }
  const oldHeight = data.length;
  const oldWidth = data[0]?.length ?? 0;
  if (!oldWidth || !oldHeight || data.some((row) => row.length !== oldWidth)) {
    throw new Error("Layer data must be a non-empty rectangular grid.");
  }
  const offsetX = Math.floor((newWidth - oldWidth) * (anchorIndex % 3) / 2);
  const offsetY = Math.floor((newHeight - oldHeight) * Math.floor(anchorIndex / 3) / 2);
  return Array.from({ length: newHeight }, (_, y) =>
    Array.from({ length: newWidth }, (_, x): PixelColor => {
      if (resizeContent) {
        return data[Math.floor(y * oldHeight / newHeight)][Math.floor(x * oldWidth / newWidth)];
      }
      const sourceX = x - offsetX;
      const sourceY = y - offsetY;
      return sourceY >= 0 && sourceY < oldHeight && sourceX >= 0 && sourceX < oldWidth
        ? data[sourceY][sourceX] : null;
    }),
  );
}

export function resizeLayerNearestNeighbor(
  data: PixelColor[][],
  newWidth: number,
  newHeight: number,
): PixelColor[][] {
  const fallback = () => resizeLayer(data, newWidth, newHeight, "center", true);
  if (typeof document === "undefined") return fallback();
  const sourceCanvas = document.createElement("canvas");
  const targetCanvas = document.createElement("canvas");
  const sourceContext = sourceCanvas.getContext("2d");
  const targetContext = targetCanvas.getContext("2d");
  if (!sourceContext || !targetContext ||
    typeof sourceContext.createImageData !== "function" ||
    typeof targetContext.getImageData !== "function") return fallback();

  const oldHeight = data.length;
  const oldWidth = data[0]?.length ?? 0;
  if (!oldWidth || !oldHeight || data.some((row) => row.length !== oldWidth)) {
    throw new Error("Layer data must be a non-empty rectangular grid.");
  }
  if (!Number.isSafeInteger(newWidth) || newWidth <= 0 ||
    !Number.isSafeInteger(newHeight) || newHeight <= 0) {
    throw new RangeError("Canvas width and height must be positive integers.");
  }
  sourceCanvas.width = oldWidth;
  sourceCanvas.height = oldHeight;
  targetCanvas.width = newWidth;
  targetCanvas.height = newHeight;
  const palette = [...new Set(data.flat())];
  const codes = new Map(palette.map((color, index) => [color, index + 1]));
  const values = palette.map((color) => color);
  const image = sourceContext.createImageData(oldWidth, oldHeight);
  for (let y = 0; y < oldHeight; y += 1) {
    for (let x = 0; x < oldWidth; x += 1) {
      const offset = (y * oldWidth + x) * 4;
      const code = codes.get(data[y][x])!;
      image.data[offset] = (code >>> 16) & 0xff;
      image.data[offset + 1] = (code >>> 8) & 0xff;
      image.data[offset + 2] = code & 0xff;
      image.data[offset + 3] = 255;
    }
  }
  sourceContext.putImageData(image, 0, 0);
  sourceContext.imageSmoothingEnabled = false;
  targetContext.imageSmoothingEnabled = false;
  targetContext.clearRect(0, 0, newWidth, newHeight);
  targetContext.drawImage(sourceCanvas, 0, 0, oldWidth, oldHeight, 0, 0, newWidth, newHeight);
  const resized = targetContext.getImageData(0, 0, newWidth, newHeight);
  return Array.from({ length: newHeight }, (_, y) =>
    Array.from({ length: newWidth }, (_, x) => {
      const offset = (y * newWidth + x) * 4;
      const code = (resized.data[offset] << 16) |
        (resized.data[offset + 1] << 8) |
        resized.data[offset + 2];
      return code === 0 ? null : values[code - 1] ?? null;
    }),
  );
}
