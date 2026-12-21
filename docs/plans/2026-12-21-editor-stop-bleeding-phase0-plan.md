# Plan — 編輯器線第 0 期（止血）

Spec：`docs/specs/2026-12-21-editor-stop-bleeding-spec.md` §2～§4、§8。三張 PR 依序合併，每張先併入最新 `origin/main`。
每個 task 一個 commit：先寫失敗的測試並確認它因為預期的理由失敗，再實作。實作由 subagent（`model: "sonnet"`）做。

測試分層（派工時照抄）：開發中只跑 `pdx test go-pkg ./internal/module/fs/`、`pdx test spa-file <檔>`；PR 前跑
`pdx test go-changed`＋`pdx test lint`，或 `pdx test spa-related <改到的來源檔>`＋`pdx test tsc`。不跑全套，不在 mlab 直接跑 `tsc`，
不起 dev server，只 kill 自己的 pid。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 下載檔案 | `spa/src/lib/download-file.ts:triggerDownload` | reuse | 已是單一出口，Electron 內可用 | `rg triggerDownload spa/src` |
| 404 判斷 | `spa/src/lib/file-open/open-file.ts:isNotFoundError` | reuse | 只認 `status`／`code`，`fsCode` 另放不衝突 | 讀 88-94 行 |
| 載入失敗畫面 | `EditorPane.tsx` 的 `editor-load-error` | reuse | 只換訊息來源 | — |
| 未存確認 | `spa/src/lib/tab-lifecycle.ts:closeTab` 內的 dirty 掃描 | extend | 抽成窗格層的共用判斷 | `rg "close_dirty_confirm" spa/src` 只有這一處 |
| 窗格掃描 | `spa/src/lib/pane-tree.ts:scanPaneTree`、`collectLeaves`、`findPane` | reuse | — | — |
| 釋放窗格但保留髒 buffer | `useEditorStore.closePane`（一律丟） | new：`releasePane` | 語意相反，In-App Storage 的刪除／還原依賴現有的「一律丟」 | `storage-actions.ts:709`、`restore-wiring.ts:70` |
| 位元組與文字互轉 | 無（四處各自 `new TextDecoder()`） | new：`lib/editor-text.ts` | 載入、重載、兩種存檔都要同一套規則 | `rg "TextDecoder\|TextEncoder" spa/src/components/editor` |
| daemon 錯誤回應 | `internal/module/fs/handler.go:jsonError` | extend | 加 `code`，訊息欄位不變 | — |

## PR 0a — daemon（分支 `worktree-editor-stop-bleeding`）

檔案：`internal/module/fs/errors.go`（新）、`handler.go`、`errors_test.go`（新）、`handler_test.go`、`search_handler.go`（只有 `jsonError` 簽名變動時）。

**0a-1 錯誤分流。** `errors.go`：`fsErrorCode(err) (code string, status int)`，用 `errors.Is` 對 `fs.ErrNotExist`、`ENOTDIR`、
`fs.ErrPermission`、`fs.ErrExist`、`ENOTEMPTY`、`EISDIR`、`ENOSPC`、`EDQUOT` 與 `*http.MaxBytesError`；`fsError(w, err)`。
`jsonError` 增 `code` 參數，搜尋端點的呼叫一律給 `invalid_request` 等對應的 code，狀態碼不變。
- 列目錄時的 `ENOTDIR` 有歧義：對檔案列目錄（`not_directory`，400）與路徑中段是檔案（`not_found`）。`handleList` 先 `os.Stat`，
  成功但不是目錄才回 `not_directory`；其他端點的 `ENOTDIR` 都是 `not_found`。
- 測試：表格測試逐列對 spec §4.1；另用真檔案測：`chmod 000` 的目錄 list／stat 其內容回 403（root 執行時 skip）、
  對檔案 list 回 400、`mkdir` 已存在回 409、`rename` 來源不存在回 404、寫入本體過大回 413 `too_large`（現在是 400）。

**0a-2 `showHidden`。** 缺省時結果與現在位元組相同；`true` 時含 dotfile，排序規則不變。

**0a-3 `head`／`full` 與寫入上限。** `head`：`LimitReader(maxReadSize)`，不檢查大小。`full`：不設上限，`io.CopyN` 串流，帶 `Content-Length`。
同時帶兩個回 400。寫入解碼後超過 `maxReadSize` 回 413；`maxWriteSize` 保留為本體上限。
- 測試：把上限改成 `FsModule` 的欄位（預設＝常數）好讓測試用小檔；`head` 只回開頭、`full` 回全部、都沒帶照舊 413；寫入邊界（剛好等於、多 1 byte）。

