import { effectScope, nextTick, watch } from "vue";
import {
  buildPackMcmeta, exportCanvasToBlob, packIconDataUrlToBlob,
  type EditedTexture, type PackMcmetaFormatOptions,
} from "../engine/exportEngine";
import { getTexturePath } from "../logic/texturePaths";
import type { TextureCategory } from "./packState";

export interface LiveSyncState {
  enabled: boolean;
  folderPath: string | null;
  status: "idle" | "syncing" | "synced" | "error";
  lastSyncedAt: number | null;
  errorMessage: string | null;
}

export function initialLiveSyncState(): LiveSyncState {
  return { enabled: false, folderPath: null, status: "idle", lastSyncedAt: null, errorMessage: null };
}

interface SyncProject {
  liveSync: LiveSyncState;
  packName: string;
  packDescription: string;
  exportFormatOptions: PackMcmetaFormatOptions;
  packIconDataUrl: string | null;
  categories: TextureCategory[];
  activeItemId: string;
  renderRevision: number;
  getEditedItems(): EditedTexture[];
}

type FileData = string | Uint8Array | null;
type PendingFile = { read: () => FileData | Promise<FileData>; timer: ReturnType<typeof setTimeout> };

function texturePath(item: { id: string; categoryPath: string; namespace?: string }): string {
  return `assets/${item.namespace ?? "minecraft"}/textures/${item.categoryPath ? `${item.categoryPath}/` : ""}${item.id}.png`;
}

function sameData(a: FileData | undefined, b: FileData): boolean {
  return a === b || (a instanceof Uint8Array && b instanceof Uint8Array &&
    a.length === b.length && a.every((byte, index) => byte === b[index]));
}

