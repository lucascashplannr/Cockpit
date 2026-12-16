<script setup lang="ts">
import { computed } from 'vue'
import { ImageOff } from '@lucide/vue'
import { shotSrc, viewImages } from '../../core/store.js'

/**
 * A visual choice the agent left to the person: labelled pictures side by side
 * (`browser_options`). Picking one answers the agent, in the person's words,
 * as their next message. The agent's own pick is marked, never preselected.
 */
const props = defineProps<{
  sessionId: string
  question: string
  options: { label: string; shot: string; note: string }[]
  recommend: string
  /** Whether a reply can go now: the conversation is not busy. */
  canReply: boolean
  /** The person already answered (a later message exists): the card is a record. */
  answered: boolean
}>()
const emit = defineEmits<{ reply: [text: string] }>()

const items = computed(() => props.options.map((o) => ({ ...o, src: shotSrc(props.sessionId, o.shot), mine: o.label === props.recommend })))

function open(at: number): void {
  const ready = items.value.filter((i): i is typeof i & { src: string } => !!i.src)
  const shown = items.value[at]
  if (!shown?.src) return
  viewImages(ready.map((i) => ({ name: i.label + (i.note ? ' · ' + i.note : ''), src: i.src })), ready.findIndex((i) => i.shot === shown.shot))
}

function pick(label: string): void {
  if (props.canReply && !props.answered) emit('reply', 'Go with ' + label + '.')
}
</script>

<template>
  <div class="opts">
    <p v-if="question" class="q">{{ question }}</p>
    <div class="grid" :style="{ '--n': Math.min(items.length, 3) }">
      <figure v-for="(o, i) in items" :key="o.shot" class="opt" :class="{ mine: o.mine }">
        <button class="pic" :disabled="!o.src" title="Look closer" @click="open(i)">
          <img v-if="o.src" :src="o.src" alt="" draggable="false" />
          <span v-else-if="o.src === null" class="gone"><ImageOff class="sm" /></span>
          <span v-else class="gone" />
        </button>
        <figcaption>
          <span class="lab">{{ o.label }}</span>
          <span v-if="o.mine" class="rec">Recommended</span>
          <span v-if="o.note" class="note">{{ o.note }}</span>
        </figcaption>
        <button
          v-if="!answered"
          class="btn"
          :class="{ primary: o.mine }"
          :disabled="!canReply"
          @click="pick(o.label)"
        >
          Choose
        </button>
      </figure>
    </div>
  </div>
</template>

<style scoped>
.opts {
  margin: 8px 0 12px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
}
.q {
  margin: 0 0 10px;
  font-weight: 550;
  color: var(--text);
}
.grid {
  display: grid;
  grid-template-columns: repeat(var(--n), minmax(0, 1fr));
  gap: 12px;
}
.opt {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  min-width: 0;
}
.pic {
  padding: 0;
  border: 0;
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg-sunken);
  box-shadow: 0 0 0 1px var(--line);
  cursor: zoom-in;
}
.opt.mine .pic { box-shadow: 0 0 0 2px var(--accent); }
.pic img {
  display: block;
  width: 100%;
  height: auto;
  max-height: 340px;
  object-fit: contain;
  object-position: top;
}
.gone {
  display: grid;
  place-items: center;
  height: 120px;
  color: var(--text-dim);
}
figcaption {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  font-size: var(--fs-sm);
}
.lab { font-weight: 550; color: var(--text); }
.rec { font-size: var(--fs-xs); color: var(--accent); }
.note { flex-basis: 100%; font-size: var(--fs-xs); color: var(--text-muted); }
.opt .btn { align-self: flex-start; }
</style>
