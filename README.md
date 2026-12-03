# pi hub

**Mission control for [pi](https://github.com/badlogic/pi-mono) coding agents.** A pi extension plus a tiny local hub that every pi session connects to. Every file change your agents want to make waits in a diff reviewer until you approve it, and one dashboard shows what every agent is doing: questions, progress, tests, tasks, pull requests and results.

![Diff review](docs/screenshots/review-diff.png)

## Why

Running several pi agents in tmux panes means constant context switching: which pane is waiting on me, what did that agent just change, did its tests pass? pi hub turns that into one place:

- **Nothing touches disk without you.** `edit` and `write` calls are held until you approve them in the browser. You can approve only some hunks, comment on lines, ask the agent why, or ask it to revise the change in place.
- **One inbox.** Reviews, `ask_user` questions, agent messages, failing tests, PR/CI changes, file conflicts between agents and finished runs, with native notifications on macOS, Windows and Linux.
- **Every agent at a glance.** Each session gets its own color, a live card, a timeline, plan progress, cost, tokens and context usage.
- **Agents can coordinate.** They can see each other, message each other or you, and share a task board with dependencies.

## Features

### Diff review gate

| | |
| --- | --- |
| ![Negotiate](docs/screenshots/review-negotiate.png) | **Talk to the change before approving it.** Ask a question and the agent answers with its own model and context. Or just say what to change ("change line 32 to use a match", "rename chant to sing") and the agent rewrites the version under review into v2, v3… without approving or denying anything. Line numbers match the right side of the diff. Compare any version against the original or the previous one, then decide. |

- Split and unified views, word-level highlights, syntax colors, wrap, ignore-whitespace and context controls.
- **Partial approval.** Untick individual hunks; the file keeps the original text for those.
- **Line comments.** Click a line number. Comments are sent with your question, change request or denial.
- **Smart collapse.** Hunks that only swap hashes or versions (lockfiles, git revs) fold into one `8 lines · 3 distinct → 1` row:

  ![Hash bump collapse](docs/screenshots/review-collapse.png)
- **Always one diff ahead.** While you read a diff, the agent keeps working against a staged copy of your files, so the next diff is already waiting when you approve. Nothing reaches disk until you approve it. One diff is shown, one is buffered, and the agent pauses on the step after that. If you change or deny the current diff, the agent re-checks the buffered one: an unaffected diff simply appears next, an affected one is updated or thrown away and redone. Commands that change files wait until everything staged is decided. Turn it off in Settings.
- **How it works, drawn for you.** Complex changes (many lines, several files, new routes, calls, events or data stores) get a Mermaid diagram above the diff, on by default. The hub draws one from the code right away, then the agent replaces it with a diagram of the runtime behavior. Turn it off with the Auto-draw switch or in Settings, or press Draw diagram on any change.

  ![Change diagram](docs/screenshots/review-diagram.png)
- **Deny with feedback.** Your draft and line comments go straight back to the agent as the reason.
- **Trust.** Auto-approve a whole session (`/hub-trust auto`) or files matching a glob (Settings). Auto-approved changes are still logged.
- **Conflicts.** You get a warning when two agents touch the same file. If a file changes on disk while its review is open, approving writes nothing and the agent is told to re-read it.
- **The agent hears back.** Your comments, line comments and any hunks you excluded or edited are added to the tool result the agent sees, so its picture of the code matches what's on disk.
- **Intent next to the diff.** Each review shows what the agent said it was doing when it proposed the change, plus +/− counts in the queue and inbox.

### One workflow, wired together

The features feed each other, so less of your attention goes to each change:

- **Tests run before you look.** Every pending diff is tested in a throwaway git worktree with the change applied (dependency folders are linked, your files are never touched). The review shows pass or fail with the new failures, and the queue shows it per row. The command is the last test command the agent ran, or the repo's default.
- **Risk instead of reading order.** Each diff gets a low, medium or high risk from its tests, size, new connections to other systems, conflicts and file type. "Approve N safe changes" approves every pending diff that is low risk and passes its tests.
- **The task is the thread.** Whatever an agent produces while it owns a task is tagged with it: diffs, changesets, test runs, PRs, results, run summaries and graph notes. The task editor lists all of it. Agents can only move their own tasks, and an agent's "done" needs a passing test run for that task: a failing run is refused, and no run at all parks the task in Review with an Accept button for you. A merged PR closes its task, unblocks what depends on it and offers to remove the worktree.
- **Approval history sets the pace.** Agents you approve 90% of the time work two diffs ahead, agents you often deny wait for each review. Optional earned trust auto-approves small, low-risk, passing changes from those agents. Auto-approve can be timed (15 minutes, an hour).
- **One file, one decision at a time.** When two agents propose changes to the same file, the second waits until the first is decided, so you never approve both blind.
- **Knowledge stays honest.** Approved change diagrams are pinned to the files they touched. Notes on a file that changed are marked "may be outdated" until someone confirms them, and agents are told to check them. Agents get the notes most relevant to the files and task in front of them, plus how their repo connects to the others.
- **Only what blocks you interrupts you.** The top bar counts agents waiting on you. The inbox separates "Needs you" (reviews, questions, conflicts, stuck or quiet agents, budget) from FYI, and digest mode keeps FYI silent. An agent that fails the same way three times, goes quiet for too long, or passes the per-run cost limit lands in "Needs you", and can be stopped automatically.
- **Send it back.** A changeset can be returned with instructions instead of only kept or reverted, and turn changesets run the tests right away.
- **CI talks back.** When a watched PR's checks fail, the owning agent gets the failing checks and is asked to fix them.

### Changesets: bash writes and per-turn review

The gate catches `edit` and `write`. Everything else is caught by git snapshots:

- **Bash writes.** Before and after every `bash` call that isn't obviously read-only, the extension snapshots the working tree into a temporary git index, so your real index is never touched. Files the command created, changed or deleted show up as a **changeset** you can keep, or revert per file or per hunk. Reverts are only written if the file still matches what the command left, and the agent is told what you reverted.
- **Checkpoint mode.** Approving every edit doesn't scale past a couple of agents. Use `/hub-mode checkpoint` or the "Review: per turn" switch to let an agent edit freely; when its turn ends, everything it changed arrives as one multi-file changeset.

![Changeset](docs/screenshots/changeset.png)

Changesets need the agent's working directory to be a git repository.

### Knowledge graph

The Graph page maps the repositories your agents work in and explains how they communicate.

![Knowledge graph](docs/screenshots/graph.png)

- **Zoom from systems to functions.** Workspace → repository → domain → file → exported symbols. Scroll into a box or double-click it to go in, scroll out to go back up. Systems outside the current level stay visible at the edges, so you can always see what crosses the boundary.
- **Real connections, with evidence.** The scanner reads imports, HTTP routes and client calls, pub/sub topics, data store URLs, environment variables and package manifests for JavaScript, TypeScript, Python, Go, Rust and JVM code. Click a connection to see what travels over it and the `file:line` it came from. Matches that are only inferred are marked as likely or possible.
- **Notes that stay.** You and your agents can pin notes and relationships to any repo, folder, file or symbol. Agents get the notes for their repository at the start of each prompt, and can use the `hub_knowledge` tool or the "Ask an agent to document" button to add more.
- **Knowledge from tasks.** When an agent finishes a task it records what it learned through `hub_tasks`, and anything it notes while working on a task is tagged with it. The task card counts what it added, the task editor lists it with links into the graph, and an agent that finishes without recording anything is reminded to.
- **Draw your own.** Press **Draw link** (or `d`, or shift-drag) and drag from one box to another to connect them. Your links and notes are pink, marked "You", and reach agents as coming from you, separate from what agents wrote.
- **Written down.** Each repository and the whole workspace are kept as Markdown with Mermaid diagrams in `~/.pi/agent/hub/knowledge/`. Nothing is written into your repositories, and `.env` files, keys and credentials in URLs are never recorded.
- Repositories join automatically when an agent connects, and are rescanned after approved changes. You can also add any folder by hand.

### Multi-agent coordination

- **Spawn in a worktree.** "New agent" can create a `git worktree` on a fresh `agent/<name>` branch, then pick the model, review mode and trust, and link a task. "Spawn agent for this task" does it from the task editor. Spawn settings are applied by the hub when the new session registers, so an agent can't fake them.
- **Workspace slots.** Agents sharing a repo are numbered (`web #1`, `web #2`) everywhere in the dashboard and in pi's footer (`● hub coral #2/3`), and the Agents page groups cards by workspace.
- **Finds pi without the extension.** On macOS and Linux the hub lists running `pi` processes (via `ps`, `lsof` or `/proc`, and tmux) that never connected, shows their tmux pane, and tells you to run `/reload` there.
- **Shared context.** At the start of every prompt each agent gets a short system-prompt section listing the other agents, their tasks and the files they currently have in progress, with a nudge to coordinate through `hub_message` and `hub_tasks`.
- Keyboard: `a` approve · `d` deny · `j`/`k` next/previous change · `x` include/exclude · `n`/`p` next/previous review · `s` split · `w` wrap · `c` chat · `?` help.

### Agents and inbox

| | |
| --- | --- |
| ![Agents](docs/screenshots/agents.png) | ![Inbox](docs/screenshots/inbox.png) |
| ![Agent detail](docs/screenshots/agent-detail.png) | Message or steer any agent, broadcast to all, stop a run, rename it, jump to its tmux pane, ask for a summary, and read its full timeline and cumulative session diff. |

### Tests, tasks, PRs, results

| | |
| --- | --- |
| ![Tests](docs/screenshots/tests.png) | ![Task graph](docs/screenshots/tasks-graph.png) |

- **Tests.** Test commands the agent runs are captured automatically, and you can run them from the hub too. Parsers: cargo, nextest, go (`-v`/`-json`), pytest, jest, vitest, `node --test`. Each run shows new failures, fixed tests, flaky tests, a trend and per-test output.
- **Tasks.** A kanban board plus a dependency graph. Agents claim and update tasks with `hub_tasks` and get notified when a dependency finishes.
- **Models.** Settings picks one model for all agents, and each agent page can override it. Agents report the models they have keys for and switch on the spot. One without a key for the choice keeps its own and logs why.
- **Pull requests.** Uses `gh` to track each agent's branch. Every card shows a status in its own color (open, draft, merged, closed), labeled CI, Review and Merge badges, a days-open counter that turns amber then red as it nears the stale limit (7 days by default, set in Settings), its size, author, GitHub labels and linked task, plus plain reasons it needs you (CI failing, conflicts, changes requested, stale) or that it is ready to merge. Tiles at the top count what needs attention and double as quick filters, and you can filter by status, CI, review, agent, repo and text and sort by attention, age, update or number. Group them by status or by task: each task heads its own section with its status, owner and how many of its PRs are open or need attention, and PRs with no task come last. Filters are remembered. PR links an agent writes in a reply, a tool call or `bash` output (for example after `gh pr create`) are watched too, even in other repositories, and so is anything added with `hub_watch_pr`.
- **Results.** A searchable archive of every run's final answer.

![Pull requests](docs/screenshots/prs.png)

## Install

Requires **Node ≥ 22.18** and **pi** (`@mariozechner/pi-coding-agent`). There are no runtime dependencies to install and no build step: everything is strictly typed TypeScript that Node runs directly by stripping the types, the hub serves the dashboard's `.ts` files the same way, and the UI libraries are vendored.

```bash
git clone https://github.com/Gabril0/pi-hub.git ~/.pi/agent/extensions/pi-hub
```

Or as a pi package in `~/.pi/agent/settings.json`:

```json
{ "packages": ["git:github.com/Gabril0/pi-hub"] }
```

Start pi as usual. The first session starts the hub in the background on `127.0.0.1:4747`, and later sessions reuse it. Run **`/hub`** inside pi to open the dashboard. Your session's color shows in pi's footer (`● hub iris`).

To try the UI without pi, run `node scripts/demo.ts`. It starts a hub on `:4810` seeded with fake agents and prints the URL.

## How the review gate works

```mermaid
sequenceDiagram
    participant Agent as pi agent
    participant Ext as pi-hub extension
    participant Hub as hub (127.0.0.1:4747)
    participant You as browser
    Agent->>Ext: tool_call edit/write
    Ext->>Ext: compute the proposed file content
    Ext->>Hub: POST /api/reviews
    Hub-->>You: inbox + OS notification
    You->>Hub: ask / request change
    Hub->>Ext: review_ask / review_revise (SSE)
    Ext->>Ext: side call with the session's model
    Ext->>Hub: answer / new revision
    You->>Hub: approve (optionally partial) or deny + comments
    Hub->>Ext: review_decision
    Ext-->>Agent: apply the final content, or block with your feedback
```

- The extension hooks pi's `tool_call` event, so it works with any model or provider pi supports.
- If the hub is unreachable, pi falls back to a confirm prompt in the terminal.
- If the hub restarts, pending reviews are re-requested automatically. If an edit can't be previewed ahead of time, you still get a snippet-only review instead of a silent write.

## Tools and commands

| Tool | Purpose |
| --- | --- |
| `ask_user` | Ask you a question in the hub and the terminal at once; whichever answer comes first wins |
| `report_progress` | Publish a plan checklist to the dashboard |
| `hub_agents` | List the other connected agents |
| `hub_message` | Message another agent (by id, name or color) or `human` |
| `hub_tasks` | List, create, claim and update shared tasks, and record what was learned when finishing one |
| `hub_knowledge` | Read how a repo, folder or file connects, and record notes and relationships |
| `hub_watch_pr` | Track PRs by URL or `owner/repo#123`, including other repositories |

| Command | |
| --- | --- |
| `/hub` | Open the dashboard |
| `/hub-gate on\|off` | Toggle the review gate for this session |
| `/hub-trust auto\|review` | Auto-approve this session's changes, or go back to reviewing them |
| `/hub-mode gate\|checkpoint` | Approve each edit, or review each turn as one changeset |

## Platforms

| | macOS | Linux | Windows |
| --- | --- | --- | --- |
| Notifications | `terminal-notifier` (click opens the review) or `osascript` | `notify-send` | Native toast via PowerShell (click opens the review) |
| Jump to pane | tmux + focus Ghostty/iTerm/WezTerm/Terminal | tmux + `wmctrl` | focuses the terminal window |
| New agent | tmux window, or a new Ghostty/Terminal window | tmux window, or gnome-terminal/konsole/x-terminal-emulator | Windows Terminal tab, or `cmd` |

## Configuration

| Env var | Default |
| --- | --- |
| `PI_HUB_PORT` | `4747` |
| `PI_HUB_DIR` | `~/.pi/agent/hub` (state, token, config, logs) |
| `PI_HUB_GATE=0` | disable the review gate for that pi process |
| `PI_HUB_SESSION_ID` | override the session identity (default: tmux pane or pid) |
| `PI_HUB_SILENT=1` | no OS notifications |

Everything else (notification kinds, auto-approve globs, summaries, PR polling, the command used to spawn agents) lives in **Settings** and is saved to `~/.pi/agent/hub/config.json`.

**How the hub stays light.**
- State lives in `state.d/`: one file per collection, rewritten only when that collection changes. Each agent has an append-only event log, compacted when it grows. File contents, original copies and test output go to content-addressed blobs, which are stored once and cleaned up on start. An old single `state.json` is migrated automatically.
- The dashboard gets a slim snapshot (no file contents, no test lists, no agent-to-agent messages) and then field-level patches. Busy agent fields like activity time and cost are sent at most once a second per agent. Screens fetch details such as a test run's full list when you open them.
- Each screen redraws only when the collections it reads change. Layout animations run when you navigate or act, not on background updates.
- Sandbox tests reuse one worktree per repository, run at low CPU priority, test only each agent's newest pending change (its result covers the older ones), cancel runs that a newer change or your decision made pointless, and are capped at one at a time by default (**Settings → Sandbox test runs at once**). **Only run the tests next to the changed files** is an opt-in that narrows `vitest`, `jest`, `pytest`, `node --test` and single-module `cargo test` runs.

**Security.**
- The hub only listens on `127.0.0.1`, rejects unexpected `Host` headers (DNS rebinding) and rejects state-changing requests from other origins.
- There are two tokens:
  - The **agent token** in `~/.pi/agent/hub/token` only allows what an agent needs: register, report events, create reviews and changesets, answer review chat, ask questions, send messages, use tasks.
  - The **human token** lives only in the hub's memory and is handed to your browser when `/hub` opens the dashboard. Approving or denying, trust, review mode, config, running commands, spawning agents and messaging agents all require it.
- Because of this split, an agent with shell access can read its own token but cannot approve its own changes. The human token rotates on every hub restart; if the dashboard says the link expired, run `/hub` again.
- Rendered agent output goes through an allowlist sanitizer.

## Status

- ✅ **Real pi CLI:** `npm run smoke` drives the actual `pi` binary with the extension and a scripted model. The edit is held, approved through the hub, then applied.
- ✅ **122 automated tests:** approve, partial approve, deny with line comments, approval notes reaching the agent, stale-file guard, ask, revise in place, chat edits that make a new version without deciding, the one-diff-ahead buffer, trust mode, hub restart mid-review, bash changesets with revert, checkpoint mode, PR link watching, workspace slots, process discovery parsing, the knowledge graph at every zoom level, task knowledge and user-drawn links, model switching, sandbox test evidence with worktree reuse, cancellation and coverage, focused test commands, split state storage with blobs and migration, field patches, review risk and locks, the done gate, adaptive buffering, stuck and budget alerts, stale notes, change diagrams, agent-token permission limits, pull request ages, attention reasons, filters and task grouping, test parsers, security checks.
- ⚠️ **Not yet battle-tested** with long real-world sessions on every platform. Bug reports are welcome.
- **Known limits:**
  - Changes made through `bash` are reviewed after the command runs (as a revertable changeset), not blocked before it. Outside a git repository they are not tracked.
  - The hub covers agents on one machine. Finding unconnected pi processes is not available on Windows.
  - "Request change" uses an extra call to the session's model, which costs tokens.

## Development

```bash
npm install
npm test               # unit + end-to-end tests (pi SDK + scripted model)
npm run smoke          # real pi CLI through the review gate
npm run typecheck      # tsc in strict mode over every file, no emit
npm run hub            # node hub/server.ts
node scripts/demo.ts   # seeded hub on :4810 for UI work
```

```
extension/   pi extension: review gate, agent tools, hub client, side LLM calls
hub/         local server: state, SSE, notifications, tests, PR polling, terminal control
web/         dashboard (Preact + htm, no build step, vendored deps; served as type-stripped TS)
test/        node:test suites and the scripted model fixture
scripts/     demo hub and CLI smoke test
```

The dashboard look is "Soft Console", a soft dark neumorphic skin: one dark surface that controls are molded from, raised when you can press them and pressed in while they hold a value, with color reserved for status lights. Its tokens and component styles live in `web/soft.css`, loaded after the base styles. Diffs, test output and the graph stay flat so they read cleanly.

## License

[MIT](LICENSE)
