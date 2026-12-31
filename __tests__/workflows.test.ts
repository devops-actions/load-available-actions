// @ts-expect-error - Mock @actions/core for testing (jest global not available in TS)
jest.mock('@actions/core')

import {expect, test, describe, beforeEach, afterEach} from '@jest/globals'
import * as core from '@actions/core'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {findReusableWorkflows} from '../src/workflows'

describe('findReusableWorkflows', () => {
  let repoPath: string

  beforeEach(() => {
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'workflows-test-'))
  })

  afterEach(() => {
    fs.rmSync(repoPath, {recursive: true, force: true})
  })

  function addWorkflow(fileName: string, content: string): void {
    const file = path.join(repoPath, '.github/workflows', fileName)
    fs.mkdirSync(path.dirname(file), {recursive: true})
    fs.writeFileSync(file, content)
  }

  test('returns nothing for a repo without workflows', async () => {
    expect(await findReusableWorkflows(repoPath)).toEqual([])
  })

  test('finds every way to write the trigger, in a stable order', async () => {
    addWorkflow('d.yaml', 'name: Yaml extension\non:\n  workflow_call:\n')
    addWorkflow('c.yml', 'name: Single\non: workflow_call\n')
    addWorkflow('b.yml', 'name: List\non: [push, workflow_call]\n')
    addWorkflow(
      'a.yml',
      'name: Object\n"on":\n  workflow_call:\n    inputs:\n      x:\n        type: string\n'
    )

    expect(await findReusableWorkflows(repoPath)).toEqual([
      {name: 'Object', path: '.github/workflows/a.yml'},
      {name: 'List', path: '.github/workflows/b.yml'},
      {name: 'Single', path: '.github/workflows/c.yml'},
      {name: 'Yaml extension', path: '.github/workflows/d.yaml'}
    ])
  })

  test('uses the file name when the workflow has no name', async () => {
    addWorkflow('no-name.yml', 'on: workflow_call\n')
    addWorkflow('other.yaml', 'on: workflow_call\n')

    const names = (await findReusableWorkflows(repoPath)).map(w => w.name)
    expect(names).toEqual(['no-name', 'other'])
  })

  test('keeps special characters in the name', async () => {
    addWorkflow('a.yml', 'name: Überprüfung 🚀\non: workflow_call\n')
    expect((await findReusableWorkflows(repoPath))[0].name).toBe(
      'Überprüfung 🚀'
    )
  })

  test('skips files that only mention workflow_call, and subfolders', async () => {
    addWorkflow('comment.yml', '# not a workflow_call\non: push\n')
    addWorkflow(
      'condition.yml',
      "on: push\njobs:\n  a:\n    if: github.event_name == 'workflow_call'\n"
    )
    addWorkflow('templates/nested.yml', 'on: workflow_call\n')
    addWorkflow('readme.md', 'on: workflow_call\n')

    expect(await findReusableWorkflows(repoPath)).toEqual([])
  })

  test('warns about invalid yaml and continues', async () => {
    addWorkflow('a-broken.yml', 'on: workflow_call\nname: [unclosed\n')
    addWorkflow('b-good.yml', 'name: Good\non: workflow_call\n')

    const result = await findReusableWorkflows(repoPath)
    expect(result.map(w => w.name)).toEqual(['Good'])
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('a-broken.yml')
    )
  })
})
