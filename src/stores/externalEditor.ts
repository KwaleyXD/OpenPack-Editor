import { effectScope, watch } from "vue";
import type { ExternalEditorAPI, ExternalEditorFileUpdate } from "../electron";
import type { Layer, PixelColor } from "../engine/canvasEngine";
import { exportCanvasToBlob } from "../engine/exportEngine";
import { parsePngToGrid } from "../engine/imageLoader";
import type { TextureAnimation } from "../logic/animationLogic";
import type { TextureCategory } from "./packState";

const APP_PATH_KEY = "openpack_external_editor_app";

export interface ExternalEditSession {
  sessionId: string;
  textureId: string;
  frameIndex: number;
  fileName: string;
}

export interface ExternalEditorState {
  activeSession: ExternalEditSession | null;
  preferredAppPath: string | null;
  isWatching: boolean;
  lastReloadedAt: number | null;
  lastError: string | null;
}

export function initialExternalEditorState(): ExternalEditorState {
  return {
    activeSession: null, preferredAppPath: null, isWatching: false,
    lastReloadedAt: null, lastError: null,
  };
}

interface ExternalEditProject {
  externalEditor: ExternalEditorState;
  categories: TextureCategory[];
  activeItemId: string;
  activeFrameIndex: number;
  pendingItemId: string;
  selectionRequestId: number;
  frameWidth: number;
  frameHeight: number;
  frameLayers: Layer[];
  activeAnimation: TextureAnimation | null;
  applyExternalEditorPixels(pixels: PixelColor[][], outputLayerId?: string): string;
}

async function decodePng(bytes: Uint8Array): Promise<PixelColor[][]> {
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const width = image.naturalWidth, height = image.naturalHeight;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width <= 0 || height <= 0 || width > 8192 || height > 8192 || width * height > 16_777_216) {
      throw new Error(`The external PNG has unsupported dimensions (${width} by ${height}).`);
    }
    return await parsePngToGrid(url, width, height);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function createExternalEditorService(project: ExternalEditProject) {
  const state = project.externalEditor;
  const scope = effectScope(true);
  let generation = 0;
  let disposed = false;
  let unsubscribe: (() => void) | undefined;
  let watcher: { sessionId: string; bridge: ExternalEditorAPI } | undefined;
  let tail = Promise.resolve();

  function report(error: unknown) {
    state.lastError = `External editing failed: ${error instanceof Error ? error.message : String(error)}`;
  }

  try {
    state.preferredAppPath = window.localStorage.getItem(APP_PATH_KEY)?.trim() || null;
  } catch (error) {
    report(error);
  }
  scope.run(() => {
    watch(() => state.preferredAppPath, (appPath) => {
      try {
        if (appPath?.trim()) window.localStorage.setItem(APP_PATH_KEY, appPath.trim());
        else window.localStorage.removeItem(APP_PATH_KEY);
      } catch (error) {
        report(error);
      }
    }, { flush: "sync" });
  });

  async function closeWatcher() {
    const previous = watcher;
    tail = Promise.resolve();
    unsubscribe?.();
    unsubscribe = undefined;
    state.activeSession = null;
    state.isWatching = false;
    if (previous) {
      await previous.bridge.stopWatching({ sessionId: previous.sessionId });
      if (watcher === previous) watcher = undefined;
    }
  }

  async function stop() {
    generation += 1;
    try {
      await closeWatcher();
      return true;
    } catch (error) {
      report(error);
      return false;
    }
  }

  async function open(options?: { appPath?: string }) {
    const token = ++generation;
    if (disposed) {
      report(new Error("External editing is available only in the desktop app."));
      return false;
    }
    state.lastError = null;
    try {
      await closeWatcher();
      if (token !== generation || disposed) return false;
      const bridge = window.electronAPI?.externalEditor;
      if (!bridge) throw new Error("External editing is available only in the desktop app.");
      if (options?.appPath !== undefined) state.preferredAppPath = options.appPath.trim() || null;
      const item = project.categories.flatMap(({ items }) => items).find(({ id }) => id === project.activeItemId);
      if (!item || project.pendingItemId) {
        throw new Error("Select a texture and wait for it to finish loading before opening an external editor.");
      }
      const frameIndex = project.activeFrameIndex;
      const requestId = project.selectionRequestId;
      const isTargetActive = () => project.activeItemId === item.id &&
        project.activeFrameIndex === frameIndex && !project.pendingItemId &&
        project.categories.some(({ items }) => items.includes(item));
      const fileName = item.name.replace(/\.png$/i, "") +
        (project.activeAnimation ? `-frame-${frameIndex + 1}` : "") + ".png";
      const blob = await exportCanvasToBlob(project.frameLayers, project.frameWidth, project.frameHeight);
      const pngBytes = new Uint8Array(await blob.arrayBuffer());
      if (token !== generation || disposed) return false;
      if (!isTargetActive() || requestId !== project.selectionRequestId) {
        throw new Error("The selected texture or frame changed while its PNG was being exported.");
      }
      const session: ExternalEditSession = {
        sessionId: crypto.randomUUID(), textureId: item.id, frameIndex, fileName,
      };
      let outputLayerId: string | undefined;
      state.activeSession = session;
      state.lastReloadedAt = null;
      watcher = { sessionId: session.sessionId, bridge };
      unsubscribe = bridge.onFileUpdated((update: ExternalEditorFileUpdate) => {
        if (update.sessionId !== session.sessionId || token !== generation || disposed) return;
        const bytes = new Uint8Array(update.pngBytes);
        tail = tail.then(async () => {
          if (token !== generation || disposed) return;
          try {
            if (!isTargetActive()) throw new Error("Select the original texture and frame before saving it in the external editor.");
            const selectionRequestId = project.selectionRequestId;
            const pixels = await decodePng(bytes);
            if (token !== generation || disposed) return;
            if (!isTargetActive() || selectionRequestId !== project.selectionRequestId) {
              throw new Error("The selected texture or frame changed while the external PNG was loading.");
            }
            outputLayerId = project.applyExternalEditorPixels(pixels, outputLayerId);
            state.lastReloadedAt = Date.now();
            state.lastError = null;
          } catch (error) {
            if (token === generation && !disposed) report(error);
          }
        });
        return tail;
      });
      await bridge.openTexture({
        sessionId: session.sessionId, fileName, pngBytes,
        ...(state.preferredAppPath ? { preferredAppPath: state.preferredAppPath } : {}),
      });
      if (token !== generation || disposed) return false;
      state.isWatching = true;
      return true;
    } catch (error) {
      if (token !== generation || disposed) return false;
      generation += 1;
      report(error);
      try {
        await closeWatcher();
      } catch (cleanupError) {
        report(new Error(`${error instanceof Error ? error.message : String(error)}. ` +
          `Watcher cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`));
      }
      return false;
    }
  }

  const onPageHide = () => { void stop(); };
  window.addEventListener("pagehide", onPageHide);

  return {
    open,
    stop,
    dispose() {
      disposed = true;
      scope.stop();
      window.removeEventListener("pagehide", onPageHide);
      void stop();
    },
  };
}
