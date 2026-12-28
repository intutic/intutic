import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { holdPlaces } from './placeholders.js'

let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'intutic-hold-'))
})
afterEach(() => fs.rm(dir, { recursive: true, force: true }))

describe('holdPlaces', () => {
  it('puts a file that says nothing in each place, and takes away what it made', async () => {
    await fs.mkdir(join(dir, 'there'))
    const files = [join(dir, 'a', 'b', 'x.json'), join(dir, 'a', 'y.toml'), join(dir, 'there', 'z.json')]
    const release = await holdPlaces(files)
    expect(await Promise.all(files.map((f) => fs.readFile(f, 'utf8')))).toEqual(['{}\n', '', '{}\n'])
    await release()
    expect(await fs.readdir(dir, { recursive: true })).toEqual(['there'])
  })

  // Docker Desktop keeps a folder it had mounted for a moment after the container is gone.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('waits for a folder that is still held', async () => {
    const parent = join(dir, 'p')
    await fs.mkdir(parent)
    const release = await holdPlaces([join(parent, 'a', 'x.json')])
    await fs.chmod(parent, 0o555)
    setTimeout(() => void fs.chmod(parent, 0o755), 250)
    await release()
    expect(await fs.readdir(parent)).toEqual([])
  })

  it('leaves a file that was there, and one the person has written since', async () => {
    const [was, since] = [join(dir, 'was.json'), join(dir, 'new', 'since.json')]
    await fs.writeFile(was, '{"mine":1}')
    const release = await holdPlaces([was, since])
    expect(await fs.readFile(was, 'utf8')).toBe('{"mine":1}')
    await fs.writeFile(since, '{"mine":2}')
    await release()
    expect(await fs.readFile(was, 'utf8')).toBe('{"mine":1}')
    expect(await fs.readFile(since, 'utf8')).toBe('{"mine":2}')
  })
})
