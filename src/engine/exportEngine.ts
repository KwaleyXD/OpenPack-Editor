import JSZip from "jszip";
import type { EngineState, Layer } from "./canvasEngine";
import { getTexturePath } from "../logic/texturePaths";

export interface EditedTexture extends EngineState {
  /** Minecraft filename stem, not the file-path IDs used by the asset store. */
  id: string;
  categoryPath: string;
  namespace?: string;
  metadata?: string;
}

export type PackFormatVersion = number | readonly [major: number, minor: number];

export type PackFormatPreset =
  | {
    id: string;
    label: string;
    kind: "legacy";
    packFormat: number;
  }
  | {
    id: string;
    label: string;
    kind: "modern";
    minFormat: PackFormatVersion;
    maxFormat: PackFormatVersion;
  }
  | {
    id: string;
    label: string;
    kind: "custom";
  };

export const PACK_FORMAT_PRESETS: readonly PackFormatPreset[] = [
  { id: "1.8.9", label: "Minecraft 1.8.9", kind: "legacy", packFormat: 1 },
  { id: "1.16.5", label: "Minecraft 1.16.5", kind: "legacy", packFormat: 6 },
  { id: "1.20.1", label: "Minecraft 1.20.1", kind: "legacy", packFormat: 15 },
  { id: "1.21", label: "Minecraft 1.21 - 1.21.1", kind: "legacy", packFormat: 34 },
  { id: "1.21.4", label: "Minecraft 1.21.4", kind: "legacy", packFormat: 46 },
  { id: "1.21.5", label: "Minecraft 1.21.5", kind: "legacy", packFormat: 55 },
  { id: "1.21.8", label: "Minecraft 1.21.8", kind: "legacy", packFormat: 64 },
  { id: "1.21.9+", label: "Minecraft 1.21.9+", kind: "modern", minFormat: 65, maxFormat: 69 },
  { id: "custom", label: "Custom", kind: "custom" },
];

export interface PackMcmetaFormatOptions {
  packFormat?: number;
  supportedFormats?: readonly [min: number, max: number];
  minFormat?: PackFormatVersion;
  maxFormat?: PackFormatVersion;
}

export interface BuildPackMcmetaOptions extends PackMcmetaFormatOptions {
  packName: string;
  description?: string;
}

export function packIconDataUrlToBlob(dataUrl: string): Blob {
  const match = /^data:image\/png;base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/.exec(dataUrl);
  if (!match || match[1].length < 4 || dataUrl.length > 100_000) {
    throw new Error("The resource pack icon must be a PNG image.");
  }
  const binary = atob(match[1]);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 24 || !signature.every((byte, index) => bytes[index] === byte) ||
    String.fromCharCode(...bytes.slice(12, 16)) !== "IHDR") {
    throw new Error("The resource pack icon is not a valid PNG.");
  }
  return new Blob([bytes], { type: "image/png" });
}

function assertPackFormatVersion(value: PackFormatVersion, field: string): void {
  const parts = typeof value === "number" ? [value] : value;
  if ((typeof value !== "number" && parts.length !== 2) ||
    parts.some((part) => !Number.isSafeInteger(part) || part < 0)) {
    throw new RangeError(`${field} must be a non-negative integer or [major, minor] tuple.`);
  }
}

function comparePackFormatVersions(a: PackFormatVersion, b: PackFormatVersion): number {
  const [aMajor, aMinor = 0] = typeof a === "number" ? [a, 0] : a;
  const [bMajor, bMinor = 0] = typeof b === "number" ? [b, 0] : b;
  return aMajor - bMajor || aMinor - bMinor;
}

function assertPackFormat(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError("Pack format must be a positive integer.");
  }
}

function packFormatMajor(value: PackFormatVersion): number {
  return typeof value === "number" ? value : value[0];
}

export function buildPackMcmeta(options: BuildPackMcmetaOptions): string {
  if (!options.packName.trim()) {
    throw new Error("Pack name must not be empty.");
  }

  const pack: Record<string, unknown> = {};
  const hasModernRange = options.minFormat !== undefined || options.maxFormat !== undefined;

  if (hasModernRange) {
    if (options.minFormat === undefined || options.maxFormat === undefined) {
      throw new RangeError("Both minFormat and maxFormat are required for a modern format range.");
    }
    assertPackFormatVersion(options.minFormat, "minFormat");
    assertPackFormatVersion(options.maxFormat, "maxFormat");
    if (comparePackFormatVersions(options.minFormat, options.maxFormat) > 0) {
      throw new RangeError("minFormat must not be greater than maxFormat.");
    }
    if (packFormatMajor(options.minFormat) < 65 && packFormatMajor(options.maxFormat) >= 65) {
      const packFormat = options.packFormat ?? packFormatMajor(options.minFormat);
      assertPackFormat(packFormat);
      pack.pack_format = packFormat;
    } else if (packFormatMajor(options.maxFormat) < 65) {
      throw new RangeError("A minFormat/maxFormat range must target Minecraft 1.21.9 or newer.");
    }
    pack.min_format = options.minFormat;
    pack.max_format = options.maxFormat;
  } else {
    const packFormat = options.packFormat ?? 34;
    assertPackFormat(packFormat);
    pack.pack_format = packFormat;
    if (options.supportedFormats !== undefined) {
      if (packFormat >= 65) {
        throw new RangeError("supportedFormats can only accompany a legacy pack format below 65.");
      }
      if (options.supportedFormats.length !== 2) {
        throw new RangeError("supportedFormats must be an ordered range between 18 and 64.");
      }
      const [min, max] = options.supportedFormats;
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) ||
        min < 18 || max > 64 || min > max) {
        throw new RangeError("supportedFormats must be an ordered range between 18 and 64.");
      }
      pack.supported_formats = [min, max];
    }
  }

  pack.description = options.description ?? options.packName;
  return JSON.stringify({ pack }, null, 2).replace(/\r\n/g, "\n");
}

