import type { Layer } from "../engine/canvasEngine";
import type { TextureCategory } from "./packState";
import { getTextureAnimation } from "../logic/assetManifest";
import { getCategoryId, sortTextures } from "../logic/textureSorter";
import { PACK_FORMAT_PRESETS } from "../engine/exportEngine";
import { initialLiveSyncState, type LiveSyncState } from "./liveSync";

interface ProjectData {
  packName: string;
  packDescription: string;
  packFormat: number;
  exportPresetId: string;
  customFormatMode: "legacy" | "modern";
  customMinFormat: number;
  customMaxFormat: number;
  liveSync?: Pick<LiveSyncState, "enabled" | "folderPath">;
  packIconDataUrl: string | null;
  importedPackId: string | null;
  categories: TextureCategory[];
  activeItemId: string;
  layers: Layer[];
  activeLayerIndex: number;
  activeFrameIndex?: number;
  onionSkinRange: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLayer(value: unknown): value is Layer {
  return isRecord(value) &&
    typeof value.id === "string" && typeof value.name === "string" &&
    typeof value.visible === "boolean" &&
    (value.opacity === undefined || (typeof value.opacity === "number" &&
      Number.isFinite(value.opacity) && value.opacity >= 0 && value.opacity <= 1)) &&
    Array.isArray(value.data) && value.data.length > 0 &&
    value.data.every((row: unknown) =>
      Array.isArray(row) && row.length > 0 &&
      row.every((pixel: unknown) => pixel === null ||
        (typeof pixel === "string" && /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i.test(pixel))),
    );
}

function isLayerStack(value: unknown): value is Layer[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isLayer)) {
    return false;
  }
  const width = value[0].data[0].length;
  const height = value[0].data.length;
  return new Set(value.map(({ id }) => id)).size === value.length &&
    value.every((layer) => layer.data.length === height &&
      layer.data.every((row) => row.length === width));
}

function isCategory(value: unknown): value is TextureCategory {
  return isRecord(value) && typeof value.id === "string" &&
    typeof value.name === "string" && Array.isArray(value.items) &&
    value.items.every((item: unknown) => isRecord(item) &&
      typeof item.id === "string" && typeof item.name === "string" &&
      typeof item.filePath === "string" && typeof item.edited === "boolean" &&
      (item.sourceWidth === undefined || (typeof item.sourceWidth === "number" &&
        Number.isSafeInteger(item.sourceWidth) && item.sourceWidth > 0)) &&
      (item.sourceHeight === undefined || (typeof item.sourceHeight === "number" &&
        Number.isSafeInteger(item.sourceHeight) && item.sourceHeight > 0)) &&
      (item.metadata === undefined || typeof item.metadata === "string") &&
      (item.savedLayers === undefined || isLayerStack(item.savedLayers)));
}

export function serializeProject(project: ProjectData): string {
  const activeItem = project.categories.flatMap(({ items }) => items)
    .find(({ id }) => id === project.activeItemId);
  return JSON.stringify({
    version: 1,
    packName: project.packName,
    packDescription: project.packDescription,
    packFormat: project.packFormat,
    exportPresetId: project.exportPresetId,
    customFormatMode: project.customFormatMode,
    customMinFormat: project.customMinFormat,
    customMaxFormat: project.customMaxFormat,
    liveSync: {
      enabled: project.liveSync?.enabled ?? false,
      folderPath: project.liveSync?.folderPath ?? null,
    },
    packIconDataUrl: project.packIconDataUrl,
    importedPackId: project.importedPackId,
    categories: project.categories.map((category) => ({
      ...category,
      items: category.items.map((item) =>
        item.id === project.activeItemId && item.edited
          ? { ...item, savedLayers: project.layers }
          : item,
      ),
    })),
    activeItemId: project.activeItemId,
    // Edited active layers are already stored in categories; avoid duplicating pixels.
    canvasLayers: activeItem?.edited ? undefined : project.layers,
    activeLayerIndex: project.activeLayerIndex,
    activeFrameIndex: project.activeFrameIndex ?? 0,
    onionSkinRange: project.onionSkinRange,
  });
}

