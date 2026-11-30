import { defineStore } from "pinia";
import { effectScope, toRaw, watch } from "vue";
import { getCategoryId, sortTextures } from "../logic/textureSorter";
import { DEFAULT_TEXTURE_PATHS, DEFAULT_TEXTURE_BY_PATH, getTextureAnimation } from "../logic/assetManifest";
import { getTexturePath } from "../logic/texturePaths";
import { initGrid, type Layer, type PixelColor } from "../engine/canvasEngine";
import { CANVAS_ANCHORS, resizeLayer, resizeLayerNearestNeighbor, type CanvasAnchor } from "../logic/canvasResize";
import { PACK_FORMAT_PRESETS, type EditedTexture, type PackMcmetaFormatOptions } from "../engine/exportEngine";
import type { DrawingTool, ShadeMode } from "../logic/toolLogic";
import { parsePngToGrid } from "../engine/imageLoader";
import { parseProject, serializeProject } from "./projectPersistence";
import { normalizeHex, parsePalettes, type ColorPalette } from "../logic/colorLogic";
import { frameLayers, getFrameRect, readFrame, writeFrame, type FrameRect, type TextureAnimation } from "../logic/animationLogic";
import { groupNumberedTextures } from "../logic/numberedTextureGroups";
import { applySelection, copySelection, type PixelClipboard, type Selection } from "../logic/selectionLogic";
import { getSourceTextureBlob } from "./sourcePackStorage";
import { createLiveSyncService, initialLiveSyncState } from "./liveSync";
import { createExternalEditorService, initialExternalEditorState } from "./externalEditor";

const HISTORY_LIMIT = 40;
const LOCAL_SAVE_KEY = "openpack_save";
const liveSyncServices = new WeakMap<object, ReturnType<typeof createLiveSyncService>>();
const externalEditorServices = new WeakMap<object, ReturnType<typeof createExternalEditorService>>();

interface FrameHistory {
  undo: string[];
  redo: string[];
}

type HistorySnapshot = {
  scope: "frame" | "layers" | "sheet";
  layers: Layer[];
} | {
  scope: "external-frame";
  layers: Layer[];
  outputLayerId: string;
  activeLayerIndex: number;
} | {
  scope: "texture";
  layers: Layer[];
  edited: boolean;
  activeLayerIndex: number;
} | {
  scope: "group";
  frames: Array<{ id: string; layers?: Layer[]; edited: boolean }>;
  activeLayerIndex: number;
};

function historyKey(textureId: string, frameIndex: number): string {
  return JSON.stringify([textureId, frameIndex]);
}

export interface TextureItem {
  id: string;
  name: string;
  filePath: string;
  edited: boolean;
  savedLayers?: Layer[];
  sourceWidth?: number;
  sourceHeight?: number;
  metadata?: string;
}

export interface TextureCategory {
  id: string;
  name: string;
  items: TextureItem[];
}

export interface CategoryProgress {
  total: number;
  completed: number;
  formatted: string;
  color: string;
}

function getFilename(filePath: string): string {
  return filePath.split(/[\\/]/).pop() ?? filePath;
}

function resizeTextureLayers(
  layers: Layer[], animation: TextureAnimation | null, newWidth: number, newHeight: number,
  anchor: CanvasAnchor, resizeContent: boolean,
): Layer[] {
  return layers.map((layer) => {
    if (!animation) return { ...layer, data: resizeLayer(layer.data, newWidth, newHeight, anchor, resizeContent) };
    const data = Array.from({ length: newHeight * animation.rows }, () =>
      Array<PixelColor>(newWidth * animation.columns).fill(null));
    for (let index = 0; index < animation.columns * animation.rows; index++) {
      const rect = {
        x: (index % animation.columns) * animation.width,
        y: Math.floor(index / animation.columns) * animation.height,
        width: animation.width, height: animation.height,
      };
      writeFrame(data, {
        x: (index % animation.columns) * newWidth, y: Math.floor(index / animation.columns) * newHeight,
        width: newWidth, height: newHeight,
      }, resizeLayer(readFrame(layer.data, rect), newWidth, newHeight, anchor, resizeContent));
    }
    return { ...layer, data };
  });
}

