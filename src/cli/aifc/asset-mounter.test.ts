import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  AIFC_EXPERIENCE_FILENAME,
  AIFC_RUNTIME_DIRNAME,
  mountDispatchAssets,
  unmountDispatchAssets
} from './asset-mounter'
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

  it('mounts EXPERIENCE.md standalone without mountedAssets, excludes .aifc-runtime from git state, and cleans up with zero residue', async () => {
    const emptyMount = mountDispatchAssets(repoDir, { mcpServers: [], skills: [] }, [])
    expect(emptyMount.mounted).toBe(false)
    expect(existsSync(path.join(repoDir, AIFC_RUNTIME_DIRNAME))).toBe(false)

    const mounted = mountDispatchAssets(repoDir, undefined, [
      {
        id: 'exp_git_lock',
        title: 'Avoid dirty worktree failures before merge',
        rootCause: 'Untracked runtime artifacts remained in worktree root during merge check.',
        solution: 'Isolate temporary files inside .aifc-runtime with local wildcard gitignore.',
        pitfalls: [
          'Never write dispatch-scoped files into global home directories.',
          'Always verify changedFiles excludes .aifc-runtime.'
        ],
        tags: ['git', 'worktree'],
        score: 0.94
      },
      {
        id: 'exp_env_leak',
        title: 'Sanitize experience ID list for child shells',
        rootCause: 'Unvalidated IDs could break comma-delimited parsing.',
        solution: 'Normalize and deduplicate IDs before injecting AIFC_EXPERIENCE_IDS.',
        pitfalls: [],
        tags: ['env', 'security']
      }
    ])

    const expectedExpPath = path.join(
      realpathSync(repoDir),
      AIFC_RUNTIME_DIRNAME,
      AIFC_EXPERIENCE_FILENAME
    )
    expect(mounted.mounted).toBe(true)
    expect(mounted.mcpConfigPath).toBeUndefined()
    expect(mounted.skillsDir).toBeUndefined()
    expect(mounted.experiencePath).toBe(expectedExpPath)
    expect(mounted.experienceIds).toEqual(['exp_git_lock', 'exp_env_leak'])
    expect(mounted.envOverrides).toEqual({
      AIFC_EXPERIENCE_PATH: expectedExpPath,
      AIFC_EXPERIENCE_IDS: 'exp_git_lock,exp_env_leak'
    })

    const markdown = readFileSync(expectedExpPath, 'utf8')
    expect(markdown).toContain('## 1. [exp_git_lock] Avoid dirty worktree failures before merge')
    expect(markdown).toContain('- **ID**: `exp_git_lock`')
    expect(markdown).toContain('- **Score**: 0.94')
    expect(markdown).toContain('- **Tags**: `git`, `worktree`')
    expect(markdown).toContain(
      '- **Root Cause**: Untracked runtime artifacts remained in worktree root during merge check.'
    )
    expect(markdown).toContain(
      '- **Solution**: Isolate temporary files inside .aifc-runtime with local wildcard gitignore.'
    )
    expect(markdown).toContain(
      '  - Never write dispatch-scoped files into global home directories.'
    )
    expect(markdown).toContain('## 2. [exp_env_leak] Sanitize experience ID list for child shells')
    expect(markdown).toContain('- **Score**: N/A')
    expect(markdown).toContain('- **Pitfalls**: None')

    const statusOut = execFileSync('git', ['status', '--porcelain', '-uall'], {
      cwd: repoDir,
      encoding: 'utf8'
    }).trim()
    expect(statusOut).toBe('')

    writeFileSync(path.join(repoDir, 'handler.ts'), 'export const ok = 1\n')
    const gitState = await collectWorktreeGitState(repoDir)
    expect(gitState.changedFiles).toEqual(['handler.ts'])

    mounted.cleanup()
    expect(existsSync(path.join(repoDir, AIFC_RUNTIME_DIRNAME))).toBe(false)
  })

  it('co-mounts MCP/Skill assets and EXPERIENCE.md together under .aifc-runtime and tears down cleanly', () => {
    const mounted = mountDispatchAssets(
      repoDir,
      {
        mcpServers: [
          {
            id: 'mcp_docs',
            namespace: 'aifc',
            name: 'docs-search',
            version: '1.0.0',
            transport: 'http',
            url: 'http://127.0.0.1:9000/mcp',
            envRefs: ['DOCS_API_KEY']
          }
        ],
        skills: [
          {
            id: 'skill_lint',
            namespace: 'aifc',
            name: 'gate-check',
            version: '1.0.0',
            contentMd: '# Gate Check\nRun lint before commit.\n'
          }
        ]
      },
      [
        {
          id: 'exp_combo_1',
          title: 'Run gate checks on touched files only',
          rootCause: 'Full suite timed out in shared workers.',
          solution: 'Target changed files during iteration and run check:changed once.',
          pitfalls: ['Do not bypass preflight checks.'],
          tags: ['ci', 'gate'],
          score: 0.88
        }
      ]
    )

    expect(mounted.mounted).toBe(true)
    expect(existsSync(mounted.mcpConfigPath ?? '')).toBe(true)
    expect(existsSync(path.join(mounted.skillsDir ?? '', 'gate-check', 'SKILL.md'))).toBe(true)
    expect(existsSync(mounted.experiencePath ?? '')).toBe(true)
    expect(mounted.envOverrides).toEqual({
      AIFC_MCP_CONFIG_PATH: mounted.mcpConfigPath,
      AIFC_SKILLS_DIR: mounted.skillsDir,
      AIFC_EXPERIENCE_PATH: mounted.experiencePath,
      AIFC_EXPERIENCE_IDS: 'exp_combo_1'
    })

    mounted.cleanup()
    expect(existsSync(path.join(repoDir, AIFC_RUNTIME_DIRNAME))).toBe(false)
  })
})
