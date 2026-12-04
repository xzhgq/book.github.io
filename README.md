# 雲朵手稿｜獨立重建版

為長篇小說創作而設計的手機優先、離線優先寫作工作台。

本分支是一次獨立重建，不沿用舊版單檔 HTML 架構。產品設計以作者資料主權、手機寫作可靠性、故事脈絡管理與可恢復的稿件歷程為核心。

## 設計原則

- 作品資料預設留在使用者裝置。
- 手機優先：不依賴瀏覽器全螢幕 API。
- 章節、場景、故事實體與關係分層管理。
- 自動儲存狀態必須可見；備份與匯入必須可驗證。
- AI、雲端同步與協作延後，不作為首版必要條件。
- 獨立設計產品介面、文字、品牌、圖示、互動與程式碼；不複製其他平台的受保護表達。

## 技術基礎

- TypeScript、React、Vite
- Lexical 編輯器核心（自有節點、命令與介面）
- IndexedDB + Dexie 本機資料層
- PWA / Service Worker（後續階段加入）
- Vitest 與 Playwright（後續補齊測試）

## 目前進度

此分支目前包含：
- 產品與技術架構藍圖及兩份 ADR
- Vite + React + TypeScript 專案骨架與 Dexie / IndexedDB 資料層
- 作品建立、作品列表與本機持久化
- 章節新增、切換、標題編輯
- 正文輸入、自動儲存狀態、字詞 / 字元統計
- 手動版本快照
- 專案 JSON 備份匯出與匯入（匯入時重新配置識別碼，避免覆蓋現有作品）
- Visual Viewport 監聽；不使用原生全螢幕 API
- 文字統計單元測試與 GitHub Actions 建置 / 測試工作流程

仍待完成：富文字編輯器（Lexical 尚未接入畫面）、快照還原 / 版本管理 UI、故事資料庫 UI、可靠的匯入匯出、PWA Service Worker、跨瀏覽器與真機鍵盤 E2E。GitHub Actions 尚需實際執行成功才能視為通過；本地資料目前不會自動同步到其他裝置。

## 開發

```bash
npm install
npm run dev
npm run typecheck
npm run build
```

## 架構文件

- [產品與技術架構](docs/PRODUCT_ARCHITECTURE.md)
- [ADR-0001 本機優先](docs/ADR/0001-local-first.md)
- [ADR-0002 不使用全螢幕寫作模式](docs/ADR/0002-no-fullscreen-writing.md)

## 智慧財產與第三方授權

所有產品表達與程式碼均獨立撰寫。第三方依賴須遵守各自授權，發佈前需產生並檢查第三方授權清單。本文件不構成法律意見或不侵權保證。
