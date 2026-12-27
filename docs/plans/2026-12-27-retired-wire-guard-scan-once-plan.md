# #4183 retired-wire 守門測試：少做重複的事（計畫）

## 量到的數字

在 mlab 上量，當時主機忙：load 5.9～8.8，另有一個 go-pkg job 在跑。job 是 j_01MAVDEM2Z3STHJ2P6JYTGTHVZ。

| 測試 | 耗時 |
|---|---|
| the retired files are not there | 7 ms |
| lib/fleet is not there at all | 0 ms |
| **nothing under src imports lib/fleet or names a reader of the fleet store** | **32,981 ms** |
| no source file names a retired route, capability or identifier | 899 ms |
| the only /api/watch/ routes in code are the status, the wake and the start | 322 ms |
| the detector catches what it is for | 20 ms |

- `src` 底下有 2,537 個 ts／tsx 檔，共 20.1 MB，其中 1,298 個是測試檔。
- 那條慢的對**每一個**檔都呼叫 `stripComments(text)`，也就是用 TypeScript parser 完整 parse 一次，前面沒有先用原文篩過。原文含 fleet reader 名字的只有 1 個檔。含 `fleet` 字樣、會進 `fleetImportsIn` 的有 74 個，這 74 個還會再 parse 第二次。
- 掃描的三條 `it` 各自走一次目錄、各自讀一次所有檔：目錄走了 3 次，非測試檔讀了 3 次。

## 修法（只改 `spa/src/lib/retired-wire.guard.test.ts`）

1. **先用原文篩再 parse**：抽成 export 的 `namesFleetReader(text)`，內容是 `FLEET_READERS.test(text) && FLEET_READERS.test(stripped(text))`。`stripComments` 只把註解字元換成空白（換行保留），不改程式碼字元，所以去掉註解後比得到的名字，原文一定也比得到；用原文先篩不會漏。邊界字元原本是 `/`、`*` 這類非單字字元，換成空白之後一樣是邊界。
2. **每份文字只 parse 一次**：在檔內加一個 `stripped(text)` 快取，`fleetImportsIn` 和第三條共用。對外 export 的 `stripComments` 不改，維持純函式。
3. **目錄只走一次、每個檔只讀一次**：在模組層用一個 lazy 函式收集 `{ rel, full, text, isTest }`，第三、四、五條共用。第四、五條照舊排除測試檔。
4. 不調 timeout：60 秒和 30 秒都照舊。

守門的能力不變，用以下兩組驗證（codex plan review task-my5ni6ha-sgg0j3）。

**detector 測試**（進 repo，放在既有的「the detector catches what it is for」那條，codex 3）：`namesFleetReader` 對下列情況要跟 `FLEET_READERS.test(stripComments(text))` 一致：
- 一般程式碼裡的名字：會抓到；
- 名字只寫在 `//` 或 `/* */` 註解裡：不會抓到；
- 名字前後緊貼註解，例如 `/*x*/useFleetStore/*y*/`：會抓到；
- JSX text 裡寫 `/* useFleetStore */`：那是畫面上的文字，會抓到；
- JSX 的 `{/* useFleetStore */}`：是註解，不會抓到；
- 模板字串 `` `useFleetStore` `` 與 `` `${useFleetStore}` ``：會抓到；
- 模板 expression 裡的註解 `` `${/* useFleetStore */ x}` ``：不會抓到。

**突變**（一次一個，跑紅或跑綠、還原，前後 `git status --short` 都是空的）：
- a. `src/lib/pool/x.ts` 寫 `import x from '../fleet/store'`：第三條要紅（codex 1：路徑要固定，相對 import 的解析跟檔案位置有關）。
- b. `src/lib/pool/x.ts` 寫 `useFleetStore.getState()`：第三條要紅。
- c. 同一個名字只寫在註解裡：第三條要不紅。
- d. `src/lib/pool/x.test.ts` 寫 `useFleetStore.getState()`：第三條要紅，因為它涵蓋測試檔（codex 2）。
- e. `src/lib/pool/x.ts` 寫 `fetchGateDecisions()`：第四條要紅。
- f. `src/lib/pool/x.test.ts` 寫 `fetchGateDecisions()`：第四條要不紅，因為它照設計排除測試檔（codex 2）。
- g. `src/lib/pool/x.ts` 寫 `'/api/watch/events'`：第五條要紅；寫在 `x.test.ts`：要不紅（codex 2）。

**掃描次數**（codex 4）：用一次性的計數驗證，不進 repo。修前修後各跑一次，在 `readdirSync`、`readFileSync`、`stripComments` 外面包一層計數，數字寫進 PR 說明。守門測試本身不加計數裝置：那等於替測試再加一層測試裝置，用修前修後的耗時當證據就夠了。

## 其他九個守門測試

用 #4181 那輪的報告量：

| 檔 | 整檔 | 最慢的一條 |
|---|---|---|
| host-look.guard | 23.5 s | 16.4 s（repo 的型別檢查 program） |
| retired-per-host.guard | 2.8 s | 2.8 s |
| persona-draw-guard | 0.39 s | |
| shown-hosts.import-guard | 0.29 s | |
| 其餘五個 | < 0.1 s | |

- `host-look.guard` 慢的原因不同：它建了一個帶型別檢查的完整 program，四組 fixture 也各自重建 program。要修得重用 `oldProgram` 或共用 compiler host，改法不同，另開 issue。
- `retired-per-host` 2.8 秒，離上限還遠，不動。
