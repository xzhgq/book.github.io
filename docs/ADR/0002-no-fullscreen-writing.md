# ADR-0002：寫作模式不依賴瀏覽器全螢幕 API

- 狀態：Accepted
- 日期：2026-12-04

## 背景
手機瀏覽器的虛擬鍵盤、可視視窗與瀏覽器工具列行為不一致。原生 Fullscreen API 不能保證鍵盤顯示時的可用高度。

## 決策
寫作畫面在一般頁面視窗中運作。以單一主要捲動容器、VisualViewport 觀測、安全區與可收納工具列處理手機版面。不得透過 Enter 事件或其他鍵盤事件嘗試關閉／推動系統鍵盤。

## 驗收
Android Chrome、Samsung Internet、Firefox Android、iOS Safari 真機測試；測試連續輸入、Enter、選字、游標移動、鍵盤開合、橫直向切換。
