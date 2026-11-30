<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { usePackStore } from "../../stores/packState";
import type { DrawingTool } from "../../logic/toolLogic";
import ColorPickerPanel from "./ColorPickerPanel.vue";
import TexturePreview from "./TexturePreview.vue";
import ModalDialog from "../modals/ModalDialog.vue";
import PanelResizer from "../layout/PanelResizer.vue";
import { DEFAULT_TEXTURE_BY_PATH } from "../../logic/assetManifest";
import { getTexturePath } from "../../logic/texturePaths";
import PixelIcon from "../PixelIcon.vue";
import ExternalEditorControls from "./ExternalEditorControls.vue";

const store = usePackStore();
const previewExpanded = ref(false);
const previewHeight = ref(200);
const layersHeight = ref(160);
const activeItem = computed(() => store.categories.flatMap(({ items }) => items)
  .find(({ id }) => id === store.activeItemId));
const hasCustomDimensions = computed(() => {
  const item = activeItem.value;
  if (!item) return false;
  const path = getTexturePath(item.filePath);
  const source = DEFAULT_TEXTURE_BY_PATH.get(`${path.categoryPath}/${path.id}.png`);
  const width = store.importedPackId ? item.sourceWidth : source?.width;
  const height = store.importedPackId ? item.sourceHeight : source?.height;
  return width !== undefined && height !== undefined &&
    (store.width !== width || store.height !== height);
});
const canReset = computed(() =>
  !!activeItem.value && !store.pendingItemId &&
  (activeItem.value.edited || hasCustomDimensions.value));
const resetItem = ref<{ id: string; name: string; animated: boolean; importedPackId: string | null } | null>(null);
const resetting = ref(false);
const resetError = ref("");
const resetStatus = ref("");
let opacityEditLayer: string | null = null;

function updateOpacity(index: number, event: Event) {
  const layer = store.layers[index];
  const value = Number((event.target as HTMLInputElement).value) / 100;
  if ((layer.opacity ?? 1) === value) return;
  store.setLayerOpacity(index, value, opacityEditLayer !== layer.id);
  opacityEditLayer = layer.id;
}

function finishOpacityEdit() {
  opacityEditLayer = null;
}

function openReset() {
  if (!activeItem.value || !canReset.value) return;
  resetItem.value = {
    id: activeItem.value.id,
    name: activeItem.value.name,
    animated: !!store.activeAnimation,
    importedPackId: store.importedPackId,
  };
  resetError.value = "";
  resetStatus.value = "";
}

function closeReset() {
  if (!resetting.value) resetItem.value = null;
}

async function resetTexture() {
  if (!resetItem.value || resetting.value) return;
  resetting.value = true;
  resetError.value = "";
  try {
    const success = await store.resetActiveTexture(resetItem.value.id);
    if (success) {
      resetStatus.value = resetItem.value.importedPackId
        ? "Texture reset to imported original — Undo (Ctrl+Z)."
        : "Texture reset to default — Undo (Ctrl+Z).";
      resetItem.value = null;
    }
    else resetError.value = "Reset was cancelled because the selected texture changed.";
  } catch (error) {
    resetError.value = error instanceof Error ? error.message : String(error);
  } finally {
    resetting.value = false;
  }
}

watch([() => store.activeItemId, () => store.importedPackId], ([id, packId]) => {
  resetStatus.value = "";
  if (resetItem.value &&
    (resetItem.value.id !== id || resetItem.value.importedPackId !== packId) &&
    !resetting.value) resetItem.value = null;
});

const tools: ReadonlyArray<{ id: DrawingTool; name: string }> = [
  { id: "select-rectangle", name: "Rectangular selection" },
  { id: "select-magic", name: "Magic wand selection" },
  { id: "move", name: "Move selection" },
  { id: "pencil", name: "Pencil" },
  { id: "shade", name: "Lighten / Darken" },
  { id: "eraser", name: "Eraser" },
  { id: "bucket", name: "Paint Bucket" },
  { id: "fill-all", name: "Fill All" },
  { id: "eyedropper", name: "Eyedropper" },
  { id: "line", name: "Line" },
  { id: "rectangle", name: "Rectangle" },
  { id: "circle", name: "Ellipse" },
  { id: "dither", name: "Dither pen" },
];
</script>

