import * as core from '@actions/core'
import {execFile} from 'child_process'
import {Buffer} from 'buffer'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {promisify} from 'util'

const execFileAsync = promisify(execFile)

const getBasicCredential = (token: string): string =>
  Buffer.from(`x-access-token:${token}`).toString('base64')

/**
 * Let the runner mask the token, and the encoded form that is passed to git.
 * Outside of GitHub Actions nothing handles the mask command, so it would
 * print the token instead of hiding it.
 */
export function maskToken(token: string): void {
  if (process.env.GITHUB_ACTIONS === 'true') {
    core.setSecret(token)
    core.setSecret(getBasicCredential(token))
  }
}

/**
 * Remove the token from a text before it is logged, just like the temporary
 * tokens that GitHub adds to the download urls of files in private repos.
 */
export function redact(text: string, token: string): string {
  let result = text.replace(/([?&]token=)[^\s&"'\])]+/g, '$1***')
  if (token) {
    result = result.split(getBasicCredential(token)).join('***')
    result = result.split(token).join('***')
  }
  return result
}

/**
 * Clone a repo into its own temporary folder, call `scan` with the path of the
 * clone, and always remove the folder again.
 */
export async function withClonedRepo<T>(
  url: string,
  token: string,
  scan: (repoPath: string) => Promise<T>
): Promise<T> {
  const tempRoot = process.env.RUNNER_TEMP || os.tmpdir()
  const tempPath = await fs.promises.mkdtemp(
    path.join(tempRoot, 'load-available-actions-')
  )
  try {
    const repoPath = path.join(tempPath, 'repo')
    await cloneRepo(url, token, repoPath)
    return await scan(repoPath)
  } finally {
    try {
      await fs.promises.rm(tempPath, {
        recursive: true,
        force: true,
        maxRetries: 3
      })
    } catch (error) {
      core.warning(`Could not remove [${tempPath}]: ${error}`)
    }
  }
}

async function cloneRepo(
  url: string,
  token: string,
  repoPath: string
): Promise<void> {
  // Authenticate the clone so private/internal repos that the token can read
  // are also scanned. The token is passed via a git config header instead of
  // the URL so it does not end up in remotes. Disable any local credential
  // helper so the provided token is always authoritative.
  const authArgs = token
    ? [
        '-c',
        'credential.helper=',
        '-c',
        `http.extraHeader=Authorization: Basic ${getBasicCredential(token)}`
      ]
    : []

  try {
    // Use a shallow clone: we only need the current file contents
    await execFileAsync(
      'git',
      [...authArgs, 'clone', '--quiet', '--depth', '1', '--', url, repoPath],
      {env: {...process.env, GIT_TERMINAL_PROMPT: '0'}}
    )
  } catch (error) {
    // Do not use the original error: its message has the full command line,
    // including the auth header
    const {stderr, code} = error as {stderr?: string; code?: string | number}
    const reason = redact(stderr?.trim() || `exit code ${code}`, token)
    throw new Error(`git clone failed: ${reason}`)
  }
}
