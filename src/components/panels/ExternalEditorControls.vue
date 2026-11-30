<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { usePackStore } from "../../stores/packState";
import ModalDialog from "../modals/ModalDialog.vue";
import PixelIcon from "../PixelIcon.vue";

const store = usePackStore();
const available = !!window.electronAPI?.externalEditor;
const opening = ref(false);
const stopping = ref(false);
const settingsOpen = ref(false);
const appPathDraft = ref("");
const notice = ref("");
const actionError = ref("");
const reloaded = ref(false);
let reloadTimer: ReturnType<typeof setTimeout> | undefined;
const session = computed(() => store.externalEditor.activeSession);
const watchingCurrent = computed(() => store.externalEditor.isWatching &&
  session.value?.textureId === store.activeItemId &&
  session.value?.frameIndex === store.activeFrameIndex);
const error = computed(() => actionError.value || store.externalEditor.lastError);
const appLabel = computed(() => store.externalEditor.preferredAppPath?.split(/[\\/]/).pop() || "OS default PNG app");

function clearReloadNotice() {
  clearTimeout(reloadTimer);
  reloaded.value = false;
}

async function openEditor() {
  opening.value = true;
  notice.value = "";
  actionError.value = "";
  clearReloadNotice();
  try {
    await store.openInExternalEditor();
  } catch (error) {
    actionError.value = `Unable to open the external editor: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    opening.value = false;
  }
}

async function stopWatching(message = "Stopped watching the external editor.") {
  stopping.value = true;
  actionError.value = "";
  clearReloadNotice();
  try {
    if (await store.stopExternalEditorSession()) notice.value = message;
  } catch (error) {
    actionError.value = `Unable to stop watching: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    stopping.value = false;
  }
}

function openSettings() {
  appPathDraft.value = store.externalEditor.preferredAppPath ?? "";
  settingsOpen.value = true;
}

function saveSettings() {
  store.externalEditor.preferredAppPath = appPathDraft.value.trim() || null;
  settingsOpen.value = false;
}

watch(
  () => [store.activeItemId, store.activeFrameIndex, store.pendingItemId],
  () => {
    if (!available) return;
    const target = session.value;
    if (opening.value || (target && (target.textureId !== store.activeItemId ||
      target.frameIndex !== store.activeFrameIndex ||
      (store.pendingItemId && store.pendingItemId !== target.textureId)))) {
      void stopWatching("Stopped watching because the selected texture or frame changed.");
    }
  },
  { flush: "sync", immediate: true },
);

watch(() => store.externalEditor.lastReloadedAt, (timestamp) => {
  clearReloadNotice();
  if (timestamp !== null && watchingCurrent.value) {
    reloaded.value = true;
    reloadTimer = setTimeout(() => { reloaded.value = false; }, 2500);
  }
});

onBeforeUnmount(() => {
  clearReloadNotice();
  if (available && (session.value || opening.value)) void store.stopExternalEditorSession();
});
</script>

<template>
  <section v-if="available" aria-label="External editor" class="space-y-2">
    <div class="flex items-start gap-1">
      <button
        type="button"
        class="pixel-button-row min-w-0 flex-1 text-xs"
        :disabled="!store.activeItemId || !!store.pendingItemId || opening || stopping"
        :aria-busy="opening"
        @click="openEditor"
      >{{ opening ? 'Opening...' : 'Open in External Editor' }}</button>
      <button
        type="button" aria-label="Configure external editor" title="Configure external editor"
        class="pixel-button-square shrink-0"
        :disabled="opening || stopping"
        @click="openSettings"
      ><PixelIcon name="settings" /></button>
    </div>
    <p class="truncate text-[10px] text-zinc-800" :title="store.externalEditor.preferredAppPath ?? 'Use the system PNG file association'">
      App: {{ appLabel }}
    </p>
    <div v-if="watchingCurrent" role="status" class="break-words border border-accent-700 bg-accent-100 p-1 text-xs text-accent-700">
      Watching in external editor (Ctrl+S to reload)
      <span class="mt-1 block break-all text-[10px]">{{ session?.fileName }}</span>
    </div>
    <p v-if="reloaded" role="status" class="border border-accent-700 bg-accent-100 p-1 text-xs text-accent-700">
      Reloaded external PNG. Undo with Ctrl+Z.
    </p>
    <button v-if="session || opening" type="button" class="w-full text-xs" :disabled="stopping"
      @click="stopWatching()">{{ stopping ? 'Stopping...' : 'Stop Watching' }}</button>
    <p v-if="notice" role="status" class="text-xs text-zinc-800">{{ notice }}</p>
    <p v-if="error" role="alert" class="break-words text-xs text-red-900">{{ error }}</p>

    <ModalDialog v-if="settingsOpen" title="External editor settings" @close="settingsOpen = false">
      <form class="space-y-4" @submit.prevent="saveSettings">
        <label class="block text-sm">
          External editor executable
          <input v-model="appPathDraft" type="text" spellcheck="false"
            class="mt-1 w-full rounded border border-zinc-600 bg-zinc-800 p-2 font-mono text-xs text-zinc-100"
            placeholder="Full path to Aseprite, GIMP, or another editor"
            aria-describedby="external-editor-app-help" />
        </label>
        <p id="external-editor-app-help" class="text-xs text-zinc-300">
          Enter the full executable path, without quotes or command-line arguments.
          Leave blank to use the OS default PNG app. This choice is saved for future sessions.
          Changes apply the next time you open a texture.
        </p>
        <footer class="flex flex-wrap justify-end gap-2">
          <button type="button" class="text-xs" @click="appPathDraft = ''; saveSettings()">Use OS Default</button>
          <button type="button" class="text-xs" @click="settingsOpen = false">Cancel</button>
          <button type="submit" class="text-xs">Save</button>
        </footer>
      </form>
    </ModalDialog>
  </section>
</template>