<template>
  <div class="space-y-4 p-2 text-zinc-900">
    <p v-if="store.persistenceError" role="alert" class="break-words text-xs text-red-900">
      {{ store.persistenceError }}
    </p>
    <section aria-label="Minimap preview" class="flex flex-col items-center gap-2 rounded border border-zinc-600 bg-[#292929] p-2 text-zinc-100">
      <h2 class="text-xs font-semibold">Preview</h2>
      <button
        type="button" aria-label="Expand texture preview" :aria-expanded="previewExpanded"
        class="pixel-button-plain flex w-full cursor-zoom-in items-center justify-center overflow-hidden rounded focus-visible:outline focus-visible:outline-accent-400 [&>canvas]:!max-h-full [&>canvas]:!max-w-full [&>canvas]:!w-auto"
        :style="{ height: `${previewHeight}px` }"
        @click="previewExpanded = true"
      >
        <TexturePreview />
      </button>
      <PanelResizer v-model="previewHeight" :min="64" :max="480" label="Resize preview height" horizontal />
      <p class="text-[10px] text-zinc-400">{{ store.frameWidth }} x {{ store.frameHeight }} - Click to expand</p>
      <p v-if="store.activeAnimation" class="text-[10px] text-zinc-400">Frame {{ store.activeFrameIndex + 1 }} / {{ store.activeAnimation.frames.length }}</p>
      <p v-else-if="store.activeNumberedGroup" class="text-[10px] text-zinc-400">
        Frame {{ store.activeNumberedGroup.frames.findIndex((item) => item.id === store.activeItemId) + 1 }} / {{ store.activeNumberedGroup.frames.length }}
      </p>
      <p v-if="resetStatus" role="status" class="w-full text-center text-xs text-zinc-300">{{ resetStatus }}</p>
      <button type="button" :disabled="!canReset"
        class="w-full rounded border border-zinc-600 p-1 text-xs hover:bg-zinc-700 disabled:opacity-40"
        @click="openReset">{{ store.importedPackId ? 'Reset texture to imported original' : 'Reset texture to default' }}</button>
    </section>
    <ExternalEditorControls />
    <ModalDialog v-if="resetItem" :title="resetItem.importedPackId ? 'Reset texture to imported original' : 'Reset texture to default'" @close="closeReset">
      <div class="space-y-4">
        <p class="text-sm">Restore {{ resetItem.name }} to its {{ resetItem.importedPackId ? 'imported original' : 'bundled Minecraft default' }}?</p>
        <p class="text-sm text-amber-300">
          This replaces the current edits and layers with the original texture and restores its original dimensions. You can undo this action with Ctrl+Z (or Undo).
          <span v-if="resetItem.animated"> All frames of this sprite sheet will be reset.</span>
        </p>
        <p v-if="resetError" role="alert" class="text-sm text-red-400">{{ resetError }}</p>
        <footer class="flex justify-end gap-2">
          <button type="button" :disabled="resetting" class="rounded px-3 py-2 hover:bg-zinc-700 disabled:opacity-50" @click="closeReset">Cancel</button>
          <button type="button" :disabled="resetting" class="rounded bg-red-800 px-3 py-2 hover:bg-red-700 disabled:opacity-50" @click="resetTexture">{{ resetting ? 'Resetting...' : 'Reset texture' }}</button>
        </footer>
      </div>
    </ModalDialog>
    <section aria-label="Drawing tools">
      <h2 class="mb-2 text-xs font-semibold">Tools</h2>
      <div class="grid grid-cols-2 gap-1">
        <button
          v-for="tool in tools"
          :key="tool.id"
          type="button"
          :aria-label="tool.name"
          :title="tool.name"
          :aria-pressed="store.activeTool === tool.id"
          class="pixel-tool-button flex justify-center rounded border p-2 focus-visible:outline focus-visible:outline-accent-400"
          @click="store.activeTool = tool.id"
        >
          <PixelIcon :name="tool.id" />
        </button>
      </div>
      <div class="mt-2 grid grid-cols-2 gap-1">
        <button type="button" :disabled="!store.selection" class="rounded border border-zinc-600 p-1 text-xs hover:bg-zinc-700 disabled:opacity-40" @click="store.copySelectedPixels()">Copy</button>
        <button type="button" :disabled="!store.clipboard || !!store.pendingItemId" class="rounded border border-zinc-600 p-1 text-xs hover:bg-zinc-700 disabled:opacity-40" @click="store.pasteSelectedPixels()">Paste</button>
      </div>
      <button type="button" aria-label="Deselect selection" title="Deselect selection (Ctrl/Cmd+D or Escape)"
        :disabled="!store.selection"
        class="mt-1 w-full rounded border border-zinc-500 p-1.5 text-xs hover:bg-zinc-700 focus-visible:outline focus-visible:outline-accent-400 disabled:opacity-40"
        @click="store.clearSelection()">Deselect selection</button>
      <p v-if="store.selectionToolError" role="alert" class="mt-1 text-xs text-red-900">{{ store.selectionToolError }}</p>
      <div v-if="store.activeTool === 'shade'" class="mt-2 flex gap-1" aria-label="Shading mode">
        <button
          type="button" aria-label="Lighten pixels" :aria-pressed="store.shadeMode === 'lighten'"
          class="flex-1 rounded border px-2 py-1 text-xs"
          :class="store.shadeMode === 'lighten' ? 'border-accent-400 bg-accent-500/20' : 'border-zinc-600 hover:bg-zinc-700'"
          @click="store.shadeMode = 'lighten'"
        >Lighten</button>
        <button
          type="button" aria-label="Darken pixels" :aria-pressed="store.shadeMode === 'darken'"
          class="flex-1 rounded border px-2 py-1 text-xs"
          :class="store.shadeMode === 'darken' ? 'border-accent-400 bg-accent-500/20' : 'border-zinc-600 hover:bg-zinc-700'"
          @click="store.shadeMode = 'darken'"
        >Darken</button>
      </div>
      <div class="mt-2 space-y-1 text-xs">
        <label class="flex items-center gap-1"><input v-model="store.shapeFilled" type="checkbox" />Filled shapes</label>
        <label class="flex items-center gap-1"><input v-model="store.symmetryHorizontal" type="checkbox" />Mirror left/right</label>
        <label class="flex items-center gap-1"><input v-model="store.symmetryVertical" type="checkbox" />Mirror top/bottom</label>
      </div>
    </section>

    <section aria-label="Layers">
      <div class="mb-2 flex items-center justify-between">
        <h2 class="text-xs font-semibold">Layers</h2>
        <button type="button" aria-label="Add layer" title="Add layer" class="pixel-button-square" @click="store.addLayer()"><PixelIcon name="plus" /></button>
      </div>
      <ul class="space-y-1 overflow-y-auto" :style="{ height: `${layersHeight}px` }">
        <li
          v-for="(layer, index) in store.layers"
          :key="layer.id"
          class="flex flex-wrap items-center gap-1 rounded"
          :class="store.activeLayerIndex === index ? 'bg-accent-500/20' : 'bg-zinc-800'"
        >
          <button
            type="button"
            :aria-label="`Toggle visibility of ${layer.name}`"
            :aria-pressed="layer.visible"
            class="pixel-button-square pixel-button-momentary p-1.5"
            @click="store.toggleLayerVisibility(index)"
          >
            <PixelIcon :name="layer.visible ? 'visible' : 'hidden'" />
          </button>
          <input
            type="range" min="0" max="100" step="1"
            :value="Math.round((layer.opacity ?? 1) * 100)"
            :aria-label="`Opacity of ${layer.name}`"
            :aria-valuetext="`${Math.round((layer.opacity ?? 1) * 100)}%`"
            :title="`Opacity: ${Math.round((layer.opacity ?? 1) * 100)}%`"
            class="w-16 min-w-0 accent-accent-400"
            @input="updateOpacity(index, $event)"
            @change="finishOpacityEdit"
            @blur="finishOpacityEdit"
          />
          <button
            type="button"
            :aria-pressed="store.activeLayerIndex === index"
            class="min-w-0 flex-1 truncate py-2 pr-1 text-left text-xs"
            @click="store.activeLayerIndex = index"
          >{{ layer.name }}</button>
          <div class="flex w-full justify-end gap-1 pb-1 pr-1">
            <button
              type="button"
              :aria-label="`Move ${layer.name} up`"
              :disabled="index === store.layers.length - 1"
              class="pixel-button-square rounded p-1 hover:bg-zinc-600 disabled:opacity-30"
              @click="store.moveLayer(index, index + 1)"
            >
              <PixelIcon name="chevron-up" />
            </button>
            <button
              type="button"
              :aria-label="`Move ${layer.name} down`"
              :disabled="index === 0"
              class="pixel-button-square rounded p-1 hover:bg-zinc-600 disabled:opacity-30"
              @click="store.moveLayer(index, index - 1)"
            >
              <PixelIcon name="chevron-down" />
            </button>
            <button
              type="button"
              :aria-label="`Delete ${layer.name}`"
              :disabled="store.layers.length === 1"
              class="pixel-button-square rounded p-1 hover:bg-red-900 disabled:opacity-30"
              @click="store.deleteLayer(index)"
            >
              <svg aria-hidden="true" class="h-3 w-3" viewBox="0 0 16 16" fill="none" stroke="currentColor"><path d="M2 4h12M6 4V2h4v2M4 4l1 10h6l1-10M7 6v6m2-6v6" /></svg>
            </button>
          </div>
        </li>
      </ul>
      <PanelResizer v-model="layersHeight" :min="64" :max="480" label="Resize layers height" horizontal />
      <label class="mt-3 block text-xs">
        Onion skin: {{ ['Off', 'Previous frame', 'Previous and next frames', 'Next frame'][store.onionSkinRange] }}
        <input v-model.number="store.onionSkinRange" aria-label="Onion skin range" type="range" min="0" max="3" step="1" class="mt-1 w-full" />
      </label>
      <p class="mt-1 text-[10px] text-zinc-800">1: previous; 2: both; 3: next. Animation frames only; previews and exports stay clean.</p>
    </section>

    <ColorPickerPanel />
    <ModalDialog v-if="previewExpanded" title="Texture preview" wide @close="previewExpanded = false">
      <TexturePreview expanded />
      <p class="mt-3 text-center text-xs text-zinc-400">{{ store.frameWidth }} x {{ store.frameHeight }} pixels</p>
    </ModalDialog>
  </div>
</template>
