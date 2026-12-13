# Evals

Every failure Anil reports, and every piece of feedback on how a mod behaves, becomes an eval
here and a change that makes it pass. `evals/run` runs them all, and the pre-commit hook
(`.githooks/pre-commit`) runs them on what is staged and blocks the commit while one fails.

## Adding one

1. Write the eval first. Start the file with the date and Anil's words, what went wrong, and
   what passing means.
2. Run it on the code as it is and watch it fail for the reason reported.
3. Make the change, then run `evals/run` and see everything pass.

Python evals are `evals/test_*.py`. JavaScript evals are `evals/*.test.mjs`. They load a mod
under Node with fake `herdr` and `gpui` modules from `evals/harness/`: set the world
(`reset({ spaces, panes, agents, terminals })`), run the mod, then read `world.runs` (app
commands), `world.execs` (programs it ran) and `world.overlays`. `click(view.render(cx), id, cx)`
clicks an element by its id. `evals/sessions.py` writes the same short session as Claude Code,
Codex and Cursor each write it, so an eval can check that a script treats all three alike.

## The evals

| Eval | From |
|---|---|
| `new-terminal-in-space-folder.test.mjs` | A new terminal in `general-code` opened in a worktree, not `main` |
| `three-agents.test.mjs`, `test_three_agents.py` | Mods must work with Claude Code, Codex and Cursor; the OPE-54 Cursor PRs were missing from the PRs panel |
| `test_agent_code_in_one_place.py` | Mods each found sessions their own way and covered different agents |
| `notes.test.mjs` | The Notes panel: notes per space in an Obsidian vault, a file browser (editing happens in Obsidian), new notes, and Send to agent for all three agents |
| `panel-several-open.test.mjs` | "the side panel can only open one of the panes": several panels open at once, the closed panel stays the icon rail |
| `panel-icon-bar.test.mjs` | The open side panel's buttons scrolled sideways; icons only, and "the one selected should be obvious" |
| `test_session_finder.py`, the review section of `three-agents.test.mjs` | Review findings on the shared session finder, the board, reopen and the reply viewer |
| `threads.test.mjs` | "the side panel is just Active threads and Settled threads", T3Code's card "wrapped the metadata cleanly": the threads sidebar, its Settle, rail and review fixes |
| `test_auto_settle.py` | Auto-settle stopped while Herdr was closed ("thats bad design"): `herdr-task settle` keeps T3Code's rules on herdr-core's labels |
| `title-bar.test.mjs` | "the terminal focus can simply be 1 terminal, instead of all the terminals in the space as horizontally arranged": the top bar shows only the selected thread |
