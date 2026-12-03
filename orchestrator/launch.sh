#!/bin/zsh -l
# Starts the global orchestrator: one always-on Cursor agent (Gemini 4 Neon, 1M context) for
# the whole app on this computer that manages every board card. Run by the my-board mod's watcher.
# Its folder is ~/.claude/herdr-side/global. Its sessionStart hook (session.py started) saves
# the chat id to <folder>/session and the terminal's cursor.session label, so a relaunch
# resumes exactly that chat.
set -eu
here=${0:A:h}
dir=$HOME/.claude/herdr-side/global
mkdir -p "$dir" "$HOME/.herdr/worktrees"  # code cards' worktrees, read to check their work
[[ -L $dir/.claude/settings.json ]] && rm "$dir/.claude/settings.json"  # an old Claude settings symlink
"$here/setup.sh" "$dir"
cd "$dir"
# board-hc is its only way to other terminals and the board. Its own Cursor config folder
# replaces Anil's (which runs everything): cli-config.json allows only board-hc and denies
# writes. The gate.py hooks refuse any other command, file read outside the work folders, or
# MCP call without asking, as Claude's dontAsk mode did. prompt.md is its AGENTS.md.
# --disable-indexing: don't index ~/Code and the worktrees for codebase search.
export PATH="$here:$PATH" CURSOR_CONFIG_DIR=$dir/cursor
args=(--model 'gemini-4-neon[context=1m,reasoning_effort=medium]' --trust --disable-indexing
  --workspace "$dir" --add-dir "$HOME/Code" --add-dir "$HOME/.herdr/worktrees" --add-dir "${here:h}")
# Resume the saved session until session.py says to start fresh (a day old); a fresh one
# gets the open cards from the board files as its first message.
# Exiting the agent (/exit, exit code 0) clears it: a fresh session starts in the same
# terminal. A killed or crashed one ends this script, and the watcher's relaunch resumes it.
while true; do
  id= started=$SECONDS
  if [[ -f session ]]; then
    id=$(<session)
    [[ $id =~ '^[0-9a-f-]+$' ]] && [[ $(python3 -I "$here/session.py" check "$id") == keep ]] || id=
  fi
  if [[ -n $id ]]; then
    # A resumed chat runs no hooks until its first prompt, and the watcher types events in
    # only while it is idle: label it and report idle (OSC 7501, as herdr-status.sh does).
    [[ -z ${HC_TERMINAL_ID:-} ]] || hc label "$HC_TERMINAL_ID" "cursor.session=$id" >/dev/null 2>&1 || true
    printf '\e]7501;state=idle:app=cursor\a'
    cursor-agent --resume "$id" "${args[@]}" || exit $?
  else
    prime=$(python3 -I "$here/session.py" prime) || exit 1
    cursor-agent "${args[@]}" "$prime" || exit $?
  fi
  rm -f session
  # An exit within seconds of starting is a failure, not Anil: leave it to the watcher.
  (( SECONDS - started > 10 )) || exit 1
done
