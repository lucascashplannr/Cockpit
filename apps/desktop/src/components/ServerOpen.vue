<script setup lang="ts">
import { ExternalLink, Globe } from '@lucide/vue'
import OverflowMenu from './OverflowMenu.vue'
import { openLink, previewUrl } from '../core/store.js'

/**
 * §8 — the way to the running server, on the bar: one button, and where to
 * open it is asked there. A server's row in the menu keeps the two side by
 * side (ServerLinks): a menu inside a menu is one press too many.
 */
defineProps<{ url: string }>()
</script>

<template>
  <OverflowMenu class="open" :label="'Open ' + url">
    <template #trigger><ExternalLink /></template>
    <button @click="openLink(url)"><ExternalLink /> Your browser</button>
    <button @click="previewUrl(url)"><Globe /> Browser tool</button>
  </OverflowMenu>
</template>

<style scoped>
.open.open :deep(> .btn) { padding: 0 6px; border-radius: var(--radius-sm); }
.open.open :deep(> .btn .lucide) { width: 14px; height: 14px; }
</style>
