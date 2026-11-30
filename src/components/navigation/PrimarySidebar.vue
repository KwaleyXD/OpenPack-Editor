<script setup lang="ts">
import { ref } from "vue";
import { usePackStore } from "../../stores/packState";
import ResizeModal from "../modals/ResizeModal.vue";
import NewPackModal from "../modals/NewPackModal.vue";
import ImportPackModal from "../modals/ImportPackModal.vue";
import PackIconModal from "../modals/PackIconModal.vue";
import ExportPackModal from "../modals/ExportPackModal.vue";
import PixelIcon from "../PixelIcon.vue";

const store = usePackStore();
const message = ref("");
const modal = ref<"resize" | "new-pack" | "import-pack" | "pack-icon" | "export" | null>(null);

function showSettings() {
  message.value = "Project settings are not available yet.";
}
</script>

<template>
  <nav aria-label="Project actions" class="flex h-full w-full min-w-0 flex-col items-center gap-2 border-r border-zinc-600 bg-[#292929] py-3 text-zinc-100">
    <button type="button" aria-label="Create new pack" title="Create new pack" class="pixel-button-square rounded p-3 hover:bg-gray-700 focus-visible:outline focus-visible:outline-accent-400" @click="modal = 'new-pack'">
      <PixelIcon name="new-pack" />
    </button>
    <button type="button" aria-label="Import pack" title="Import pack" class="pixel-button-square rounded p-3 hover:bg-gray-700 focus-visible:outline focus-visible:outline-accent-400" @click="modal = 'import-pack'">
      <PixelIcon name="import" />
    </button>
    <button type="button" aria-label="Settings" title="Settings" class="pixel-button-square rounded p-3 hover:bg-gray-700 focus-visible:outline focus-visible:outline-accent-400" @click="showSettings">
      <PixelIcon name="settings" />
    </button>
    <button type="button" aria-label="Design resource pack icon" title="Design resource pack icon" class="pixel-button-square rounded p-3 hover:bg-gray-700 focus-visible:outline focus-visible:outline-accent-400" @click="modal = 'pack-icon'">
      <PixelIcon name="pack-icon" />
    </button>
    <button type="button" aria-label="Resize canvas" title="Resize canvas" class="pixel-button-square rounded p-3 hover:bg-gray-700 focus-visible:outline focus-visible:outline-accent-400" @click="modal = 'resize'">
      <PixelIcon name="resize" />
    </button>
    <button type="button" aria-label="Export Pack" title="Export Pack" class="pixel-button-square rounded p-3 hover:bg-gray-700 focus-visible:outline focus-visible:outline-accent-400" @click="modal = 'export'; message = ''">
      <PixelIcon name="export" />
    </button>
    <p v-if="message" role="status" class="break-words px-1 text-center text-[10px] text-zinc-300">{{ message }}</p>
  </nav>
  <ResizeModal v-if="modal === 'resize'" @close="modal = null" @resized="message = `Active texture resized to ${store.frameWidth} by ${store.frameHeight}.`" />
  <NewPackModal v-if="modal === 'new-pack'" @close="modal = null" @created="message = 'New pack created.'" />
  <ImportPackModal v-if="modal === 'import-pack'" @close="modal = null" @imported="message = 'Pack imported. Select a texture to edit it.'" />
  <PackIconModal v-if="modal === 'pack-icon'" @close="modal = null" @applied="message = 'Resource pack icon applied.'" />
  <ExportPackModal v-if="modal === 'export'" @close="modal = null" @exported="message = 'Resource pack download started.'" />
</template>