**0a-3b 寫入擋掉非一般檔案。** `handleWrite` 在寫之前檢查目標：目錄回 `is_directory`，FIFO／裝置檔回 `not_regular`，而且不得卡住（FIFO 測試要有逾時）。

**0a-4 守門。** `cmd/pdx/device_scope_test.go`：增一則測試，斷言 `deviceAllowed` 沒有任何以 `/api/fs` 開頭的 pattern，之後第 1～3 期加路由時仍有效。

## PR 0b — SPA：Monaco、解碼、不支援的檔案

拆成兩張：**PR 0b＝0b-1～0b-4**，**PR 0b2＝0b-5、0b-6**（合在一起會超過 800 行）。兩張之間，非文字檔先用既有的載入失敗畫面顯示「不是文字檔」，0b2 再換成 `UnsupportedFileView`。

**0b-1 Monaco 進 App。** 新增 `components/editor/monaco-setup.ts`（worker＋`loader.config`）與 `monaco-lazy.tsx`
（`lazy(async () => { await import('./monaco-setup'); const m = await import('@monaco-editor/react'); return { default: m.default } })`，
`DiffEditor` 同理）。`MonacoWrapper`、`DiffView` 改從它取元件，外層包 `Suspense`，fallback 沿用 `Loading editor...` 那一段。
- `MonacoWrapper` 的卸載 cleanup、`useActivationFocus`、`onMount` 補聚焦已經支援「元件先在、編輯器後到」，不改。
- `MonacoWrapper.test.tsx`、`pane-focus.integration.test.tsx`：mock 的對象由 `@monaco-editor/react` 改成 `./monaco-lazy`，其餘不動。
- 守門測試 `monaco-lazy.guard.test.ts`：掃 `spa/src` 的非測試檔，值匯入（靜態 `import` 與動態 `await import()`）`@monaco-editor/react`、`monaco-editor`、`@monaco-editor/loader` 的只能是 `monaco-lazy.tsx` 與 `monaco-setup.ts`。
  放行 `import type` 與型別位置的 `import('monaco-editor').editor…`（`EditorPane.tsx:150` 有一處）。
- 驗證（主 session 做，不進測試套件）：`electron-vite build` 的 renderer 產物用靜態伺服器＋`playwright cli` 無頭開起來，
  確認編輯器出現、`requests` 沒有對外網址；比較前後主 chunk 大小。

**0b-1b 分塊載入失敗只影響那個窗格。** 已用打包產物重現：分塊抓不到時 `lazy` 的錯誤一路到 App 級 `ErrorBoundary`，整個 App 只剩 Reload，按了就丟掉其他檔案的未存內容。
改用 `components/editor/loadable.tsx`：`loadable(load)` 回傳元件，載入中顯示 `Loading editor...`，失敗顯示一句話與「重試」（重新呼叫 `load`），成功後快取在模組層。`Editor`、`DiffEditor`、`TiptapEditor` 三個都用它，不再用 `lazy`＋`Suspense`。

**0b-2 `lib/editor-text.ts`。** `decodeText`：先看前三個位元組是不是 BOM；含 `0x00` 回 null；`TextDecoder('utf-8', {fatal: true, ignoreBOM: true})`
丟錯回 null；BOM 由程式去掉並記成 `utf8-bom`。`encodeText` 補回 BOM。
- 測試：空檔、純 ASCII、中文、BOM＋內容、只有 BOM、內容中間的 U+FEFF 保留、Latin-1、截斷的多位元組、NUL、原文真的含 U+FFFD（合法，要能開）；
  對合法輸入 `encodeText(decodeText(b)) === b` 逐位元組相等。

