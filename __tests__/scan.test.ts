/* Runs the whole action: the GitHub API is a fake, git and the clones are real */
// @ts-expect-error - jest global not available in TS
const jestGlobal = jest

import {
  expect,
  test,
  describe,
  beforeAll,
  beforeEach,
  afterAll
} from '@jest/globals'
import {execFileSync} from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TOKEN = 'secret-token-value'
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString('base64')
const RAW = 'https://raw.test/my-org'
const REUSABLE = 'name: Shared\non:\n  workflow_call:\n'

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Repo {
  name: string
  owner: {login: string}
  fork: boolean
  archived: boolean
  visibility: string
  stargazers_count: number
}

const repo = (name: string, extra: Partial<Repo> = {}): Repo => ({
  name,
  owner: {login: 'my-org'},
  fork: false,
  archived: false,
  visibility: 'public',
  stargazers_count: 0,
  ...extra
})

let root: string
const originalEnv = {...process.env}

function createRepo(name: string, files: Record<string, string>): void {
  const folder = path.join(root, 'remotes', 'my-org', `${name}.git`)
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, file)), {recursive: true})
    fs.writeFileSync(path.join(folder, file), content)
  }
  const git = (...args: string[]): Buffer =>
    execFileSync('git', args, {cwd: folder, stdio: 'pipe'})
  git('init', '--quiet')
  git('add', '-A')
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '-m',
    'test'
  )
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-test-'))
  fs.mkdirSync(path.join(root, 'temp'))

  createRepo('first', {
    'action.yml': 'name: First\nauthor: me\nruns:\n  using: node24\n',
    '.github/workflows/shared.yml': REUSABLE,
    '.github/workflows/ci.yml': 'name: CI\non: push # not a workflow_call\n'
  })
  createRepo('second', {
    'sub/action.yaml': 'name: Second\nruns:\n  using: composite\n',
    'tests/action.yml': 'name: Test only\n',
    '.github/workflows/list.yaml': 'on: [push, workflow_call]\n'
  })
  createRepo('old', {'.github/workflows/shared.yml': REUSABLE})
  createRepo('hidden', {'.github/workflows/shared.yml': REUSABLE})
  createRepo('fork', {
    'action.yml': 'name: Forked\n',
    '.github/workflows/shared.yml': REUSABLE
  })
  createRepo('popular-fork', {'.github/workflows/shared.yml': REUSABLE})

  // let git use the local repos for the urls of our fake server
  const remotes = path.join(root, 'remotes').replace(/\\/g, '/')
  const base = `file://${remotes.startsWith('/') ? '' : '/'}${remotes}/`
  fs.writeFileSync(
    path.join(root, 'gitconfig'),
    `[url "${base}"]\n  insteadOf = https://git.test/\n[safe]\n  directory = *\n`
  )
})

afterAll(() => {
  process.env = originalEnv
  fs.rmSync(root, {recursive: true, force: true, maxRetries: 3})
})

beforeEach(() => {
  fs.rmSync(path.join(root, 'result.json'), {force: true})
})

interface FakeApi {
  repos?: Repo[]
  privateRepos?: Repo[]
  getContent?: (params: any) => Promise<any>
  remaining?: () => number
}