const definePackStore = defineStore("pack", {
  state: () => ({
    packName: "My Custom Pack",
    packDescription: "Made in OpenPack Editor",
    packFormat: 34,
    exportPresetId: "1.21",
    customFormatMode: "legacy" as "legacy" | "modern",
    customMinFormat: 65,
    customMaxFormat: 69,
    liveSync: initialLiveSyncState(),
    externalEditor: initialExternalEditorState(),
    packIconDataUrl: null as string | null,
    importedPackId: null as string | null,
    width: 16,
    height: 16,
    categories: [] as TextureCategory[],
    activeItemId: "",
    pendingItemId: "",
    selectionError: "",
    selectionRequestId: 0,
    persistenceError: "",
    activeColor: "#ffffff",
    recentColors: [] as string[],
    customPalettes: [] as ColorPalette[],
    paletteError: "",
    symmetryHorizontal: false,
    symmetryVertical: false,
    shapeFilled: false,
    activeLayerIndex: 0,
    activeFrameIndex: 0,
    onionSkinRange: 0,
    renderRevision: 0,
    activeTool: "pencil" as DrawingTool,
    selection: null as Selection | null,
    clipboard: null as PixelClipboard | null,
    pastedBase: null as PixelColor[][] | null,
    selectionToolError: "",
    shadeMode: "lighten" as ShadeMode,
    layers: [
      { id: "layer-0", name: "Layer 1", visible: true, data: initGrid(16) },
    ] as Layer[],
    frameHistories: new Map<string, FrameHistory>(),
  }),

  getters: {
    activeHistoryKey(state): string {
      // Playback sequences can repeat a physical frame or visit cells out of order.
      return historyKey(state.activeItemId, this.activeAnimation?.frames[state.activeFrameIndex]?.index ?? 0);
    },
    historyStack(state): string[] {
      return state.frameHistories.get(this.activeHistoryKey)?.undo ?? [];
    },
    redoStack(state): string[] {
      return state.frameHistories.get(this.activeHistoryKey)?.redo ?? [];
    },
    canUndo(): boolean { return this.historyStack.length > 0; },
    canRedo(): boolean { return this.redoStack.length > 0; },
    activeNumberedGroup(state) {
      for (const category of state.categories) {
        const group = groupNumberedTextures(category.items)
          .find(({ frames }) => frames.some(({ id }) => id === state.activeItemId));
        if (group) return group;
      }
      return null;
    },
    activeAnimation(state): TextureAnimation | null {
      const item = state.categories.flatMap(({ items }) => items).find(({ id }) => id === state.activeItemId);
      return item ? getTextureAnimation(
        item.filePath, state.width, state.height,
        state.importedPackId ? item.metadata ?? null : undefined,
        item.sourceWidth, item.sourceHeight,
      ) : null;
    },
    frameRect(state): FrameRect {
      return this.activeAnimation ? getFrameRect(this.activeAnimation, state.activeFrameIndex) :
        { x: 0, y: 0, width: state.width, height: state.height };
    },
    frameWidth(): number { return this.frameRect.width; },
    frameHeight(): number { return this.frameRect.height; },
    frameLayers(state): Layer[] {
      // Raw brush writes publish renderRevision once per input event.
      void state.renderRevision;
      return this.activeAnimation ? frameLayers(toRaw(state.layers), this.frameRect) : toRaw(state.layers);
    },
    getEditedItems: (state) => (): EditedTexture[] =>
      state.categories.flatMap(({ items }) => items)
        .filter((item) => item.edited)
        .map((item) => {
          const layers = item.id === state.activeItemId ? state.layers : item.savedLayers;
          if (!layers?.length) {
            throw new Error(`Edited texture "${item.name}" has no saved pixel data.`);
          }
          const path = getTexturePath(item.filePath);
          const width = layers[0].data[0].length, height = layers[0].data.length;
          const source = DEFAULT_TEXTURE_BY_PATH.get(`${path.categoryPath}/${path.id}.png`);
          const metadata = state.importedPackId ? item.metadata : source?.metadata;
          const animation = getTextureAnimation(
            item.filePath, width, height,
            state.importedPackId ? item.metadata ?? null : undefined,
            item.sourceWidth ?? source?.width,
            item.sourceHeight ?? source?.height,
          );
          let exportedMetadata = metadata;
          if (exportedMetadata && animation &&
            ((item.sourceWidth ?? source?.width) !== width || (item.sourceHeight ?? source?.height) !== height)) {
            const updated = JSON.parse(exportedMetadata);
            updated.animation.width = animation.width;
            updated.animation.height = animation.height;
            exportedMetadata = JSON.stringify(updated);
          }
          return {
            ...path,
            namespace: path.namespace ?? "minecraft",
            metadata: exportedMetadata,
            layers,
            width,
            height,
          };
        }),

    exportFormatOptions(state): PackMcmetaFormatOptions {
      const preset = PACK_FORMAT_PRESETS.find(({ id }) => id === state.exportPresetId);
      if (!preset) throw new Error("Select a valid Minecraft version preset.");
      if (preset.kind === "modern") {
        return { minFormat: preset.minFormat, maxFormat: preset.maxFormat };
      }
      if (preset.kind === "custom" && state.customFormatMode === "modern") {
        return {
          packFormat: state.packFormat,
          minFormat: state.customMinFormat,
          maxFormat: state.customMaxFormat,
        };
      }
      return { packFormat: state.packFormat };
    },

    categoryProgress:
      (state) =>
      (categoryId: string): CategoryProgress => {
        const category = state.categories.find(({ id }) => id === categoryId);
        const items = category?.items ?? [];
        const groups = groupNumberedTextures(items);
        const grouped = new Set(groups.flatMap(({ frames }) => frames.map(({ id }) => id)));
        const total = items.length - grouped.size + groups.length;
        const completed = items.filter(({ id, edited }) => !grouped.has(id) && edited).length +
          groups.filter(({ frames }) => frames.some(({ edited }) => edited)).length;
        const color =
          total === 0
            ? "#ef4444"
            : completed === total
              ? "#22c55e"
              : completed > 0
                ? "#f97316"
                : "#ef4444";

        return {
          total,
          completed,
          formatted: `${completed}/${total}`,
          color,
        };
      },
  },

  actions: {
    async openInExternalEditor(options?: { appPath?: string }) {
      return await externalEditorServices.get(this)?.open(options) ?? false;
    },
    async stopExternalEditorSession() {
      return await externalEditorServices.get(this)?.stop() ?? false;
    },
    applyExternalEditorPixels(pixels: PixelColor[][], outputLayerId?: string): string {
      const newHeight = pixels.length, newWidth = pixels[0]?.length ?? 0;
      if (!newWidth || pixels.some((row) => row.length !== newWidth)) {
        throw new Error("The external PNG must contain a non-empty rectangular pixel grid.");
      }
      const animation = this.activeAnimation;
      const resized = newWidth !== this.frameWidth || newHeight !== this.frameHeight;
      const width = newWidth * (animation?.columns ?? 1);
      const height = newHeight * (animation?.rows ?? 1);
      if (width > 8192 || height > 8192 || width * height > 16_777_216) {
        throw new Error("The resized external frame would exceed the supported sprite-sheet dimensions.");
      }
      const layers = resizeTextureLayers(this.layers, animation, newWidth, newHeight, "center", true);
      const index = animation?.frames[this.activeFrameIndex].index ?? 0;
      const rect = {
        x: (index % (animation?.columns ?? 1)) * newWidth,
        y: Math.floor(index / (animation?.columns ?? 1)) * newHeight,
        width: newWidth, height: newHeight,
      };
      const canReceivePixels = (layer: Layer) => layer.visible && (layer.opacity ?? 1) === 1;
      let output = layers.find((layer) => layer.id === outputLayerId && canReceivePixels(layer)) ??
        [...layers].reverse().find(canReceivePixels);
      if (!output) {
        output = {
          id: crypto.randomUUID(), name: "External edit", visible: true,
          data: Array.from({ length: height }, () => Array<PixelColor>(width).fill(null)),
        };
        layers.push(output);
      }
      const empty = Array.from({ length: newHeight }, () => Array<PixelColor>(newWidth).fill(null));
      // The PNG is already composited; retaining this cell on other layers would apply its colors and alpha twice.
      for (const layer of layers) writeFrame(layer.data, rect, layer === output ? pixels : empty);
      this.saveHistorySnapshot(animation && !resized ? "external-frame" : "texture", output.id);
      if (resized) this.clearTextureHistory(this.activeItemId, this.activeHistoryKey);
      this.layers = layers;
      this.width = width;
      this.height = height;
      this.activeLayerIndex = layers.indexOf(output);
      this.clearSelection();
      this.markItemEdited(this.activeItemId);
      this.renderRevision += 1;
      return output.id;
    },
    async setLiveSyncEnabled(enabled: boolean) {
      await liveSyncServices.get(this)?.setEnabled(enabled);
    },
    async linkLiveSyncFolder(folderPath?: string) {
      await liveSyncServices.get(this)?.linkFolder(folderPath);
    },
    async syncFullPack() {
      await liveSyncServices.get(this)?.syncFullPack();
    },
    async flushPendingSyncs() {
      await liveSyncServices.get(this)?.flushPendingSyncs();
    },
    selectExportPreset(presetId: string) {
      const preset = PACK_FORMAT_PRESETS.find(({ id }) => id === presetId);
      if (!preset) throw new Error("Select a valid Minecraft version preset.");
      this.exportPresetId = preset.id;
      if (preset.kind === "legacy") this.packFormat = preset.packFormat;
    },
    async resetActiveTexture(itemId: string): Promise<boolean> {
      if (this.pendingItemId || itemId !== this.activeItemId) {
        throw new Error("Select the texture to reset and wait for it to finish loading.");
      }
      const item = this.categories.flatMap(({ items }) => items).find(({ id }) => id === itemId);
      if (!item) throw new Error("The selected texture does not exist.");
      if (!item.edited) return false;
      const importedPackId = this.importedPackId;
      const { id, categoryPath } = getTexturePath(item.filePath);
      const texture = DEFAULT_TEXTURE_BY_PATH.get(`${categoryPath}/${id}.png`);
      if (!texture && !this.importedPackId) throw new Error(`No Minecraft default is available for "${item.name}".`);
      const originalLayers = JSON.stringify(this.layers);
      const requestId = ++this.selectionRequestId;
      this.pendingItemId = itemId;
      this.selectionError = "";
      try {
        const width = importedPackId ? item.sourceWidth : texture?.width;
        const height = importedPackId ? item.sourceHeight : texture?.height;
        if (!width || !height) throw new Error(`The original texture dimensions for "${item.name}" are unavailable.`);
        const url = importedPackId
          ? URL.createObjectURL(await getSourceTextureBlob(importedPackId, item.filePath))
          : `/vanilla_base/${categoryPath}/${id}.png`;
        let data;
        try {
          data = width === height
            ? await parsePngToGrid(url, width)
            : await parsePngToGrid(url, width, height);
        } finally {
          if (importedPackId) URL.revokeObjectURL(url);
        }
        if (requestId !== this.selectionRequestId || this.activeItemId !== itemId) return false;
        if (JSON.stringify(this.layers) !== originalLayers) {
          throw new Error("The texture changed while its default was loading. Reset was cancelled.");
        }
        getTextureAnimation(
          item.filePath, width, height,
          importedPackId ? item.metadata ?? null : undefined,
          item.sourceWidth, item.sourceHeight,
        );
        // Reset returns to the first frame; keep its sheet-wide undo entry
        // reachable there and discard other frames' now-stale pixel histories.
        this.activeFrameIndex = 0;
        this.saveHistorySnapshot("texture");
        this.clearTextureHistory(itemId, this.activeHistoryKey);
        this.layers = [{ id: "layer-0", name: this.importedPackId ? "Imported original" : "Vanilla Base", visible: true, data }];
        this.width = width;
        this.height = height;
        this.activeLayerIndex = 0;
        this.clearSelection();
        item.edited = false;
        delete item.savedLayers;
        return true;
      } finally {
        if (requestId === this.selectionRequestId) this.pendingItemId = "";
      }
    },

    clearSelection() {
      this.selection = null;
      this.pastedBase = null;
      this.selectionToolError = "";
    },

    copySelectedPixels(): boolean {
      if (!this.selection) {
        this.selectionToolError = "Select pixels before copying.";
        return false;
      }
      this.clipboard = copySelection(this.frameLayers[this.activeLayerIndex].data, this.selection);
      this.selectionToolError = "";
      return true;
    },

    pasteSelectedPixels(): boolean {
      if (!this.clipboard) {
        this.selectionToolError = "Copy a selection before pasting.";
        return false;
      }
      const layer = this.layers[this.activeLayerIndex];
      if (!layer?.visible || this.pendingItemId) {
        this.selectionToolError = "Select a visible layer and wait for the texture to finish loading.";
        return false;
      }
      const width = this.clipboard.mask[0].length, height = this.clipboard.mask.length;
      if (width > this.frameWidth || height > this.frameHeight) {
        this.selectionToolError = "The copied selection is larger than this frame.";
        return false;
      }
      const clipboard = this.clipboard;
      const mask = clipboard.mask.map((row, y) => row.map((selected, x) =>
        selected && clipboard.pixels[y][x] !== null));
      if (!mask.some((row) => row.some(Boolean))) {
        this.selectionToolError = "The copied selection contains no visible pixels.";
        return false;
      }
      const original = readFrame(toRaw(layer.data), this.frameRect);
      const result = applySelection(original, clipboard, 0, 0);
      this.saveHistorySnapshot();
      writeFrame(toRaw(layer.data), this.frameRect, result);
      this.renderRevision += 1;
      if (this.activeItemId) this.markItemEdited(this.activeItemId);
      this.pastedBase = original;
      this.selection = { x: 0, y: 0, mask };
      this.selectionToolError = "";
      this.activeTool = "move";
      return true;
    },

    selectFrame(index: number) {
      if (!this.activeAnimation) throw new Error("The selected texture has no animation frames.");
      getFrameRect(this.activeAnimation, index);
      this.activeFrameIndex = index;
    },
    setActiveColor(color: string) {
      this.activeColor = normalizeHex(color);
      if (this.recentColors[0] !== this.activeColor) {
        this.rememberColor(this.activeColor);
      }
    },

    rememberColor(color: string) {
      const normalized = normalizeHex(color);
      this.recentColors = [normalized, ...this.recentColors.filter((entry) => entry !== normalized)].slice(0, 10);
    },

    clearRecentColors() {
      this.recentColors = [];
    },

    loadCustomPalettes() {
      try {
        const saved = window.localStorage.getItem("openpack_palettes");
        this.customPalettes = saved === null ? [] : parsePalettes(saved);
        this.paletteError = "";
      } catch (error) {
        this.paletteError = `Unable to load custom palettes: ${error instanceof Error ? error.message : String(error)}`;
      }
    },

    saveCustomPalette(name: string, colors: readonly string[]): boolean {
      try {
        if (!name.trim() || colors.length === 0) {
          throw new Error("A palette needs a name and at least one color.");
        }
        const palette: ColorPalette = {
          id: `custom-${crypto.randomUUID()}`,
          name: name.trim(),
          colors: [...new Set(colors.map(normalizeHex))],
        };
        const palettes = [...this.customPalettes, palette];
        window.localStorage.setItem("openpack_palettes", JSON.stringify(palettes));
        this.customPalettes = palettes;
        this.paletteError = "";
        return true;
      } catch (error) {
        this.paletteError = `Unable to save custom palette: ${error instanceof Error ? error.message : String(error)}`;
        return false;
      }
    },

    deleteCustomPalette(id: string): boolean {
      try {
        const palettes = this.customPalettes.filter((palette) => palette.id !== id);
        if (palettes.length === this.customPalettes.length) {
          throw new Error("The custom palette no longer exists.");
        }
        window.localStorage.setItem("openpack_palettes", JSON.stringify(palettes));
        this.customPalettes = palettes;
        this.paletteError = "";
        return true;
      } catch (error) {
        this.paletteError = `Unable to delete custom palette: ${error instanceof Error ? error.message : String(error)}`;
        return false;
      }
    },

    initializeDefaultCategories() {
      this.loadTextures(DEFAULT_TEXTURE_PATHS);
    },

    saveProjectLocal(): boolean {
      try {
        window.localStorage.setItem(LOCAL_SAVE_KEY, serializeProject(this));
        this.persistenceError = "";
        return true;
      } catch (error) {
        this.persistenceError = `Unable to save project locally: ${error instanceof Error ? error.message : String(error)}`;
        return false;
      }
    },

    loadProjectLocal(): boolean {
      try {
        const serialized = window.localStorage.getItem(LOCAL_SAVE_KEY);
        if (serialized === null) {
          this.persistenceError = "";
          return true;
        }
        const project = parseProject(serialized);
        void externalEditorServices.get(this)?.stop();
        liveSyncServices.get(this)?.invalidate();
        this.selectionRequestId += 1;
        this.$patch({
          ...project,
          width: project.layers[0].data[0].length,
          height: project.layers[0].data.length,
          pendingItemId: "",
          selectionError: "",
          persistenceError: "",
        });
        this.frameHistories.clear();
        void liveSyncServices.get(this)?.restart();
        return true;
      } catch (error) {
        this.persistenceError = `Unable to restore project locally: ${error instanceof Error ? error.message : String(error)}`;
        return false;
      }
    },

    resizeCanvas(newSize: number) {
      this.resizeCanvasAdvanced(newSize, newSize, "center", true);
    },

    resizeCanvasAdvanced(
      newWidth: number, newHeight: number, anchor: CanvasAnchor, resizeContent: boolean,
      applyToGroup = false,
    ): void | Promise<void> {
      if (applyToGroup && this.activeNumberedGroup) {
        return this.resizeFrameGroup(newWidth, newHeight, anchor, resizeContent);
      }
      const animation = this.activeAnimation;
      const layers = resizeTextureLayers(this.layers, animation, newWidth, newHeight, anchor, resizeContent);
      if (newWidth === this.frameWidth && newHeight === this.frameHeight) {
        return;
      }
      this.saveHistorySnapshot("sheet");
      // Other frames' pixel snapshots no longer match the shared sheet geometry.
      this.clearTextureHistory(this.activeItemId, this.activeHistoryKey);
      this.layers = layers;
      this.width = newWidth * (animation?.columns ?? 1);
      this.height = newHeight * (animation?.rows ?? 1);
      if (this.activeItemId) {
        this.markItemEdited(this.activeItemId);
      }
    },

    async resizeFrameGroup(
      newWidth: number, newHeight: number, anchor: CanvasAnchor, resizeContent: boolean,
    ): Promise<void> {
      if (!this.activeNumberedGroup) throw new Error("The selected texture is not part of a numbered frame group.");
      if (this.pendingItemId) throw new Error("Wait for the active texture to finish loading before resizing its group.");
      if (!Number.isSafeInteger(newWidth) || newWidth <= 0 ||
        !Number.isSafeInteger(newHeight) || newHeight <= 0) {
        throw new RangeError("Canvas width and height must be positive integers.");
      }
      if (!CANVAS_ANCHORS.includes(anchor)) {
        throw new RangeError("Choose one of the nine canvas anchors.");
      }
      const importedPackId = this.importedPackId;
      const frames = this.activeNumberedGroup.frames;
      const requestId = ++this.selectionRequestId;
      this.pendingItemId = this.activeItemId;
      this.selectionError = "";
      try {
        const loaded = await Promise.all(frames.map(async (item) => {
          if (item.id === this.activeItemId) return { item, layers: this.layers };
          if (item.savedLayers) return { item, layers: item.savedLayers };
          const { id, categoryPath } = getTexturePath(item.filePath);
          const texture = DEFAULT_TEXTURE_BY_PATH.get(`${categoryPath}/${id}.png`);
          const width = importedPackId ? item.sourceWidth : texture?.width ?? 16;
          const height = importedPackId ? item.sourceHeight : texture?.height ?? 16;
          if (!width || !height) throw new Error(`The original texture dimensions for "${item.name}" are unavailable.`);
          const url = importedPackId
            ? URL.createObjectURL(await getSourceTextureBlob(importedPackId, item.filePath))
            : `/vanilla_base/${categoryPath}/${id}.png`;
          let data;
          try {
            data = width === height
              ? await parsePngToGrid(url, width)
              : await parsePngToGrid(url, width, height);
          } finally {
            if (importedPackId) URL.revokeObjectURL(url);
          }
          return {
            item,
            layers: [{
              id: "layer-0",
              name: importedPackId ? "Imported original" : "Vanilla Base",
              visible: true,
              data,
            }],
          };
        }));
        if (requestId !== this.selectionRequestId) return;
        const resized = loaded.map(({ item, layers }) => ({
          item,
          layers: layers.map((layer) => ({
            ...layer,
            data: resizeContent
              ? resizeLayerNearestNeighbor(layer.data, newWidth, newHeight)
              : resizeLayer(layer.data, newWidth, newHeight, anchor, false),
          })),
        }));
        if (loaded.every(({ layers }) =>
          layers.every((layer) =>
            layer.data.length === newHeight && layer.data[0].length === newWidth))) {
          return;
        }
        const snapshot: HistorySnapshot = {
          scope: "group",
          activeLayerIndex: this.activeLayerIndex,
          frames: loaded.map(({ item, layers }) => ({
            id: item.id,
            layers,
            edited: item.edited,
          })),
        };
        for (const { item } of resized) this.clearTextureHistory(item.id);
        for (const { item } of resized) {
          this.frameHistories.set(historyKey(item.id, 0), {
            undo: [JSON.stringify(snapshot)],
            redo: [],
          });
        }
        resized.forEach(({ item, layers }) => {
          item.edited = true;
          if (item.id === this.activeItemId) {
            this.layers = JSON.parse(JSON.stringify(layers));
            delete item.savedLayers;
          } else {
            item.savedLayers = JSON.parse(JSON.stringify(layers));
          }
        });
        this.width = newWidth;
        this.height = newHeight;
        this.renderRevision += 1;
      } catch (error) {
        if (requestId === this.selectionRequestId) {
          this.selectionError = error instanceof Error ? error.message : String(error);
        }
        throw error;
      } finally {
        if (requestId === this.selectionRequestId) this.pendingItemId = "";
      }
    },

    // Capture before mutation: the current state becomes the redo target on undo.
    saveHistorySnapshot(scope: HistorySnapshot["scope"] = "frame", outputLayerId?: string) {
      let history = this.frameHistories.get(this.activeHistoryKey);
      if (!history) {
        history = { undo: [], redo: [] };
        this.frameHistories.set(this.activeHistoryKey, history);
      }
      history.undo.push(this.captureHistorySnapshot(scope, outputLayerId));
      history.redo.length = 0;
      if (history.undo.length > HISTORY_LIMIT) history.undo.shift();
    },

    clearTextureHistory(textureId: string, exceptKey?: string) {
      for (const key of this.frameHistories.keys()) {
        const [id]: [string, number] = JSON.parse(key);
        if (id === textureId && key !== exceptKey) this.frameHistories.delete(key);
      }
    },

    captureHistorySnapshot(scope: HistorySnapshot["scope"], outputLayerId?: string): string {
      if (scope === "external-frame") {
        if (!outputLayerId) throw new Error("External frame history requires an output layer.");
        return JSON.stringify({
          scope, layers: frameLayers(toRaw(this.layers), this.frameRect), outputLayerId,
          activeLayerIndex: this.activeLayerIndex,
        });
      }
      if (scope === "group") {
        const group = this.activeNumberedGroup;
        if (!group) throw new Error("The selected texture is not part of a numbered frame group.");
        const snapshot: HistorySnapshot = {
          scope,
          activeLayerIndex: this.activeLayerIndex,
          frames: group.frames.map((item) => ({
            id: item.id,
            layers: item.id === this.activeItemId ? this.layers : item.savedLayers,
            edited: item.edited,
          })),
        };
        return JSON.stringify(snapshot);
      }
      if (scope === "texture") {
        const item = this.categories.flatMap(({ items }) => items).find(({ id }) => id === this.activeItemId);
        if (!item) throw new Error("The selected texture does not exist.");
        const snapshot: HistorySnapshot = {
          scope,
          layers: this.layers,
          edited: item.edited,
          activeLayerIndex: this.activeLayerIndex,
        };
        return JSON.stringify(snapshot);
      }
      const snapshot: HistorySnapshot = {
        scope,
        layers: scope === "frame" && this.activeAnimation
          ? frameLayers(toRaw(this.layers), this.frameRect)
          : this.layers,
      };
      return JSON.stringify(snapshot);
    },

    restoreHistorySnapshot(snapshot: HistorySnapshot) {
      if (snapshot.scope === "group") {
        for (const frame of snapshot.frames) {
          const item = this.categories.flatMap(({ items }) => items).find(({ id }) => id === frame.id);
          if (!item) continue;
          item.edited = frame.edited;
          if (frame.id === this.activeItemId) {
            if (!frame.layers) throw new Error("The active group frame is missing its pixel history.");
            this.layers = frame.layers;
            this.width = frame.layers[0].data[0].length;
            this.height = frame.layers[0].data.length;
            delete item.savedLayers;
          } else if (frame.edited && frame.layers) {
            item.savedLayers = frame.layers;
          } else {
            delete item.savedLayers;
          }
        }
      } else if ((snapshot.scope === "frame" || snapshot.scope === "external-frame") && this.activeAnimation) {
        // Layers are sheet-wide; pixel undo must not replace neighboring cells
        // or roll back subsequent shared layer settings.
        const framesById = new Map(snapshot.layers.map((layer) => [layer.id, layer]));
        this.layers = this.layers.map((layer) => {
          const frame = framesById.get(layer.id);
          const data = layer.data.map((row) => [...row]);
          if (frame) writeFrame(data, this.frameRect, frame.data);
          else if (snapshot.scope === "external-frame" && layer.id === snapshot.outputLayerId) {
            writeFrame(data, this.frameRect, Array.from({ length: this.frameHeight }, () =>
              Array<PixelColor>(this.frameWidth).fill(null)));
          }
          return { ...layer, data };
        });
      } else if (snapshot.scope === "layers" && this.activeAnimation) {
        const currentById = new Map(this.layers.map((layer) => [layer.id, layer]));
        this.layers = snapshot.layers.map((layer) => ({
          ...layer,
          data: (currentById.get(layer.id)?.data ?? layer.data).map((row) => [...row]),
        }));
      } else {
        const dimensionsChanged = this.width !== snapshot.layers[0].data[0].length ||
          this.height !== snapshot.layers[0].data.length;
        if (dimensionsChanged || snapshot.scope === "texture") {
          this.clearTextureHistory(this.activeItemId, this.activeHistoryKey);
        }
        this.layers = snapshot.layers;
        this.width = snapshot.layers[0].data[0].length;
        this.height = snapshot.layers[0].data.length;
      }
      if (snapshot.scope === "texture" || snapshot.scope === "group" || snapshot.scope === "external-frame") {
        this.activeLayerIndex = snapshot.activeLayerIndex;
      }
      this.activeLayerIndex = Math.max(0, Math.min(this.activeLayerIndex, this.layers.length - 1));
      this.clearSelection();
      this.renderRevision += 1;
      if (snapshot.scope === "group") {
        // Frame states and edited flags are restored atomically above.
      } else if (snapshot.scope === "texture") {
        const item = this.categories.flatMap(({ items }) => items).find(({ id }) => id === this.activeItemId);
        if (!item) throw new Error("The selected texture does not exist.");
        item.edited = snapshot.edited;
        delete item.savedLayers;
      } else if (this.activeItemId) {
        this.markItemEdited(this.activeItemId);
      }
    },

    undo() {
      if (this.pendingItemId) return;
      const snapshot = this.historyStack.at(-1);
      if (snapshot === undefined) {
        return;
      }

      const parsed: HistorySnapshot = JSON.parse(snapshot);
      if (parsed.scope === "group") {
        const current = this.captureHistorySnapshot("group");
        for (const frame of parsed.frames) {
          this.frameHistories.set(historyKey(frame.id, 0), { undo: [], redo: [current] });
        }
      } else {
        this.redoStack.push(this.captureHistorySnapshot(parsed.scope,
          parsed.scope === "external-frame" ? parsed.outputLayerId : undefined));
        if (this.redoStack.length > HISTORY_LIMIT) {
          this.redoStack.shift();
        }
        this.historyStack.pop();
      }
      this.restoreHistorySnapshot(parsed);
    },

    redo() {
      if (this.pendingItemId) return;
      const snapshot = this.redoStack.at(-1);
      if (snapshot === undefined) {
        return;
      }

      const parsed: HistorySnapshot = JSON.parse(snapshot);
      if (parsed.scope === "group") {
        const current = this.captureHistorySnapshot("group");
        for (const frame of parsed.frames) {
          this.frameHistories.set(historyKey(frame.id, 0), { undo: [current], redo: [] });
        }
      } else {
        this.historyStack.push(this.captureHistorySnapshot(parsed.scope,
          parsed.scope === "external-frame" ? parsed.outputLayerId : undefined));
        if (this.historyStack.length > HISTORY_LIMIT) {
          this.historyStack.shift();
        }
        this.redoStack.pop();
      }
      this.restoreHistorySnapshot(parsed);
    },

    addLayer() {
      const layer: Layer = {
        id: crypto.randomUUID(),
        name: `Layer ${this.layers.length + 1}`,
        visible: true,
        data: Array.from({ length: this.height }, () => Array<null>(this.width).fill(null)),
      };
      this.saveHistorySnapshot("layers");
      this.layers.push(layer);
      this.activeLayerIndex = this.layers.length - 1;
      if (this.activeItemId) {
        this.markItemEdited(this.activeItemId);
      }
    },

    deleteLayer(index: number) {
      if (!Number.isInteger(index) || index < 0 || index >= this.layers.length) {
        throw new RangeError("Layer index is out of bounds.");
      }
      if (this.layers.length === 1) {
        return;
      }
      this.saveHistorySnapshot("layers");
      this.layers.splice(index, 1);
      if (index < this.activeLayerIndex) {
        this.activeLayerIndex -= 1;
      }
      this.activeLayerIndex = Math.min(this.activeLayerIndex, this.layers.length - 1);
      if (this.activeItemId) {
        this.markItemEdited(this.activeItemId);
      }
    },

    moveLayer(fromIndex: number, toIndex: number) {
      for (const index of [fromIndex, toIndex]) {
        if (!Number.isInteger(index) || index < 0 || index >= this.layers.length) {
          throw new RangeError("Layer index is out of bounds.");
        }
      }
      if (fromIndex === toIndex) {
        return;
      }
      const activeId = this.layers[this.activeLayerIndex].id;
      this.saveHistorySnapshot("layers");
      const [layer] = this.layers.splice(fromIndex, 1);
      this.layers.splice(toIndex, 0, layer);
      this.activeLayerIndex = this.layers.findIndex(({ id }) => id === activeId);
      if (this.activeItemId) {
        this.markItemEdited(this.activeItemId);
      }
    },

    toggleLayerVisibility(index: number) {
      if (!Number.isInteger(index) || index < 0 || index >= this.layers.length) {
        throw new RangeError("Layer index is out of bounds.");
      }
      this.saveHistorySnapshot("layers");
      this.layers[index].visible = !this.layers[index].visible;
      if (this.activeItemId) {
        this.markItemEdited(this.activeItemId);
      }
    },

    setLayerOpacity(index: number, opacity: number, saveHistory = true) {
      if (!Number.isInteger(index) || index < 0 || index >= this.layers.length) {
        throw new RangeError("Layer index is out of bounds.");
      }
      if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
        throw new RangeError("Layer opacity must be between 0 and 1.");
      }
      if ((this.layers[index].opacity ?? 1) === opacity) return;
      if (saveHistory) this.saveHistorySnapshot("layers");
      this.layers[index].opacity = opacity;
      if (this.activeItemId) this.markItemEdited(this.activeItemId);
    },

    loadTextures(filePaths: readonly string[]) {
      void externalEditorServices.get(this)?.stop();
      liveSyncServices.get(this)?.invalidate();
      this.liveSync = initialLiveSyncState();
      this.exportPresetId = "1.21";
      this.customFormatMode = "legacy";
      this.customMinFormat = 65;
      this.customMaxFormat = 69;
      this.selectionRequestId += 1;
      this.pendingItemId = "";
      this.selectionError = "";
      this.packIconDataUrl = null;
      this.activeItemId = "";
      this.layers = [{ id: "layer-0", name: "Layer 1", visible: true, data: initGrid(16) }];
      this.width = 16;
      this.height = 16;
      this.activeLayerIndex = 0;
      this.activeFrameIndex = 0;
      this.frameHistories.clear();
      this.importedPackId = null;
      this.categories = sortTextures(filePaths).map(({ category, files }) => ({
        id: getCategoryId(category),
        name: category,
        items: files.map((filePath) => ({
          id: filePath,
          name: getFilename(filePath),
          filePath,
          edited: false,
        })),
      }));

    },

    async selectItem(itemId: string): Promise<void> {
      const requestId = ++this.selectionRequestId;
      const importedPackId = this.importedPackId;
      this.pendingItemId = "";
      this.selectionError = "";
      if (itemId === this.activeItemId) {
        return;
      }
      this.pendingItemId = itemId;
      try {
        const items = this.categories.flatMap(({ items }) => items);
        const next = items.find(({ id }) => id === itemId);
        if (!next) {
          throw new Error(`Texture "${itemId}" does not exist.`);
        }
        let layers: Layer[];
        if (next.savedLayers) {
          layers = JSON.parse(JSON.stringify(next.savedLayers));
        } else {
          const { id, categoryPath } = getTexturePath(next.filePath);
          const texture = DEFAULT_TEXTURE_BY_PATH.get(`${categoryPath}/${id}.png`);
          const width = importedPackId ? next.sourceWidth : texture?.width ?? 16;
          const height = importedPackId ? next.sourceHeight : texture?.height ?? 16;
          if (!width || !height) throw new Error(`The original texture dimensions for "${next.name}" are unavailable.`);
          const url = importedPackId
            ? URL.createObjectURL(await getSourceTextureBlob(importedPackId, next.filePath))
            : `/vanilla_base/${categoryPath}/${id}.png`;
          let data;
          try {
            data = width === height
              ? await parsePngToGrid(url, width)
              : await parsePngToGrid(url, width, height);
          } finally {
            if (importedPackId) URL.revokeObjectURL(url);
          }
          layers = [{
            id: "layer-0",
            name: importedPackId ? "Imported original" : "Vanilla Base",
            visible: true,
            data,
          }];
        }
        getTextureAnimation(
          next.filePath, layers[0].data[0].length, layers[0].data.length,
          importedPackId ? next.metadata ?? null : undefined,
          next.sourceWidth, next.sourceHeight,
        );
        // A newer selection or pack reload supersedes this result.
        if (requestId !== this.selectionRequestId) {
          return;
        }
        const current = items.find(({ id }) => id === this.activeItemId);
        if (current?.edited) {
          current.savedLayers = JSON.parse(JSON.stringify(this.layers));
        }
        this.activeItemId = itemId;
        this.layers = layers;
        // The active stack owns the data until this edited texture is left again.
        delete next.savedLayers;
        this.width = this.layers[0]?.data[0]?.length ?? 16;
        this.height = this.layers[0]?.data.length ?? 16;
        this.activeLayerIndex = 0;
        this.activeFrameIndex = 0;
      } catch (error) {
        if (requestId !== this.selectionRequestId) {
          return;
        }
        this.selectionError = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        if (requestId === this.selectionRequestId) {
          this.pendingItemId = "";
        }
      }
    },

    markItemEdited(itemId: string) {
      for (const category of this.categories) {
        const item = category.items.find(({ id }) => id === itemId);

        if (item) {
          item.edited = true;
          return;
        }
      }
    },
  },
});

