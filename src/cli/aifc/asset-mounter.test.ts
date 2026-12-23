import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AIFC_RUNTIME_DIRNAME, mountDispatchAssets, unmountDispatchAssets } from './asset-mounter'
import { collectWorktreeGitState } from './worktree-ops'

describe('ephemeral dispatch asset mounter', () => {
  let rootDir: string
  let repoDir: string
  let outsideDir: string

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(tmpdir(), 'aifc-asset-mounter-test-'))
    repoDir = path.join(rootDir, 'repo')
    outsideDir = path.join(rootDir, 'outside')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@aifc.local'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'AIFC Test'], { cwd: repoDir })
    writeFileSync(path.join(repoDir, 'README.md'), '# asset test\n')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
    execFileSync('git', ['commit', '-qm', 'initial commit'], { cwd: repoDir })
  })

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('materializes MCP and Skill files inside .aifc-runtime without git pollution and cleans up completely', async () => {
    const mounted = mountDispatchAssets(repoDir, {
      mcpServers: [
        {
          id: 'mcp_github',
          namespace: 'enterprise',
          name: 'github-mcp',
          version: '1.2.0',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          envRefs: ['GITHUB_TOKEN', 'LEAKED_TOKEN=ghp_should_never_persist', 'invalid-name!']
        }
      ],
      skills: [
        {
          id: 'skill_audit',
          namespace: 'sec',
          name: 'security-review',
          version: '1.0.0',
          contentMd: '# Security Review\nCheck auth boundaries.\n'
        },
        {
          id: 'skill_traversal',
          namespace: 'sec',
          name: '../../outside/escaped-skill',
          version: '1.0.0',
          contentMd: '# Contained Skill\n'
        }
      ]
    })

    expect(mounted.mounted).toBe(true)
    expect(mounted.envOverrides.AIFC_MCP_CONFIG_PATH).toBe(mounted.mcpConfigPath)
    expect(mounted.envOverrides.AIFC_SKILLS_DIR).toBe(mounted.skillsDir)
    expect(existsSync(path.join(outsideDir, 'escaped-skill'))).toBe(false)

    const mcpJsonText = readFileSync(mounted.mcpConfigPath ?? '', 'utf8')
    expect(mcpJsonText).not.toContain('ghp_should_never_persist')
    const mcpParsed: unknown = JSON.parse(mcpJsonText)
    expect(mcpParsed).toMatchObject({
      mcpServers: {
        'github-mcp': {
          id: 'mcp_github',
          transport: 'stdio',
          command: 'npx',
          envRefs: ['GITHUB_TOKEN', 'LEAKED_TOKEN']
        }
      }
    })

    const reviewSkillPath = path.join(mounted.skillsDir ?? '', 'security-review', 'SKILL.md')
    expect(readFileSync(reviewSkillPath, 'utf8')).toContain('# Security Review')
    expect(mounted.skillFiles).toHaveLength(2)
    for (const file of mounted.skillFiles) {
      expect(file.startsWith(mounted.skillsDir ?? '')).toBe(true)
    }

    const statusOut = execFileSync('git', ['status', '--porcelain', '-uall'], {
      cwd: repoDir,
      encoding: 'utf8'
    }).trim()
    expect(statusOut).toBe('')

    writeFileSync(path.join(repoDir, 'feature.ts'), 'export const ready = true\n')
    const gitState = await collectWorktreeGitState(repoDir)
    expect(gitState.changedFiles).toEqual(['feature.ts'])

    mounted.cleanup()
    expect(existsSync(path.join(repoDir, AIFC_RUNTIME_DIRNAME))).toBe(false)

    unmountDispatchAssets(repoDir)
    expect(existsSync(path.join(repoDir, AIFC_RUNTIME_DIRNAME))).toBe(false)
  })
})
