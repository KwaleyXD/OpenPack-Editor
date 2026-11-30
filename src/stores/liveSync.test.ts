import { Blob as NodeBlob } from "node:buffer";
import { createPinia } from "pinia";
import { nextTick, toRaw } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PixelColor } from "../engine/canvasEngine";
import { exportCanvasToBlob } from "../engine/exportEngine";
import type { LiveSyncAPI } from "../electron";
import { usePackStore } from "./packState";

vi.mock("../engine/imageLoader", () => ({
  parsePngToGrid: vi.fn(async (_url: string, width: number, height = width) =>
    Array.from({ length: height }, () => Array<PixelColor>(width).fill(null))),
}));
vi.mock("../engine/exportEngine", async (importOriginal) => ({
  ...await importOriginal<typeof import("../engine/exportEngine")>(),
  exportCanvasToBlob: vi.fn(async (layers) => new Blob([JSON.stringify(layers)], { type: "image/png" })),
}));

const folderPath = "/minecraft/resourcepacks/My Pack";
const stonePath = "assets/minecraft/textures/block/stone.png";
const lanternPath = "assets/minecraft/textures/block/lantern.png";
const iconDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==";

describe("live folder sync", () => {
  let stores: ReturnType<typeof usePackStore>[];
  let bridge: {
    [K in keyof LiveSyncAPI]: ReturnType<typeof vi.fn<LiveSyncAPI[K]>>;
  };

  function createStore() {
    const store = usePackStore(createPinia());
    stores.push(store);
    return store;
  }

  async function editedStore(path = "block/stone.png") {
    const store = createStore();
    store.loadTextures([path]);
    await store.selectItem(path);
    store.layers[0].data[0][0] = "#123456";
    store.markItemEdited(path);
    await nextTick();
    return store;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Blob", NodeBlob);
    localStorage.clear();
    stores = [];
    bridge = {
      selectFolder: vi.fn(async () => ({ canceled: false, folderPath })),
      verifyFolder: vi.fn(async () => true),
      writeFile: vi.fn(async () => {}),
      deleteFile: vi.fn(async () => {}),
    };
    window.electronAPI = { liveSync: bridge };
    vi.mocked(exportCanvasToBlob).mockClear();
  });

  afterEach(() => {
    for (const store of stores) store.$dispose();
    delete window.electronAPI;
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("verifies and fully syncs exact export paths, PNG bytes, icon and animation metadata", async () => {
    const store = await editedStore("block/lantern.png");
    store.packDescription = "Live description";
    store.selectExportPreset("1.21.9+");
    store.packIconDataUrl = iconDataUrl;
    await store.linkLiveSyncFolder();

    expect(bridge.selectFolder).toHaveBeenCalledOnce();
    expect(bridge.verifyFolder).toHaveBeenCalledWith(folderPath);
    expect(bridge.writeFile.mock.calls.map(([request]) => request.relativePath).sort()).toEqual([
      lanternPath, `${lanternPath}.mcmeta`, "pack.mcmeta", "pack.png",
    ].sort());
    const writes = new Map(bridge.writeFile.mock.calls.map(([request]) => [request.relativePath, request.data]));
    expect(JSON.parse(String(writes.get("pack.mcmeta")))).toEqual({
      pack: { min_format: 65, max_format: 69, description: "Live description" },
    });
    expect(writes.get(lanternPath)).toBeInstanceOf(Uint8Array);
    expect(writes.get(lanternPath)).toEqual(new Uint8Array(await new Blob([JSON.stringify(store.layers)]).arrayBuffer()));
    expect(writes.get("pack.png")).toEqual(Uint8Array.from(atob(iconDataUrl.split(",")[1]), (c) => c.charCodeAt(0)));
    expect(JSON.parse(String(writes.get(`${lanternPath}.mcmeta`)))).toHaveProperty("animation");
    expect(exportCanvasToBlob).toHaveBeenCalledWith(store.layers, 16, 48);
    expect(store.liveSync).toMatchObject({
      enabled: true, folderPath, status: "synced", lastSyncedAt: expect.any(Number), errorMessage: null,
    });
    expect(bridge.writeFile.mock.invocationCallOrder[0]).toBeGreaterThan(bridge.verifyFolder.mock.invocationCallOrder[0]);
  });

  it("coalesces edits per path at exactly 250 ms and flushes raw brush and layer edits on blur", async () => {
    const store = await editedStore();
    await store.linkLiveSyncFolder(folderPath);
    bridge.writeFile.mockClear();
    vi.mocked(exportCanvasToBlob).mockClear();

    store.layers[0].data[0][0] = "#111111";
    await nextTick();
    await vi.advanceTimersByTimeAsync(200);
    store.layers[0].data[0][0] = "#222222";
    await nextTick();
    await vi.advanceTimersByTimeAsync(249);
    expect(bridge.writeFile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(bridge.writeFile).toHaveBeenCalledTimes(1);
    expect(bridge.writeFile.mock.calls[0][0].relativePath).toBe(stonePath);
    expect(exportCanvasToBlob).toHaveBeenCalledOnce();

    store.layers[0].data[0][1] = "#333333";
    await store.flushPendingSyncs();
    expect(bridge.writeFile).toHaveBeenCalledTimes(2);
    toRaw(store.layers)[0].data[0][2] = "#444444";
    store.renderRevision += 1;
    window.dispatchEvent(new Event("blur"));
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.writeFile).toHaveBeenCalledTimes(3);
    store.setLayerOpacity(0, 0.5);
    await store.flushPendingSyncs();
    expect(bridge.writeFile).toHaveBeenCalledTimes(4);
    expect(exportCanvasToBlob).toHaveBeenLastCalledWith(store.layers, 16, 16);
  });

  it("keeps inactive and namespaced textures separate and syncs edits to later animation frames", async () => {
    const store = createStore();
    const nestedPath = "assets/example/textures/entity/chest/normal.png";
    store.loadTextures(["block/stone.png", nestedPath, "block/lantern.png"]);
    for (const id of ["block/stone.png", nestedPath, "block/lantern.png"]) {
      await store.selectItem(id);
      store.layers[0].data[0][0] = "#123456";
      store.markItemEdited(id);
    }
    await store.linkLiveSyncFolder(folderPath);
    expect(bridge.writeFile.mock.calls.map(([request]) => request.relativePath)).toEqual(expect.arrayContaining([
      stonePath, nestedPath, lanternPath, `${lanternPath}.mcmeta`,
    ]));
    bridge.writeFile.mockClear();
    store.selectFrame(2);
    toRaw(store.layers)[0].data[32][0] = "#fedcba";
    store.renderRevision += 1;
    await store.flushPendingSyncs();
    expect(bridge.writeFile.mock.calls.map(([request]) => request.relativePath)).toEqual([lanternPath]);
    expect(exportCanvasToBlob).toHaveBeenLastCalledWith(store.layers, 16, 48);
  });

  it("debounces different paths independently and only rewrites changed metadata or icons", async () => {
    const store = await editedStore();
    await store.linkLiveSyncFolder(folderPath);
    bridge.writeFile.mockClear();
    store.packDescription = "Changed";
    await nextTick();
    await vi.advanceTimersByTimeAsync(200);
    store.layers[0].data[0][0] = "#abcdef";
    await nextTick();
    await vi.advanceTimersByTimeAsync(50);
    expect(bridge.writeFile.mock.calls.map(([request]) => request.relativePath)).toEqual(["pack.mcmeta"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(bridge.writeFile.mock.calls.map(([request]) => request.relativePath)).toEqual(["pack.mcmeta", stonePath]);
    store.packIconDataUrl = iconDataUrl;
    await store.flushPendingSyncs();
    expect(bridge.writeFile.mock.calls.at(-1)?.[0].relativePath).toBe("pack.png");
    store.packIconDataUrl = null;
    await store.flushPendingSyncs();
    expect(bridge.deleteFile).toHaveBeenCalledWith({ folderPath, relativePath: "pack.png" });
  });

  it("deletes a reset PNG and its sidecar, cancels pending edits, and syncs undo/redo", async () => {
    const store = await editedStore("block/lantern.png");
    await store.linkLiveSyncFolder(folderPath);
    bridge.writeFile.mockClear();
    bridge.deleteFile.mockClear();
    store.layers[0].data[0][0] = "#abcdef";
    await nextTick();
    await store.resetActiveTexture(store.activeItemId);
    await store.flushPendingSyncs();
    expect(bridge.writeFile).not.toHaveBeenCalled();
    expect(bridge.deleteFile.mock.calls.map(([request]) => request.relativePath).sort()).toEqual([
      lanternPath, `${lanternPath}.mcmeta`,
    ].sort());
    await vi.advanceTimersByTimeAsync(250);
    expect(bridge.writeFile).not.toHaveBeenCalled();
    store.undo();
    await store.flushPendingSyncs();
    expect(bridge.writeFile).toHaveBeenCalledWith(expect.objectContaining({ relativePath: lanternPath }));
    store.redo();
    await store.flushPendingSyncs();
    expect(bridge.deleteFile).toHaveBeenCalledTimes(4);
  });

  it("serializes in-flight writes before deletes so a reset cannot leave an older PNG behind", async () => {
    const store = await editedStore();
    await store.linkLiveSyncFolder(folderPath);
    let finishWrite!: () => void;
    bridge.writeFile.mockImplementationOnce(() => new Promise<void>((resolve) => { finishWrite = resolve; }));
    bridge.deleteFile.mockClear();
    store.layers[0].data[0][0] = "#abcdef";
    await nextTick();
    await vi.advanceTimersByTimeAsync(250);
    expect(finishWrite).toBeTypeOf("function");
    await store.resetActiveTexture(store.activeItemId);
    const flushed = store.flushPendingSyncs();
    await nextTick();
    expect(bridge.deleteFile).not.toHaveBeenCalled();
    finishWrite();
    await flushed;
    expect(bridge.deleteFile).toHaveBeenCalledWith({ folderPath, relativePath: stonePath });
    expect(store.liveSync.status).toBe("synced");
  });

  it("persists only the link settings and verifies and syncs them again when reopening", async () => {
    const store = await editedStore();
    await store.linkLiveSyncFolder(folderPath);
    await vi.advanceTimersByTimeAsync(1000);
    const saved = JSON.parse(localStorage.getItem("openpack_save")!);
    expect(saved.liveSync).toEqual({ enabled: true, folderPath });
    bridge.verifyFolder.mockClear();
    bridge.writeFile.mockClear();
    const restored = createStore();
    await restored.flushPendingSyncs();
    expect(restored.liveSync).toMatchObject({ enabled: true, folderPath, status: "synced" });
    expect(bridge.verifyFolder).toHaveBeenCalledWith(folderPath);
    expect(bridge.writeFile).toHaveBeenCalledWith(expect.objectContaining({ relativePath: stonePath }));
    delete saved.liveSync;
    localStorage.setItem("openpack_save", JSON.stringify(saved));
    const legacy = createStore();
    expect(legacy.liveSync).toEqual({
      enabled: false, folderPath: null, status: "idle", lastSyncedAt: null, errorMessage: null,
    });
  });

  it("disables a restored link when verification fails and exposes write errors without reporting success", async () => {
    const store = await editedStore();
    store.liveSync = { ...store.liveSync, enabled: true, folderPath };
    store.saveProjectLocal();
    await store.flushPendingSyncs();
    store.$dispose();
    bridge.verifyFolder.mockResolvedValue(false);
    bridge.writeFile.mockClear();
    const restored = createStore();
    await restored.flushPendingSyncs();
    expect(restored.liveSync).toMatchObject({ enabled: false, status: "error", folderPath });
    expect(restored.liveSync.errorMessage).toContain("no longer exists or is not writable");
    expect(bridge.writeFile).not.toHaveBeenCalled();

    bridge.verifyFolder.mockResolvedValue(true);
    bridge.writeFile.mockRejectedValue(new Error("Disk full"));
    await restored.setLiveSyncEnabled(true);
    expect(restored.liveSync.status).toBe("error");
    expect(restored.liveSync.errorMessage).toContain("Disk full");
    expect(restored.liveSync.lastSyncedAt).toBeNull();
    bridge.writeFile.mockResolvedValue(undefined);
    await restored.syncFullPack();
    expect(restored.liveSync.status).toBe("synced");
  });

  it("cancels pending work on disable, folder changes, new projects and disposal", async () => {
    const store = await editedStore();
    await store.linkLiveSyncFolder(folderPath);
    bridge.writeFile.mockClear();
    store.layers[0].data[0][0] = "#abcdef";
    await nextTick();
    await store.setLiveSyncEnabled(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(bridge.writeFile).not.toHaveBeenCalled();
    await store.linkLiveSyncFolder("/new-pack");
    expect(bridge.writeFile.mock.calls.every(([request]) => request.folderPath === "/new-pack")).toBe(true);
    expect(store.liveSync.status).toBe("synced");
    bridge.writeFile.mockClear();
    store.layers[0].data[0][0] = "#fedcba";
    await nextTick();
    store.loadTextures(["item/apple.png"]);
    await vi.advanceTimersByTimeAsync(250);
    expect(bridge.writeFile).not.toHaveBeenCalled();
    expect(store.liveSync.enabled).toBe(false);
    await store.linkLiveSyncFolder(folderPath);
    bridge.writeFile.mockClear();
    store.packDescription = "Disposed change";
    await nextTick();
    store.$dispose();
    window.dispatchEvent(new Event("blur"));
    await vi.advanceTimersByTimeAsync(250);
    expect(bridge.writeFile).not.toHaveBeenCalled();
  });

  it("safely no-ops every action in browser mode, including restored enabled links", async () => {
    delete window.electronAPI;
    const store = await editedStore();
    await store.linkLiveSyncFolder(folderPath);
    await store.setLiveSyncEnabled(true);
    await store.syncFullPack();
    await store.flushPendingSyncs();
    expect(store.liveSync.enabled).toBe(false);
    store.liveSync = { ...store.liveSync, enabled: true, folderPath };
    store.saveProjectLocal();
    const restored = createStore();
    await restored.flushPendingSyncs();
    expect(restored.liveSync.status).toBe("idle");
    expect(bridge.writeFile).not.toHaveBeenCalled();
    expect(bridge.verifyFolder).not.toHaveBeenCalled();
  });
});
