import type { ProjectSettings } from './model.js'

/**
 * What a repository can be switched out of, per project and per repository
 * (`ProjectSettings.features` / `repoFeatures`). Off hides it and the core
 * refuses it; nothing on the disk changes. Git off only hides: the core still
 * reads git underneath, so a topic's "unpushed work" guard keeps seeing it.
 * Except on a repository on another machine: no topic covers one, and each
 * read there is a trip over SSH, so git off there is git not read at all.
 */
export const REPO_FEATURES = ['git', 'topics', 'commands', 'servers'] as const
export type RepoFeature = (typeof REPO_FEATURES)[number]

/** Set means chosen; absent follows the level above (the project, then on). */
export type FeatureSwitches = Partial<Record<RepoFeature, boolean>>

/** All the switches read: a draft in a sheet passes as well as saved settings. */
type Switchable = Pick<ProjectSettings, 'features' | 'repoFeatures'>

/** A topic is branches: without git there is no topic to be in. */
const NEEDS: Partial<Record<RepoFeature, RepoFeature>> = { topics: 'git' }

/** The project's own answer, before any repository's. */
export function projectFeatureOn(settings: Switchable | null | undefined, f: RepoFeature): boolean {
  const need = NEEDS[f]
  if (need && !projectFeatureOn(settings, need)) return false
  return settings?.features?.[f] ?? true
}

/** What one repository (by `Workspace.repoName`; '' for none) ends up with. */
export function featureOn(settings: Switchable | null | undefined, repoName: string, f: RepoFeature): boolean {
  const need = NEEDS[f]
  if (need && !featureOn(settings, repoName, need)) return false
  const own = repoName ? settings?.repoFeatures?.[repoName]?.[f] : undefined
  return own ?? settings?.features?.[f] ?? true
}

/** The switched-off ones, as `Workspace.off` carries them. */
export function featuresOff(settings: Switchable | null | undefined, repoName: string): RepoFeature[] {
  return REPO_FEATURES.filter((f) => !featureOn(settings, repoName, f))
}
