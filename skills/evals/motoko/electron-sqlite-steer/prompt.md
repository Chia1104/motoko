---
tags: [skill-creator]
max_turns: 40
timeout_seconds: 1200
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash, WebFetch]
---

我在做一個 Electron 筆記 app，想用 Motoko（@chia1104/motoko-* 套件）在 main process 跑一個本機的 AI 助理，每個 workspace 一個，資料存在使用者電腦上的 SQLite（`app.getPath('userData')` 底下）。助理有兩個工具：`searchNotes(query)` 和 `appendToNote(noteId, text)`，筆記的存取我已經有 `NotesRepo` class 了。使用者在助理還在跑的時候再打字，新的訊息要直接插進目前這一輪，而不是排隊等下一輪。renderer 是 React。幫我寫 main process 這邊的 agent 跟 runtime 設定、app 關掉時怎麼收尾，還有 renderer 顯示對話跟送訊息的 React component。
