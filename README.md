# Grok Web Video Tool

Tool nay dung Playwright de dieu khien Grok Web bang Chrome profile rieng. Tool khong dung Grok API, khong bypass Cloudflare/login, va luon chay Chrome non-headless de ban co the quan sat hoac can thiep.

Neu gap Cloudflare security verification hoac man hinh login, tool se dung va yeu cau ban verify/login thu cong trong cua so Chrome dang mo. Sau khi xong, quay lai terminal va nhan Enter de tool tiep tuc.

## Tinh nang chinh

- Doc mot hoac nhieu topic tu file `.txt`.
- Tao clip ngan 1 canh, hoac clip dai 6 canh va ghep thanh 1 video final.
- Chon do phan giai `480p` hoac `720p`.
- Chon thoi gian moi canh `6s` hoac `10s`.
- Tu dong sinh `script.json`, tao video tung scene, tai video neu Grok Web cho phep.
- Batch state tai `output/batch.json`.
- Resume/skip completed khi chay lai.
- Cooldown giua scene/topic.
- Retry video loi, dong page loi, cho 5 phut roi thu lai.
- Luu debug artifacts khi loi.
- UI local de nhap topic va theo doi log.
- CLI auto de chay end-to-end khong can UI.
- Clean completed de xoa output da xong va go topic da xong khoi danh sach UI/input.

## Cau truc thu muc

```text
make_v/
  src/
    index.js        # CLI chinh dieu khien Grok Web
    auto.js         # CLI auto tao config tam roi chay index.js
    web.js          # local UI server
  web/
    index.html
    app.js
    styles.css
  input/
    topic.txt       # topic dau vao mac dinh
  output/           # ket qua va log, co the xoa khi clean
  browser-profile/
    grok-chrome/    # Chrome profile rieng cua tool, khong nen xoa neu muon giu login
  config.example.json
  config.local.json
```

## Cai dat lan dau

```powershell
npm install
Copy-Item config.example.json config.local.json
```

Neu `config.local.json` da ton tai thi khong can copy lai. Profile mac dinh la:

```json
"chrome": {
  "userDataDir": "browser-profile/grok-chrome",
  "headless": false
}
```

Lan dau chay, Chrome se mo voi profile rieng nay. Login Grok thu cong mot lan trong cua so Chrome do. Profile nay duoc dung lai cho cac lan sau.

## Chuan bi topic

Mac dinh project dang dung `input/topic.txt`.

Neu moi dong la mot topic rieng:

```text
Chu de video 1
Chu de video 2
Chu de video 3
```

Dung cau hinh:

```json
"topics": {
  "separator": "line"
}
```

Neu muon tach topic bang dong trong, dung:

```json
"topics": {
  "separator": "blank-line"
}
```

## Cach chay nhanh nhat

Tao clip ngan 1 canh theo config hien tai:

```powershell
npm run auto:short
```

Tao clip dai 60s: 6 canh x 10s, 720p, sau do merge thanh `clip_60s.mp4`:

```powershell
npm run auto:long
```

Tuy bien nhanh:

```powershell
npm run auto -- --short --resolution 480p --duration 6s
npm run auto -- --long --resolution 720p --duration 10s
```

Kiem tra config auto ma khong mo Grok:

```powershell
npm run auto -- --long --resolution 720p --duration 10s --dry-run
```

Auto mode tao config tam tai `output/auto-config.json`, bat `batch.resume` va `batch.skipCompleted`, roi chay `src/index.js`.

## Chay bang UI

Khoi dong UI:

```powershell
npm run ui
```

Mo:

```text
http://127.0.0.1:4321
```

Trong UI:

1. Nhap topic vao o `Chu de`, moi dong la mot topic.
2. Chon `480p` hoac `720p`.
3. Chon `6s` hoac `10s`.
4. Chon `1 canh` cho clip ngan, hoac `6 canh` cho clip dai.
5. Bam `Run`.
6. Theo doi batch/log ben phai.

UI ghi topic vao `input/ui-topics.txt`, tao config tam tai `output/web-config.json`, sau do chay CLI chinh. UI van dung cung Chrome profile va cung logic Grok Web.

Nut `Clean Completed` chi bat khi khong co run dang active. Nut nay xoa output cua topic co status `completed`, `merged`, `skipped` hoac cac dong `cleaned` cu, dong thoi go topic do khoi `output/batch.json` va input dang hien trong UI. Topic `failed`, `running`, `pending` duoc giu lai de xem debug hoac retry.

## Chay CLI thu cong

Chay theo `config.local.json`:

```powershell
npm start -- --config config.local.json
```

Chay merge-only voi cac scene da co:

```powershell
npm run merge -- --config config.local.json
```

Merge-only se tim cac thu muc co du scene theo `video.sceneCount` va tao file merge theo `merge.outputFile`.

## Cau hinh clip ngan va clip dai

Clip ngan 10s:

```json
"video": {
  "resolution": "720p",
  "duration": "10s",
  "sceneCount": 1
},
"merge": {
  "enabled": false
}
```

Clip dai 60s:

```json
"video": {
  "resolution": "720p",
  "duration": "10s",
  "sceneCount": 6
},
"merge": {
  "enabled": true,
  "outputFile": "clip_60s.mp4",
  "targetDurationSeconds": 60
}
```

Clip dai 36s:

