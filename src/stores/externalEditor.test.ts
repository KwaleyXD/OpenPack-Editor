import { Blob as NodeBlob } from "node:buffer";
import { createPinia } from "pinia";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalEditorAPI, ExternalEditorFileUpdate, LiveSyncAPI } from "../electron";
import type { Layer, PixelColor } from "../engine/canvasEngine";
import { exportCanvasToBlob } from "../engine/exportEngine";
import { parsePngToGrid } from "../engine/imageLoader";
import { usePackStore } from "./packState";

vi.mock("../engine/imageLoader", () => ({
  parsePngToGrid: vi.fn(async (_url: string, width: number, height = width) =>
    Array.from({ length: height }, () => Array<PixelColor>(width).fill(null))),
}));
vi.mock("../engine/exportEngine", async (importOriginal) => ({
  ...await importOriginal<typeof import("../engine/exportEngine")>(),
  exportCanvasToBlob: vi.fn(async (layers: Layer[]) =>
    new Blob([JSON.stringify(layers)], { type: "image/png" })),
}));

describe("external editor sessions", () => {
  const stores: ReturnType<typeof usePackStore>[] = [];
  let bridge: { [K in keyof ExternalEditorAPI]: ReturnType<typeof vi.fn<ExternalEditorAPI[K]>> };
  let liveSync: { [K in keyof LiveSyncAPI]: ReturnType<typeof vi.fn<LiveSyncAPI[K]>> };
  let listeners: Set<(update: ExternalEditorFileUpdate) => void>;
  let imageWidth: number;
  let imageHeight: number;
  let decodeImage: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let unsubscribe: ReturnType<typeof vi.fn<() => void>>;

  function createStore() {
    const store = usePackStore(createPinia());
    stores.push(store);
    return store;
  }

  async function selectedStore(path = "block/stone.png") {
    const store = createStore();
    store.loadTextures([path, "block/dirt.png"]);
    await store.selectItem(path);
    return store;
  }

  async function emitUpdate(store: ReturnType<typeof usePackStore>, sessionId = store.externalEditor.activeSession!.sessionId) {
    await Promise.all([...listeners].map((listener) => listener({
      sessionId, pngBytes: new Uint8Array([137, 80, 78, 71]),
    })));
    await nextTick();
  }

  function nextPixels(color: PixelColor, width = 16, height = width) {
    imageWidth = width;
    imageHeight = height;
    const pixels = Array.from({ length: height }, () => Array<PixelColor>(width).fill(color));
    vi.mocked(parsePngToGrid).mockResolvedValueOnce(pixels);
    return pixels;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Blob", NodeBlob);
    imageWidth = imageHeight = 16;
    decodeImage = vi.fn(async () => {});
    vi.stubGlobal("Image", class {
      naturalWidth = imageWidth;
      naturalHeight = imageHeight;
      src = "";
      decode() { return decodeImage(); }
    });
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:external-png"),
      revokeObjectURL: vi.fn(),
    });
    localStorage.clear();
    listeners = new Set();
    unsubscribe = vi.fn();
    bridge = {
      openTexture: vi.fn(async () => {}),
      stopWatching: vi.fn(async () => {}),
      notifySelfWrite: vi.fn(async () => {}),
      onFileUpdated: vi.fn((listener) => {
        listeners.add(listener);
        return () => { unsubscribe(); listeners.delete(listener); };
      }),
    };
    liveSync = {
      selectFolder: vi.fn(async () => ({ canceled: true })),
      verifyFolder: vi.fn(async () => true),
      writeFile: vi.fn(async () => {}),
      deleteFile: vi.fn(async () => {}),
    };
    window.electronAPI = { liveSync, externalEditor: bridge };
    vi.mocked(exportCanvasToBlob).mockClear();
    vi.mocked(parsePngToGrid).mockReset();
    vi.mocked(parsePngToGrid).mockImplementation(async (_url, width, height = width) =>
      Array.from({ length: height }, () => Array<PixelColor>(width).fill(null)));
  });

  afterEach(() => {
    stores.splice(0).forEach((store) => store.$dispose());
    delete window.electronAPI;
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("exports the flattened frame as bytes, registers a session and persists the preferred application", async () => {
    const store = await selectedStore("block/lantern.png");
    store.selectFrame(1);
    store.layers[0].data[16][0] = "#12345680";

    expect(await store.openInExternalEditor({ appPath: "/opt/aseprite" })).toBe(true);

    expect(exportCanvasToBlob).toHaveBeenLastCalledWith(store.frameLayers, 16, 16);
    const request = bridge.openTexture.mock.calls[0][0];
    expect(request).toMatchObject({
      sessionId: expect.any(String), fileName: "lantern-frame-2.png",
      preferredAppPath: "/opt/aseprite", pngBytes: expect.any(Uint8Array),
    });
    expect(request.pngBytes).toEqual(new Uint8Array(await new Blob([JSON.stringify(store.frameLayers)]).arrayBuffer()));
    expect(store.externalEditor).toMatchObject({
      activeSession: { sessionId: request.sessionId, textureId: "block/lantern.png", frameIndex: 1, fileName: request.fileName },
      isWatching: true, preferredAppPath: "/opt/aseprite", lastError: null,
    });
    expect(bridge.onFileUpdated).toHaveBeenCalledOnce();
    store.$dispose();
    stores.splice(stores.indexOf(store), 1);
    const reopened = await selectedStore();
    expect(reopened.externalEditor.preferredAppPath).toBe("/opt/aseprite");
    expect(reopened.externalEditor.activeSession).toBeNull();
    expect(await reopened.openInExternalEditor()).toBe(true);
    expect(bridge.openTexture.mock.calls.at(-1)![0].preferredAppPath).toBe("/opt/aseprite");
    expect(reopened.saveProjectLocal()).toBe(true);
    expect(JSON.parse(localStorage.getItem("openpack_save")!)).not.toHaveProperty("externalEditor");
  });

  it("replaces a flattened texture exactly, supports undo/redo and queues its live-sync PNG", async () => {
    const store = await selectedStore();
    store.layers[0].opacity = 0.5;
    store.layers[0].data[0][0] = "#11111180";
    store.addLayer();
    store.layers[1].opacity = 0.5;
    store.layers[1].data[0][0] = "#22222280";
    const before = JSON.stringify(store.layers);
    await store.linkLiveSyncFolder("/packs/Test");
    liveSync.writeFile.mockClear();
    await store.openInExternalEditor();
    const historyLength = store.historyStack.length;
    const pixels = nextPixels(null);
    pixels[0][0] = "#abcdef80";

    await emitUpdate(store);

    expect(store.layers.at(-1)?.data).toEqual(pixels);
    expect(store.layers.slice(0, -1).every((layer) => layer.data.flat().every((pixel) => pixel === null))).toBe(true);
    expect(store.historyStack).toHaveLength(historyLength + 1);
    expect(store.externalEditor).toMatchObject({ lastReloadedAt: expect.any(Number), lastError: null });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:external-png");
    await store.flushPendingSyncs();
    expect(liveSync.writeFile).toHaveBeenCalledWith({
      folderPath: "/packs/Test", relativePath: "assets/minecraft/textures/block/stone.png",
      data: new Uint8Array(await new Blob([JSON.stringify(store.layers)]).arrayBuffer()),
    });
    store.undo();
    expect(JSON.stringify(store.layers)).toBe(before);
    store.redo();
    expect(store.layers.at(-1)?.data).toEqual(pixels);
    expect(bridge.notifySelfWrite).not.toHaveBeenCalled();
  });

  it("isolates animated frame undo from later edits to neighboring frames and reuses the output layer", async () => {
    const store = await selectedStore("block/lantern.png");
    store.layers[0].opacity = 0.5;
    store.layers[0].data[0][0] = "#111111";
    store.selectFrame(1);
    store.layers[0].data[16][0] = "#222222";
    await store.openInExternalEditor();
    nextPixels("#abcdef80");
    await emitUpdate(store);
    const count = store.layers.length;
    nextPixels("#fedcba80");
    await emitUpdate(store);
    expect(store.layers).toHaveLength(count);
    store.selectFrame(0);
    store.saveHistorySnapshot();
    store.layers[0].data[0][0] = "#333333";
    store.selectFrame(1);
    store.undo();
    expect(store.layers.at(-1)?.data[16][0]).toBe("#abcdef80");
    store.undo();
    expect(store.layers[0].data[16][0]).toBe("#222222");
    expect(store.layers.at(-1)?.data[16][0]).toBeNull();
    expect(store.layers[0].data[0][0]).toBe("#333333");
    store.redo();
    expect(store.layers.at(-1)?.data[16][0]).toBe("#abcdef80");
    expect(store.layers[0].data[0][0]).toBe("#333333");
  });

  it.each(["block/stone.png", "block/lantern.png"])("resizes %s exactly with one undo entry and exports matching dimensions", async (path) => {
    const store = await selectedStore(path);
    const animated = !!store.activeAnimation;
    store.layers[0].data[0][0] = "#123456";
    if (animated) store.selectFrame(1);
    const before = JSON.stringify(store.layers);
    const oldHeight = store.height;
    await store.openInExternalEditor();
    const pixels = nextPixels("#ff000080", 32, 24);
    await emitUpdate(store);
    expect([store.frameWidth, store.frameHeight, store.width, store.height]).toEqual([32, 24, 32, animated ? 72 : 24]);
    expect(store.layers).toHaveLength(1);
    expect(store.frameLayers.at(-1)?.data).toEqual(pixels);
    if (animated) {
      expect(store.layers[0].data[0].slice(0, 2)).toEqual(["#123456", "#123456"]);
      expect(JSON.parse(store.getEditedItems()[0].metadata!).animation).toMatchObject({ width: 32, height: 24 });
    }
    expect(store.historyStack).toHaveLength(1);
    store.undo();
    expect(JSON.stringify(store.layers)).toBe(before);
    expect([store.width, store.height]).toEqual([16, oldHeight]);
    store.redo();
    expect(store.frameLayers.at(-1)?.data).toEqual(pixels);
  });

  it("stops and unsubscribes explicitly and during store disposal", async () => {
    const store = await selectedStore();
    await store.openInExternalEditor();
    const sessionId = store.externalEditor.activeSession!.sessionId;
    expect(await store.stopExternalEditorSession()).toBe(true);
    expect(bridge.stopWatching).toHaveBeenCalledWith({ sessionId });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(listeners.size).toBe(0);
    expect(store.externalEditor).toMatchObject({ activeSession: null, isWatching: false });
    await store.openInExternalEditor();
    store.$dispose();
    stores.splice(stores.indexOf(store), 1);
    expect(bridge.stopWatching).toHaveBeenCalledTimes(2);
    expect(unsubscribe).toHaveBeenCalledTimes(2);
    expect(listeners.size).toBe(0);
  });

  it("reports browser fallback and launch/cleanup errors without throwing", async () => {
    const store = await selectedStore();
    delete window.electronAPI;
    expect(await store.openInExternalEditor()).toBe(false);
    expect(store.externalEditor.lastError).toContain("desktop app");
    window.electronAPI = { liveSync, externalEditor: bridge };
    bridge.openTexture.mockRejectedValueOnce(new Error("Cannot launch editor"));
    expect(await store.openInExternalEditor()).toBe(false);
    expect(store.externalEditor).toMatchObject({
      activeSession: null, isWatching: false, lastError: expect.stringContaining("Cannot launch editor"),
    });
    expect(listeners.size).toBe(0);
    await store.openInExternalEditor();
    bridge.stopWatching.mockRejectedValueOnce(new Error("Cannot stop watcher"));
    expect(await store.stopExternalEditorSession()).toBe(false);
    expect(store.externalEditor.lastError).toContain("Cannot stop watcher");
    expect(store.externalEditor.activeSession).toBeNull();
  });

  it("ignores unrelated sessions and rejects inactive-target saves without changing another texture", async () => {
    const store = await selectedStore();
    await store.openInExternalEditor();
    await emitUpdate(store, "another-session");
    expect(decodeImage).not.toHaveBeenCalled();
    await store.selectItem("block/dirt.png");
    const before = JSON.stringify(store.layers);
    await emitUpdate(store);
    expect(JSON.stringify(store.layers)).toBe(before);
    expect(store.externalEditor.lastError).toContain("original texture and frame");
    expect(store.historyStack).toHaveLength(0);
    store.loadTextures(["block/stone.png"]);
    expect(store.externalEditor.activeSession).toBeNull();
    expect(listeners.size).toBe(0);
  });

  it("discards a reload that finishes after its session stops", async () => {
    const store = await selectedStore();
    await store.openInExternalEditor();
    let finish!: () => void;
    decodeImage.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const update = emitUpdate(store);
    await Promise.resolve();
    await store.stopExternalEditorSession();
    finish();
    await update;
    expect(store.historyStack).toHaveLength(0);
    expect(store.externalEditor.lastReloadedAt).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalled();
  });

  it.each(["stop", "selection"])("cancels an unfinished PNG export after %s", async (change) => {
    const store = await selectedStore();
    let finish!: (blob: Blob) => void;
    vi.mocked(exportCanvasToBlob).mockImplementationOnce(() => new Promise<Blob>((resolve) => { finish = resolve; }));
    const opening = store.openInExternalEditor();
    await Promise.resolve();
    if (change === "stop") await store.stopExternalEditorSession();
    else await store.selectItem("block/dirt.png");
    finish(new Blob(["PNG"], { type: "image/png" }));
    expect(await opening).toBe(false);
    expect(bridge.openTexture).not.toHaveBeenCalled();
    expect(store.externalEditor.activeSession).toBeNull();
    if (change === "selection") expect(store.externalEditor.lastError).toContain("changed");
  });

  it("serializes consecutive external saves and records an undo entry for each", async () => {
    const store = await selectedStore();
    await store.openInExternalEditor();
    let finish!: () => void;
    decodeImage.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    nextPixels("#11111180");
    nextPixels("#22222280");
    const first = emitUpdate(store);
    await Promise.resolve();
    const second = emitUpdate(store);
    finish();
    await Promise.all([first, second]);
    expect(store.layers[0].data[0][0]).toBe("#22222280");
    expect(store.layers).toHaveLength(1);
    expect(store.historyStack).toHaveLength(2);
    store.undo();
    expect(store.layers[0].data[0][0]).toBe("#11111180");
  });

  it("reports decode failures and oversized frames without changing pixels or history", async () => {
    const store = await selectedStore("block/lantern.png");
    await store.openInExternalEditor();
    const before = JSON.stringify(store.layers);
    decodeImage.mockRejectedValueOnce(new Error("Invalid PNG"));
    await emitUpdate(store);
    expect(store.externalEditor.lastError).toContain("Invalid PNG");
    imageWidth = 8193;
    await emitUpdate(store);
    expect(store.externalEditor.lastError).toContain("unsupported dimensions");
    nextPixels(null, 16, 3000);
    await emitUpdate(store);
    expect(store.externalEditor.lastError).toContain("sprite-sheet dimensions");
    expect(JSON.stringify(store.layers)).toBe(before);
    expect(store.historyStack).toHaveLength(0);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3);
  });
});