const initializedStores = new WeakSet<ReturnType<typeof definePackStore>>();

export const usePackStore = Object.assign(
  (...args: Parameters<typeof definePackStore>) => {
    const store = definePackStore(...args);
    if (initializedStores.has(store) || typeof window === "undefined") {
      return store;
    }
    initializedStores.add(store);
    let canSave = store.loadProjectLocal();
    store.loadCustomPalettes();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scope = effectScope(true);
    const flushSave = () => {
      clearTimeout(timer);
      timer = undefined;
      if (canSave) {
        store.saveProjectLocal();
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        flushSave();
      }
    };
    scope.run(() => {
      watch(() => store.activeColor, (color) => store.rememberColor(color), { flush: "sync" });
      const scheduleSave = () => {
        canSave = true;
        clearTimeout(timer);
        timer = setTimeout(flushSave, 1000);
      };
      // Traverse pixel data once per mutation batch, shared by all preview consumers.
      watch(() => store.layers, () => {
        store.renderRevision += 1;
        scheduleSave();
      }, { deep: true, flush: "post" });
      // Asset metadata must not be traversed again for every brush movement.
      watch(() => store.categories, scheduleSave, { deep: true, flush: "post" });
      watch(
        () => [
          store.packName, store.packDescription, store.packFormat, store.packIconDataUrl,
          store.exportPresetId, store.customFormatMode, store.customMinFormat, store.customMaxFormat,
          store.liveSync.enabled, store.liveSync.folderPath,
          store.activeItemId, store.activeLayerIndex, store.activeFrameIndex, store.onionSkinRange, store.renderRevision,
        ],
        scheduleSave,
        { flush: "post" },
      );
    });
    const liveSyncService = createLiveSyncService(store);
    liveSyncServices.set(store, liveSyncService);
    const externalEditorService = createExternalEditorService(store);
    externalEditorServices.set(store, externalEditorService);
    window.addEventListener("pagehide", flushSave);
    window.addEventListener("beforeunload", flushSave);
    document.addEventListener("visibilitychange", handleVisibility);
    const dispose = store.$dispose.bind(store);
    store.$dispose = () => {
      clearTimeout(timer);
      scope.stop();
      liveSyncService.dispose();
      liveSyncServices.delete(store);
      externalEditorService.dispose();
      externalEditorServices.delete(store);
      window.removeEventListener("pagehide", flushSave);
      window.removeEventListener("beforeunload", flushSave);
      document.removeEventListener("visibilitychange", handleVisibility);
      initializedStores.delete(store);
      dispose();
    };
    return store;
  },
  { $id: definePackStore.$id },
);