/** Format 34 is the legacy default; numeric overrides remain pack_format values. */
export function generateMcMeta(packName: string, packFormat = 34, description = packName): string {
  return buildPackMcmeta({ packName, packFormat, description });
}

export function exportCanvasToBlob(
  layers: Layer[],
  width: number,
  height: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    if (!Number.isSafeInteger(width) || width <= 0 ||
      !Number.isSafeInteger(height) || height <= 0) {
      throw new RangeError("Texture dimensions must be positive integers.");
    }

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Unable to initialize the export canvas 2D context.");
    }

    // Export layer and pixel alpha using source-over, without onion-skin opacity.
    context.globalAlpha = 1;
    context.globalCompositeOperation = "source-over";
    context.imageSmoothingEnabled = false;

    for (const layer of layers) {
      if (!layer.visible) {
        continue;
      }
      if (layer.data.length !== height ||
        layer.data.some((row) => row.length !== width)) {
        throw new Error(`Layer "${layer.name}" does not match the texture dimensions.`);
      }

      context.globalAlpha = layer.opacity ?? 1;
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const color = layer.data[y][x];
          if (color === null) {
            continue;
          }
          if (!/^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i.test(color)) {
            throw new Error(`Invalid hex color in layer "${layer.name}" at (${x}, ${y}).`);
          }
          context.fillStyle = color;
          context.fillRect(x, y, 1, 1);
        }
      }
    }
    context.globalAlpha = 1;

    canvas.toBlob((blob) => {
      if (blob === null) {
        reject(new Error("Unable to encode the texture as PNG."));
      } else {
        resolve(blob);
      }
    }, "image/png");
  });
}

export async function buildPackZip(
  packName: string,
  editedItems: readonly EditedTexture[],
  packFormatOrOptions: number | PackMcmetaFormatOptions = 34,
  packDescription = packName,
  sourceArchive?: Blob,
  packIcon?: Blob,
): Promise<Blob> {
  const zip = sourceArchive ? await JSZip.loadAsync(sourceArchive) : new JSZip();
  // Explicit settings replace imported metadata; numeric callers retain source metadata.
  if (typeof packFormatOrOptions !== "number" || !sourceArchive || !zip.file("pack.mcmeta")) {
    const formatOptions = typeof packFormatOrOptions === "number"
      ? { packFormat: packFormatOrOptions }
      : packFormatOrOptions;
    zip.file("pack.mcmeta", buildPackMcmeta({
      packName,
      description: packDescription,
      ...formatOptions,
    }));
  }
  if (packIcon) zip.file("pack.png", packIcon);

  const paths = new Set<string>();
  const entries = editedItems.map((item) => {
    if (!/^[a-z0-9_-][a-z0-9_.-]*$/.test(item.id) || item.id.endsWith(".png")) {
      throw new Error("Texture exports require a valid filename stem.");
    }
    const categoryPath = item.categoryPath.replace(/\/$/, "");
    if (item.metadata !== undefined) JSON.parse(item.metadata);
    const namespace = item.namespace ?? "minecraft";
    if (!/^[a-z0-9_.-]+$/.test(namespace) || namespace === "." || namespace === "..") {
      throw new Error("Texture exports require a valid namespace.");
    }
    const texturePath = `${categoryPath ? `${categoryPath}/` : ""}${item.id}.png`;
    getTexturePath(`assets/${namespace}/textures/${texturePath}`);
    const path = `assets/${namespace}/textures/${texturePath}`;
    if (paths.has(path)) {
      throw new Error(`Duplicate texture export path: ${path}`);
    }
    paths.add(path);
    return { item, path };
  });

  for (const { item, path } of entries) {
    const png = await exportCanvasToBlob(item.layers, item.width, item.height);
    zip.file(path, await png.arrayBuffer());
    if (item.metadata !== undefined) zip.file(`${path}.mcmeta`, item.metadata);
  }

  const blob = await zip.generateAsync({ type: "blob" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  try {
    anchor.href = url;
    anchor.download = `${packName.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")}.zip`;
    anchor.hidden = true;
    document.body.append(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    // Allow the browser to start consuming the download before releasing the URL.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return blob;
}
