// spa/src/components/git-review/FilePath.tsx — a file's path in one row: the folder gives way first, all of it; the name is cut, at its end, only when it is wider than the row.
export function FilePath({ path }: { path: string }) {
  const cut = path.lastIndexOf('/') + 1
  return (
    <span className="flex min-w-0 flex-1 text-text-primary">
      {cut > 0 && <span dir="rtl" className="truncate text-left"><bdi>{path.slice(0, cut)}</bdi></span>}
      <span className="max-w-full shrink-0 truncate">{path.slice(cut)}</span>
    </span>
  )
}
