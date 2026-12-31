import * as core from '@actions/core'
import fs from 'fs'
import path from 'path'
import YAML from 'yaml'

const WORKFLOW_FOLDER = '.github/workflows'

export interface ReusableWorkflow {
  name: string
  path: string
}

/**
 * Check the `on` value of a workflow for the `workflow_call` trigger. The value
 * can be a single event, a list of events, or an object with an entry per event.
 */
function hasWorkflowCallTrigger(on: unknown): boolean {
  if (Array.isArray(on)) {
    return on.includes('workflow_call')
  }
  if (typeof on === 'object' && on !== null) {
    return 'workflow_call' in on
  }
  return on === 'workflow_call'
}

/**
 * Find the reusable workflows in a cloned repo. GitHub only runs workflows that
 * are directly in the workflows folder, so subfolders are not searched.
 */
export async function findReusableWorkflows(
  repoPath: string
): Promise<ReusableWorkflow[]> {
  const folder = path.join(repoPath, WORKFLOW_FOLDER)
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(folder, {withFileTypes: true})
  } catch {
    // most repos do not have any workflows
    return []
  }

  const fileNames = entries
    .filter(entry => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => (a < b ? -1 : 1))

  const workflows: ReusableWorkflow[] = []
  for (const fileName of fileNames) {
    const content = await fs.promises.readFile(
      path.join(folder, fileName),
      'utf8'
    )
    // quick check, to only parse the files that can be a reusable workflow
    if (!content.includes('workflow_call')) {
      continue
    }

    const workflowPath = `${WORKFLOW_FOLDER}/${fileName}`
    try {
      const workflow = YAML.parse(content)
      if (hasWorkflowCallTrigger(workflow?.on)) {
        workflows.push({
          name: workflow.name || fileName.replace(/\.ya?ml$/, ''),
          path: workflowPath
        })
      }
    } catch (error) {
      core.warning(
        `Skipping workflow [${workflowPath}], it is not valid yaml: ${(error as Error).message}`
      )
    }
  }
  return workflows
}