/** Run the action with the given inputs, and return the output and all logs */
async function runAction(
  inputs: Record<string, string>,
  api: FakeApi
): Promise<{output: any; failed: string[]; logs: string; api: any}> {
  process.env = {
    ...originalEnv,
    GITHUB_ACTIONS: 'false',
    GITHUB_API_URL: 'https://api.github.com',
    GITHUB_SERVER_URL: 'https://git.test',
    GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
    RUNNER_TEMP: path.join(root, 'temp'),
    PAT: TOKEN,
    outputFilename: path.join(root, 'result.json'),
    scanForReusableWorkflows: 'true',
    includePrivateWorkflows: 'false',
    removeToken: '',
    fetchReadmes: '',
    'exclude-repos': '',
    'max-repos': '',
    user: '',
    organization: '',
    ...inputs
  }

  const list = 'list'
  const listPrivate = 'listPrivate'
  const calls = {
    getContent: jestGlobal.fn(
      api.getContent ??
        (async ({repo: name, path: file}: any) => ({
          data: {
            name: path.basename(file),
            download_url: `${RAW}/${name}/${file}?token=temp-file-token`
          }
        }))
    ),
    search: jestGlobal.fn(),
    rateLimit: jestGlobal.fn(async () => ({
      data: {
        resources: {
          core: {
            limit: 5000,
            remaining: api.remaining?.() ?? 5000,
            reset: Math.floor(Date.now() / 1000)
          }
        }
      }
    }))
  }

  class Octokit {
    rest = {
      users: {getByUsername: async () => ({})},
      orgs: {get: async () => ({})},
      rateLimit: {get: calls.rateLimit},
      search: {code: calls.search},
      apps: {listReposAccessibleToInstallation: 'installation'},
      repos: {
        listForOrg: list,
        listForUser: list,
        listForAuthenticatedUser: listPrivate,
        getContent: calls.getContent,
        get: async () => ({data: {parent: {stargazers_count: 5}}})
      }
    }

    async paginate(method: string, _params: any, callback?: any): Promise<any> {
      const data = (method === list ? api.repos : api.privateRepos) ?? []
      return callback ? callback({data}, () => {}) : data
    }

    async request({url}: {url: string}): Promise<any> {
      const [name, ...file] = url
        .slice(RAW.length + 1)
        .split('?')[0]
        .split('/')
      return {
        data: fs.readFileSync(
          path.join(root, 'remotes', 'my-org', `${name}.git`, ...file),
          'utf8'
        )
      }
    }
  }

  jestGlobal.resetModules()
  jestGlobal.doMock('@actions/core')
  jestGlobal.doMock('octokit', () => ({Octokit}))
  jestGlobal.doMock('node-fetch', () => ({}))
  jestGlobal.doMock('dotenv', () => ({config: () => ({})}))

  const core = require('@actions/core')
  core.getInput.mockReturnValue('')
  const {completed} = require('../src/main')
  await completed

  const resultFile = path.join(root, 'result.json')
  return {
    output: fs.existsSync(resultFile)
      ? JSON.parse(fs.readFileSync(resultFile, 'utf8'))
      : undefined,
    failed: core.setFailed.mock.calls.flat(),
    logs: JSON.stringify(
      ['info', 'debug', 'warning', 'error', 'setFailed', 'setSecret'].map(
        name => core[name].mock.calls
      )
    ),
    api: calls
  }
}

const workflowRepos = (output: any): string[] =>
  output.workflows.map((w: any) => w.repo)

