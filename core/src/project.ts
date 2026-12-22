/**
 * The project a session works on, as its working directory says: the name of the repository it is
 * in, the main one for a git worktree, or of the folder itself outside any repository.
 */
import * as fs from 'fs'
import * as path from 'path'

const known = new Map<string, string>()

export function projectName(cwd: string): string {
  const cached = known.get(cwd)
  if (cached) return cached
  const name = path.basename(repositoryRoot(cwd) ?? cwd) || cwd
  known.set(cwd, name)
  return name
}

function repositoryRoot(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const git = path.join(dir, '.git')
    try {
      return fs.statSync(git).isDirectory() ? dir : mainRepository(git) ?? dir
    } catch { /* no .git here, or one that can't be read: look further up */ }
    if (path.dirname(dir) === dir) return undefined
  }
}

/** A worktree's `.git` is a file naming `<main repository>/.git/worktrees/<name>`. A submodule's
 *  names `.git/modules/…`: it is a project of its own */
function mainRepository(gitFile: string): string | undefined {
  const gitDir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitFile, 'utf8'))?.[1].trim()
  const root = gitDir && /^(.*)[\\/]\.git[\\/]worktrees[\\/]/.exec(path.resolve(path.dirname(gitFile), gitDir))
  return root ? root[1] : undefined
}
