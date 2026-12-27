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

1. **先用原文篩再 parse**：`FLEET_READERS.test(text) && FLEET_READERS.test(stripped(text))`。`stripComments` 只把註解字元換成空白（換行保留），不改程式碼字元，所以去掉註解後比得到的名字，原文一定也比得到；用原文先篩不會漏。邊界字元原本是 `/`、`*` 這類非單字字元，換成空白之後一樣是邊界。
2. **每份文字只 parse 一次**：在檔內加一個 `stripped(text)` 快取，`fleetImportsIn` 和第三條共用。對外 export 的 `stripComments` 不改，維持純函式。
3. **目錄只走一次、每個檔只讀一次**：在模組層用一個 lazy 函式收集 `{ rel, full, text, isTest }`，第三、四、五條共用。第四、五條照舊排除測試檔。
4. 不調 timeout：60 秒和 30 秒都照舊。

守門的能力不變，用突變驗證：一次加一個違規、跑紅、還原，前後 `git status --short` 都是空的。
- a. 在 src 加一個檔 `import x from '../fleet/store'`，第三條要紅；
- b. 一個非測試檔寫 `useFleetStore.getState()`，第三條要紅，這是驗證有了篩選之後仍然抓得到；
- c. 同一個名字只寫在註解裡，第三條要**不紅**（註解照舊不算）；
- d. 寫 `fetchGateDecisions()`，第四條要紅；
- e. 寫 `'/api/watch/events'`，第五條要紅。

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