```json
"video": {
  "resolution": "720p",
  "duration": "6s",
  "sceneCount": 6
},
"merge": {
  "enabled": true,
  "outputFile": "clip_36s.mp4",
  "targetDurationSeconds": 36
}
```

Clip dai can `ffmpeg` va `ffprobe` co trong PATH, hoac cau hinh duong dan rieng:

```json
"merge": {
  "ffmpegPath": "ffmpeg",
  "ffprobePath": "ffprobe"
}
```

## Output

Neu co mot topic:

```text
output/
  script.json
  scene_01.mp4
  scene_02.mp4
  ...
  clip_60s.mp4
  run.log
```

Neu co nhieu topic:

```text
output/
  batch.json
  01_topic-slug/
    script.json
    scene_01.mp4
    clip_60s.mp4
    run.log
  02_topic-slug/
    script.json
    scene_01.mp4
    clip_60s.mp4
    run.log
```

`script.json` luu title, core story, consistency fields, negative prompt, scenes, video prompts, va ket qua tao video.

## Resume va skip completed

Mac dinh:

```json
"batch": {
  "resume": true,
  "skipCompleted": true,
  "cooldownBetweenScenesMs": 30000,
  "cooldownBetweenTopicsMs": 120000,
  "saveDebugArtifactsOnError": true,
  "debugArtifactsDir": "debug",
  "debugArtifactsIncludeHtml": true,
  "debugArtifactsMaxTextChars": 50000
}
```

Khi chay lai:

- Neu output final da hop le, topic duoc skip.
- Neu da co `script.json` hop le, tool dung lai script thay vi hoi Grok viet lai.
- Neu file scene da hop le, scene do duoc skip.
- Neu scene loi sau tat ca retry, topic bi danh dau `failed` va tool chuyen topic tiep theo.
- Neu batch bi dung giua chung, chay lai lenh auto/CLI de tiep tuc.

Trang thai chinh trong `output/batch.json`:

- `pending`: topic chua chay.
- `running`: topic dang bat dau.
- `script_generating`: dang hoi Grok tao kich ban.
- `script_created`: da co `script.json`.
- `generating_scenes`: dang tao scene.
- `cooldown`: dang nghi giua scene/topic.
- `merging`: dang ghep video.
- `merged`: da tao video merge.
- `completed`: da tao clip ngan.
- `skipped`: output da co nen bo qua.
- `failed`: loi.

## Retry va cooldown

Mac dinh:

```json
"retry": {
  "scriptAttempts": 2,
  "videoAttempts": 5,
  "videoRetryDelayMs": 300000,
  "downloadAttempts": 2
}
```

Khi scene timeout hoac loi, tool se:

1. Luu debug artifact neu duoc bat.
2. Dong page Grok Imagine dang loi.
3. Cho `videoRetryDelayMs`, mac dinh 5 phut.
4. Mo page moi va thu lai.
5. Sau het so lan retry, danh dau scene/topic la failed.

Cooldown:

- `cooldownBetweenScenesMs`: nghi sau moi scene moi tao.
- `cooldownBetweenTopicsMs`: nghi sau moi topic co goi Grok.

Dat ve `0` neu muon tat cooldown.

## Debug artifacts

Khi loi, tool luu debug vao thu muc topic:

```text
debug/
  2026-05-22T11-30-00-000Z_scene-01-attempt-1/
    metadata.json
    screenshot.png
    body.txt
    page.html
```

`metadata.json` co URL, title, error message, stack trace va duong dan artifact. Neu khong muon luu HTML:

```json
"batch": {
  "debugArtifactsIncludeHtml": false
}
```

## Khi can verify thu cong

Tool khong tu giai captcha, khong ne Cloudflare, khong thao tac login thay ban.

Khi terminal bao can verify:

1. Thao tac trong Chrome dang mo.
2. Doi den khi Grok vao duoc giao dien chat/imagine.
3. Quay lai terminal va nhan Enter.

## Khi Grok doi giao dien

Neu tool bao khong tim thay input, nut generate, nut download, hay option 720p/10s, cap nhat selector trong `config.local.json`:

- `grok.selectors.chatInput`
- `grok.selectors.sendButton`
- `grok.selectors.assistantMessages`
- `grok.videoSelectors.promptInput`
- `grok.videoSelectors.generateButton`
- `grok.videoSelectors.downloadButton`
- `grok.videoSelectors.videoElement`
- `grok.videoSelectors.resolutionButton`
- `grok.videoSelectors.durationButton`

Khong can sua code neu chi la doi selector.

## Clean repo local

Cac muc co the xoa an toan khi muon don repo:

- `output/`
- `.playwright-mcp/`
- cac file `*.log`

Khong nen xoa `browser-profile/grok-chrome/` neu muon giu login Grok. Khong can xoa `node_modules/` tru khi muon cai lai dependencies.

## Lenh hay dung

```powershell
npm run auto:long
npm run auto:short
npm run ui
npm run check
npm run merge -- --config config.local.json
```

## Gioi han thuc te

- Grok Web khong co contract on dinh nhu API, selector co the can cap nhat.
- Neu Grok khong cung cap download button hoac `video.src`, scene co the fail va can tai thu cong.
- Batch lon qua dem phu thuoc vao quota/toc do Grok Web, Cloudflare/login, chat response, download, va do on dinh UI.
- Clip dai can tao nhieu video rieng, nen cham va de bi rate-limit hon clip ngan.
