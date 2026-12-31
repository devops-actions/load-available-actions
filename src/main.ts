import * as core from '@actions/core'
import {Octokit} from 'octokit'
import {
  GetDateFormatted,
  findFilesByName,
  getActionableDockerFilesFromDisk,
  isInTestFolder,
  parseYAML
} from './utils'
import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import {getReadmeContent} from './optionalActions'
import fetch from 'node-fetch'
import {findDuplicatesByNameRepo, reportDuplicateActions} from './duplicates'
import {maskToken, redact, withClonedRepo} from './clone'
import {mapWithConcurrency} from './concurrency'
import {findReusableWorkflows} from './workflows'

dotenv.config()

// Number of repos that are cloned and scanned at the same time
const REPO_CONCURRENCY = 5
// Stop and wait for the reset when this many API requests are left: every repo
// that is being scanned still needs some requests
const RATE_LIMIT_RESERVE = REPO_CONCURRENCY * 10

// Errors thrown by octokit
interface ApiError extends Error {
  status?: number
  response?: {headers?: Record<string, string | number | undefined>}
}

// The repository properties we use from the GitHub API responses
interface RepoInfo {
  name: string
  owner: {login: string} | null
  fork?: boolean
  archived?: boolean
  visibility?: string
  stargazers_count?: number
  parent?: {full_name: string; stargazers_count?: number}
}

// What we find in a repo, or in all repos together
interface ScanResult {
  actions: ActionContent[]
  workflows: WorkflowContent[]
}

const getInputOrEnv = (input: string): string =>
  core.getInput(input) || process.env[input] || ''

function getHostName(): string {
  const hostName = process.env['GITHUB_SERVER_URL'] || 'github.com'
  // Strip protocol if present (e.g., 'https://github.com' -> 'github.com')
  return hostName.replace(/^https?:\/\//, '')
}

//Optional values
const removeTokenSetting = getInputOrEnv('removeToken')
const fetchReadmesSetting = getInputOrEnv('fetchReadmes')
const hostname = getHostName()
const scanForReusableWorkflows = getInputOrEnv('scanForReusableWorkflows')
const includePrivateWorkflows = getInputOrEnv('includePrivateWorkflows')
const excludeReposInput = getInputOrEnv('exclude-repos')
const maxReposSetting = getInputOrEnv('max-repos')

// Token used to authenticate git clone operations (set in run()).
// Never log this value.
let gitAuthToken = ''

// Octokit already waits and retries once when it hits a rate limit, so we only
// get this error when that did not help
function isRateLimitError(error: unknown): boolean {
  const {status, message, response} = error as ApiError
  return (
    status === 429 ||
    (status === 403 &&
      (String(response?.headers?.['x-ratelimit-remaining']) === '0' ||
        /rate limit/i.test(message || '')))
  )
}

/**
 * Parse the exclude-repos input and return a Set of repo names to exclude
 * @param reposInput The multiline input string with repo names
 * @returns A Set containing repo names to exclude
 */
function parseExcludedRepos(reposInput: string): Set<string> {
  const excludedRepos = new Set<string>()

  if (!reposInput || reposInput.trim() === '') {
    return excludedRepos
  }

  // Split by newlines and filter out empty lines
  const repoNames = reposInput
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)

  for (const repoName of repoNames) {
    excludedRepos.add(repoName.toLowerCase())
    core.info(`Will exclude repo: ${repoName.toLowerCase()}`)
  }

  return excludedRepos
}

/**
 * Check if a repository should be excluded from cloning
 * @param repoName The repository name to check
 * @param excludedRepos Set of excluded repository names
 * @returns true if the repo should be excluded, false otherwise
 */
function isRepoExcluded(repoName: string, excludedRepos: Set<string>): boolean {
  return excludedRepos.has(repoName.toLowerCase())
}

async function validateUser(
  client: Octokit,
  username: string
): Promise<boolean> {
  try {
    await client.rest.users.getByUsername({
      username
    })
    core.info(`User '${username}' found`)
    return true
  } catch (error) {
    const {status, message} = error as ApiError
    if (status === 404) {
      core.warning(`User '${username}' not found`)
      return false
    }
    // For other errors (network, auth, etc.), throw them up
    core.error(`Error validating user '${username}': ${message || error}`)
    throw error
  }
}

