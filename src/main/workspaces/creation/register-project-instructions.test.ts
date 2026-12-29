import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ensureProjectInstructions } from './register-project-instructions'

it('preserves existing project instructions byte for byte across registrations', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'orca-instructions-'))
  try {
    const file = path.join(root, 'AGENTS.md')
    const original = '\uFEFF# 约定\r\n\r\nDo not delegate.'
    await writeFile(file, original)
    await ensureProjectInstructions({ path: root })
    const once = await readFile(file, 'utf8')
    expect(once.startsWith(`${original}\r\n\r\n`)).toBe(true)
    expect(once).not.toMatch(/(?<!\r)\n/)
    await ensureProjectInstructions({ path: root })
    expect(await readFile(file, 'utf8')).toBe(once)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('never appends to a project instruction file shared with another file name', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'orca-linked-instructions-'))
  try {
    const target = path.join(root, 'other')
    await writeFile(target, 'private')
    await link(target, path.join(root, 'AGENTS.md'))
    await ensureProjectInstructions({ path: root })
    expect(await readFile(target, 'utf8')).toBe('private')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
