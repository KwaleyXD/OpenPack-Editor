import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePackStore } from "./packState";
import { parsePngToGrid } from "../engine/imageLoader";
import type { PixelColor } from "../engine/canvasEngine";

vi.mock("../engine/imageLoader", () => ({ parsePngToGrid: vi.fn() }));

describe("resetting a texture", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    vi.mocked(parsePngToGrid).mockReset();
    vi.mocked(parsePngToGrid).mockImplementation(async (_url, width, height = width) =>
      Array.from({ length: height }, () => Array<PixelColor>(width).fill("#123456")));
  });
  afterEach(() => {
    usePackStore().$dispose();
    localStorage.clear();
  });

  it("restores original pixels, layers and dimensions and removes only that edit from export and autosave", async () => {
    const store = usePackStore();
    store.loadTextures(["item/clock_00.png", "item/clock_01.png"]);
    await store.selectItem("item/clock_01.png");
    store.layers[0].data[0][0] = "#abcdef";
    store.markItemEdited(store.activeItemId);
    await store.selectItem("item/clock_00.png");
    store.resizeCanvasAdvanced(32, 32, "top-left", true);
    store.addLayer();
    store.layers[1].data[0][0] = "#ffffff";
    expect(await store.resetActiveTexture("item/clock_00.png")).toBe(true);
    expect([store.width, store.height, store.layers.length]).toEqual([16, 16, 1]);
    expect(store.layers[0].data[0][0]).toBe("#123456");
    expect(store.historyStack).toHaveLength(3);
    expect(store.getEditedItems().map(({ id }) => id)).toEqual(["clock_01"]);
    expect(store.categoryProgress("misc-tools").completed).toBe(1);
    expect(store.saveProjectLocal()).toBe(true);
    expect(store.loadProjectLocal()).toBe(true);
    expect(store.getEditedItems().map(({ id }) => id)).toEqual(["clock_01"]);
    await store.selectItem("item/clock_01.png");
    expect(store.layers[0].data[0][0]).toBe("#abcdef");
    await store.selectItem("item/clock_00.png");
    expect(store.layers[0].data[0][0]).toBe("#123456");
  });

  it("resets the entire animated sprite sheet and returns to the first frame", async () => {
    const store = usePackStore();
    store.loadTextures(["block/lantern.png"]);
    await store.selectItem("block/lantern.png");
    store.saveHistorySnapshot();
    store.layers[0].data[32][0] = "#ffffff";
    store.markItemEdited(store.activeItemId);
    store.selectFrame(2);
    store.setLayerOpacity(0, 0.5);
    store.undo();
    expect(await store.resetActiveTexture(store.activeItemId)).toBe(true);
    expect(store.activeFrameIndex).toBe(0);
    expect([store.width, store.height]).toEqual([16, 48]);
    expect(store.layers[0].data[32][0]).toBe("#123456");
    expect(store.getEditedItems()).toEqual([]);
    expect(store.frameHistories.size).toBe(1);
    expect([store.canUndo, store.canRedo]).toEqual([true, false]);
  });

  it.each(["block/stone.png", "block/lantern.png"])(
    "undoes and redoes a complete reset of %s without sharing snapshots", async (itemId) => {
      const store = usePackStore();
      store.loadTextures([itemId, "item/apple.png"]);
      await store.selectItem(itemId);
      store.resizeCanvasAdvanced(32, 24, "top-left", false);
      store.addLayer();
      store.layers[0].name = "Edited base";
      store.layers[0].visible = false;
      store.layers[0].opacity = 0.35;
      store.layers[0].data[0][0] = "#abcdef80";
      store.layers[1].name = "Paint";
      store.layers[1].opacity = 0.6;
      if (store.activeAnimation) store.selectFrame(2);
      store.saveHistorySnapshot();
      store.layers[1].data[store.frameRect.y][3] = "#ffffff";
      const editedLayers = JSON.stringify(store.layers);
      const originalLayers = store.layers;
      const editedDimensions = [store.width, store.height];

      expect(await store.resetActiveTexture(itemId)).toBe(true);
      const resetLayers = JSON.stringify(store.layers);
      const resetDimensions = [store.width, store.height];
      expect(store.activeFrameIndex).toBe(0);
      expect(store.getEditedItems()).toEqual([]);
      originalLayers[0].name = "Mutated after reset";
      originalLayers[1].data[0][0] = "#000000";

      store.undo();
      expect(JSON.stringify(store.layers)).toBe(editedLayers);
      expect([store.width, store.height]).toEqual(editedDimensions);
      expect(store.activeLayerIndex).toBe(1);
      expect(store.layers).not.toBe(originalLayers);
      expect(store.getEditedItems()).toHaveLength(1);
      if (store.activeAnimation) {
        store.selectFrame(2);
        expect([store.canUndo, store.canRedo]).toEqual([false, false]);
        store.selectFrame(0);
      }

      await store.selectItem("item/apple.png");
      await store.selectItem(itemId);
      store.redo();
      expect(JSON.stringify(store.layers)).toBe(resetLayers);
      expect([store.width, store.height]).toEqual(resetDimensions);
      expect(store.activeLayerIndex).toBe(0);
      expect(store.getEditedItems()).toEqual([]);
      expect(store.categories.flatMap(({ items }) => items).find(({ id }) => id === itemId)?.edited).toBe(false);
      store.undo();
      expect(JSON.stringify(store.layers)).toBe(editedLayers);
    },
  );

  it("keeps earlier brush history, clears redo on reset and respects the 40-step limit", async () => {
    const store = usePackStore();
    store.loadTextures(["block/stone.png"]);
    await store.selectItem("block/stone.png");
    for (let step = 0; step < 41; step++) {
      store.saveHistorySnapshot();
      store.layers[0].data[0][0] = `#${(step + 1).toString(16).padStart(6, "0")}`;
    }
    store.markItemEdited(store.activeItemId);
    store.undo();
    const previousUndo = [...store.historyStack];
    expect(store.canRedo).toBe(true);
    await store.resetActiveTexture(store.activeItemId);
    expect(store.historyStack).toHaveLength(40);
    expect(store.historyStack.slice(0, -1)).toEqual(previousUndo);
    expect(store.canRedo).toBe(false);
    store.undo();
    expect(store.layers[0].data[0][0]).toBe("#000028");
    store.undo();
    expect(store.layers[0].data[0][0]).toBe("#000027");
    store.redo();
    store.redo();
    expect(store.layers[0].data[0][0]).toBe("#123456");
    expect(store.getEditedItems()).toEqual([]);
    await store.resetActiveTexture(store.activeItemId);
    expect(store.historyStack).toHaveLength(40);
  });

  it("drops the oldest step when resetting a texture with a full undo stack", async () => {
    const store = usePackStore();
    store.loadTextures(["block/stone.png"]);
    await store.selectItem("block/stone.png");
    for (let step = 0; step < 40; step++) store.setLayerOpacity(0, step / 40);
    const previousUndo = [...store.historyStack];
    await store.resetActiveTexture(store.activeItemId);
    expect(store.historyStack).toHaveLength(40);
    expect(store.historyStack.slice(0, -1)).toEqual(previousUndo.slice(1));
  });

  it("leaves clean textures and their undo/redo stacks unchanged without loading defaults", async () => {
    const store = usePackStore();
    store.loadTextures(["block/stone.png"]);
    await store.selectItem("block/stone.png");
    const loads = vi.mocked(parsePngToGrid).mock.calls.length;
    expect(await store.resetActiveTexture(store.activeItemId)).toBe(false);
    expect(store.frameHistories.size).toBe(0);
    store.setLayerOpacity(0, 0.5);
    await store.resetActiveTexture(store.activeItemId);
    const undo = [...store.historyStack], redo = [...store.redoStack];
    expect(await store.resetActiveTexture(store.activeItemId)).toBe(false);
    expect(store.historyStack).toEqual(undo);
    expect(store.redoStack).toEqual(redo);
    expect(parsePngToGrid).toHaveBeenCalledTimes(loads + 1);
  });

  it("preserves edits when the default cannot load or is unavailable", async () => {
    const store = usePackStore();
    store.loadTextures(["block/stone.png", "item/missing.png"]);
    await store.selectItem("block/stone.png");
    store.layers[0].data[0][0] = "#abcdef";
    store.markItemEdited(store.activeItemId);
    store.setLayerOpacity(0, 0.5);
    store.undo();
    const undo = [...store.historyStack], redo = [...store.redoStack];
    vi.mocked(parsePngToGrid).mockRejectedValueOnce(new Error("Missing PNG"));
    await expect(store.resetActiveTexture(store.activeItemId)).rejects.toThrow("Missing PNG");
    expect(store.layers[0].data[0][0]).toBe("#abcdef");
    expect(store.getEditedItems()).toHaveLength(1);
    expect(store.pendingItemId).toBe("");
    expect(store.historyStack).toEqual(undo);
    expect(store.redoStack).toEqual(redo);
    await store.selectItem("item/missing.png");
    store.markItemEdited(store.activeItemId);
    await expect(store.resetActiveTexture(store.activeItemId)).rejects.toThrow("No Minecraft default");
    expect(store.getEditedItems()).toHaveLength(2);
  });

  it("does not discard edits made while the default is loading", async () => {
    const store = usePackStore();
    store.loadTextures(["block/stone.png"]);
    await store.selectItem("block/stone.png");
    store.markItemEdited(store.activeItemId);
    let resolve!: (data: PixelColor[][]) => void;
    vi.mocked(parsePngToGrid).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const reset = store.resetActiveTexture(store.activeItemId);
    store.layers[0].data[0][0] = "#abcdef";
    resolve(Array.from({ length: 16 }, () => Array<PixelColor>(16).fill("#123456")));
    await expect(reset).rejects.toThrow("changed while its default was loading");
    expect(store.layers[0].data[0][0]).toBe("#abcdef");
    expect(store.getEditedItems()).toHaveLength(1);
  });

  it("does not apply a stale reset after selecting another texture", async () => {
    const store = usePackStore();
    store.loadTextures(["block/stone.png", "block/dirt.png"]);
    await store.selectItem("block/stone.png");
    store.layers[0].data[0][0] = "#abcdef";
    store.markItemEdited(store.activeItemId);
    let resolve!: (data: PixelColor[][]) => void;
    vi.mocked(parsePngToGrid).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const reset = store.resetActiveTexture(store.activeItemId);
    await store.selectItem("block/dirt.png");
    resolve(Array.from({ length: 16 }, () => Array<PixelColor>(16).fill("#123456")));
    expect(await reset).toBe(false);
    expect(store.activeItemId).toBe("block/dirt.png");
    expect(store.getEditedItems()[0].layers[0].data[0][0]).toBe("#abcdef");
  });
});