async function validateOrganization(
  client: Octokit,
  orgname: string
): Promise<boolean> {
  try {
    await client.rest.orgs.get({
      org: orgname
    })
    core.info(`Organization '${orgname}' found`)
    return true
  } catch (error) {
    const {status, message} = error as ApiError
    if (status === 404) {
      core.warning(`Organization '${orgname}' not found`)
      return false
    }
    // For other errors (network, auth, etc.), throw them up
    core.error(
      `Error validating organization '${orgname}': ${message || error}`
    )
    throw error
  }
}

async function run(): Promise<void> {
  core.info('Starting')
  try {
    const PAT = getInputOrEnv('PAT')
    const user = getInputOrEnv('user')
    const organization = getInputOrEnv('organization')
    const baseUrl = process.env.GITHUB_API_URL || 'https://api.github.com'
    const isEnterpriseServer = baseUrl !== 'https://api.github.com'
    const outputFilename = getInputOrEnv('outputFilename') || 'actions.json'

    // Parse excluded repositories
    const excludedRepos = parseExcludedRepos(excludeReposInput)
    if (excludedRepos.size > 0) {
      core.info(`Excluding ${excludedRepos.size} repositories from cloning`)
    }

    if (!PAT) {
      core.setFailed(
        "Parameter 'PAT' is required to load all actions from the organization or user account"
      )
      return
    }

    if (!user && !organization) {
      core.setFailed(
        "Either parameter 'user' or 'organization' is required to load all actions from it. Please provide one of them."
      )
      return
    }

    const octokit = new Octokit({
      auth: PAT,
      baseUrl,
      request: {
        fetch
      }
    })

    // Store the token for authenticated git clones (private/internal repos)
    gitAuthToken = PAT
    maskToken(PAT)

    try {
      // this call fails from a GitHub App token, so we need a better way to validate this
      //const currentUser = await octokit.rest.users.getAuthenticated()
      //core.info(`Hello, ${currentUser.data.login}`)
    } catch (error) {
      core.setFailed(
        `Could not authenticate with PAT. Please check that it is correct and that it has [read access] to the organization or user account: ${error}`
      )
      return
    }

    // Validate that the user or organization exists
    // This provides clear error messages upfront and prevents wasting time on searches that will fail
    if (user) {
      const userExists = await validateUser(octokit, user)
      if (!userExists) {
        core.setFailed(
          `User '${user}' not found. Please check that the username is correct.`
        )
        return
      }
    }

    if (organization) {
      const orgExists = await validateOrganization(octokit, organization)
      if (!orgExists) {
        core.setFailed(
          `Organization '${organization}' not found. Please check that the organization name is correct.`
        )
        return
      }
    }

    const {actions: actionFiles, workflows} = await scanAllRepos(
      octokit,
      user,
      organization,
      isEnterpriseServer,
      excludedRepos
    )

    // output the json we want to output
    const output: {
      lastUpdated: string
      organization: string
      user: string
      actions: ActionContent[]
      workflows: WorkflowContent[]
    } = {
      lastUpdated: GetDateFormatted(new Date()),
      actions: actionFiles,
      workflows,
      organization,
      user
    }

    // log the number of actions found
    core.info(`Found [${actionFiles.length}] actions`)
    core.info(`Found [${workflows.length}] reusable workflows`)
    const json = JSON.stringify(output)
    fs.writeFileSync(outputFilename, json)
    const fullPath = path.resolve(outputFilename)
    core.info(`Writing results to [${fullPath}]`)

    core.setOutput('actions-file-path', fullPath)
  } catch (error) {
    core.setFailed(
      `Error running action: : ${redact((error as Error).message, gitAuthToken)}`
    )
  }
}

export class ContentBase {
  name: string | undefined
  repo: string | undefined
  downloadUrl: string | undefined
  description: string | undefined
  forkedfrom: string | undefined
  isArchived: boolean | undefined
}

export class ActionContent extends ContentBase {
  owner: string | undefined
  path: string | undefined
  author: string | undefined
  readme: string | undefined
  using: string | undefined
  visibility: string | undefined
  isFork: boolean | undefined
}

export class WorkflowContent extends ContentBase {
  owner: string | undefined
  visibility: string | undefined
}

/**
 * List all repositories for the given user or organization.
 * This replaces the (deprecated and unreliable) code search API for
 * discovering action repositories: search/code returns incomplete and
 * inconsistent results, which caused repositories to randomly disappear
 * from the results. The repos list API is complete and deterministic.
 */
