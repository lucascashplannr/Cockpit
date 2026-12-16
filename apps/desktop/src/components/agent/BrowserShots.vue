<script setup lang="ts">
import { computed, ref } from 'vue'
import { shotSrc, viewImages } from '../../core/store.js'

/**
 * The screenshots an agent took in a run of calls, on that run's folded line.
 *
 * A picture of the page is the one result in a turn that can be judged without
 * reading, so the calls fold but what the agent looked at stays in sight. Drawn
 * at full size under every step they took over the conversation (Lucas: "cool
 * but take a lot of mental space"), so they are a few pixels tall on the line
 * itself: enough to see a blank or broken page, and nothing in between steps.
 * The pointer resting on one shows it larger; a click opens the viewer, where
 * ← and → walk the run.
 *
 * It lives inside the line's button, so it is made of spans.
 */
const props = defineProps<{ sessionId: string; shots: { id: string; caption: string }[] }>()

const items = computed(() => props.shots.map((s) => ({ ...s, src: shotSrc(props.sessionId, s.id) })))

/** The picture shown larger, and whether it opens upward: a line near the bottom has no room below. */
const peek = ref<number | null>(null)
const up = ref(false)
function rest(i: number, e: MouseEvent): void {
  const el = e.currentTarget as HTMLElement
  // The conversation scrolls and clips what spills out of it, the reply box sits under it.
  const floor = el.closest('.thread')?.getBoundingClientRect().bottom ?? window.innerHeight
  up.value = el.getBoundingClientRect().bottom > floor - 240
  peek.value = i
}

function open(at: number): void {
  const ready = items.value.filter((i): i is typeof i & { src: string } => !!i.src)
  const shown = items.value[at]
  if (!shown?.src) return
  viewImages(ready.map((i) => ({ name: i.caption, src: i.src })), ready.findIndex((i) => i.id === shown.id))
}
</script>

<template>
  <span class="shots" @mouseleave="peek = null">
    <span
      v-for="(s, i) in items"
      :key="s.id"
      class="shot"
      role="button"
      :title="s.caption"
      @mouseenter="rest(i, $event)"
      @click.stop="open(i)"
    >
      <img v-if="s.src" :src="s.src" alt="" draggable="false" />
      <span v-else class="wait" :class="{ gone: s.src === null }" />
    </span>
    <span v-if="peek !== null && items[peek]?.src" class="peek" :class="{ up }"><img :src="items[peek]!.src!" alt="" /></span>
  </span>
</template>

<style scoped>
.shots {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.shot {
  display: block;
  border-radius: 3px;
  overflow: hidden;
  box-shadow: 0 0 0 1px var(--line);
  cursor: zoom-in;
}
.shot:hover { box-shadow: 0 0 0 1px var(--text-dim); }
.shot img { display: block; max-height: 18px; max-width: 30px; }
.wait { display: block; width: 28px; height: 18px; background: var(--bg-sunken); }
.wait.gone { opacity: 0.4; }

/* Over the conversation, never in it: nothing below moves. */
.peek {
  position: absolute;
  top: calc(100% + 8px);
  left: 0;
  z-index: 30;
  padding: 4px;
  border-radius: 8px;
  background: var(--bg-raised);
  box-shadow: 0 0 0 1px var(--line), var(--shadow-md);
  pointer-events: none;
}
.peek.up { top: auto; bottom: calc(100% + 8px); }
.peek img { display: block; max-width: 320px; max-height: 220px; border-radius: 5px; }
</style>
