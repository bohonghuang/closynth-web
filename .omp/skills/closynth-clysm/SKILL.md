---
name: closynth-clysm
description: 使用 PATH 上的系统 npm Clysm 编译、测试和调试 Closynth Web；处理慢速 WASM 静态构建，按需临时缩减本地后端。
---

# Closynth Web：Clysm 构建与验证

在 `closynth-web` 根目录执行。使用 `command -v clysm` 确认当前 `PATH` 命中已安装的 npm CLI；不要为本仓库另装一份编译器。`npm ci` 安装仓库的 JS 依赖。`tools/build-wasm.mjs` 通过所选 CLI 的真实路径查找配套浏览器 host，同时构建 WASM 并复制 host；不要把不同 Clysm 安装的 host 和 WASM 混用。Quicklisp 默认为 `~/.quicklisp`，可用 `QUICKLISP_HOME` 覆盖。

## 正式构建和检查

```sh
npm run check
node --test tools/test/audio-clock.test.mjs tools/test/piano-keys.test.mjs
clysm script tools/test/clysm-deps.lisp
NODE_OPTIONS=--max-old-space-size=9800 CLYSM_NURSERY_MB=192 npm run build
ROM="$PWD/../cl-sappy/pokeemerald.gba" node --test tools/test/engine.test.mjs
node tools/test/playback-smoke.mjs ../cl-gbs/test/data/CGB-BYTE-USA.gbs
```

- 按改动选检查。`clysm script` 可增量加载 ASDF、快速跑 Lisp 或 JS 导出冒烟，但不等于静态链接或浏览器验证。暖缓存加载曾约 5 秒，首次加载约 2 分钟。只跑 `vite build` 也可能打包旧 WASM。引擎测试读 `dist/engine/closynth.wasm`，不要误测旧产物。
- Clysm 0.1.989 曾在 `writing public/engine/closynth.wasm` 后持续多分钟且不输出；这不代表已经写完，也不代表卡死。全量默认构建在 600 秒超时，使用上面较大的堆配置约 654 秒成功。较大的堆限额适用于内存充足的本机，不要照搬到 CI；需要留足超时余量。`clysm build --help` 在该版本会被当成输入文件，不是帮助命令。
- AGB 回归需要包含歌曲 `390` 的 ROM；本机 `../cl-sappy/pokeemerald.gba` 可用，`../vgmplay/ROM/emerald.gba` 则没有该编号。可额外设置 `SDAT`、`BCSAR` 跑 Nitro/Citrus 测试。测试 ROM 仅从本地读取，不上传、不提交、不放进 `public/` 或 `dist/`。
- UI 改动用 `npm run preview -- --host 127.0.0.1 --port 4179 --strictPort` 打开实际产物。波形回归：在桌面和窄触屏分别验证 Piano/Waveform 尺寸、切换四种波形模式不重建音频流、波形点击不触发演奏；用 AGB 验证多 voice 颜色，用 CGB 验证单 voice。

## 经批准的本地后端精简

调试本仓库时，用户已批准**临时在本机**精简 `~/.quicklisp/local-projects/closynth-cli/closynth-cli.backends.asd` 的 `:depends-on`，例如只保留 `#:closynth.cgb` 测单 channel/voice，或只保留 `#:closynth.agb` 测单 channel 多 voice。批准只涉及这个 ASDF 依赖表，不允许为了调试修改任何后端逻辑。改原文件前保留已有本地变更；测试后恢复原内容，不提交、不推送精简配置，也不把精简 WASM 当发布产物。

优先不改兄弟仓库：在临时目录写同名 `closynth-cli.backends.asd`，保留系统名和 `:components ((:file "backends"))`，用 `:pathname` 指向实际 `closynth-cli/`，依赖只写要测的一个后端。再写临时 `setup.lisp`，先 `(require "ASDF")`、`(require "QUICKLISP")`，然后用 `asdf:initialize-source-registry` 注册 `(:source-registry (:directory "<临时目录>/") (:tree "<Quicklisp local-projects>/") :ignore-inherited-configuration)`。用 `(asdf:system-source-file (asdf:find-system :closynth-cli.backends))` 确认选中了临时定义，再执行：

```sh
clysm build --load "$work/setup.lisp" --asd ./closynth-web.asd \
  --system closynth-web -o "$work/closynth.wasm"
```

仅额外传 `--asd <临时定义>` 而仍用原来的 registry，实测仍选中全量后端。即使正确精简，CGB+AGB 双后端构建也曾超过 420 秒；优先一次一个后端，并用增量加载缩短调试循环。精简产物输出到临时目录，避免覆盖正式产物；正式发布仍走完整后端构建。