async function listAllRepos(
  client: Octokit,
  username: string,
  organization: string
): Promise<RepoInfo[]> {
  const maxRepos = parseInt(maxReposSetting, 10)
  const hasLimit = !isNaN(maxRepos) && maxRepos > 0

  const method = organization
    ? client.rest.repos.listForOrg
    : client.rest.repos.listForUser
  const params = organization
    ? {org: organization, per_page: 100}
    : {username, per_page: 100}

  const collected: RepoInfo[] = []
  await client.paginate(method, params, (response, done) => {
    for (const repo of response.data) {
      collected.push(repo)
      if (hasLimit && collected.length >= maxRepos) {
        core.info(
          `Reached max-repos limit of [${maxRepos}], stopping repo listing`
        )
        done()
        break
      }
    }
    // Return an empty array: we accumulate into `collected` ourselves, and
    // paginate concatenates whatever the callback returns into its own results
    // array, which would otherwise hold a second copy of every repo.
    return []
  })

  return collected
}

/**
 * List the private repos of a user that the token can read. The list of repos of
 * a user only has the public ones, so without this the private reusable
 * workflows of a user would be missing.
 */
async function listPrivateUserRepos(
  client: Octokit,
  username: string
): Promise<RepoInfo[]> {
  let repos: RepoInfo[]
  try {
    repos = await client.paginate(client.rest.repos.listForAuthenticatedUser, {
      visibility: 'private',
      affiliation: 'owner,collaborator',
      per_page: 100
    })
  } catch (error) {
    if (isRateLimitError(error)) {
      throw error
    }
    // A GitHub App token does not belong to a user, but it can list the repos
    // that the app has access to
    try {
      repos = await client.paginate(
        client.rest.apps.listReposAccessibleToInstallation,
        {per_page: 100}
      )
    } catch (installationError) {
      if (isRateLimitError(installationError)) {
        throw installationError
      }
      core.warning(
        `Could not list the private repos of [${username}], so their reusable workflows are not included: ${(installationError as Error).message}`
      )
      return []
    }
  }

  return repos.filter(
    repo =>
      repo.visibility === 'private' &&
      repo.owner?.login.toLowerCase() === username.toLowerCase()
  )
}

/**
 * Find all actions and reusable workflows by cloning every repo of the user or
 * organization once. The code search API is not used for this: it returns
 * incomplete results and stops at 1000 results.
 */
async function scanAllRepos(
  client: Octokit,
  user: string,
  organization: string,
  isEnterpriseServer: boolean,
  excludedRepos: Set<string>
): Promise<ScanResult> {
  // List all repos of the user or organization, and scan the forks last
  const allRepos = await listAllRepos(client, user, organization)
  const forkedRepos = allRepos.filter(repo => repo.fork)
  const normalRepos = allRepos.filter(repo => !repo.fork)
  core.info(
    `Found [${allRepos.length}] repos to scan ([${forkedRepos.length}] forked)`
  )

  const targets = [...normalRepos, ...forkedRepos].map(repo => ({
    repo,
    includeActions: true
  }))

  if (
    !organization &&
    scanForReusableWorkflows === 'true' &&
    includePrivateWorkflows !== 'false'
  ) {
    const maxRepos = parseInt(maxReposSetting, 10)
    const listed = new Set(allRepos.map(repo => repo.name))
    const privateRepos = (await listPrivateUserRepos(client, user))
      .filter(repo => !listed.has(repo.name))
      .slice(
        0,
        maxRepos > 0 ? Math.max(maxRepos - allRepos.length, 0) : undefined
      )
    core.info(
      `Found [${privateRepos.length}] private repos to scan for reusable workflows only`
    )
    targets.push(...privateRepos.map(repo => ({repo, includeActions: false})))
  }

  const included = targets.filter(({repo}) => {
    const excluded = isRepoExcluded(repo.name, excludedRepos)
    if (excluded) {
      core.info(`Skipping excluded repo: ${repo.name}`)
    }
    return !excluded
  })

  // All repos that are being scanned share one rate limit check, so they also
  // wait together when we are almost out of requests
  let rateLimitCheck: Promise<void> | undefined
  const waitForRateLimit = async (): Promise<void> => {
    rateLimitCheck ??= checkRateLimits(client, isEnterpriseServer).finally(
      () => {
        rateLimitCheck = undefined
      }
    )
    return rateLimitCheck
  }

  let failedRepos = 0
  const results = await mapWithConcurrency(
    included,
    REPO_CONCURRENCY,
    async ({repo, includeActions}): Promise<ScanResult> => {
      await waitForRateLimit()
      try {
        return await scanRepo(client, repo, includeActions)
      } catch (error) {
        if (isRateLimitError(error)) {
          // The next repos would fail as well, and skipping them all would give
          // an incomplete result
          throw error
        }
        failedRepos++
        core.warning(
          `Error scanning repo [${repo.name}], skipping it: ${redact((error as Error).message, gitAuthToken)}`
        )
        return {actions: [], workflows: []}
      }
    }
  )

  if (failedRepos > 0) {
    if (failedRepos === included.length) {
      throw new Error(`None of the [${failedRepos}] repos could be scanned`)
    }
    core.warning(
      `[${failedRepos}] of the [${included.length}] repos could not be scanned and are missing from the results`
    )
  }

  const actions = await deduplicateActions(results.flatMap(r => r.actions))
  return {
    // load the information inside of the action definition files
    actions: await enrichActionFiles(client, actions),
    workflows: results.flatMap(r => r.workflows)
  }
}

