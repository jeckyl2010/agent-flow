import { describe, it, before, after } from 'node:test'
import { strict as assert } from 'node:assert'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { projectName } from '../src/project'

describe('projectName', () => {
  let root: string
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-project-'))
    fs.mkdirSync(path.join(root, 'shop/.git/worktrees/fix'), { recursive: true })
    fs.mkdirSync(path.join(root, 'shop/src/api'), { recursive: true })
    fs.mkdirSync(path.join(root, 'shop-fix/src'), { recursive: true })
    fs.writeFileSync(path.join(root, 'shop-fix/.git'), `gitdir: ${path.join(root, 'shop/.git/worktrees/fix')}\n`)
    fs.mkdirSync(path.join(root, 'notes'))
  })
  after(() => fs.rmSync(root, { recursive: true, force: true }))

  it('is the repository a folder is in', () => assert.equal(projectName(path.join(root, 'shop/src/api')), 'shop'))
  it('is the main repository for a worktree', () => assert.equal(projectName(path.join(root, 'shop-fix/src')), 'shop'))
  it('is the folder outside a repository, also one that is gone', () => {
    assert.equal(projectName(path.join(root, 'notes')), 'notes')
    assert.equal(projectName(path.join(root, 'deleted')), 'deleted')
  })
})
