/**
 * Handshake between interface and core (§13, "poignée de main de version").
 * MAJOR must match exactly: a mismatch means the UI refuses to talk to the
 * core rather than mis-decoding it. MINOR may differ (additive changes only).
 */
/**
 * 2.5 — `GitState.behindBase`. Not a new method, but the same failure it
 * guards against: a core that has not been restarted sends no such field, the
 * window reads it as zero, and Catch up says "already up to date" while the
 * base has moved on. A missing number that looks like a real one is worse than
 * a missing method, which at least names itself.
 *
 * 2.6 — the `pull` operation. `git.plan` is one method whatever the verb, so an
 * older core does not answer `unknown_method`: it falls through its own switch
 * and returns a plan with no steps at all, which reads as "there is nothing to
 * do" rather than as a daemon nobody restarted.
 *
 * 2.7 — the `agent-progress` push. Additive, and an older core simply never
 * sends it — but what is then missing is the number that tells a long turn
 * apart from a hung one, and a window silently short of it would have nobody
 * to ask. Bumped so the banner says which half is out of date.
 *
 * 2.8 — `core.logs`, and `CoreStatus` says which app started the service, where
 * it keeps its data and what PATH it runs with. The window compares that
 * version with its own: a service left running across an update is the one
 * that has to be restarted.
 *
 * 2.9 — `declare.forgetGuess`, and `Declarations.guesses`. An older core sends
 * no guesses, so the sheet would go back to saying "nothing declared" over a
 * repository that has a Start.
 *
 * 2.10 — `fs.readImage`, so the Code tab can show an image rather than open
 * it as an empty text file.
 *
 * 2.11 — `agent.find`, `agent.restore`, and `agent.delete` answering `kept`: a
 * conversation with a memory is hidden rather than deleted. An older core
 * deletes it, and the notes that name it lead nowhere.
 *
 * 2.12 — `agent.removed`, so the drawer can show what was removed but kept.
 *
 * 2.13 — `git.graph`, `git.show` and `git.showFile`, for the Commits tool.
 *
 * 2.14 — `AttachmentInput.quoted`, a passage of the thread referred to. An
 * older core drops the field and hands the engine the passage as a paste:
 * its own words, presented as new material, with nothing to say which.
 *
 * 2.15 — `terminal.open` takes a `projectId` in place of a `workspaceId`, for
 * a shell at the project's root. An older core refuses it: unknown workspace.
 *
 * 2.16 — `terminal.history` and `terminal.forget`. An older core also records
 * nothing: the shell it opens is not asked what it runs.
 *
 * 2.17 — `agent.permission` takes `answers`, and agents are handed
 * `AskUserQuestion`. An older core never offers the tool, so nothing is asked.
 *
 * 2.18 — `agent.memorize`, behind the composer's `/memorize`.
 *
 * 2.19 — `agent.summary`, and a `conversation` quote: another conversation of
 * the project tagged with `@`. An older core has no summary to give.
 *
 * 2.20 — `topic.open` takes `branch`, an existing branch to open the topic
 * on. An older core ignores it and forks a new branch named after the topic.
 *
 * 2.21 — `topic.open` takes `bases`, a base per repository. An older core
 * ignores it and forks every repository from the one `base`.
 *
 * 2.22 — `GitState.incoming`, and for the reason 2.5 gives: an older core
 * sends no such field, the window reads it as zero, and Pull never appears.
 *
 * 2.23 — `topic.rebase` takes `bases`, a base per repository, and its plan
 * carries `targets`. An older core ignores the first and replays every
 * repository onto the one `base`; without the second the rows say no count.
 *
 * 2.24 — `GitState.hasRemote`. An older core sends no such field, and the
 * window reads its absence as "has one": Push is offered as before.
 *
 * 2.25 — `project.untrackRepo`, `project.trackRepo`, and
 * `ProjectSettings.untrackedRepos`.
 *
 * 2.26 — `git.undoCommit`, behind Undo commit in the Commits tool.
 *
 * 2.27 — `CommitDetail.branches`. An older core sends none, and the card
 * falls back to the labels the graph has for that commit.
 *
 * 2.28 — `agent.rename`, behind a double-click on a conversation's title.
 *
 * 2.29 — `memory.erased`, `memory.readErased`, `memory.restore`, `memory.purge`. `memory.erase`
 * keeps the file instead of sending it to the Trash; against an older core the
 * window lists nothing under Erased.
 *
 * 2.30 — `git.blame`, and `git.graph` takes `path`. An older core has no
 * blame to give, and ignores `path`: the file's commits are the whole graph.
 *
 * 2.31 — `terminal.open` says whether the shell is `integrated`, and an
 * integrated zsh binds the key a command sent from the conversation is run
 * with. Against an older core the window waits a moment and presses Enter, and
 * zsh's history expansion gets at any `!` in the command.
 *
 * 2.32 — the `terminal` quote: a command's output brought back to the
 * conversation that gave it. An older core drops the kind and hands it over as
 * a plain paste, so the engine is not told it is the command's own output.
 *
 * 2.33 — `docs.index`, `docs.page`, `docs.setHome`, and `DocsInfo` says the
 * repository, folder, exclusions and page contract. An older core has no index
 * to give, and the Docs reader lists nothing.
 *
 * 2.34 — `docs.signals`, `docs.draft`, `docs.dismissOffer`, `docs.dropFlag`: the
 * flags agents leave on pages and the offers made at Send and `/next`. An older
 * core offers nothing, and the band says nothing is waiting.
 *
 * 2.35 — Alongside: `alongside` on `agent.start` and `agent.resume`, shared
 * locks (`LeaseInfo.shared`, `Workspace.leases`, `ScopeBlock.shareable`), and
 * the `peers` tool. An older core ignores the flag and refuses the start on
 * the lock, which reads as Alongside not working rather than as a service
 * nobody restarted.
 *
 * 2.36 — messages between conversations: the `tell` tool, `Conversation.inbox`
 * and the `agent.peer_message` event. An older core has no inbox, so nothing
 * shows as waiting.
 *
 * 2.37 — Fork: `agent.fork`, `AgentTurn.branched` / `forkable` and
 * `Conversation.forkedFrom`. An older core answers `unknown_method`.
 *
 * 2.38 — groups: `project.group`, `project.renameGroup`, `project.ungroup`,
 * and `Workspace.groupId`. An older core finds no repository two levels down,
 * so a project already laid out in groups lists them as nothing at all.
 *
 * 2.39 — `agent.mark` and `Conversation.mark`: a status and a note set by hand
 * on a conversation's tab. An older core answers `unknown_method`.
 *
 * 2.40 — `agent.delete {hide}`: `/clear` puts a conversation in the removed
 * list even when no memory keeps it. An older core ignores it and deletes.
 *
 * 2.41 — `topic.mark` and `Topic.mark`: the conversation's status and note,
 * set by hand on a topic's header. An older core answers `unknown_method`.
 *
 * 2.42 — a fourth mark kind, `brainstorm`. An older core drops it on save and
 * keeps only the note.
 *
 * 2.43 — `agent.gitPlan` and `AgentWrap.git`: a recap may carry the staging,
 * commit or push the person asked for, run by Cockpit on their click. An older
 * core answers `unknown_method`.
 *
 * 2.44 — `project.pull`: every repository of the project brought level with
 * its own branch on origin, in one plan. An older core answers `unknown_method`.
 *
 * 2.45 — `repo.mark` and `Workspace.mark`: a status and note on a repository's
 * own checkout, kept until changed. An older core answers `unknown_method`.
 *
 * 2.46 — Send to is one act: `ProjectSettings.landing` and `mergeHere` are
 * gone, `landsOn` remembers where each repository was last sent, and
 * `review.merge` no longer asks the project. An older core drops `landsOn`
 * and refuses the merge.
 *
 * 2.47 — the core can live on another machine: `host.browse` lists its
 * folders for the window's picker, `CoreStatus.bind` and `projectsRoot` say
 * where it listens and where new projects go, and `workspace.openIn {locate}`
 * hands back the path or address for the window to open itself. An older core
 * answers `unknown_method` to the first and runs the last on its own machine.
 *
 * 2.48 — `CoreStatus.previews`: the address a dev server on a remote core is
 * opened at. An older core leaves it out, and links stay at localhost.
 *
 * 2.49 — Accounts: `accounts.*`, `Conversation.account`, `agent.start
 * {account}` and `agent.setAccount`. An older core answers `unknown_method`
 * and runs every conversation as the machine's own login.
 *
 * 2.50 — `accounts.repos`, the list a clone is picked from. An older core
 * answers `unknown_method`, and the URL is typed as before.
 */