**0b-3 接上載入、重載與存檔。** 解碼兩處（`useEditorPaneLoadState.ts:98`、`EditorPane.tsx:224`）、編碼兩處（`useEditorSaveFlow.ts:134`、`:200`）。 `EditorEncoding = 'utf8' | 'utf8-bom'`；`openBuffer` 由 metadata 收 `encoding`；`reloadBuffer` 增 `encoding`
（省略＝沿用）；`storage-backup/restore-wiring.ts` 的還原重載也改用 `decodeText` 並把 encoding 傳到 `reloadBuffer`，不是文字就丟錯、buffer 不動；存檔兩處改用 `encodeText(buf.content, buf.encoding)`。外部重載拿到的不是文字時不動 buffer。
狀態列 `UTF8-BOM` 顯示成 `UTF-8 BOM`。
- 重現測試（先紅）：開 BOM 檔、改一字、存檔，寫出去的前三個位元組是 BOM（A7）；開含非法位元組的檔，不產生可編輯的 buffer（A6）。

**0b-4 錯誤訊息。** `DaemonBackend.post` 解析 JSON 本體，`message = error`，帶 `status`、`fsCode`；不是 JSON 時維持原文字。
`lib/fs-error.ts:fsErrorText(err, t)`；locale 增 `fs.error.*`（en、zh-TW）。載入畫面、存檔 toast、改名警告三處改用它。
- **改名前的 `stat` 只有「找不到」才算目標不存在**（`useEditorRenameFlow.ts:92-100` 現在吞掉所有錯誤，而 daemon 的改名目前會覆蓋既有檔，斷線或沒權限時就可能蓋掉別的檔案）。其他錯誤顯示警告、不改名；判斷沿用 `open-file.ts` 的 `isNotFoundError`（匯出共用）。硬編碼的 `File already exists` 改用 locale。先紅測試：`stat` 回 403 或網路錯誤時不得呼叫 `rename`。
  `InAppBackend` 的「找不到」目前是沒有代碼的 `Error`（`fs-backend-inapp.ts:98`、`:137`、`:221`），要帶 `code: 'ENOENT'`，否則筆記區改名會全部被擋；用真的 `InAppBackend` 測一次改名成功。
- 未命名檔第一次存檔前的 `stat`（`useEditorSaveFlow.ts:119-129`）同一條規則：不是「找不到」就顯示警告、不寫。
- 只有 `Failed to fetch` 的 `TypeError` 才說連不上主機，其他 `TypeError` 顯示原訊息。
- 測試：各 code、非 JSON 本體、`TypeError: Failed to fetch`、`AbortError`、沒有 code 的舊 daemon（顯示 daemon 的那句話，不是 JSON）。

**0b-5 不支援的檔案。** `useEditorPaneLoadState` 增回傳 `unsupported: { size: number | null } | null` 與 `openReadOnly()`；
`UnsupportedFileView.tsx`（檔名、大小、兩顆按鈕；下載用 `lib/download-file.ts:triggerDownload`，大小用 `lib/conversations/attachment-format.ts:formatBytes`）。`DaemonBackend.read(path, signal, { head? })`，`FsBackend.read` 的第三個參數選填，
其他後端忽略。`createDaemonBackendForHost`（`fs-backend-daemon.ts:113`）與 `fs-backends.tsx:68` 的 active-host 代理都要轉送這個參數，後者連 `signal` 都沒轉，一起補上；`list` 的 `{ showHidden }` 同時補上。
測試用綁主機的 backend 斷言 request body 真的帶到。413 之後另發 `stat` 取大小，失敗時 `size` 是 null、只顯示檔名。buffer 增 `readOnly`；store 的 `updateContent` 對唯讀直接返回；`MonacoWrapper` 收 `readOnly` 傳進 options；
唯讀時強制 raw、工具列的存檔與改名停用、⌘S 不作用、狀態列在編碼後標「唯讀」。
- 外部變更檢查對唯讀 buffer 直接略過（它的內容本來就不是檔案的忠實表示）。
- 測試：非文字與 413 都進這個畫面、按唯讀後 Monaco 收到 `readOnly: true`、對唯讀 buffer 打字與 ⌘S 都不呼叫 `write`、下載走 `readBlob`（daemon 帶 `full: true`，用 `res.blob()`；600 MB 實測畫面程序只多 8 MB，經 `arrayBuffer` 會多約 1,100 MB）、
  切走分頁再切回仍是唯讀 buffer（真的 `TabContent`）。

**0b-6 終端機點開不能預覽的檔案。** `file-open-bootstrap.ts` 兩處：`getDefaultOpener(file) ?? getDefaultOpener({ ...file, extension: '' })`，抽成一個檔內函式。

## PR 0c — SPA：未存內容不再被丟掉

