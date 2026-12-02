# Project templates

One directory per template, copied verbatim by `src/crew/create.ts`, then
`__PROJECT_ID__` / `__PROJECT_NAME__` / `__PROJECT_ID_PY__` placeholders are
substituted. Rules for every template:

- State your gate: a `verify` script (JS) or the canonical command (cargo/python).
- Ship exactly one trivial passing test, so the first verify is green by construction.
- Never ship `data/` (the factory creates and git-ignores it) or a conflicting `.gitignore` entry.
- No CI, Dockerfile, licence, or lint config beyond the gate.
- `template.json` carries `pros`/`cons`: the sense-check gate shows them to the
  owner when the stack is challenged, so they must stay factual.
