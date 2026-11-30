<script setup lang="ts">
import { computed } from "vue";
import spriteSheet from "../assets/editor-icons.png";

const positions = {
  "new-pack": [0, 0],
  import: [1, 0],
  settings: [2, 0],
  "pack-icon": [3, 0],
  resize: [4, 0],
  export: [0, 1],
  "expand-right": [1, 1],
  "expand-down": [2, 1],
  "select-rectangle": [3, 1],
  "select-magic": [4, 1],
  pencil: [0, 2],
  move: [1, 2],
  shade: [2, 2],
  eraser: [3, 2],
  bucket: [4, 2],
  "fill-all": [0, 3],
  eyedropper: [1, 3],
  line: [2, 3],
  rectangle: [3, 3],
  circle: [4, 3],
  dither: [0, 4],
  visible: [1, 4],
  hidden: [2, 4],
  "chevron-down": [3, 4],
  "chevron-up": [4, 4],
  plus: [0, 5],
  minus: [1, 5],
} as const;

const props = defineProps<{ name: keyof typeof positions }>();
const backgroundPosition = computed(() => {
  const [column, row] = positions[props.name];
  return `${-column * 24}px ${-row * 24}px`;
});
</script>

<template>
  <span
    aria-hidden="true"
    class="pixel-icon"
    :data-icon="name"
    :style="{ backgroundImage: `url(${spriteSheet})`, backgroundPosition }"
  />
</template>

<style scoped>
.pixel-icon {
  display: inline-block;
  width: 24px;
  height: 24px;
  flex-shrink: 0;
  background-repeat: no-repeat;
  image-rendering: pixelated;
  vertical-align: middle;
}
</style>