**0c-1 重現測試（先紅，單獨 commit 於實作之前的工作樹，隨 0c-2 一起提交）。** 新檔 `components/editor/__tests__/editor-dirty-survival.integration.test.tsx`：
真的 `TabContent`、`PaneLayoutRenderer`、三個 store；只替換 Monaco／Tiptap 元件與 FS 後端，來源用 `daemon`。情境：
切走再切回（現在就該綠，當回歸）、分離窗格（N2）、交換窗格（N3）、併到另一個分頁（N4）、`setPaneContent` 換檔（A8）、
沒有經過確認就被移除的窗格（A9：直接 `useTabStore.closePane`），之後重開同一檔看到未存內容；乾淨的 buffer 照舊被移除並重新載入。

**0c-2 store。** `releasePane`；`attachPane` 換綁時保留髒 buffer；`closePaneAndSweepPlaceholder` 改用 `releasePane`，buffer 還在就不清佔位檔（N6）。
唯讀 buffer 不會髒，照乾淨的處理。

**0c-3 存檔途中的輸入（N1）。** `markSaved(key, { content?, stat? })`：`savedContent = content ?? buf.content`，`isDirty = buf.content !== savedContent`。
兩個存檔流程傳入實際寫出的內容。測試：`write` 用可控的 promise，途中改內容，回來後仍是髒的，再存一次寫出新內容。

**0c-4 共用確認。** `lib/tab-lifecycle.ts`：

```ts
/** 移除 panes 之後會真的丟掉的髒 buffer 的 key。 */
function dirtyKeysLostBy(removed: ReadonlySet<string /* paneId */>): string[]
/** 有會丟的就問；不問或使用者同意時執行 remove，然後明確丟掉。回傳有沒有做。 */
export function removePanesWithConfirm(removed: ReadonlySet<string>, remove: () => void): boolean
export function closePane(tabId: string, paneId: string): void
```

「其他窗格」掃全部分頁的版面，不看 `paneStates`（沒掛載過的分頁沒有 `paneStates`）。`closeTab` 改用它；`remove` 之後對那些 key 呼叫 `closeBuffer`。
`closeTab` 被鎖定擋下時不問。
接上：`PaneLayoutRenderer` 兩處關閉、`TitleBar` 兩處 `applyLayout`（被移除的＝現有葉節點減 `keepIds`；沒有 `keepIds` 時用 `applyLayoutPattern` 算出的
留存者）、`EditorPane.onNewBuffer`（key 改用元件自己的 `key`，同意後丟掉）、`onBufferSwitch`（只改 key）。
- 測試：兩個分頁開同一檔關其中一個不問；最後一個才問；取消則什麼都沒變；同意後重開是磁碟內容；`mergeToTab` 不問且內容還在；
  版面切換三條路徑；遠端來源（`daemon`）。

**0c-5** 既有測試因語意改變要調整的，逐條在 commit 說明寫出理由，不刪斷言。

## 順序與風險

- 0b-5 用到 0a-3 的 `head`／`full`。舊 daemon 忽略這兩個欄位：非文字的檔仍可用（≤10 MB 照常回全檔），>10 MB 會再收到 413，畫面顯示錯誤訊息。
- 0b 估計最大（測試多）；超過 800 行就把 0b-5、0b-6 拆成第四張 PR。
- 與 git 變更檢視那條線的交集：`DiffView.tsx` 只換元件來源，props 不變。

## 進度（壓縮後從這裡與 `git log` 接回）

