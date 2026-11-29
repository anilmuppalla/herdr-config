#!/bin/zsh -l
# Starts the side chat for one Herdr space: an always-on Claude session that keeps tabs on
# the space's agents. Run by the my-tabs mod: launch.sh <space id> <space folder>.
# Each space gets its own folder, so its transcript stays out of the space's own
# ~/.claude/projects folder. The SessionStart hook herdr-session-label.py writes the
# session id to <folder>/session, and a relaunch resumes exactly that session.
set -eu
space=$1 folder=${2:-$HOME}
here=${0:A:h}
dir=$HOME/.claude/herdr-side/$space
mkdir -p "$dir/.claude"
ln -sf "$here/settings.json" "$dir/.claude/settings.json"
# Parameter expansion, not sed: a folder name with | & or \ stays as it is.
prompt=$(<"$here/prompt.md")
prompt=${prompt//'{{SPACE}}'/$space}
prompt=${prompt//'{{FOLDER}}'/$folder}
cd "$dir"
# side-hc is its only way to other terminals; settings.json blocks hc, herdr-app, reading
# ~/.claude/projects and editing files. --add-dir lets it read the space's folder.
export PATH="$here:$PATH"
args=(--permission-mode auto --add-dir "$folder" --append-system-prompt "$prompt")
if [[ -f session ]]; then
  id=$(<session)
  if [[ $id =~ '^[0-9a-f-]+$' ]] && [[ -n $(print -l $HOME/.claude/projects/*/$id.jsonl(N)) ]]; then
    exec claude --resume "$id" "${args[@]}"
  fi
fi
exec claude "${args[@]}"
