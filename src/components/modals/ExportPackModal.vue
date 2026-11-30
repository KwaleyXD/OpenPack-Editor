<script setup lang="ts">
import { computed, ref } from "vue";
import { usePackStore } from "../../stores/packState";
import { buildPackMcmeta, buildPackZip, PACK_FORMAT_PRESETS, packIconDataUrlToBlob } from "../../engine/exportEngine";
import { getSourcePack } from "../../stores/sourcePackStorage";
import ModalDialog from "./ModalDialog.vue";

const emit = defineEmits<{ close: []; exported: [] }>();
const store = usePackStore();
const exporting = ref(false);
const exportError = ref("");
const inputErrors = ref<Record<string, string>>({});
const inputDrafts = ref<Record<string, string>>({});
const selectedPreset = computed({
  get() {
    const preset = PACK_FORMAT_PRESETS.find(({ id }) => id === store.exportPresetId);
    return preset?.kind === "legacy" && preset.packFormat !== store.packFormat ? "custom" : store.exportPresetId;
  },
  set(value: string) {
    inputErrors.value = {};
    inputDrafts.value = {};
    store.selectExportPreset(value);
  },
});
const preview = computed(() => {
  const inputError = Object.values(inputErrors.value)[0];
  if (inputError) return { json: "", error: inputError };
  try {
    return {
      json: buildPackMcmeta({
        packName: store.packName,
        description: store.packDescription,
        ...store.exportFormatOptions,
      }),
      error: "",
    };
  } catch (error) {
    return { json: "", error: error instanceof Error ? error.message : String(error) };
  }
});

function updateNumber(event: Event, field: "packFormat" | "customMinFormat" | "customMaxFormat") {
  if (!(event.target instanceof HTMLInputElement)) return;
  const value = Number(event.target.value);
  if (!Number.isSafeInteger(value) || value <= 0) {
    inputDrafts.value[field] = event.target.value;
    inputErrors.value[field] = "Format numbers must be positive integers.";
    return;
  }
  delete inputErrors.value[field];
  delete inputDrafts.value[field];
  store[field] = value;
}

function changeCustomMode() {
  inputErrors.value = {};
  inputDrafts.value = {};
  store.selectExportPreset("custom");
}

async function exportPack() {
  if (exporting.value || preview.value.error) return;
  exporting.value = true;
  exportError.value = "";
  try {
    const name = store.packName;
    const description = store.packDescription;
    const options = { ...store.exportFormatOptions };
    const editedItems = store.getEditedItems();
    const packIcon = store.packIconDataUrl ? packIconDataUrlToBlob(store.packIconDataUrl) : undefined;
    const sourceArchive = store.importedPackId ? await getSourcePack(store.importedPackId) : undefined;
    await buildPackZip(name, editedItems, options, description, sourceArchive, packIcon);
    emit("exported");
    emit("close");
  } catch (error) {
    exportError.value = error instanceof Error ? error.message : String(error);
  } finally {
    exporting.value = false;
  }
}
</script>

<template>
  <ModalDialog title="Export resource pack" @close="!exporting && emit('close')">
    <form class="space-y-4" @submit.prevent="exportPack">
      <fieldset :disabled="exporting" class="space-y-4">
        <label class="block text-sm">
          Target Minecraft Version
          <select v-model="selectedPreset" autofocus class="mt-1 w-full rounded border border-zinc-600 bg-zinc-800 p-2">
            <option v-for="preset in PACK_FORMAT_PRESETS" :key="preset.id" :value="preset.id">{{ preset.label }}</option>
          </select>
        </label>
        <label class="block text-sm">
          Description
          <textarea v-model="store.packDescription" rows="2" class="mt-1 w-full rounded border border-zinc-600 bg-zinc-800 p-2" />
        </label>
        <template v-if="selectedPreset === 'custom'">
          <label class="block text-sm">
            Custom format mode
            <select v-model="store.customFormatMode" class="mt-1 w-full rounded border border-zinc-600 bg-zinc-800 p-2"
              @change="changeCustomMode">
              <option value="legacy">Legacy pack_format</option>
              <option value="modern">Modern min_format / max_format</option>
            </select>
          </label>
          <label class="block text-sm">
            pack_format{{ store.customFormatMode === 'modern' ? ' (older clients)' : '' }}
            <input :value="inputDrafts.packFormat ?? store.packFormat" type="number" min="1" step="1" required
              class="mt-1 w-full rounded border border-zinc-600 bg-zinc-800 p-2" @input="updateNumber($event, 'packFormat')" />
          </label>
          <div v-if="store.customFormatMode === 'modern'" class="grid grid-cols-2 gap-3">
            <label class="block text-sm">
              min_format
              <input :value="inputDrafts.customMinFormat ?? store.customMinFormat" type="number" min="1" step="1" required
                class="mt-1 w-full rounded border border-zinc-600 bg-zinc-800 p-2" @input="updateNumber($event, 'customMinFormat')" />
            </label>
            <label class="block text-sm">
              max_format
              <input :value="inputDrafts.customMaxFormat ?? store.customMaxFormat" type="number" min="65" step="1" required
                class="mt-1 w-full rounded border border-zinc-600 bg-zinc-800 p-2" @input="updateNumber($event, 'customMaxFormat')" />
            </label>
          </div>
        </template>
      </fieldset>
      <div>
        <h3 class="mb-1 text-sm font-medium">pack.mcmeta preview</h3>
        <pre v-if="!preview.error" aria-label="pack.mcmeta preview" tabindex="0"
          class="max-h-60 overflow-auto rounded border border-zinc-600 bg-zinc-900 p-3 font-mono text-xs text-zinc-200">{{ preview.json }}</pre>
        <p v-else role="alert" class="text-sm text-red-400">{{ preview.error }}</p>
      </div>
      <p v-if="exportError" role="alert" class="text-sm text-red-400">{{ exportError }}</p>
      <p v-if="store.persistenceError" role="alert" class="text-sm text-red-400">{{ store.persistenceError }}</p>
      <footer class="flex justify-end gap-2">
        <button type="button" :disabled="exporting" class="rounded px-3 py-2 hover:bg-zinc-700 disabled:opacity-50" @click="emit('close')">Cancel</button>
        <button type="submit" :disabled="exporting || !!preview.error" :aria-busy="exporting"
          class="rounded bg-accent-700 px-3 py-2 hover:bg-accent-600 disabled:opacity-50">{{ exporting ? 'Exporting...' : 'Download ZIP' }}</button>
      </footer>
    </form>
  </ModalDialog>
</template>
