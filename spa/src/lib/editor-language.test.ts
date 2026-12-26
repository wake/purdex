import { describe, expect, it } from 'vitest'
import { detectLanguage, monacoLanguageId, monacoModelPath } from './editor-language'

describe('detectLanguage', () => {
  it('prefers the file name over the extension', () => {
    expect(detectLanguage('Dockerfile')).toBe('dockerfile')
    expect(detectLanguage('path/to/Dockerfile')).toBe('dockerfile')
    expect(detectLanguage('/a/Makefile')).toBe('plaintext')
    expect(detectLanguage('/a/go.mod')).toBe('plaintext')
    expect(detectLanguage('/a/go.sum')).toBe('plaintext')
    expect(detectLanguage('/a/.env')).toBe('ini')
    expect(detectLanguage('/a/.env.local')).toBe('ini')
  })

  it.each([
    ['a.markdown', 'markdown'], ['a.mdown', 'markdown'], ['a.mkd', 'markdown'], ['a.mdx', 'mdx'],
    ['a.xml', 'xml'], ['a.svg', 'xml'], ['a.ini', 'ini'], ['a.cfg', 'ini'], ['a.conf', 'ini'], ['a.toml', 'ini'],
    ['a.graphql', 'graphql'], ['a.gql', 'graphql'], ['a.lua', 'lua'], ['a.scss', 'scss'], ['a.less', 'less'],
    ['a.bash', 'shell'], ['a.zsh', 'shell'], ['a.mjs', 'javascript'], ['a.cjs', 'javascript'],
    ['a.mts', 'typescript'], ['a.cts', 'typescript'], ['a.cs', 'csharp'], ['a.dart', 'dart'],
    ['a.scala', 'scala'], ['a.r', 'r'], ['a.ps1', 'powershell'], ['a.proto', 'protobuf'],
    ['a.tf', 'hcl'], ['a.hcl', 'hcl'], ['a.vue', 'html'],
    ['a.tsx', 'typescriptreact'], ['a.jsx', 'javascriptreact'], ['a.unknown', 'plaintext'],
  ])('%s -> %s', (path, lang) => {
    expect(detectLanguage(path)).toBe(lang)
  })

  it('is case-insensitive', () => {
    expect(detectLanguage('README.MD')).toBe('markdown')
    expect(detectLanguage('DOCKERFILE')).toBe('dockerfile')
  })
})

describe('monacoLanguageId', () => {
  it('maps the react ids Monaco lacks', () => {
    expect(monacoLanguageId('typescriptreact')).toBe('typescript')
    expect(monacoLanguageId('javascriptreact')).toBe('javascript')
  })
  it('passes others through', () => {
    expect(monacoLanguageId('go')).toBe('go')
  })
})

describe('monacoModelPath', () => {
  it('gives react languages the extension Monaco keys script kind on', () => {
    expect(monacoModelPath('m1', 'typescriptreact')).toBe('m1.tsx')
    expect(monacoModelPath('m1', 'javascriptreact')).toBe('m1.jsx')
  })
  it('leaves other languages alone', () => {
    expect(monacoModelPath('m1', 'typescript')).toBe('m1')
  })
})

describe('detectLanguage extensionless names', () => {
  it('still resolves a bare name against the extension table', () => {
    expect(detectLanguage('md')).toBe('markdown')
    expect(detectLanguage('/notes/md')).toBe('markdown')
  })
})
