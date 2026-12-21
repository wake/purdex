import type { FileSource } from '../types/fs'

// stub: behaviour comes next
export async function reconcileCore(_source: FileSource, _key: string, _filePath: string): Promise<void> {}
export function reconcileWithDisk(_key: string, _source: FileSource, _filePath: string): Promise<void> { return Promise.resolve() }
