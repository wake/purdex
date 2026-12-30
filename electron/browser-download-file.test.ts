import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { execFile, execFileSync } from 'node:child_process'
import { copyFile, link, unlink } from 'node:fs/promises'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { safeFileName, saveToDownloads } from './browser-download-file'

// Pass-through spies: the file system and xattr stay real unless a test breaks one call.
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  return { ...real, execFile: vi.fn(real.execFile) }
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  return { ...real, copyFile: vi.fn(real.copyFile), link: vi.fn(real.link), unlink: vi.fn(real.unlink) }
})

const bytes = (s: string) => Buffer.byteLength(s)

describe('safeFileName', () => {
  it('keeps an ordinary name and adds the sequence before the extension', () => {
    expect(safeFileName('report.pdf')).toBe('report.pdf')
    expect(safeFileName('report.pdf', 1)).toBe('report (1).pdf')
    expect(safeFileName('a.tar.gz', 2)).toBe('a.tar (2).gz')
    expect(safeFileName('README', 3)).toBe('README (3)')
  })

  it('replaces path separators', () => {
    expect(safeFileName('a/b\\c:d')).toBe('a_b_c_d')
  })

  it('removes control and invisible characters', () => {
    expect(safeFileName('a\u0000b\nc\u200Bd\u202Egpj.exe')).toBe('abcdgpj.exe')
  })

  it('strips leading blanks, dots and the underscores a path leaves behind', () => {
    expect(safeFileName('  .hidden')).toBe('hidden')
    expect(safeFileName('\u3000. .x')).toBe('x')
    expect(safeFileName('_.._.zshrc')).toBe('zshrc')
    expect(safeFileName('../../.zshrc')).toBe('zshrc')
    expect(safeFileName('\u200B.zshrc')).toBe('zshrc')
    expect(safeFileName('_foo.txt')).toBe('_foo.txt')
  })

  it('falls back to "download" when nothing is left', () => {
    for (const raw of ['', '.', '..', '...', ' . ', '\u0000']) expect(safeFileName(raw)).toBe('download')
    expect(safeFileName('', 1)).toBe('download (1)')
  })

  it('cuts the stem to 200 bytes and keeps the extension and the sequence', () => {
    const long = 'a'.repeat(300) + '.pdf'
    expect(safeFileName(long)).toBe('a'.repeat(196) + '.pdf')
    expect(safeFileName(long, 99)).toBe('a'.repeat(191) + ' (99).pdf')
  })

  it('never cuts a character in half', () => {
    const fits = 'a'.repeat(192) + '😀.pdf'
    expect(bytes(fits)).toBe(200)
    expect(safeFileName(fits)).toBe(fits)
    expect(safeFileName('a' + fits)).toBe('a'.repeat(193) + '.pdf')
  })

  it('treats an extension over 20 bytes as none', () => {
    const kept = 'a'.repeat(300) + '.' + 'x'.repeat(20)
    expect(safeFileName(kept)).toBe('a'.repeat(179) + '.' + 'x'.repeat(20))
    const dropped = 'a'.repeat(300) + '.' + 'x'.repeat(21)
    expect(safeFileName(dropped)).toBe('a'.repeat(200))
    expect(safeFileName('b.' + 'x'.repeat(21), 1)).toBe('b.' + 'x'.repeat(21) + ' (1)')
  })
})

