import {
  Ban, Bookmark, Bug, CircleCheck, CircleHelp, CirclePause, Clock, Eye, Flag, Flame, Hammer, Heart, Lightbulb, Rocket,
  ScanEye, Star, StickyNote, TestTube, Zap,
} from '@lucide/vue'
import type { ConversationMarkKind, MarkIcon } from '@cockpit/shared'
import { statusOf } from '../../core/store.js'

/** Each icon a status may wear, by the name Settings keeps. */
export const MARK_ICON_COMPONENTS: Record<MarkIcon, typeof StickyNote> = {
  lightbulb: Lightbulb,
  'scan-eye': ScanEye,
  'circle-pause': CirclePause,
  'circle-check': CircleCheck,
  flag: Flag,
  star: Star,
  bookmark: Bookmark,
  bug: Bug,
  flame: Flame,
  zap: Zap,
  rocket: Rocket,
  hammer: Hammer,
  clock: Clock,
  'circle-help': CircleHelp,
  'test-tube': TestTube,
  eye: Eye,
  ban: Ban,
  heart: Heart,
}

/** One icon per status a person sets; a note alone, or a status no longer offered, gets the note. */
export function markIcon(k: ConversationMarkKind | null | undefined) {
  const s = statusOf(k)
  return s ? MARK_ICON_COMPONENTS[s.icon] : StickyNote
}
