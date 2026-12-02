#!/bin/zsh -l
# Starts the global orchestrator: one always-on Claude session for the whole app on this
# computer that manages every board card. Run by the my-board mod's watcher.
# Its folder sits under ~/.claude/herdr-side, so the SessionStart hook herdr-session-label.py
# writes the session id to <folder>/session, and a relaunch resumes exactly that session.
set -eu
here=${0:A:h}
dir=$HOME/.claude/herdr-side/global
mkdir -p "$dir" "$HOME/.herdr/worktrees"  # code cards' worktrees, read to check their work
[[ -L $dir/.claude/settings.json ]] && rm "$dir/.claude/settings.json"  # the old symlink; --settings passes it now
cd "$dir"
# board-hc is its only way to other terminals and the board. --restricted ignores the user's
# settings (their theme, auto mode, extra folders, allow rules and hooks) and keeps the file tools
# to the --add-dir folders; --settings brings back only settings.json (dontAsk: anything not
# on its allow list is denied, never asked or auto-approved), the theme, and the SessionStart hook that
# saves the session id. --tools and --strict-mcp-config leave Bash and reading, no MCP servers
# or claude.ai connectors.
export PATH="$here:$PATH"
args=(--model claude-fable-5-2 --effort medium --restricted --settings "$here/settings.json" --permission-mode dontAsk
  --tools Bash,Read,Grep,Glob --strict-mcp-config --add-dir "$HOME/Code" --add-dir "$HOME/.herdr/worktrees" --add-dir "${here:h}" --append-system-prompt "$(<"$here/prompt.md")")
# Resume the saved session until session.py says to start fresh (context limit or a day
# old); a fresh one gets the open cards from the board files as its first message.
# Exiting Claude (/exit, exit code 0) clears it: a fresh session starts in the same
# terminal. A killed or crashed one ends this script, and the watcher's relaunch resumes it.
while true; do
  resume=() started=$SECONDS
  if [[ -f session ]]; then
    id=$(<session)
    if [[ $id =~ '^[0-9a-f-]+$' ]] && [[ $(python3 -I "$here/session.py" check "$id") == keep ]]; then
      resume=(--resume "$id")
    fi
  fi
  if (( $#resume )); then
    claude "${resume[@]}" "${args[@]}" || exit $?
  else
    prime=$(python3 -I "$here/session.py" prime) || exit 1
    claude "${args[@]}" "$prime" || exit $?
  fi
  rm -f session
  # An exit within seconds of starting is a failure, not Anil: leave it to the watcher.
  (( SECONDS - started > 10 )) || exit 1
done
