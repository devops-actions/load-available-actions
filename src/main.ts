import * as core from '@actions/core'
import {Octokit} from 'octokit'
import {
  GetDateFormatted,
  getActionableDockerFilesFromDisk,
  isInTestFolder,
  parseYAML
} from './utils'
import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import {getReadmeContent} from './optionalActions'
import {execSync} from 'child_process'
import {Buffer} from 'buffer'
import YAML from 'yaml'
import fetch from 'node-fetch'
import {findDuplicatesByNameRepo, reportDuplicateActions} from './duplicates'

dotenv.config()

// Errors thrown by octokit (status) and execSync (stderr)
interface ApiError extends Error {
  status?: number
  stderr?: Buffer | string
}

// The repository properties we use from the GitHub API responses
interface RepoInfo {
  name: string
  owner: {login: string} | null
  fork?: boolean
  archived?: boolean
  visibility?: string
  parent?: {full_name: string}
}

// The code search result properties we use from the GitHub API response
interface CodeSearchItem {
  name: string
  path: string
  repository: {name: string; owner: {login: string}}
}

interface CodeSearchPage {
  total_count: number
  items: CodeSearchItem[]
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

function isRecoverableSearchError(error: unknown): boolean {
  const {status} = error as ApiError
  const message = (error as Error).message || ''
  // Check for rate limit errors via message or 429 status.
  // 'try again in Ns' is thrown by @octokit/plugin-retry when its retries on a
  // secondary rate limit are exhausted.
  const isRateLimitError =
    status === 429 ||
    message.includes('SecondaryRateLimit detected for request') ||
    message.includes('API rate limit exceeded for') ||
    message.includes('Too many requests') ||
    /try again in [\d.]+s/.test(message)

  // Check for validation errors via status code or message
  const isValidationError =
    status === 422 || (error as Error).message?.includes('Validation Failed')

  // Check for auth errors - GITHUB_TOKEN (GitHub App installation tokens) cannot
  // use the Search Code API across user/org spaces outside their installation scope
  const isAuthActorError = (error as Error).message?.includes(
    'cannot auth actor'
  )

  return isRateLimitError || isValidationError || isAuthActorError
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

    const actionFiles = await getAllActions(
      octokit,
      user,
      organization,
      isEnterpriseServer,
      excludedRepos
    )
    let workflows: WorkflowContent[] = []

    if (scanForReusableWorkflows === 'true') {
      workflows = await getAllReusableWorkflowsUsingSearch(
        octokit,
        user,
        organization,
        isEnterpriseServer
      )
    }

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
    const json = JSON.stringify(output)
    fs.writeFileSync(outputFilename, json)
    const fullPath = path.resolve(outputFilename)
    core.info(`Writing results to [${fullPath}]`)

    core.setOutput('actions-file-path', fullPath)
  } catch (error) {
    core.setFailed(`Error running action: : ${(error as Error).message}`)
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

async function getAllActions(
  client: Octokit,
  user: string,
  organization: string,
  isEnterpriseServer: boolean,
  excludedRepos: Set<string>
): Promise<ActionContent[]> {
  // List all repos of the user or organization and split them in normal and forked repos
  const allRepos = await listAllRepos(client, user, organization)
  const forkedRepos = allRepos.filter(repo => repo.fork)
  const normalRepos = allRepos.filter(repo => !repo.fork)
  core.info(
    `Found [${allRepos.length}] repos to scan ([${forkedRepos.length}] forked)`
  )

  // get all action files (action.yml and action.yaml) from the user or organization
  let actionFiles = await getAllNormalActions(
    client,
    isEnterpriseServer,
    excludedRepos,
    normalRepos,
    forkedRepos
  )
  // load the information inside of the action definition files
  actionFiles = await enrichActionFiles(client, actionFiles)

  return actionFiles
}

async function enrichActionFiles(
  client: Octokit,
  actionFiles: ActionContent[]
): Promise<ActionContent[]> {
  const validActions: ActionContent[] = []

  for (const action of actionFiles) {
    core.debug(`Enrich action information from file: [${action.downloadUrl}]`)
    // download the file in it and parse it
    if (action.downloadUrl) {
      const {data: content} = await client.request({url: action.downloadUrl})

      // try to parse the yaml
      const {name, author, description, using, isWorkflow} = parseYAML(
        action.downloadUrl,
        action.repo,
        content
      )

      // Skip files that are workflow definitions, not action definitions
      if (isWorkflow) {
        continue
      }

      action.name = name
      action.author = author
      action.description = description
      action.using = using
      validActions.push(action)
    }
  }
  return validActions
}

const getSearchResult = async (
  client: Octokit,
  username: string,
  organization: string,
  isEnterpriseServer: boolean,
  searchQuery: string
): Promise<CodeSearchItem[]> => {
  if (username) {
    searchQuery = searchQuery.concat('+user:', username)
  }

  if (organization !== '') {
    searchQuery = searchQuery.concat('+org:', organization)
  }

  core.info(`Searching with the query [${searchQuery}]`)
  return await executeCodeSearch(client, searchQuery, isEnterpriseServer)
}

async function checkRateLimits(
  client: Octokit,
  isEnterpriseServer: boolean,
  limitToSearch = false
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
    // search API has a strict rate limit, prevent errors
    ratelimit = await client.rest.rateLimit.get()
  }

  if (ratelimit) {
    core.debug(`Rate limit info: ${JSON.stringify(ratelimit.data.resources)}`)
    // show the reset time
    let resetTime
    if (limitToSearch && ratelimit.data.resources.search.remaining <= 2) {
      resetTime = new Date(ratelimit.data.resources.search.reset * 1000)
    } else {
      if (ratelimit.data.resources.core.remaining <= 2) {
        resetTime = new Date(ratelimit.data.resources.core.reset * 1000)
      } else {
        // no need to wait
        return
      }
    }
    core.debug(`Search API reset time: ${resetTime}, backing off untill then`)
    core.debug(
      `Search ratelimit info: ${JSON.stringify(ratelimit.data.resources.search)}`
    )
    // wait until the reset time
    let waitTime = resetTime.getTime() - new Date().getTime()
    if (waitTime < 0) {
      // if the reset time is in the past, wait 6 seconds for good measure (Search API rate limit is 10 requests per minute)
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
      `Waiting ${waitTimeSeconds.toFixed(3)} seconds (${formattedWaitTime}) to prevent the search API rate limit`
    )
    core.info(`Will continue at ${continueTimeFormatted}`)
    await new Promise(r => setTimeout(r, waitTime))
  }
}

async function getAllNormalActions(
  client: Octokit,
  isEnterpriseServer: boolean,
  excludedRepos: Set<string>,
  normalRepos: RepoInfo[],
  forkedRepos: RepoInfo[]
): Promise<ActionContent[]> {
  const actions: ActionContent[] = []

  // Scan every non-forked repo by cloning it: the code search API is
  // deprecated and returns incomplete results, so it cannot be trusted
  // for discovery. Cloning gives us a complete and deterministic scan.
  core.info(
    `Scanning [${normalRepos.length}] repos for action files and docker files`
  )
  for (const repo of normalRepos) {
    await checkRateLimits(client, isEnterpriseServer)

    const repoName = repo.name
    const repoOwner = repo.owner ? repo.owner.login : ''

    const repoActions = await scanRepoForAllActions(
      client,
      repoName,
      repoOwner,
      repo,
      excludedRepos
    )
    actions.push(...repoActions)
  }

  // search does not work on forked repos, so we need to loop over all forks manually
  const forkedActions = await getAllActionsFromForkedRepos(
    client,
    excludedRepos,
    forkedRepos
  )

  let allActions = actions.concat(forkedActions)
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

async function scanRepoForAllActions(
  client: Octokit,
  repoName: string,
  repoOwner: string,
  repoDetail: RepoInfo,
  excludedRepos: Set<string>
): Promise<ActionContent[]> {
  const actions: ActionContent[] = []
  const isArchived = repoDetail.archived
  const visibility = repoDetail.visibility || 'public'
  const isFork = repoDetail.fork || false

  // Skip excluded repos
  if (isRepoExcluded(repoName, excludedRepos)) {
    core.info(`Skipping excluded repo: ${repoName}`)
    return actions
  }

  core.debug(`Checking repo [${repoName}] for action files and docker files`)
  // clone the repo once
  const repoPath = cloneRepo(repoName, repoOwner)
  if (!repoPath) {
    // error cloning the repo, skip it
    return actions
  }

  // Get "Forked from" info once for the entire repo
  const parentInfo = await getForkParent(repoDetail)

  // Scan for action.yml and action.yaml files
  const actionFiles = execSync(
    `find ${repoPath} -name "action.yml" -o -name "action.yaml"`,
    {encoding: 'utf8'}
  ).split('\n')
  core.debug(
    `Found [${
      actionFiles.length - 1
    }] action files in repo [${repoName}] that was cloned to [${repoPath}]`
  )

  for (let index = 0; index < actionFiles.length - 1; index++) {
    core.debug(
      `Found action file [${actionFiles[index]}] in repo [${repoName}]`
    )

    // remove the actions/$repopath
    const actionFile = actionFiles[index].substring(
      `actions/${repoName}/`.length
    )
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

async function getAllActionsFromForkedRepos(
  client: Octokit,
  excludedRepos: Set<string>,
  forkedRepos: RepoInfo[]
): Promise<ActionContent[]> {
  const actions: ActionContent[] = []
  const searchResult = forkedRepos
  core.info(
    `Checking [${searchResult.length}] forked repos for action files and docker files`
  )
  for (const repo of searchResult) {
    if (!repo.fork) {
      // we only want forked repos
      continue
    }

    // check if the repo contains action files in the root of the repo
    const repoName = repo.name
    const repoOwner = repo.owner ? repo.owner.login : ''

    // Scan the repo once for both action files and docker files
    const repoActions = await scanRepoForAllActions(
      client,
      repoName,
      repoOwner,
      repo,
      excludedRepos
    )
    actions.push(...repoActions)
  }

  return actions
}

function cloneRepo(repo: string, owner: string): string {
  try {
    const repolink = `https://${hostname}/${owner}/${repo}.git`
    // create a temp directory
    const repoPath = 'actions'
    if (fs.existsSync(repoPath)) {
      core.debug('folder already exists, deleting')
      fs.rmSync(repoPath, {recursive: true})
    }
    fs.mkdirSync(repoPath)

    core.debug(`Cloning repo [${repo}] to [${repoPath}]`)

    // Authenticate the clone so private/internal repos that the PAT can read
    // are also scanned. The token is passed via a git config header instead of
    // the URL so it does not end up in remotes or logs. Disable any local
    // credential helper so the provided token is always authoritative.
    // Use a shallow clone: we only need the current file contents.
    let authArgs = ''
    if (gitAuthToken) {
      const basic = Buffer.from(`x-access-token:${gitAuthToken}`).toString(
        'base64'
      )
      authArgs = `-c credential.helper= -c http.extraHeader="Authorization: Basic ${basic}"`
    }
    execSync(`git ${authArgs} clone --depth 1 ${repolink}`, {
      stdio: [0, 1, 2], // we need this so node will print the command output
      cwd: repoPath // path to where you want to run the command
    })

    return path.join(repoPath, repo)
  } catch (error) {
    // Note: do not print error.message, it contains the full command line
    // (including the auth header). stderr from git does not contain the token.
    const stderr = (error as ApiError)?.stderr?.toString() || ''
    core.warning(
      `Error cloning repo [${repo}]: ${stderr || 'git clone failed'}`
    )
    return ''
  }
}

async function executeCodeSearch(
  client: Octokit,
  searchQuery: string,
  isEnterpriseServer: boolean
): Promise<CodeSearchItem[]> {
  try {
    core.debug(`searchQuery for code: [${searchQuery}]`)

    const searchResult = await paginateSearchQuery(
      client,
      searchQuery,
      isEnterpriseServer,
      false
    )

    core.debug(`Found [${searchResult.length}] code search results`)
    return searchResult
  } catch (error) {
    core.info(
      `executeCodeSearch: catch! Error is: ${error} with message ${(error as Error).message}`
    )
    if (isRecoverableSearchError(error)) {
      // Re-throw so callers (e.g. getAllNormalActions) can trigger REST API fallback
      throw error
    } else {
      core.info(`Error executing code search: ${error}`)
      throw error
    }
  }
}

async function callSearchQueryWithBackoff(
  client: Octokit,
  searchQuery: string,
  page: number,
  isEnterpriseServer: boolean,
  searchRepos: boolean
): Promise<CodeSearchPage | null> {
  try {
    core.debug(
      `Calling the search API with query [${searchQuery}] and page [${page}] `
    )
    let results
    if (searchRepos) {
      results = await client.rest.search.repos({
        q: searchQuery,
        per_page: 100,
        page
      })
    } else {
      results = await client.rest.search.code({
        q: searchQuery,
        per_page: 100,
        page
      })
    }
    return results.data as CodeSearchPage
  } catch (error) {
    // log the error
    core.info(
      `Error calling the search API with query [${searchQuery}] and page [${page}] `
    )
    const message = (error as Error).message || ''
    // check if we hit the rate limit
    if (message.includes('API rate limit exceeded for')) {
      await checkRateLimits(client, isEnterpriseServer, true)
      return callSearchQueryWithBackoff(
        client,
        searchQuery,
        page,
        isEnterpriseServer,
        searchRepos
      )
    }

    // Secondary rate limit reported by @octokit/plugin-retry after its retries
    // are exhausted: 'try again in 95.471806714s'. Wait the requested time
    // (capped) and retry the search call.
    const retryMatch = message.match(/try again in ([\d.]+)s/)
    if ((error as ApiError).status === 429 || retryMatch) {
      const waitSeconds = retryMatch ? parseFloat(retryMatch[1]) : 60
      const waitMs = Math.min(Math.ceil(waitSeconds) * 1000 + 1000, 120000)
      core.info(
        `Secondary rate limit hit on the search API, waiting ${(
          waitMs / 1000
        ).toFixed(0)} seconds before retrying`
      )
      await new Promise(r => setTimeout(r, waitMs))
      return callSearchQueryWithBackoff(
        client,
        searchQuery,
        page,
        isEnterpriseServer,
        searchRepos
      )
    }

    if (
      (error as Error).message.includes(
        'Cannot access beyond the first 1000 results'
      )
    ) {
      return null
    }

    // Handle validation errors from GitHub API (e.g., invalid user/org)
    // Note: We check these separately from rate limits because they need different handling
    // (return empty result vs recursive retry)
    if (
      (error as ApiError).status === 422 ||
      (error as Error).message.includes('Validation Failed')
    ) {
      core.warning(
        `Search query validation failed: ${(error as Error).message}. This may indicate an invalid username or organization.`
      )
      // Return empty result structure that matches GitHub API response
      return {total_count: 0, items: []}
    }

    // if we get to here:
    throw error
  }
}

async function paginateSearchQuery(
  client: Octokit,
  searchQuery: string,
  isEnterpriseServer: boolean,
  searchRepos: boolean
): Promise<CodeSearchItem[]> {
  let page = 1
  let total_count = 0
  let items: CodeSearchItem[] = []
  do {
    const response = await callSearchQueryWithBackoff(
      client,
      searchQuery,
      page,
      isEnterpriseServer,
      searchRepos
    )
    if (response) {
      total_count = response.total_count
      items = items.concat(response.items)
      core.debug(`Found [${items.length}] results so far`)
      if (items.length >= 1000) {
        // API will return: 'Cannot access beyond the first 1000 results'
        core.warning(
          `Found [${items.length}] results, API does not give more results, stopping search and returning the first 1000 results`
        )
        return items
      }
      page++
      // code endpoint has a ratelimit of 10 calls a minute, so wait 6 seconds between calls
      await new Promise(r => setTimeout(r, 6000))
    } else {
      // no more results
      return items
    }
  } while (items.length < total_count)
  return items
}

// Get the Details of a Repository
async function getRepoDetails(
  client: Octokit,
  owner: string,
  repo: string
): Promise<RepoInfo> {
  const {data: repoDetails} = await client.rest.repos.get({
    owner,
    repo
  })

  return repoDetails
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

/*
 Search for Reusable workflows and return a array with workflow details
*/
async function getAllReusableWorkflowsUsingSearch(
  client: Octokit,
  username: string,
  organization: string,
  isEnterpriseServer: boolean
): Promise<WorkflowContent[]> {
  const workflows: WorkflowContent[] = []

  let searchResult: CodeSearchItem[]
  try {
    searchResult = await getSearchResult(
      client,
      username,
      organization,
      isEnterpriseServer,
      '+path:.github/workflows+extension:yml+workflow_call in:file'
    )
  } catch (error) {
    if (isRecoverableSearchError(error)) {
      core.warning(
        `Search Code API unavailable for reusable workflows (${(error as Error).message}). Skipping workflow discovery.`
      )
      return workflows
    }
    throw error
  }

  for (const item of searchResult) {
    checkRateLimits(client, isEnterpriseServer)

    const fileName = item.name
    const filePath = item.path
    const repoName = item.repository.name
    const repoOwner = item.repository.owner.login

    // Get the Repository Details
    const repoDetail = await getRepoDetails(client, repoOwner, repoName)
    const isArchived = repoDetail.archived
    const visibility = repoDetail.visibility || 'public'

    // Skip workflow if it is a private repo
    if (includePrivateWorkflows === 'false' && visibility === 'private') {
      continue
    }

    core.info(`Found workflow ${fileName} in ${repoName}/${filePath}`)

    const result = await getWorkflowInfo(
      client,
      repoOwner,
      repoName,
      filePath,
      isArchived,
      visibility
    )

    workflows.push(result)
  }

  return workflows
}

/*
 Read the workflow file and return some details 
*/
async function getWorkflowInfo(
  client: Octokit,
  owner: string,
  repo: string,
  filePath: string,
  isArchived = false,
  visibility: string
): Promise<WorkflowContent> {
  // Get File content
  const {data: yaml} = await client.rest.repos.getContent({
    owner,
    repo,
    path: filePath
  })

  // Decode the content (workflow)
  const decodeContent = (str: string): string =>
    Buffer.from(str, 'base64').toString('binary')
  const content = decodeContent(yaml.content)
  const workflowYaml = YAML.parse(content)

  // Set the Results
  const result = new WorkflowContent()

  if (workflowYaml.name) {
    result.name = workflowYaml.name
  } else {
    result.name = yaml.name.replace('.yml', '')
  }

  result.repo = repo
  result.isArchived = isArchived
  result.visibility = visibility
  result.owner = owner

  if (yaml.download_url !== null) {
    result.downloadUrl = removeTokenSetting
      ? yaml.download_url.replace(/\?(.*)/, '')
      : yaml.download_url
  }

  return result
}

run()