async function enrichActionFiles(
  client: Octokit,
  actionFiles: ActionContent[]
): Promise<ActionContent[]> {
  const enriched = await mapWithConcurrency(
    actionFiles,
    REPO_CONCURRENCY,
    async (action): Promise<ActionContent | undefined> => {
      if (!action.downloadUrl) {
        return undefined
      }
      // the url of a file in a private repo has a temporary token in it
      const logUrl = redact(action.downloadUrl, gitAuthToken)
      core.debug(`Enrich action information from file: [${logUrl}]`)

      // download the file in it and parse it
      let content: string
      try {
        content = (await client.request({url: action.downloadUrl})).data
      } catch (error) {
        if (isRateLimitError(error)) {
          throw error
        }
        core.warning(
          `Error downloading [${logUrl}] from repo [${action.repo}], skipping this action: ${redact((error as Error).message, gitAuthToken)}`
        )
        return undefined
      }

      // try to parse the yaml
      const {name, author, description, using, isWorkflow} = parseYAML(
        logUrl,
        action.repo,
        content
      )

      // Skip files that are workflow definitions, not action definitions
      if (isWorkflow) {
        return undefined
      }

      action.name = name
      action.author = author
      action.description = description
      action.using = using
      return action
    }
  )
  return enriched.filter(action => action !== undefined)
}

async function checkRateLimits(
  client: Octokit,
  isEnterpriseServer: boolean
): Promise<void> {
  // ratelimiting can be enabled on GHES as well, but is off by default
  // we load it from an api call and see if it is enabled, wrapped with try .. catch to handle the error
  let ratelimit
  if (isEnterpriseServer) {
    // this call will give a 404 on GHES when ratelimit is not enabled
    try {
      ratelimit = await client.rest.rateLimit.get()
    } catch (error) {
      // handle the 404
      if ((error as Error).message === 'Not Found') {
        core.info(
          'Rate limit is not enabled on this GitHub Enterprise Server instance. Skipping rate limit checks.'
        )
        return
      }
    }
  } else {
    ratelimit = await client.rest.rateLimit.get()
  }

  if (ratelimit) {
    core.debug(`Rate limit info: ${JSON.stringify(ratelimit.data.resources)}`)
    // show the reset time
    const {limit, remaining, reset} = ratelimit.data.resources.core
    // a server can have a low limit, so never reserve more than a part of it
    if (remaining > Math.max(2, Math.min(RATE_LIMIT_RESERVE, limit / 10))) {
      // no need to wait
      return
    }
    const resetTime = new Date(reset * 1000)
    core.debug(`API reset time: ${resetTime}, backing off until then`)
    // wait until the reset time
    let waitTime = resetTime.getTime() - new Date().getTime()
    if (waitTime < 0) {
      // if the reset time is in the past, wait a few seconds for good measure
      waitTime = 7000
    } else {
      // back off a bit more to be more certain
      waitTime = waitTime + 1000
    }

    // Format wait time in a human-readable format
    const waitTimeSeconds = waitTime / 1000
    let formattedWaitTime: string
    if (waitTimeSeconds < 60) {
      formattedWaitTime = `${waitTimeSeconds.toFixed(1)} seconds`
    } else if (waitTimeSeconds < 3600) {
      const minutes = Math.floor(waitTimeSeconds / 60)
      formattedWaitTime = `${minutes} minute${minutes !== 1 ? 's' : ''}`
    } else {
      const hours = Math.floor(waitTimeSeconds / 3600)
      const minutes = Math.floor((waitTimeSeconds % 3600) / 60)
      formattedWaitTime = `${hours}:${minutes.toString().padStart(2, '0')} hours`
    }

    // Calculate the time when execution will continue
    const continueTime = new Date(new Date().getTime() + waitTime)
    const continueTimeFormatted = `${continueTime
      .toISOString()
      .replace('T', ' ')
      .substring(0, 19)} UTC`

    core.info(
      `Waiting ${waitTimeSeconds.toFixed(3)} seconds (${formattedWaitTime}) to prevent the API rate limit`
    )
    core.info(`Will continue at ${continueTimeFormatted}`)
    await new Promise(r => setTimeout(r, waitTime))
  }
}