describe('saveToDownloads', () => {
  let root: string
  let dir: string
  let count = 0

  const temp = (content = 'new') => {
    const path = join(root, `tmp-${count++}`)
    writeFileSync(path, content)
    return path
  }
  const mark = (path: string) => execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path]).toString().trim()

  beforeEach(() => {
    vi.clearAllMocks()
    root = mkdtempSync(join(tmpdir(), 'purdex-dl-test-'))
    dir = join(root, 'Downloads')
    mkdirSync(dir)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('saves under the cleaned name and removes the temp and hidden files', async () => {
    const tmp = temp()
    const saved = await saveToDownloads(tmp, '.a.txt', dir)
    expect(saved.path).toBe(join(dir, 'a.txt'))
    expect(readFileSync(saved.path, 'utf8')).toBe('new')
    expect(readdirSync(dir)).toEqual(['a.txt'])
    expect(existsSync(tmp)).toBe(false)
  })

  it('never overwrites an existing file', async () => {
    writeFileSync(join(dir, 'a.txt'), 'old')
    const saved = await saveToDownloads(temp(), 'a.txt', dir)
    expect(saved.path).toBe(join(dir, 'a (1).txt'))
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('old')
    expect(readFileSync(saved.path, 'utf8')).toBe('new')
  })

  it('keeps both of two simultaneous downloads with the same name', async () => {
    const [a, b] = await Promise.all([
      saveToDownloads(temp('one'), 'a.txt', dir),
      saveToDownloads(temp('two'), 'a.txt', dir),
    ])
    expect(readFileSync(a.path, 'utf8')).toBe('one')
    expect(readFileSync(b.path, 'utf8')).toBe('two')
    expect(readdirSync(dir).sort()).toEqual(['a (1).txt', 'a.txt'])
  })

  it('rejects when the folder does not exist, and still removes the temp file', async () => {
    const tmp = temp()
    await expect(saveToDownloads(tmp, 'a.txt', join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(existsSync(tmp)).toBe(false)
  })

  it('has only the hidden file in the folder until it is named', async () => {
    const seen: string[][] = []
    const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(link).mockImplementationOnce(async (from, to) => {
      seen.push(readdirSync(dir))
      await real.link(from, to)
    })
    await saveToDownloads(temp(), 'a.txt', dir)
    expect(seen).toEqual([[expect.stringMatching(/^\.purdex-[0-9a-f-]{36}$/)]])
  })

  it('marks the hidden file with the fixed xattr binary and no shell', async () => {
    const odd = join(root, `d "q" '$(x)`)
    mkdirSync(odd)
    await saveToDownloads(temp(), 'a.txt', odd)
    const [file, args] = vi.mocked(execFile).mock.calls[0] as unknown as [string, string[]]
    expect(file).toBe('/usr/bin/xattr')
    expect(args).toEqual([
      '-w', 'com.apple.quarantine', expect.stringMatching(/^0083;[0-9a-f]+;Purdex;$/),
      expect.stringContaining(join(odd, '.purdex-')),
    ])
  })

  it.runIf(process.platform === 'darwin')('leaves the quarantine mark on the saved file', async () => {
    for (const name of ['a.txt', `b "q" 'r' $(touch x).txt`]) {
      const saved = await saveToDownloads(temp(), name, dir)
      expect(saved).toEqual({ path: join(dir, name) })
      expect(mark(saved.path)).toMatch(/^0083;[0-9a-f]+;Purdex;/)
    }
  })

  it('keeps the file and returns the error when marking fails', async () => {
    const failure = Object.assign(new Error('xattr'), { code: 1 })
    vi.mocked(execFile).mockImplementationOnce(((...args: unknown[]) => {
      (args.at(-1) as (err: unknown) => void)(failure)
    }) as never)
    const saved = await saveToDownloads(temp(), 'a.txt', dir)
    expect(saved).toEqual({ path: join(dir, 'a.txt'), markError: failure })
    expect(readFileSync(saved.path, 'utf8')).toBe('new')
  })

  it('leaves no hidden file when copying fails half way', async () => {
    vi.mocked(copyFile).mockImplementationOnce(async (_from, to) => {
      writeFileSync(to as string, 'half')
      throw Object.assign(new Error('full'), { code: 'ENOSPC' })
    })
    await expect(saveToDownloads(temp(), 'a.txt', dir)).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(readdirSync(dir)).toEqual([])
  })

  it('leaves no hidden file when naming fails, and tries no other name', async () => {
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('no links'), { code: 'ENOTSUP' }))
    await expect(saveToDownloads(temp(), 'a.txt', dir)).rejects.toMatchObject({ code: 'ENOTSUP' })
    expect(link).toHaveBeenCalledTimes(1)
    expect(readdirSync(dir)).toEqual([])
  })

  it('keeps a 200-byte name within 200 bytes when it collides', async () => {
    const name = 'a'.repeat(196) + '.pdf'
    writeFileSync(join(dir, name), 'old')
    const saved = await saveToDownloads(temp(), name, dir)
    expect(saved.path).toBe(join(dir, 'a'.repeat(192) + ' (1).pdf'))
  })

  it('rejects when all 100 names are taken and cleans up', async () => {
    const taken = Array.from({ length: 100 }, (_, n) => safeFileName('a.txt', n))
    for (const name of taken) writeFileSync(join(dir, name), 'old')
    const tmp = temp()
    await expect(saveToDownloads(tmp, 'a.txt', dir)).rejects.toMatchObject({ code: 'EEXIST' })
    expect(readdirSync(dir).sort()).toEqual(taken.sort())
    expect(existsSync(tmp)).toBe(false)
  })

  it('does not let a failed cleanup replace the result or the error', async () => {
    const busy = Object.assign(new Error('busy'), { code: 'EBUSY' })
    vi.mocked(unlink).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy)
    await expect(saveToDownloads(temp(), 'a.txt', dir)).resolves.toMatchObject({ path: join(dir, 'a.txt') })
    vi.mocked(unlink).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy)
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('no links'), { code: 'ENOTSUP' }))
    await expect(saveToDownloads(temp(), 'b.txt', dir)).rejects.toMatchObject({ code: 'ENOTSUP' })
  })
})