export function createLiveSyncService(project: SyncProject) {
  const scope = effectScope(true);
  const pending = new Map<string, PendingFile>();
  const written = new Map<string, FileData>();
  const failures = new Map<string, string>();
  let generation = 0;
  let disposed = false;
  let verified = false;
  let running = 0;
  let tail = Promise.resolve();
  let ready = Promise.resolve();
  const api = () => window.electronAPI?.liveSync;
  const available = () => !disposed && !!api() && project.liveSync.enabled && !!project.liveSync.folderPath;

  function report(error: unknown) {
    project.liveSync.status = "error";
    project.liveSync.errorMessage = `Live folder sync failed: ${error instanceof Error ? error.message : String(error)}`;
  }

  function settle() {
    if (disposed || !verified || !available()) return;
    if (failures.size) {
      report(failures.values().next().value);
    } else if (pending.size || running) {
      project.liveSync.status = "syncing";
    } else {
      project.liveSync.status = "synced";
      project.liveSync.errorMessage = null;
      project.liveSync.lastSyncedAt = Date.now();
    }
  }

  function invalidate() {
    generation += 1;
    verified = false;
    for (const { timer } of pending.values()) clearTimeout(timer);
    pending.clear();
    written.clear();
    failures.clear();
  }

  function dispatch(relativePath: string) {
    const job = pending.get(relativePath);
    if (!job) return;
    clearTimeout(job.timer);
    pending.delete(relativePath);
    const session = generation;
    const folderPath = project.liveSync.folderPath;
    const bridge = api();
    if (!bridge || !folderPath) return;
    running += 1;
    // Serialize writes and deletes so an older PNG cannot finish after a reset.
    tail = tail.then(async () => {
      try {
        if (session !== generation || !available()) return;
        const data = await job.read();
        if (session !== generation || !available()) return;
        if (!sameData(written.get(relativePath), data)) {
          if (data === null) await bridge.deleteFile({ folderPath, relativePath });
          else await bridge.writeFile({ folderPath, relativePath, data });
          if (session === generation) written.set(relativePath, data);
        }
        if (session === generation) failures.delete(relativePath);
      } catch (error) {
        if (session === generation) {
          failures.set(relativePath, error instanceof Error ? error.message : String(error));
          report(error);
        }
      } finally {
        running -= 1;
        settle();
      }
    });
  }

  function schedule(relativePath: string, read: PendingFile["read"]) {
    if (!available()) return;
    const previous = pending.get(relativePath);
    if (previous) clearTimeout(previous.timer);
    pending.set(relativePath, { read, timer: setTimeout(() => {
      if (verified) dispatch(relativePath);
    }, 250) });
    project.liveSync.status = "syncing";
  }

  function syncMetadata() {
    schedule("pack.mcmeta", () => buildPackMcmeta({
      packName: project.packName, description: project.packDescription, ...project.exportFormatOptions,
    }));
  }

  function syncIcon() {
    schedule("pack.png", async () => project.packIconDataUrl
      ? new Uint8Array(await packIconDataUrlToBlob(project.packIconDataUrl).arrayBuffer())
      : null);
  }

  function syncTexture(path: string, snapshot?: EditedTexture) {
    const readTexture = () => snapshot ?? project.getEditedItems().find((item) => texturePath(item) === path);
    schedule(path, async () => {
      const item = readTexture();
      return item ? new Uint8Array(await (await exportCanvasToBlob(item.layers, item.width, item.height)).arrayBuffer()) : null;
    });
    schedule(`${path}.mcmeta`, () => readTexture()?.metadata ?? null);
  }

  async function drain() {
    do {
      for (const path of pending.keys()) dispatch(path);
      const current = tail;
      await current;
      if (current === tail && !pending.size) break;
    } while (available() && verified);
  }

  async function restart() {
    invalidate();
    const session = generation;
    const bridge = api();
    const folderPath = project.liveSync.folderPath;
    if (disposed || !bridge || !project.liveSync.enabled) {
      if (project.liveSync.status !== "error") project.liveSync.status = "idle";
      return;
    }
    if (!folderPath) {
      report(new Error("Link a resource pack folder before enabling live sync."));
      project.liveSync.enabled = false;
      return;
    }
    project.liveSync.status = "syncing";
    project.liveSync.errorMessage = null;
    project.liveSync.lastSyncedAt = null;
    try {
      const writable = await bridge.verifyFolder(folderPath);
      if (session !== generation || !available()) return;
      if (!writable) {
        throw new Error("The linked folder no longer exists or is not writable. Link a writable resource pack folder.");
      }
      verified = true;
      syncMetadata();
      syncIcon();
      for (const item of project.getEditedItems()) syncTexture(texturePath(item), item);
      await drain();
    } catch (error) {
      if (session !== generation) return;
      invalidate();
      report(error);
      project.liveSync.enabled = false;
    }
  }

  async function flushPendingSyncs() {
    if (!api() || disposed) return;
    // Include post-flush pixel watchers, even when blur follows the edit immediately.
    await nextTick();
    let startup;
    do {
      startup = ready;
      await startup;
    } while (startup !== ready);
    if (available() && verified) await drain();
  }

  scope.run(() => {
    watch(() => [project.liveSync.enabled, project.liveSync.folderPath],
      () => { ready = restart(); }, { flush: "post" });
    watch(() => [project.packName, project.packDescription, project.exportFormatOptions],
      syncMetadata, { deep: true, flush: "post" });
    watch(() => project.packIconDataUrl, syncIcon, { flush: "post" });
    watch(() => project.renderRevision, () => {
      if (!available()) return;
      const item = project.categories.flatMap(({ items }) => items).find(({ id }) => id === project.activeItemId);
      if (item?.edited) syncTexture(texturePath(getTexturePath(item.filePath)));
    }, { flush: "post" });
    watch(() => project.categories.flatMap(({ items }) => items).map((item) => ({
      id: item.id, filePath: item.filePath, edited: item.edited,
      layers: item.savedLayers, metadata: item.metadata,
    })), (items, previous) => {
      if (!available()) return;
      const old = new Map(previous.map((item) => [item.id, item]));
      for (const item of items) {
        const before = old.get(item.id);
        if ((item.edited || before?.edited) && (!before || item.edited !== before.edited ||
          item.layers !== before.layers || item.metadata !== before.metadata)) {
          syncTexture(texturePath(getTexturePath(item.filePath)));
        }
      }
    }, { flush: "post" });
  });
  const onBlur = () => { void flushPendingSyncs(); };
  window.addEventListener("blur", onBlur);
  ready = restart();

  return {
    invalidate,
    restart() { ready = restart(); return ready; },
    async syncFullPack() {
      if (!api() || disposed) return;
      await nextTick();
      ready = restart();
      await ready;
    },
    flushPendingSyncs,
    async setEnabled(enabled: boolean) {
      if (!api() || disposed) return;
      project.liveSync.enabled = enabled;
      if (!enabled) {
        invalidate();
        project.liveSync.status = "idle";
        project.liveSync.errorMessage = null;
      } else if (!project.liveSync.folderPath) {
        project.liveSync.enabled = false;
        report(new Error("Link a resource pack folder before enabling live sync."));
      }
      await flushPendingSyncs();
    },
    async linkFolder(folderPath?: string) {
      const bridge = api();
      if (!bridge || disposed) return;
      try {
        if (folderPath === undefined) {
          const selection = await bridge.selectFolder();
          if (selection.canceled) return;
          folderPath = selection.folderPath;
        }
        if (!folderPath?.trim()) throw new Error("Choose a resource pack folder.");
        const unchanged = project.liveSync.enabled && project.liveSync.folderPath === folderPath;
        project.liveSync.folderPath = folderPath;
        project.liveSync.enabled = true;
        if (unchanged) ready = restart();
        await flushPendingSyncs();
      } catch (error) {
        report(error);
      }
    },
    dispose() {
      disposed = true;
      invalidate();
      scope.stop();
      window.removeEventListener("blur", onBlur);
    },
  };
}