async function deduplicateActions(
  actions: ActionContent[]
): Promise<ActionContent[]> {
  let allActions = actions
  core.debug(`Found [${allActions.length}] actions in total`)

  // deduplicate the actions list
  const beforeDedup = allActions.length
  allActions = allActions.filter(
    (action, index, self) =>
      index ===
      self.findIndex(
        t =>
          `${t.name} ${t.repo} ${t.path || ''}` ===
          `${action.name} ${action.repo} ${action.path || ''}`
      )
  )
  core.debug(
    `After deduplication we have [${allActions.length}] actions in total`
  )

  // Check for remaining duplicates by name+repo (ignoring path) and report them
  const duplicatesByNameRepo = findDuplicatesByNameRepo(allActions)
  if (duplicatesByNameRepo.length > 0) {
    await reportDuplicateActions(
      duplicatesByNameRepo,
      beforeDedup,
      allActions.length
    )
  }

  return allActions
}

/**
 * Clone a repo once and find the actions and reusable workflows in it
 */
async function scanRepo(
  client: Octokit,
  repo: RepoInfo,
  includeActions: boolean
): Promise<ScanResult> {
  const owner = repo.owner ? repo.owner.login : ''
  core.debug(`Scanning repo [${repo.name}]`)

  return withClonedRepo(
    `https://${hostname}/${owner}/${repo.name}.git`,
    gitAuthToken,
    async repoPath => ({
      actions: includeActions
        ? await scanRepoForAllActions(client, repo.name, owner, repo, repoPath)
        : [],
      workflows: await scanRepoForReusableWorkflows(
        client,
        repo.name,
        owner,
        repo,
        repoPath
      )
    })
  )
}

async function scanRepoForAllActions(
  client: Octokit,
  repoName: string,
  repoOwner: string,
  repoDetail: RepoInfo,
  repoPath: string
): Promise<ActionContent[]> {
  const actions: ActionContent[] = []
  const isArchived = repoDetail.archived
  const visibility = repoDetail.visibility || 'public'
  const isFork = repoDetail.fork || false

  // Get "Forked from" info once for the entire repo
  const parentInfo = await getForkParent(repoDetail)

  // Scan for action.yml and action.yaml files
  const actionFiles = await findFilesByName(repoPath, [
    'action.yml',
    'action.yaml'
  ])
  core.debug(`Found [${actionFiles.length}] action files in repo [${repoName}]`)

  for (const actionFile of actionFiles) {
    core.debug(`Found action file [${actionFile}] in repo [${repoName}]`)

    // Skip actions in test folders
    if (isInTestFolder(actionFile)) {
      core.info(
        `Skipping action in ${repoName}/${actionFile} - detected in test folder`
      )
      continue
    }

    // get the action info
    const action = await getActionInfo(
      client,
      repoOwner,
      repoName,
      actionFile,
      parentInfo,
      isArchived,
      visibility,
      isFork
    )
    actions.push(action)
  }

  // Scan for Docker action files in the same cloned repo
  const actionableDockerFiles = await getActionableDockerFilesFromDisk(repoPath)

  if (actionableDockerFiles && actionableDockerFiles.length > 0) {
    core.info(
      `Found docker actions in ${repoName}: ${JSON.stringify(actionableDockerFiles)}`
    )

    actionableDockerFiles.map(item => {
      item.author = repoOwner
      item.repo = repoName
      item.downloadUrl = `https://${hostname}/${repoOwner}/${repoName}.git`
      item.visibility = visibility
      item.isFork = isFork
      item.isArchived = isArchived
    })

    // Convert docker actions to ActionContent format
    for (const value of actionableDockerFiles) {
      const dockerAction = new ActionContent()
      dockerAction.name = value.name
      dockerAction.repo = value.repo
      dockerAction.forkedfrom = parentInfo
      dockerAction.downloadUrl = value.downloadUrl
      dockerAction.author = value.author
      dockerAction.description = value.description
      dockerAction.using = 'docker'
      dockerAction.visibility = value.visibility
      dockerAction.isFork = value.isFork
      dockerAction.isArchived = value.isArchived
      actions.push(dockerAction)
    }
  }

  return actions
}