/*
 * 2.51 — Repositories on another machine: `remote.*`, `Workspace.remote`,
 * `ProjectSettings.remoteRepos`.
 *
 * 2.52 — Feature switches per project and repository: `ProjectSettings.
 * features` / `repoFeatures`, `Workspace.off`. Set through `project.settings`.
 *
 * 2.53 — `remote.publicKey`: Cockpit's own SSH key, `keyId: 'cockpit'`. An
 * older core answers `unknown_method` and the form offers the other two keys.
 *
 * 2.54 — `move.*`: a project and its conversations, moved to another core.
 * The sending core asks the server for 2.54 before it packs anything.
 *
 * 2.55 — `accounts.limits`: each Claude account's plan limits. An older core
 * answers `unknown_method` and the account menu shows no bars.
 *
 * 2.56 — tickets in the composer: `LoadoutChoice.ticketOff` leaves the topic's
 * ticket out of a conversation's opening; `QuoteSource` `ticket` is a ticket
 * picked with `@`, whose text `tickets.get` now answers with, and its
 * `problem` says why a read failed in the window's terms. An older core
 * ignores `ticketOff` and sends a picked ticket as quoted text.
 *
 * 2.57 — Trello beside Jira: `TicketsStatus.provider` `trello`, the account
 * kind `trello`, `tickets.connect`'s `key` (Trello's API key), and a ticket's
 * optional `due`, `checklists` and `webLinks`. An older core has no Trello
 * and answers a Trello project as one with no tracker.
 *
 * 2.58 — `tickets.places` and `tickets.setTracker`: the Tickets picker in a
 * project's settings. A tracker kept on this machine is a capability whose
 * `source` is `settings`.
 *
 * 2.59 — `CockpitSettings.statuses`: the statuses are a list kept in
 * Settings, and a mark's kind is any id in it. An older core keeps the four
 * built-in ones and drops any other kind on save.
 *
 * 2.60 — the agent's browser: `browser.watch` / `browser.unwatch` /
 * `browser.input` / `browser.navigate` / `browser.shot` / `browser.info`, and
 * the `browser-state` / `browser-frame` pushes, sent only to a window watching.
 *
 * 2.61 — the Browser tool's devtools and pick: `browser.devtools` /
 * `browser.request` / `browser.storage` / `browser.storageEdit` /
 * `browser.evaluate` / `browser.clearLog` / `browser.inspect` /
 * `browser.pick`, the `browser-devtools` push, and the `element` / `devtools`
 * quote sources. An older core has none of them: the pick would do nothing
 * and the panels would stay empty with no one to say why.
 *
 * 2.62 — a model or effort sent with a turn applies to that turn, not to the
 * next launch, and `AgentTurn.pick` keeps it.
 * 2.63 — `agent.compactions`: the summaries a conversation was compacted to.
 * `CockpitSettings.pauseLimit`, and `why` on `agent.compacted`.
 *
 * 2.64 — `remote` on `browser.watch`, and `browser.seen`: a window across a
 * network gets binary frames, paced by what it has drawn. An older core
 * ignores `remote` and sends base64 ones, which the window still draws.
 *
 * 2.65 — `agent.updateEngine`, and `version` / `updatable` on `agent.engines`.
 * An older core says neither, so Settings offers no Update.
 *
 * 2.66 — `fs.rename` / `fs.create` / `fs.trash`, the Code tree's right-click
 * menu, and `workspace.openIn {finder}` on a file shows it in its folder
 * where an older core opened the file itself.
 *
 * 2.67 — `pathsBy` on `git.commit` / `git.draftMessage`: files ticked in
 * several repositories at once. The window sends `paths` beside it, which is
 * what makes an older core refuse rather than commit everything.
 *
 * 2.68 — `topic.ticket`: a ticket linked to a topic that already exists.
 */
export const PROTOCOL_VERSION = { major: 2, minor: 68 } as const

export function protocolCompatible(a: { major: number }, b: { major: number }): boolean {
  return a.major === b.major
}

/**
 * A core older than the window is compatible but incomplete: every method
 * added since its build answers `unknown_method`, which surfaces as a bare
 * method name in a toast and looks like a bug in the feature rather than a
 * daemon nobody restarted. Bump MINOR whenever an RPC method is added, so this
 * says so out loud.
 */
export function coreIsBehind(core: { major: number; minor: number }, ui: { major: number; minor: number }): boolean {
  return core.major === ui.major && core.minor < ui.minor
}