export function parseProject(serialized: string): ProjectData {
  const value: unknown = JSON.parse(serialized);
  if (!isRecord(value) || value.version !== 1 ||
    typeof value.packName !== "string" || typeof value.packDescription !== "string" ||
    (value.packIconDataUrl !== undefined && value.packIconDataUrl !== null &&
      (typeof value.packIconDataUrl !== "string" ||
        value.packIconDataUrl.length > 100_000 ||
        !/^data:image\/png;base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.packIconDataUrl))) ||
    (value.importedPackId !== undefined && value.importedPackId !== null && typeof value.importedPackId !== "string") ||
    (value.packFormat !== undefined &&
      (typeof value.packFormat !== "number" || !Number.isSafeInteger(value.packFormat) || value.packFormat <= 0)) ||
    (value.exportPresetId !== undefined &&
      (typeof value.exportPresetId !== "string" ||
        !PACK_FORMAT_PRESETS.some(({ id }) => id === value.exportPresetId))) ||
    (value.customFormatMode !== undefined && value.customFormatMode !== "legacy" && value.customFormatMode !== "modern") ||
    (value.customMinFormat !== undefined &&
      (typeof value.customMinFormat !== "number" || !Number.isFinite(value.customMinFormat))) ||
    (value.customMaxFormat !== undefined &&
      (typeof value.customMaxFormat !== "number" || !Number.isFinite(value.customMaxFormat))) ||
    (value.liveSync !== undefined && (!isRecord(value.liveSync) ||
      typeof value.liveSync.enabled !== "boolean" ||
      (value.liveSync.folderPath !== null &&
        (typeof value.liveSync.folderPath !== "string" || !value.liveSync.folderPath.trim())))) ||
    typeof value.activeItemId !== "string" ||
    typeof value.activeLayerIndex !== "number" || !Number.isInteger(value.activeLayerIndex) ||
    typeof value.onionSkinRange !== "number" || !Number.isInteger(value.onionSkinRange) ||
    value.onionSkinRange < 0 || value.onionSkinRange > 3 ||
    !Array.isArray(value.categories) || !value.categories.every(isCategory)) {
    throw new Error("The local project save has an invalid or unsupported format.");
  }
  const categories = value.categories;
  const items = categories.flatMap(({ items }) => items);
  const activeItem = items.find(({ id }) => id === value.activeItemId);
  const layers = activeItem?.edited ? activeItem.savedLayers : value.canvasLayers;
  if ((value.activeItemId !== "" && !activeItem) || !isLayerStack(layers) ||
    value.activeLayerIndex < 0 || value.activeLayerIndex >= layers.length ||
    (value.activeFrameIndex !== undefined &&
      (typeof value.activeFrameIndex !== "number" || !Number.isInteger(value.activeFrameIndex) || value.activeFrameIndex < 0)) ||
    new Set(items.map(({ id }) => id)).size !== items.length ||
    new Set(categories.map(({ id }) => id)).size !== categories.length ||
    items.some((item) => item.edited && !item.savedLayers)) {
    throw new Error("The local project save contains inconsistent texture or layer data.");
  }
  if (value.importedPackId && items.some((item) =>
    typeof item.sourceWidth !== "number" || typeof item.sourceHeight !== "number")) {
    throw new Error("The local project save is missing imported texture dimensions.");
  }
  if (activeItem) {
    delete activeItem.savedLayers;
  }
  const activeFrameIndex = typeof value.activeFrameIndex === "number" ? value.activeFrameIndex : 0;
  const animation = activeItem ? getTextureAnimation(
    activeItem.filePath, layers[0].data[0].length, layers[0].data.length,
    value.importedPackId ? activeItem.metadata ?? null : undefined,
    activeItem.sourceWidth, activeItem.sourceHeight,
  ) : null;
  if (activeFrameIndex >= (animation?.frames.length ?? 1)) {
    throw new Error("The local project save contains an invalid selected animation frame.");
  }
  const sortedCategories = sortTextures(items.map((item) => item.filePath)).map(({ category, files }) => {
    const paths = new Set(files);
    return { id: getCategoryId(category), name: category, items: items.filter((item) => paths.has(item.filePath)) };
  });
  return {
    packName: value.packName,
    packDescription: value.packDescription,
    packFormat: typeof value.packFormat === "number" ? value.packFormat : 34,
    exportPresetId: typeof value.exportPresetId === "string" ? value.exportPresetId :
      PACK_FORMAT_PRESETS.find((preset) =>
        preset.kind === "legacy" && preset.packFormat === (value.packFormat ?? 34))?.id ?? "custom",
    customFormatMode: value.customFormatMode === "modern" ? "modern" : "legacy",
    customMinFormat: typeof value.customMinFormat === "number" ? value.customMinFormat : 65,
    customMaxFormat: typeof value.customMaxFormat === "number" ? value.customMaxFormat : 69,
    liveSync: {
      ...initialLiveSyncState(),
      ...(isRecord(value.liveSync) ? {
        enabled: value.liveSync.enabled === true,
        folderPath: typeof value.liveSync.folderPath === "string" ? value.liveSync.folderPath : null,
      } : {}),
    },
    packIconDataUrl: typeof value.packIconDataUrl === "string" ? value.packIconDataUrl : null,
    importedPackId: typeof value.importedPackId === "string" ? value.importedPackId : null,
    categories: sortedCategories,
    activeItemId: value.activeItemId,
    layers,
    activeLayerIndex: value.activeLayerIndex,
    activeFrameIndex,
    onionSkinRange: value.onionSkinRange,
  };
}
