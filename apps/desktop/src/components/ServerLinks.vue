<script setup lang="ts">
import { ExternalLink, Globe } from '@lucide/vue'
import { openLink, previewUrl } from '../core/store.js'

/**
 * §8 — the two ways to a running server, side by side wherever one is named:
 * the person's own browser first, then Cockpit's Browser tool (its tab's
 * globe). Two buttons and not one with a modifier: both are daily.
 */
defineProps<{ url: string }>()
</script>

<template>
  <span class="links">
    <button type="button" class="lk" :title="'Open ' + url + ' in your browser'" :aria-label="'Open ' + url + ' in your browser'" @click="openLink(url)">
      <ExternalLink />
    </button>
    <button type="button" class="lk" :title="'Open ' + url + ' in the Browser tool'" :aria-label="'Open ' + url + ' in the Browser tool'" @click="previewUrl(url)">
      <Globe />
    </button>
  </span>
</template>

<style scoped>
.links { flex: none; display: inline-flex; align-items: center; }
.links .lk {
  display: inline-grid;
  place-items: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
}
.links .lk:hover { background: var(--hover); color: var(--text); }
.links .lk .lucide { width: 14px; height: 14px; color: inherit; }
</style>
