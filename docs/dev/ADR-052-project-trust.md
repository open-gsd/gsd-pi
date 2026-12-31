<!-- Project/App: gsd-pi -->
<!-- File Purpose: ADR for the one answer per project that decides whether GSD uses the files and commands of a project. -->

# ADR-052: Project Trust — One Answer per Project

**Status:** Accepted
**Date:** 2026-12-30
**Related:** [ADR-008](ADR-008-gsd-tools-over-mcp-for-provider-parity.md) (workflow tools over MCP), [ADR-036](ADR-036-tool-surface-readiness.md) (tool surface readiness), [Project trust](../user-docs/configuration.md#project-trust) (user guide)

## Context

A project can bring its own setup: settings, extensions, agents, skills, prompts, workflow
files, rules, themes, system prompt files, a worktree hook, MCP servers and check commands. GSD also starts other
agent programs, which read the files of a project by themselves. The user decides which
projects may bring their own setup.

GSD runs in many ways: in a terminal, in print, JSON and RPC mode, headless, as an MCP
server, behind the web interface, VS Code and the daemon, and as a child of another GSD.
All of them need the same rules, also when nobody can answer a question.

## Decision

**One answer per project folder.** The unit is the folder whose `.gsd` GSD uses, called the
file root here. An answer does not count for a subfolder that is a project of its own, for
another checkout or for a copy. A worktree that GSD made, and the copy of an isolated
subagent, count as the project that they belong to. A folder without a file root has no saved
answer and `--approve` has no effect there. `--no-approve` still counts.

**One decision per process.** GSD decides at its start, before it loads the settings,
extensions and other project files that need a yes. To find the file root and to word the
question, it first looks where `.gsd` and `.git` are and which of these files exist.
`gsd headless new-milestone` also reads its brief and creates `.gsd/` before the decision, so
that the answer is for the new project. The order is: the flag of this run, the saved answer
for the file root, a yes for commands only from the parent process, else no answer. After
the start, only an answer to a question or the automatic yes changes the decision.

`src/resources/shared/project-trust.ts` keeps the decision. Code with a session, such as the
preferences wizard, asks `ctx.isProjectTrusted()` instead. The providers for Cursor, Gemini CLI
and Antigravity get the answer of the session in the options of the turn (`projectTrusted`).
These ways agree: the start gives the session the same decision. A host that serves many
projects (the web interface, the MCP server package, the daemon) leaves the decision to the
sessions that it starts.

**Files and commands can have two roots.** GSD fixes the project for check commands, the command
root, at its start. GSD takes the real path of the folder first, so a link or a mapped drive
gives the same project as the folder itself. A worktree that GSD made belongs to its project. A
repository inside such a worktree is another checkout: no answer counts there.

Inside a Git checkout the command root is the nearest initialized GSD project: a folder
whose `.gsd` has `gsd.db`, `PREFERENCES.md` or, in the older spelling, `preferences.md`. When
there is none up to the root of the checkout, it is that root. The folder that holds the home
of GSD does not count for a start below it. Outside Git, the command root is the folder of the
start.

The usual case of two roots is a start in a subfolder of the project. The command root then
contains the file root in the same checkout, and GSD decides a separate answer for the command
root together with the start. It is for commands only, and `/trust` shows the command root and
its answer too:

- A flag of this run counts for the commands in the command root too.
- Without a flag, the saved answer of the command root counts.
- Without both, the answer for the file root allows or stops the commands. The automatic yes
  is not passed on in this way.

When the two roots differ and the command root does not contain the file root in this way, the
process has no answer for the command root. An example is a start in `repo/app/src` when `repo`,
the root of the checkout, and `repo/app` are both initialized: the file root is `repo`, and the
command root is `repo/app`. GSD then refuses the check commands, also with a flag of this run,
and names the folder to start in.

The command root does not change in a process. When a folder becomes a project of its own
during a session, GSD asks nothing and runs no check command there until it is started there
again.

One place gives the command root and its answer: `commandsDecision` in `project-trust.ts`. The
start of auto mode, every runner of a check command, the texts of a refusal and `/trust` use it.
It gives the same result for the project and for any folder in it. Each caller passes the folder in
which it works. The answer for the files never takes the place of an answer for the commands, and a
yes for commands is saved only for the command root that the question named.

**Where the answer is.** Saved answers are in `agent/trust.json` in the home of GSD, by
default `~/.gsd`. Only the lasting answers of the two questions and `/trust` write there. A
saved yes counts for the exact path, a saved no also in another letter case. A later change
on disk counts from the next start. In the user's settings, `"defaultProjectTrust": "never"`
turns both questions off, and `"always"` has no effect.

**Two questions, both only in a terminal.** The question at the start comes when there is no
answer and the project has files that need one, the folder is in a bare Git repository, or the
provider is one of the external programs below. Enter means no there, and the no is saved. The
question for the commands comes when auto mode, a parallel start, a workflow with a
`shell-command` check or a check of the doctor needs a yes and there is no answer. Enter means
no there too, but it saves nothing, and GSD asks again next time.

The doctor and recovery pages in the browser use the web host’s flag or the saved answer for
the project, so a one-run yes in a separate session does not reach their checks.

**The kinds of yes**

| Kind | How it is given | What it covers |
|---|---|---|
| Saved | "Yes, always for this project" at the start, or `/trust` for the next start | The files of the project and its commands, at later starts too |
| For one run | "Only this time" at the start, or `--approve` | The files of the project and its commands, in this run |
| Saved during a session | "Yes, for this project" in the question for the commands | The check commands in this session. From the next start, also of a worker, the same as a saved yes |
| Commands only | "Only this time" in the question for the commands | The check commands, in this run |
| Automatic | GSD itself, for a new, empty project | The check commands, in this run |

The automatic yes is not an answer of the user and is not saved. It is for auto mode and a
parallel start. A workflow with a `shell-command` check does not get it by itself. A folder is
new and empty when it holds nothing but a new `.git`, the `.DS_Store` file of the macOS Finder
and GSD's own messages and empty folders. GSD compares names and kinds, and the lines of the
Git config. `gsd headless new-milestone` also allows the brief that it has just written. There
is no automatic yes when a folder above has a `.git`, when the user's global preferences set
`workspace` or at least one entry in `verification_commands`, or when GSD cannot use them.

**Which files need a yes.** A project file needs the yes when GSD takes from it what GSD does or
what a command of the user means: settings, code, definitions, prompts, templates and rules. A
file with content that the model works on needs none: plans, knowledge, `AGENTS.md`,
`AGENTS.override.md` and `CLAUDE.md`. GSD checks a path that it takes from a file, and runs a
command from it only with the yes for commands.

**Workflow files of a project need the project's yes.** They are the YAML and Markdown files
directly in `.gsd/workflows` and `.gsd/workflow-defs`. Without a yes for the files, `/gsd workflow`
and `/gsd start` use the workflows of GSD and the user's own. When only the project has a workflow
of that name, `/gsd workflow <name>` starts nothing and says so. Other content of `.gsd/workflows`,
such as the artifact folders that GSD makes there, does not count as a file that needs a yes. In
the home folder of the user, these folders hold the user's own workflows.

**A stored run needs the same.** A YAML run keeps the definition that it started with. With a yes
for the files, the run goes on. No step of it runs after a no, or when the saved answers cannot
be read. Otherwise it goes on when its definition is what the workflow of GSD, or the user's own,
gives now with the parameters of the run. The answer at the creation of the run does not count.
GSD imports a run folder of an older release only with a yes for the files, and checks its
definition first.

**Artifact folders stay inside the project.** This is so for each workflow with an `artifact_dir`,
of every source, with and without a yes. The value is a relative path without `..`, and the folder
is in the project after GSD follows the links in its path. For a path below `.gsd/`, the folder
that `.gsd` leads to counts as part of the project. GSD checks this again directly before it makes
the folder. In the same way, the files that a workflow step names stay inside the folder of its
run.

**The state folder.** `.gsd` is the place of GSD's own files, so GSD checks where it leads
(`state-folder.ts`). Without a yes, `.gsd` may be a real folder or one of these links:

- to the state folder of this project in `projects/` of the GSD home, or of `GSD_STATE_DIR`
- to a kept folder in `projects/` whose `repo-meta.json` names this checkout or its remote
- in a worktree that GSD made, to the state of its project

Every other target needs the yes for the files, and the question at the start names it. This is so
for a target inside the project too. A yes for commands only does not count. Without the yes, a
session goes on without the state of the project and says so once. Only the question at the start
reads the preferences there, to name the worktree hook that a yes would allow. A command that needs
the state stops with the same text. `gsd headless` ends with exit code `10`, and a session command
with structured output gives one blocked result with the reason. `query`, `recover`, `migrate`,
`discard-milestone` and `doctor rescue` print nothing on stdout then. Plain `gsd headless doctor`
reports the problem and ends with `1`. A wrong argument or a brief that cannot be read ends a
command earlier, with `1`. GSD changes nothing in the target. The marker `.gsd-id` alone does not
make a target the state of a project: the `repo-meta.json` there must name the project. The other
links above `.gsd`, such as a linked GSD home, are the user's own.

One level deeper, the entries that GSD writes itself are real files and folders, also with a yes.
Examples are `activity`, `debug`, `runtime`, `milestones` and `gsd.db`; `OWN_STATE_ENTRIES` is the
list. GSD stops and names an entry that is a link. The folders that the user fills, such as
`skills`, may be links.

Below these entries, the shared writers (`atomic-write.ts` and `json-persistence.ts`), the cleanup of
logs and runtime files and the repairs of the doctor check each folder on the way before they write,
delete or move something. A link there stops only this one operation, and the message names it. A file
can have a second name, a hard link: GSD replaces or removes only its own name, and does not use such a
file as the brief of a run or as the saved forensics prompt. A path does not always show that it is
state, because the user chooses the name of a linked folder. So the writers ask `stateRootOf()` in
`paths.ts`, which knows each state folder that `gsdRoot()` gave out, also for another checkout. The
settings in the GSD home and the project files of a worktree are no state, and their links stay as the
user made them.

**Names and paths from the state.** A value of the state becomes a file name only through
`stateName()` in `state-name.ts`, which refuses a value that is not one plain name. A builder that
refuses writes no file, and a reader finds none; what the database already holds stays. The doctor
reports each row with such an ID, also when it has no file. GSD follows a saved path only when it belongs
to this project: a quick task of another repository stays as it is. A paused session goes on only in the
worktree that Git records for its milestone in this checkout, in a container that is no link, or in the
project when that worktree is missing; a pause that names another folder stops auto mode and stays saved.
Checkouts that share a state folder
share one record of parallel work, and each of them can read, take up, save and remove it. GSD does
not trust the saved folder in it: no milestone worker starts there and no slice worktree is removed
unless it is the worktree of this checkout, and `/gsd parallel status` names a folder of another one.
GSD opens only a regular file below the state folder in the browser.

**Rules and the forensics prompt.** Rules in `.gsd/rules` need the yes for the files. Without it,
GSD uses the user's own rules in `~/.gsd/agent/rules`. At a start in the home folder,
`~/.gsd/rules` holds the user's own rules too. They load without a question and take precedence
over rules of the same name in `~/.gsd/agent/rules`. A project below the home folder still needs
its yes. `/gsd forensics` saves its prompt for a follow-up in `.gsd/runtime`. GSD uses the saved
prompt with that yes, or when the same process wrote it. GSD writes this file itself, so the
question at the start does not name it.

**What a no stops.** A no is a saved no, `--no-approve`, or `never` without a saved answer.

- The files listed above, and the entries of `PREFERENCES.md` that name a worktree hook,
  skills, check commands or `experimental.rtk`.
- Auto mode, `/gsd run-hook`, and these checks of the doctor: build, test and Git remote.
- YAML workflows that GSD runs step by step (`yaml-step`), also those without a
  `shell-command` check. This is so for workflows of every source.
- The MCP servers from `.mcp.json` and `.gsd/mcp.json`, also approved ones. The approvals
  stay saved and count again after a yes.

A `oneshot` or `markdown-phase` workflow of GSD, or one of the user's own, gives the model a
prompt, and GSD runs no check command for it. It starts without a yes, also after a no.

**Without an answer**, the files are skipped too. What needs a yes for commands, and does not
get the automatic one, asks in a terminal and does not start elsewhere. A workflow of GSD, or one
of the user's own, without a `shell-command` check runs, and an MCP server that the user approved
works.

**When the saved answers cannot be read** and the run has no flag, GSD skips the files. It
starts neither auto mode nor a `yaml-step` workflow, and asks no question, also in a terminal. A
start after the repair of the file reads it again. This state is not a no, so approved MCP
servers still work.

**What works without a yes.** Sessions with the user's own settings, extensions, agents, skills
and rules; the `oneshot` and `markdown-phase` workflows of GSD and the user's own; `gsd headless
status` and `query`; the other entries of `PREFERENCES.md`; `AGENTS.md`, `AGENTS.override.md`,
`CLAUDE.md`, `KNOWLEDGE.md` and `CODEBASE.md`; the MCP servers that GSD sets up itself. The
user's own MCP servers work in GSD's own MCP client. GSD does not write `.mcp.json` or
`.claude/settings.local.json` without a yes for the files, except for `/gsd mcp init`.

**MCP approvals stay separate.** A yes for the project approves no server. Each `stdio`
server that the user or the project configures, and each HTTP server from a project file, has
its own approval, which covers the server as it is written in the file, in one folder. An HTTP
server from the user's own `mcp.json` needs none.

**Child processes and MCP sessions.** GSD passes the answer as an argument, never in a file.
The child works out its own file root and decides:

- A no of this run goes to every child as `--no-approve`.
- A saved no goes in the same way, except to a child in a project that has its own yes in this
  process. The web host does not get it: its sessions read the saved answer.
- A yes for one run goes as `--approve-for <folder>`. For commands only the value is
  `commands:<folder>`, and for the automatic yes `empty:<folder>`. The child ignores a value
  that does not name its own file root.
- A saved yes, `never`, and the state that the saved answers cannot be read are not passed.
  The child reads the answers itself.

The workflow server that GSD starts for Claude Code, and `gsd --mode mcp`, get the answer in
the same way and pass it to the sessions that they start.

**External agent programs.** GSD can limit Claude Code from outside, so Claude Code runs
without a yes: with the MCP servers that GSD builds and, outside a GSD phase, the user's own
Claude Code settings, but without the user's own MCP servers and claude.ai connectors. When
the computer has a managed MCP file of an organisation, Claude Code cannot run with these
limits, so GSD does not start it without a yes for the files. A GSD phase uses the strict MCP
mode with a yes too, so there a yes does not help: the way on is another provider. GSD has no
such limits for Cursor, Gemini CLI and Antigravity, so they start for a turn only with a yes
for the files. A new provider of this kind needs an entry in `SELF_READING_PROVIDERS`
(`src/project-trust-prompt.ts`) and a call of `requireTrustedProject()` at the start of a
turn. GSD checks the version and sign-in of these four programs in its own folder until the
project has a yes.

**Git.** GSD sets `core.fsmonitor=false` for itself and its children. In a bare repository, or
when GSD cannot tell, it also sets `safe.bareRepository=explicit`. Only a yes for the files at
the start ends this.

With `git.isolation` set to `branch` or `worktree`, GSD commits the changed files and makes a
branch for a workflow of `/gsd start`, for a `markdown-phase` workflow and for a quick task. These
steps work on the whole checkout, and an answer covers one project folder. So without a yes for the
files, GSD takes them only when the project is the root of its checkout. A worktree that GSD made
is a checkout of its own. In a project inside another repository, without the yes, GSD works on the
current branch and says so.

The same rule, with the same exception for the root of a checkout, holds when GSD closes a quick
task by itself. In a project inside another repository, without the yes, it commits and merges
nothing, keeps the task, and says how to finish it. The answer at that moment counts, not the one
at the start of the task. The user may ask for the merge without a yes. It can still stop, for
example at staged changes or a conflict.

**The brief of a new milestone.** `gsd headless new-milestone` writes the brief into `.gsd/` and
puts the SHA-256 of those bytes first in the command. The session uses the first hash. A person
can also type the flag with the matching hash of those exact bytes. A project file alone cannot
supply the command argument. Without a hash the session opens normal entry and leaves the file
alone. With a hash it checks the brief before applying `--deep`. A missing or changed brief
ends the run with exit code `1`.

**Runs that cannot ask.** They skip the files. A session that skips some names them in one
text (`project-notice.ts`), which can also say which model it uses. In headless mode, a
refused start of auto mode ends before the first model request with exit code `10`. After a
refused turn of an external program the code is normally `1`, also in a new, empty folder,
where auto mode itself may start. The two kinds of refusal contain fixed text from
`packages/contracts`, so the hosts know them.

## Limits

- An answer belongs to a path. When other content takes the place of a project at the same path,
  the answer still counts.
- The user's own computer is trusted input: the environment, links and mapped drives, the state
  folder of GSD, the saved answers and the flags.
- A project with a yes can name other folders for its work, for example in `workspace` or in its
  stored state. Its yes covers what it starts there, within the checks of this decision.
- A yes for a folder also covers agents in `.gsd/agents` and `.pi/agents` of the folders above it,
  and skills in `.agents/skills` up to the root of its checkout.
- A clone or a submodule inside a worktree that GSD made cannot get an answer. To work in it with
  its own files, clone it outside the worktree.
- When GSD cannot find the real path of a folder, it runs no check command there.
- The search for the root of a checkout ends after 30 levels.

## Alternatives considered

- **One question for each kind of file.** The answer is more exact, but users get several
  questions in one start and can hardly say what is on. One answer is easier to understand
  and to change.
- **An answer for a folder and everything below it.** This needs fewer questions. But a
  subfolder can be a project of another origin, so an answer counts for one project.
- **One store for the project and its MCP servers.** This saves questions. But the entry of a
  server can change after the answer, so the approvals stay separate.
- **Asking in every host.** Web, RPC and MCP clients differ in what they can show. So the
  questions about the project are in a terminal only, and the other hosts say how to answer.
- **No automatic yes.** The rule is then simpler, but a new project begins with a question
  about an empty folder.
- **Passing the answer in an environment variable.** The programs of a session inherit it,
  also a GSD that works for another project. An argument reaches one child and names its
  project.

## Consequences

- With a saved answer for a project, GSD does not ask the two questions there again. Users
  of Claude Code, Cursor, Gemini CLI and Antigravity get the question at the start in a
  project without an answer, also when it has no files that need one.
- A headless or CI run that uses the files of the project needs a saved yes for the same user
  account and folder, or `--approve` before the command word. A run that starts auto mode needs
  the same, unless the automatic yes applies.
- Existing approvals of `stdio` servers are asked once more. HTTP servers of project files
  need an approval.
- In a run that cannot ask and has no saved approvals (CI with a new GSD home, headless auto
  mode with worktree isolation, parallel workers), configured `stdio` servers and HTTP servers
  from project files cannot be approved. An HTTP server in the user's own `~/.gsd/mcp.json`
  needs no approval.
- A program in `GSD_WORKFLOW_MCP_COMMAND` must accept the argument with the answer.
- An extension that starts a session passes the answer on with a settings manager, or with a
  default resource loader that has one. Without both, the session does not use the settings of
  the project.
- New code asks first: `isProjectTrusted()` before it uses a project file that needs a yes,
  `projectWorkflowDirs()` for the folders with workflow files of the project,
  `project-commands.ts` before it runs a command, and `projectRefusal()` before it uses an MCP
  server from a project file.
- New code gets the state folder from `gsdRoot()`, never from a joined `.gsd` path of its own, and
  changes files there with the shared writers or after `statePath()`. A new file or folder directly in
  `.gsd` goes into `OWN_STATE_ENTRIES`; a test compares the list with the code that writes.
- A project whose `.gsd` leads to a free folder needs the yes once, also in CI.
- Known limits of the state folder: code that appends to a file or writes it directly, such as the
  journal, the notifications and the worker logs, checks the folder and its first level, not the links
  below. Another process of the same user can change an entry between the check and the use. Checkouts
  that share a state folder also share the status and the signals of a parallel milestone, so a stop in
  one can reach the worker of another.
- Hooks and filters that Git itself runs are outside this decision.
