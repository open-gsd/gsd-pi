# The Customization Stack

Pi has four layers of customization, each serving a different purpose:

```text
┌─────────────────────────────────────┐
│           Extensions                │  ← TypeScript code. Full runtime access.
│  Custom tools, events, UI,          │     Can do anything.
│  commands, providers                │
├─────────────────────────────────────┤
│           Skills                    │  ← Markdown instructions + scripts.
│  On-demand capability packages      │     Loaded when the task matches.
│  loaded by the agent                │
├─────────────────────────────────────┤
│       Prompt Templates              │  ← Markdown snippets.
│  Reusable prompts expanded          │     Quick text expansion via /name.
│  via /templatename                  │
├─────────────────────────────────────┤
│           Themes                    │  ← JSON color definitions.
│  Visual appearance                  │     Hot-reload on change.
└─────────────────────────────────────┘
```

### Extensions

TypeScript modules with full runtime access. They can hook into every event, register tools the LLM can call, add commands, render custom UI, override built-in behavior, and register model providers. Extensions are the most powerful customization mechanism.

**Placement:**

- `~/.gsd/agent/extensions/` (global)
- `.gsd/extensions/` (project-local)

See the companion doc **Pi-Extensions-Complete-Guide.md** for the full 50KB reference.

### Skills

On-demand capability packages following the [Agent Skills standard](https://agentskills.io). A skill is a directory with a `SKILL.md` file containing instructions the agent follows. Skills are progressive: only their names and descriptions are in the system prompt. The agent reads the full SKILL.md only when the task matches.

**How skills work:**

1. At startup, pi scans for skills and extracts names + descriptions
2. Descriptions are listed in the system prompt
3. When a task matches, the agent uses `read` to load the full SKILL.md
4. The agent follows the instructions, using relative paths for scripts/assets

**Invocation:**

```text
/skill:brave-search              # Explicit invocation
/skill:pdf-tools extract file.pdf  # With arguments
```

**Placement (catalog load order — first path wins on name collision):**

- `.gsd/skills/` and `.agents/skills/` (project — highest precedence in the loader)
- `~/.gsd/agent/skills/` (GSD bundled defaults)
- `~/.agents/skills/` (global ecosystem)
- `~/.claude/skills/` and `.claude/skills/` (Claude Code compatibility, lower precedence)

The loader omits legacy `gsd-*` skills owned by the separate
`@opengsd/gsd-core` runtime, whether discovered in a package checkout, a copied
installer layout, or through a symlink. Other skills colocated with that runtime
and independently authored `gsd-*` skills remain in the catalog.

**Preference reference resolution** (bare skill names in `PREFERENCES.md`) scans
`~/.gsd/agent/skills/` before ecosystem directories so bundled GSD skills win
when resolving preference refs — even though a project-local skill with the same
name would appear in the `<available_skills>` catalog instead.

GSD owns the managed skill directory. The `gsd-browser` managed skill is sourced
from the installed `@opengsd/gsd-browser` package, not from Pi's bundled
`src/resources/skills/` tree, and startup refreshes its referenced support files.

**Skill structure:**

```text
my-skill/
├── SKILL.md              # Required: frontmatter + instructions
├── scripts/              # Helper scripts (optional)
│   └── process.sh
└── references/           # Reference docs (optional)
    └── api-guide.md
```

Frontmatter is parsed as YAML. Quote description values that contain `:` or use
a folded block (`description: >`) for longer trigger descriptions.

### Prompt Templates

Markdown files that expand into prompts via `/name`. Simple text expansion with positional argument support (`$1`, `$2`, `$@`).

```markdown
<!-- ~/.gsd/agent/prompts/review.md -->
---
description: Review staged git changes
---
Review the staged changes (`git diff --cached`). Focus on:
- Bugs and logic errors  
- Security issues
- Performance problems
Focus area: $1
```

Usage: `/review "error handling"` → expands with `$1` = "error handling"

**Placement:**

- `~/.gsd/agent/prompts/` (global)
- `.gsd/prompts/` (project-local)

### Themes

JSON files defining the color palette for the TUI. Hot-reload: edit the file and pi applies changes immediately.

**Built-in:** `dark`, `light`

**Placement:**

- `~/.gsd/agent/themes/` (global)
- `.gsd/themes/` (project-local)

---