- 任務 `4c713a-1`，lead `mlab/_i7k017`；規則在 `/Users/wake/.local/share/purdex-lead/briefs/orca-line-common-rules.md`。`ready` 後等放行才 merge。
- 2026-12-21：spec 與本 plan 已 commit（`0b79df3dc`）。codex plan review job `task-mxwkp4c7-tpj9qv` 完成：12 條，接受 10 條並已改進 spec／plan；#1（舊 daemon 先 stat 再寫）保留做法、寫明限制；#3 駁回（它看到的是同時實作中的 0a）。
- PR 0a 由 sonnet subagent 實作中（同一個 worktree，只動 `internal/module/fs/` 與 `cmd/pdx/device_scope_test.go`）。
- 下一步：讀 codex 結果 → 修 spec／plan → 送 lead 十行摘要（草稿提前到 1c、監看改用 500 ms stat、`rename` 改成不覆蓋、#379 維持現狀）→ 0a 開 PR、R1／R2 → `pdx report ready`。
- 待開 issue：混合行尾在第一次編輯時被統一（spec §2.1）。
- worktree 的 `node_modules`、`spa/node_modules` 是指向主 checkout 的 symlink，不要 commit；`pdx test tsc` 要注意增量快取假綠。
- 大量讀檔與核對交給 subagent，主對話只收結論與 file:line。
- `DiffView.tsx`：lead 已同意 0b-1 只換匯入來源並包 `Suspense`，props 介面不變（chloe `mlab/_nhgmqi` 之後會加選填 props `onMount`、`options`）。
  - 0b 要在 chloe 的第 3 期之前進 main。
  - 型別的做法選定：守門測試放行 `import type`，不由 `monaco-lazy` re-export。守門測試要有一則案例證明 `import type { DiffOnMount } from '@monaco-editor/react'` 會過、值匯入會被擋。
  - 0b merged 後送 chloe 一則訊息：元件值從 `./monaco-lazy` 取 `Editor`／`DiffEditor`，外面要有 `Suspense`；型別照常用 `import type`。
- PR 0a＝#4024。R1 `review-mxwkycw8-f0nyep`、攻擊方 `review-mxwkzqhq-pste9h`、critic 已跑完。要修：F1（寫入改成非阻塞開檔、同一個 fd 檢查後才截斷）、F4（預設讀取先讀進記憶體，超過上限回 413）。
  駁回：EPERM（Go 的 `ErrPermission` 已包含）、`full` 的 Content-Length（檔案途中縮短時讓下載明確失敗是要的行為）、handler.go 體積。
  修完 → 增量 re-review（`--base 29ec96b0a`）→ 彙整表貼 PR → `pdx report ready`。
- 2026-12-21：PR 0a（#4024，head `347a7e9b2`）已報 `ready`，等 lead 放行；re-review `review-mxwl724m-7u1q9z` approve。放行後從分支 `worktree-editor-stop-bleeding` merge。
- PR 0b 在同一個 worktree 的新分支 `editor-stop-bleeding-0b`，從 0a 疊上去；0a merged 後併入 `origin/main` 再開 PR。混合行尾 issue 是 #4025。
- 每張 PR 的 `ready` 都要附各測試的 job id；job 的 `snapshot.tree` 要等於 PR head 的 tree（`snapshot.commit` 是 wwd 的快照，不會等於 head）。所以最後一次測試要在全部 commit 之後跑。
- PR 0b＝#4029。攻擊方 `review-mxwm0twr-72q2jw`、critic `review-mxwm46s9-0ftowm`；G1（未命名檔 stat）、G2（分塊失敗）、G3（還原的編碼）、G5（TypeError）要修，G4（舊 daemon 裸 404）留給第 1 期不覆蓋改名。
  打包驗證：`pdx test --adhoc -- pnpm exec electron-vite build`，靜態伺服器＋`playwright cli` 開 New File，能打字、除 daemon 外沒有對外請求；主分塊 6.92 MB 不變。修完要重跑一次，並移開 Monaco 分塊驗證只有該窗格失敗、放回後重試成功。
- PR 0b #4029 已 merge（`495af0cb4`，隨 791 出版）。PR 0b2＝#4033：R1 `review-mxwnz1rr-mus7go`、攻擊方 `review-mxwnz1rr-y0s0g3`、critic `review-mxwo1pe3-vr146y`；H2（下載記憶體）已修，H1／H4 有證據反對，H3（舊 daemon）照本 plan「順序與風險」接受。
- `app://` 下 editor／ts／json／css worker 已用隱藏視窗的 Electron 驗過。
- 第 0 期三張 SPA PR 都進 main 後，用隔離的 daemon 把整期走一遍（大檔、二進位檔、下載、搬窗格），再寫第 1 期 plan。
- PR 0b2 #4033 已 merge。PR 0c＝#4035：R1 `review-mxwoq179-vphdsx`（無 finding）、攻擊方 `review-mxwoq179-q54lux`、critic `review-mxwot5u5-7p33ja`。五條都修：「新增檔案」等待期間的輸入、重疊存檔、刪除與還原漏看沒有窗格的髒 buffer（「工作區移到另一個視窗」走得到）、版面切換問兩次。
- 第 1 期要一起處理：存檔途中改名（寫入可能落在舊檔名，把舊檔又建出來），先寫測試重現；存檔串行的 60 秒上限改由逾時取代。
