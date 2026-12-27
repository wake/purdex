import type { FileSource } from '../types/fs'
import type { UntitledDocumentState } from '../types/tab'
import type { EditorBufferMetadata, EditorLanguageSource } from '../stores/useEditorStore'
import { STORAGE_ROOT, join, isUnderRoot, relativeToRoot } from './storage-paths'

const NAME_MAP: Record<string, string> = {
  dockerfile: 'dockerfile', makefile: 'plaintext', gnumakefile: 'plaintext',
  '.env': 'ini', 'go.mod': 'plaintext', 'go.sum': 'plaintext',
}

const EXT_MAP: Record<string, string> = {
  ts: 'typescript', tsx: 'typescriptreact', js: 'javascript', jsx: 'javascriptreact',
  json: 'json', md: 'markdown', css: 'css', html: 'html', go: 'go',
  py: 'python', rs: 'rust', sh: 'shell', yml: 'yaml', yaml: 'yaml',
  sql: 'sql', php: 'php', rb: 'ruby', swift: 'swift', kt: 'kotlin',
  java: 'java', c: 'c', cpp: 'cpp', h: 'c', hpp: 'cpp',
  markdown: 'markdown', mdown: 'markdown', mkd: 'markdown', mdx: 'mdx',
  xml: 'xml', svg: 'xml', ini: 'ini', cfg: 'ini', conf: 'ini', toml: 'ini',
  graphql: 'graphql', gql: 'graphql', lua: 'lua', scss: 'scss', less: 'less',
  bash: 'shell', zsh: 'shell', mjs: 'javascript', cjs: 'javascript',
  mts: 'typescript', cts: 'typescript', cs: 'csharp', dart: 'dart', scala: 'scala',
  r: 'r', ps1: 'powershell', proto: 'protobuf', tf: 'hcl', hcl: 'hcl', vue: 'html',
}

export function detectLanguage(filePath: string): string {
  const name = (filePath.split('/').pop() ?? '').toLowerCase()
  if (NAME_MAP[name]) return NAME_MAP[name]
  if (name.startsWith('.env.')) return 'ini'
  // no dot: the whole name is the extension (a file literally called `md`), as the old split('.').pop() did
  const ext = name.split('.').pop()!
  return EXT_MAP[ext] ?? 'plaintext'
}

/** Monaco has no react-flavoured ids; buffers keep them, only Monaco is handed the base language. */
export function monacoLanguageId(lang: string): string {
  if (lang === 'typescriptreact') return 'typescript'
  if (lang === 'javascriptreact') return 'javascript'
  return lang
}

/** Monaco's TS worker picks JSX vs plain script kind from the model URI extension, so react languages need one. */
export function monacoModelPath(base: string, lang: string): string {
  if (lang === 'typescriptreact') return `${base}.tsx`
  if (lang === 'javascriptreact') return `${base}.jsx`
  return base
}

// Matches a root-level `Untitled` / `Untitled-N` document name (relative to
// STORAGE_ROOT) — e.g. `Untitled.md`, `Untitled-2.txt`. Nested paths keep the
// folder segment in `relativeToRoot`, so `^Untitled…` won't match them
// (identical to the old `^/buffer/Untitled…` behavior).
const UNTITLED_NAME_RE = /^Untitled(?:-\d+)?\./

export function detectLanguageSource(source: FileSource, filePath: string): EditorLanguageSource {
  if (source.type === 'inapp' && isUnderRoot(filePath) && UNTITLED_NAME_RE.test(relativeToRoot(filePath))) {
    return 'template'
  }
  return 'extension'
}

export function untitledSuggestedName(untitled: UntitledDocumentState): string {
  return untitled.hasBeenRenamed ? untitled.name : `${untitled.name}${untitled.suggestedExtension}`
}

export function untitledStoragePath(name: string): string {
  return join(STORAGE_ROOT, name)
}

export function createMetadata(
  source: FileSource,
  filePath: string,
  untitled?: UntitledDocumentState,
): Pick<EditorBufferMetadata, 'language' | 'languageSource' | 'untitled'> {
  const resolvedPath = untitled
    ? untitledStoragePath(untitledSuggestedName(untitled))
    : filePath

  return {
    language: detectLanguage(resolvedPath),
    languageSource: !untitled || untitled.hasBeenRenamed
      ? detectLanguageSource(source, resolvedPath)
      : 'template',
    untitled,
  }
}