describe('scanning repos', () => {
  test('finds actions and reusable workflows from one clone per repo', async () => {
    const {output, failed, api} = await runAction(
      {organization: 'my-org'},
      {repos: [repo('first'), repo('second')]}
    )

    expect(failed).toEqual([])
    expect(api.search).not.toHaveBeenCalled()
    expect(output.actions.map((a: any) => [a.name, a.repo, a.path])).toEqual([
      ['First', 'first', ''],
      ['Second', 'second', 'sub']
    ])
    // other tools read this file, so also check the names and order of the fields
    expect(JSON.stringify(output.workflows)).toBe(
      JSON.stringify([
        {
          name: 'Shared',
          repo: 'first',
          isArchived: false,
          visibility: 'public',
          owner: 'my-org',
          downloadUrl: `${RAW}/first/.github/workflows/shared.yml?token=temp-file-token`
        },
        {
          name: 'list',
          repo: 'second',
          isArchived: false,
          visibility: 'public',
          owner: 'my-org',
          downloadUrl: `${RAW}/second/.github/workflows/list.yaml?token=temp-file-token`
        }
      ])
    )
    expect(Object.keys(output)).toEqual([
      'lastUpdated',
      'actions',
      'workflows',
      'organization',
      'user'
    ])
    expect(fs.readdirSync(path.join(root, 'temp'))).toEqual([])
  })

  test('scans repos at the same time and keeps the output in order', async () => {
    // The first repo only gets its answer after the second repo asked for its
    // files, so this never finishes when repos are scanned one by one
    let secondStarted: () => void
    const second = new Promise<void>(resolve => (secondStarted = resolve))
    const {output} = await runAction(
      {organization: 'my-org'},
      {
        repos: [repo('first'), repo('second')],
        getContent: async ({repo: name, path: file}) => {
          if (name === 'second') {
            secondStarted()
          } else {
            await second
          }
          return {
            data: {name: 'action.yml', download_url: `${RAW}/${name}/${file}`}
          }
        }
      }
    )

    expect(output.actions.map((a: any) => a.repo)).toEqual(['first', 'second'])
    expect(workflowRepos(output)).toEqual(['first', 'second'])
  })

  test('a repo that fails does not stop the others or show the token', async () => {
    const {output, failed, logs} = await runAction(
      {organization: 'my-org'},
      {
        repos: [repo('does-not-exist'), repo('first'), repo('second')],
        getContent: async ({repo: name, path: file}) => {
          if (name === 'first') {
            throw new Error(`Server error for ${TOKEN} and ${BASIC}`)
          }
          return {
            data: {
              name: 'action.yml',
              download_url: `${RAW}/${name}/${file}?token=temp-file-token`
            }
          }
        }
      }
    )

    expect(failed).toEqual([])
    expect(output.actions.map((a: any) => a.repo)).toEqual(['second'])
    expect(workflowRepos(output)).toEqual(['second'])
    expect(logs).toContain('Error scanning repo [does-not-exist]')
    expect(logs).toContain('Error scanning repo [first]')
    expect(logs).toContain('[2] of the [3] repos could not be scanned')
    expect(logs).not.toContain(TOKEN)
    expect(logs).not.toContain(BASIC)
    expect(logs).not.toContain('temp-file-token')
    expect(fs.readdirSync(path.join(root, 'temp'))).toEqual([])
  })

  test('fails when no repo could be scanned', async () => {
    const {output, failed} = await runAction(
      {organization: 'my-org'},
      {repos: [repo('does-not-exist')]}
    )

    expect(output).toBeUndefined()
    expect(failed[0]).toContain('None of the [1] repos could be scanned')
  })

  test('fails on a rate limit, instead of skipping the repos', async () => {
    const {output, failed} = await runAction(
      {organization: 'my-org'},
      {
        repos: [repo('first'), repo('second')],
        getContent: async ({repo: name}) => {
          if (name === 'first') {
            throw Object.assign(new Error('API rate limit exceeded'), {
              status: 403
            })
          }
          return {data: {name: 'action.yml', download_url: null}}
        }
      }
    )

    expect(output).toBeUndefined()
    expect(failed[0]).toContain('API rate limit exceeded')
    expect(fs.readdirSync(path.join(root, 'temp'))).toEqual([])
  })

  test('waits for the rate limit reset before it scans more repos', async () => {
    const {output, logs} = await runAction(
      {organization: 'my-org'},
      {repos: [repo('first'), repo('second')], remaining: () => 10}
    )

    // both repos start together, so they share one check and one wait
    expect(logs.match(/to prevent the API rate limit/g)).toHaveLength(1)
    expect(output.actions).toHaveLength(2)
  }, 20000)

  test('includes archived repos, and forks with more stars than their parent', async () => {
    const {output} = await runAction(
      {organization: 'my-org'},
      {
        repos: [
          repo('fork', {fork: true, stargazers_count: 5}),
          repo('popular-fork', {fork: true, stargazers_count: 6}),
          repo('old', {archived: true})
        ]
      }
    )

    expect(output.actions.map((a: any) => a.name)).toEqual(['Forked'])
    expect(output.workflows.map((w: any) => [w.repo, w.isArchived])).toEqual([
      ['old', true],
      ['popular-fork', false]
    ])
  })

  test('respects scanForReusableWorkflows, exclude-repos and max-repos', async () => {
    const repos = [repo('first'), repo('second'), repo('old')]

    const noWorkflows = await runAction(
      {organization: 'my-org', scanForReusableWorkflows: 'false'},
      {repos}
    )
    expect(noWorkflows.output.workflows).toEqual([])
    expect(noWorkflows.output.actions).toHaveLength(2)

    const limited = await runAction(
      {organization: 'my-org', 'exclude-repos': 'FIRST', 'max-repos': '2'},
      {repos}
    )
    expect(workflowRepos(limited.output)).toEqual(['second'])
    expect(limited.output.actions.map((a: any) => a.repo)).toEqual(['second'])
  })

  test('only includes private workflows when asked for', async () => {
    const repos = [repo('first'), repo('hidden', {visibility: 'private'})]

    const without = await runAction({organization: 'my-org'}, {repos})
    expect(workflowRepos(without.output)).toEqual(['first'])

    const withPrivate = await runAction(
      {organization: 'my-org', includePrivateWorkflows: 'true'},
      {repos}
    )
    expect(workflowRepos(withPrivate.output)).toEqual(['first', 'hidden'])
  })

  test('also finds private workflows of a user, but not their actions', async () => {
    const {output} = await runAction(
      {user: 'My-Org', includePrivateWorkflows: 'true'},
      {
        repos: [repo('second')],
        privateRepos: [
          repo('first', {visibility: 'private'}),
          repo('old', {visibility: 'private', owner: {login: 'someone-else'}})
        ]
      }
    )

    expect(output.actions.map((a: any) => a.repo)).toEqual(['second'])
    expect(workflowRepos(output)).toEqual(['second', 'first'])
  })
})
