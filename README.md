# 哼歌譜 (HumTune)

哼一段旋律，App 把它辨識成音符，再用鋼琴彈出來。可以在 iPhone 的 Safari 打開，按「分享 → 加入主畫面」當成 App 使用。

## 功能（第一版）

- 錄音或上傳錄音檔
- 用 Spotify 開源的 [Basic Pitch](https://github.com/spotify/basic-pitch-ts) 模型辨識音符（在手機上直接運算，錄音不會上傳）
- 鋼琴捲簾顯示音符、鋼琴音色播放、和原始哼唱對照
- 移調（高低八度）、調整辨識靈敏度
- 匯出 MIDI，可以丟進 GarageBand 等音樂軟體

## 在電腦上執行

需要 [Node.js](https://nodejs.org/) 22 以上。

```sh
npm install
npm run dev
```

打開終端機顯示的網址。手機要用麥克風必須是 HTTPS，所以手機測試請用部署後的 GitHub Pages 網址。

## 部署

推到 `main` 分支後，GitHub Actions 會自動建置並發佈到 GitHub Pages。

## 程式在哪裡

- `src/transcribe.js`：把錄音變成一條旋律（辨識、去掉泛音、合併被顫音切斷的音）
- `src/main.js`：錄音、鋼琴播放、鋼琴捲簾、MIDI 匯出
- `src/style.css`：外觀
