// Creates the worktrees the claude-worktree dialog queues in shared "worktree.jobs",
// so the dialog closes at once instead of waiting on git fetch and worktree add.
// Each new space opens in the sidebar without being switched to. Draws nothing:
// it sits in my-layout as an empty floating block. Jobs run one at a time.

import { View } from "gpui-kit";
import { run, exec, notify, shared, setShared, checking } from "herdr";

const KEY = "worktree.jobs";

async function git(cwd, args, on, timeout) {
  const r = await exec("git", args, { cwd, on: on ?? undefined, ...(timeout ? { timeout } : {}) });
  return { ok: r.code === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.stdout ?? "").trim() };
}

// job: { main, top, path, branch, name, on, tab, argv }
async function create(job) {
  const { main, top, path, branch, on } = job;
  const exists = (await git(main, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], on)).ok;
  // A new branch starts from the remote's default branch, fetched now. No remote: the local main.
  const head = exists ? null : await git(main, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], on);
  const base = head?.ok ? head.out : "main";
  if (head?.ok) await git(main, ["fetch", "origin", base.replace(/^origin\//, "")], on, 600_000);
  // --no-track: the new branch's upstream is set on its first push, not to main.
  const add = exists ? ["worktree", "add", path, branch] : ["worktree", "add", "--no-track", "-b", branch, path, base];
  const r = await git(top, add, on, 600_000);
  if (!r.ok) throw new Error(r.err || "git worktree add failed.");
  run("space.new", { name: job.name, folder: path, machine: on ?? "", tab: job.tab, argv: job.argv, focus: false });
}

export default class WorktreeCreate extends View {
  init() {
    this.running = false;
  }

  async drain() {
    for (;;) {
      const [job, ...rest] = shared(KEY) ?? [];
      if (!job) break;
      setShared(KEY, rest);
      try { await create(job); }
      catch (error) {
        notify({ title: `Couldn't create worktree ${job.name}`, body: String(error.message ?? error).split("\n")[0], level: "error" });
      }
    }
    this.running = false;
  }

  render(cx) {
    if (checking() || this.running || !(shared(KEY) ?? []).length) return "";
    this.running = true;
    cx.spawn(async () => this.drain());
    return "";
  }
}