async function getForkParent(repoDetails: RepoInfo): Promise<string> {
  let parentInfo = ''
  if (repoDetails.parent?.full_name) {
    parentInfo = repoDetails.parent.full_name
  }

  return parentInfo
}

async function getActionInfo(
  client: Octokit,
  owner: string,
  repo: string,
  actionFilePath: string,
  forkedFrom: string,
  isArchived = false,
  visibility = 'public',
  isFork = false
): Promise<ActionContent> {
  // Get File content
  const {data: yaml} = await client.rest.repos.getContent({
    owner,
    repo,
    path: actionFilePath
  })

  const result = new ActionContent()
  if ('name' in yaml && 'download_url' in yaml) {
    result.name = yaml.name
    result.owner = owner
    result.repo = repo
    result.path = actionFilePath.includes('/')
      ? path.dirname(actionFilePath)
      : ''
    result.forkedfrom = forkedFrom
    result.isArchived = isArchived
    result.visibility = visibility
    result.isFork = isFork
    if (yaml.download_url !== null) {
      result.downloadUrl = removeTokenSetting
        ? yaml.download_url.replace(/\?(.*)/, '')
        : yaml.download_url
    }
  }

  if (fetchReadmesSetting && yaml) {
    const readmeLink = await getReadmeContent(client, repo, owner)
    if (readmeLink) {
      result.readme = readmeLink
    }
  }

  return result
}

/**
 * Check if a fork has more stars than the repo it was forked from
 */
async function hasMoreStarsThanParent(
  client: Octokit,
  owner: string,
  repo: RepoInfo
): Promise<boolean> {
  if (!repo.stargazers_count) {
    return false
  }
  // the list of repos does not have the parent
  const {data} = await client.rest.repos.get({owner, repo: repo.name})
  const parentStars = data.parent?.stargazers_count ?? 0
  return repo.stargazers_count > parentStars
}

/**
 * Find the reusable workflows in a cloned repo and return their details
 */
async function scanRepoForReusableWorkflows(
  client: Octokit,
  repoName: string,
  repoOwner: string,
  repoDetail: RepoInfo,
  repoPath: string
): Promise<WorkflowContent[]> {
  const visibility = repoDetail.visibility || 'public'
  if (
    scanForReusableWorkflows !== 'true' ||
    (includePrivateWorkflows === 'false' && visibility === 'private')
  ) {
    return []
  }

  const found = await findReusableWorkflows(repoPath)
  if (found.length === 0) {
    return []
  }

  // Most forks only have a copy of the workflows of their parent, and the output
  // does not show which workflows come from a fork. So only include the forks
  // that are more popular than their parent, like GitHub code search does.
  if (
    repoDetail.fork &&
    !(await hasMoreStarsThanParent(client, repoOwner, repoDetail))
  ) {
    core.info(
      `Skipping [${found.length}] reusable workflows in fork [${repoName}]`
    )
    return []
  }

  const workflows: WorkflowContent[] = []
  for (const workflow of found) {
    core.info(`Found workflow ${workflow.name} in ${repoName}/${workflow.path}`)

    // The download url has a temporary token in it for private repos, so we need
    // to get it from the API
    const {data: file} = await client.rest.repos.getContent({
      owner: repoOwner,
      repo: repoName,
      path: workflow.path
    })

    const result = new WorkflowContent()
    result.name = workflow.name
    result.repo = repoName
    result.isArchived = repoDetail.archived
    result.visibility = visibility
    result.owner = repoOwner
    if ('download_url' in file && file.download_url !== null) {
      result.downloadUrl = removeTokenSetting
        ? file.download_url.replace(/\?(.*)/, '')
        : file.download_url
    }
    workflows.push(result)
  }
  return workflows
}

export const completed = run()
