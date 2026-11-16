import { createPinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePackStore } from "./packState";
import { parsePngToGrid } from "../engine/imageLoader";
import { parseProject } from "./projectPersistence";

vi.mock("../engine/imageLoader", () => ({
  parsePngToGrid: vi.fn(async (_url: string, width: number, height = width) =>
    Array.from({ length: height }, () => Array<null>(width).fill(null))),
}));

describe("animation persistence and category migration", () => {
  const stores: ReturnType<typeof usePackStore>[] = [];
  function createStore() {
    const store = usePackStore(createPinia());
    stores.push(store);
    return store;
  }
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    stores.splice(0).forEach((store) => store.$dispose());
    vi.mocked(parsePngToGrid).mockClear();
    localStorage.clear();
  });

  it.each(["sprite sheet", "numbered items"])("preserves independent undo and redo across frames and textures for %s", async (kind) => {
    const store = createStore();
    const ids = kind === "sprite sheet" ? ["block/lantern.png"] : ["item/clock_00.png", "item/clock_01.png"];
    store.loadTextures([...ids, "block/stone.png"]);
    async function select(index: number) {
      await store.selectItem(ids[index] ?? ids[0]);
      if (kind === "sprite sheet") store.selectFrame(index);
    }
    function paint(color: string) {
      store.saveHistorySnapshot();
      const { x, y } = store.frameRect;
      store.layers[0].data[y][x] = color;
      store.markItemEdited(store.activeItemId);
    }
    await select(0);
    paint("#111111");
    paint("#222222");
    store.undo();
    const firstUndo = [...store.historyStack], firstRedo = [...store.redoStack];

    await select(1);
    expect([store.canUndo, store.canRedo]).toEqual([false, false]);
    paint("#aaaaaa");
    paint("#bbbbbb");
    store.undo();
    const secondUndo = [...store.historyStack], secondRedo = [...store.redoStack];
    await store.selectItem("block/stone.png");
    expect([store.canUndo, store.canRedo]).toEqual([false, false]);
    await select(0);
    expect([store.canUndo, store.canRedo]).toEqual([true, true]);
    expect(store.historyStack).toEqual(firstUndo);
    expect(store.redoStack).toEqual(firstRedo);
    expect(store.frameLayers[0].data[0][0]).toBe("#111111");
    store.undo();
    expect(store.frameLayers[0].data[0][0]).toBeNull();
    store.redo();
    paint("#333333");
    expect(store.canRedo).toBe(false);

    await select(1);
    expect(store.historyStack).toEqual(secondUndo);
    expect(store.redoStack).toEqual(secondRedo);
    expect(store.frameLayers[0].data[0][0]).toBe("#aaaaaa");
    store.redo();
    expect(store.frameLayers[0].data[0][0]).toBe("#bbbbbb");
    await select(0);
    expect(store.frameLayers[0].data[0][0]).toBe("#333333");
  });

  it("bounds each frame independently at 40 isolated snapshots", async () => {
    const store = createStore();
    store.loadTextures(["block/lantern.png"]);
    await store.selectItem("block/lantern.png");
    for (const index of [0, 1]) {
      store.selectFrame(index);
      for (let step = 0; step < 45; step++) {
        store.saveHistorySnapshot();
        store.layers[0].data[store.frameRect.y][0] = `#${(step + 1).toString(16).padStart(6, "0")}`;
      }
    }
    for (const index of [0, 1]) {
      store.selectFrame(index);
      expect(store.historyStack).toHaveLength(40);
      for (let step = 0; step < 40; step++) store.undo();
      expect(store.frameLayers[0].data[0][0]).toBe("#000005");
      expect(store.canUndo).toBe(false);
      expect(store.redoStack).toHaveLength(40);
      for (let step = 0; step < 40; step++) store.redo();
      expect(store.frameLayers[0].data[0][0]).toBe("#00002d");
    }
  });

  it("retains shared layer snapshots without reverting other frames' later pixels", async () => {
    const store = createStore();
    store.loadTextures(["block/lantern.png", "block/stone.png"]);
    await store.selectItem("block/lantern.png");
    store.addLayer();
    store.layers[1].data[0][0] = "#abcdef";
    store.setLayerOpacity(1, 0.4);
    store.toggleLayerVisibility(0);
    const undo = [...store.historyStack];
    store.selectFrame(1);
    store.saveHistorySnapshot();
    store.layers[1].data[16][0] = "#123456";
    await store.selectItem("block/stone.png");
    await store.selectItem("block/lantern.png");
    expect(store.historyStack).toEqual(undo);
    store.undo();
    expect(store.layers[0].visible).toBe(true);
    store.undo();
    expect(store.layers[1].opacity ?? 1).toBe(1);
    expect(store.layers[1].data[0][0]).toBe("#abcdef");
    expect(store.layers[1].data[16][0]).toBe("#123456");
    store.redo();
    store.redo();
    expect(store.layers[0].visible).toBe(false);
    expect(store.layers[1].opacity).toBe(0.4);
    store.selectFrame(1);
    store.undo();
    expect(store.layers[1].data[16][0]).toBeNull();
    expect(store.layers[1].data[0][0]).toBe("#abcdef");
    expect(store.layers[1].opacity).toBe(0.4);
    expect(store.layers[0].visible).toBe(false);
  });

  it("keys repeated and out-of-order playback entries by physical cell", async () => {
    const store = createStore();
    store.loadTextures(["item/custom.png"]);
    store.importedPackId = "test-pack";
    const item = store.categories[0].items[0];
    item.metadata = '{"animation":{"width":1,"height":1,"frames":[1,0,1]}}';
    item.sourceWidth = 2;
    item.sourceHeight = 1;
    item.savedLayers = [{ id: "base", name: "Base", visible: true, data: [[null, null]] }];
    await store.selectItem(item.id);
    store.saveHistorySnapshot();
    store.layers[0].data[0][1] = "#abcdef";
    store.selectFrame(1);
    expect(store.canUndo).toBe(false);
    store.selectFrame(2);
    expect(store.canUndo).toBe(true);
    store.undo();
    expect(store.layers[0].data).toEqual([[null, null]]);
    store.selectFrame(0);
    expect(store.canRedo).toBe(true);
    store.redo();
    expect(store.layers[0].data).toEqual([[null, "#abcdef"]]);
  });

  it("cleans geometry-incompatible histories on shared resize and all histories on project replacement", async () => {
    const store = createStore();
    store.loadTextures(["block/lantern.png", "block/stone.png"]);
    await store.selectItem("block/stone.png");
    store.setLayerOpacity(0, 0.5);
    await store.selectItem("block/lantern.png");
    store.saveHistorySnapshot();
    store.selectFrame(1);
    store.resizeCanvas(32);
    store.selectFrame(0);
    expect([store.canUndo, store.canRedo]).toEqual([false, false]);
    store.selectFrame(1);
    store.undo();
    expect([store.frameWidth, store.frameHeight]).toEqual([16, 16]);
    await store.selectItem("block/stone.png");
    expect(store.canUndo).toBe(true);
    store.saveProjectLocal();
    expect(store.loadProjectLocal()).toBe(true);
    expect(store.frameHistories.size).toBe(0);
    store.saveHistorySnapshot();
    store.loadTextures(["block/dirt.png"]);
    expect(store.frameHistories.size).toBe(0);
  });

  it("regroups an existing save without losing edited sheets or the selected frame", async () => {
    const store = createStore();
    store.loadTextures(["block/lantern.png", "block/oak_log_top.png", "item/iron_ingot.png"]);
    await store.selectItem("block/lantern.png");
    store.layers[0].data[32][0] = "#abcdef";
    store.markItemEdited(store.activeItemId);
    store.selectFrame(2);
    store.saveProjectLocal();
    const saved = JSON.parse(localStorage.getItem("openpack_save")!);
    saved.categories = [{ id: "old-other", name: "Old Other", items: saved.categories.flatMap((category: { items: unknown[] }) => category.items) }];
    localStorage.setItem("openpack_save", JSON.stringify(saved));
    const restored = createStore();
    expect(restored.persistenceError).toBe("");
    expect(restored.activeFrameIndex).toBe(2);
    expect(restored.frameLayers[0].data[0][0]).toBe("#abcdef");
    expect(restored.categories.map(({ name }) => name)).toEqual(["Decor & Storage", "Wood & Logs", "Ores"]);
    expect(restored.getEditedItems()[0]).toMatchObject({ width: 16, height: 48 });
    expect(restored.getEditedItems()[0].layers[0].data[32][0]).toBe("#abcdef");
  });

  it("resolves animation metadata by file path even when an asset uses a different ID", async () => {
    const store = createStore();
    store.loadTextures(["block/lantern.png"]);
    store.categories[0].items[0].id = "custom-animation-id";
    await store.selectItem("custom-animation-id");
    store.selectFrame(2);
    expect(store.frameRect.y).toBe(32);
    store.saveProjectLocal();
    const restored = createStore();
    expect(restored.activeItemId).toBe("custom-animation-id");
    expect(restored.activeFrameIndex).toBe(2);
    expect(restored.frameHeight).toBe(16);
    expect(restored.persistenceError).toBe("");
  });

  it("opens legacy saves at the first animation frame and rejects out-of-range frame selection", async () => {
    const store = createStore();
    store.loadTextures(["block/lantern.png"]);
    await store.selectItem("block/lantern.png");
    store.saveProjectLocal();
    const saved = JSON.parse(localStorage.getItem("openpack_save")!);
    delete saved.activeFrameIndex;
    expect(parseProject(JSON.stringify(saved)).activeFrameIndex).toBe(0);
    saved.activeFrameIndex = 99;
    expect(() => parseProject(JSON.stringify(saved))).toThrow("invalid selected animation frame");
    expect(() => store.selectFrame(-1)).toThrow(RangeError);
    expect(store.activeFrameIndex).toBe(0);
    store.loadTextures(["block/stone.png"]);
    expect(() => store.selectFrame(0)).toThrow("no animation frames");
  });

  it("restores opacity for active and cached layers, accepts legacy layers, and rejects invalid values", async () => {
    const store = createStore();
    store.loadTextures(["block/stone.png", "block/dirt.png"]);
    await store.selectItem("block/stone.png");
    store.setLayerOpacity(0, 0.35);
    await store.selectItem("block/dirt.png");
    store.setLayerOpacity(0, 0);
    store.saveProjectLocal();
    const serialized = localStorage.getItem("openpack_save")!;
    const restored = createStore();
    expect(restored.layers[0].opacity).toBe(0);
    await restored.selectItem("block/stone.png");
    expect(restored.layers[0].opacity).toBe(0.35);

    const saved = JSON.parse(serialized);
    const items = saved.categories.flatMap((category: { items: unknown[] }) => category.items);
    const active = items.find((item: { id: string }) => item.id === "block/dirt.png");
    const cached = items.find((item: { id: string }) => item.id === "block/stone.png");
    delete active.savedLayers[0].opacity;
    delete cached.savedLayers[0].opacity;
    expect(parseProject(JSON.stringify(saved)).layers[0].opacity ?? 1).toBe(1);
    active.savedLayers[0].opacity = 1.1;
    expect(() => parseProject(JSON.stringify(saved))).toThrow();
    delete active.savedLayers[0].opacity;
    cached.savedLayers[0].opacity = -0.1;
    expect(() => parseProject(JSON.stringify(saved))).toThrow();
  });
});
