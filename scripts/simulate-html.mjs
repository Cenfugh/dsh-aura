/**
 * Self-contained HTML preview console for scripts/simulate.mjs.
 *
 * The page embeds the browser build of `src/core/lighting.js` and the scenario
 * programs, then renders every frame live with the same `renderProgram()` the
 * Host controller uses. There is no physical-device dimension: the user picks a
 * generic lamp type (strip / RGB LED / monochrome LED) and edits the settings
 * deck directly.
 */
import fs from 'node:fs'

const APP_JS = fs.readFileSync(new URL('./simulate-app.js', import.meta.url), 'utf8')

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderWire(wire) {
  if (!wire || wire.length === 0) return ''
  const rows = wire.map(item => {
    const status = item.ok ? '<span class="pass">✓ pass</span>' : '<span class="fail">✗ fail</span>'
    return `<tr>
      <td><code>${escapeHtml(item.id)}</code></td>
      <td>${escapeHtml(item.driverId || '—')}</td>
      <td>${item.lampCount ?? '—'}</td>
      <td>${item.colorChunks ?? 0}</td>
      <td>${escapeHtml((item.startIds || []).join(', ') || '—')}</td>
      <td>${item.released ? '0x85 → 0' : '—'}</td>
      <td>${item.closed ? '✓' : '✗'}</td>
      <td>${status}</td>
    </tr>`
  }).join('')
  const problems = wire
    .filter(item => !item.ok && item.problems.length > 0)
    .map(item => `<li><code>${escapeHtml(item.id)}</code> — ${escapeHtml(item.problems.join('; '))}</li>`)
    .join('')
  return `<details class="panel transport">
  <summary>协议回放（非视觉）</summary>
  <p class="transport-note">这部分与视觉预览无关，只验证真实 <code>AuraController</code> + 内置驱动的 Raw HID 握手、分包、CRC ACK、整帧回退与释放包。</p>
  <div class="table-wrap">
    <table>
      <thead><tr><th>用例</th><th>驱动</th><th>灯珠</th><th>0x86 包</th><th>起始灯珠</th><th>释放</th><th>关闭</th><th>结果</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
  ${problems ? `<ul class="problems">${problems}</ul>` : ''}
</details>`
}

function renderChecks(checks) {
  if (!checks || !checks.lines) return ''
  const passed = checks.lines.filter(line => line.ok).length
  const lines = checks.lines
    .map(line => `<li class="${line.ok ? 'pass' : 'fail'}">${line.ok ? '✓' : '✗'} ${escapeHtml(line.message)}</li>`)
    .join('')
  return `<details class="panel checks-panel"${checks.ok ? '' : ' open'}>
  <summary>自检 ${passed}/${checks.lines.length} 通过</summary>
  <ul class="checks">${lines}</ul>
</details>`
}

export function renderSimulationHtml(report, lightingBundle) {
  const data = JSON.stringify(report)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')

  const safeBundle = String(lightingBundle || '').replace(/<\/script/gi, '<\\/script')
  const safeApp = APP_JS.replace(/<\/script/gi, '<\\/script')
  const defaults = report.defaults
  const stripType = report.lampTypes.find(type => type.id === 'strip')
  const countOptions = (stripType?.counts || [120])
    .map(count => `<option value="${count}"${count === stripType?.defaultCount ? ' selected' : ''}>${count}</option>`)
    .join('')
  const defaultTarget = `type:${defaults.type}`
  const targetOption = (value, label, group) => {
    if (!label) return ''
    const selected = value === defaultTarget ? ' selected' : ''
    return `<option value="${escapeHtml(value)}" data-group="${group}"${selected}>${escapeHtml(label)}</option>`
  }
  // Simple → complex generic types, then generic QMK/VIA, then specific models.
  const devicePresets = (report.devicePresets || []).filter(device => device.id !== 'generic')
  const targetOptions = [
    ...['mono', 'rgb', 'strip'].map(id => {
      const type = report.lampTypes.find(item => item.id === id)
      return type ? targetOption(`type:${type.id}`, type.label, 'type') : ''
    }),
    ...devicePresets
      .filter(device => device.category === 'generic')
      .map(device => targetOption(device.id, device.label, 'generic-device')),
    ...devicePresets
      .filter(device => device.category !== 'generic')
      .map(device => targetOption(device.id, device.label, 'model'))
  ].join('')
  const totals = report.totals

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>dsh-aura · 灯光仿真台</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #07090d;
    --panel: #0d1117;
    --line: #1d2633;
    --text: #e6edf3;
    --muted: #8b98a5;
    --accent: #2f7bff;
    --warn: #ffa012;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    background: radial-gradient(1100px 520px at 15% -10%, #122746 0%, #07090d 58%) fixed, var(--bg);
    color: var(--text);
    font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    min-height: 100vh;
  }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .92em; }
  button, select, input { font: inherit; }
  header {
    max-width: 1360px;
    margin: 0 auto;
    padding: 42px 24px 18px;
  }
  .eyebrow {
    color: var(--accent);
    font-size: 12px;
    font-weight: 700;
    letter-spacing: .14em;
    text-transform: uppercase;
  }
  h1 { margin: 8px 0 8px; font-size: clamp(26px, 4vw, 40px); line-height: 1.1; }
  header p { margin: 0; color: var(--muted); max-width: 820px; }
  .meta { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
  .meta span {
    border: 1px solid var(--line);
    background: rgba(13, 17, 23, .72);
    border-radius: 999px;
    padding: 4px 11px;
    color: var(--muted);
    font-size: 12px;
  }
  .deck {
    position: sticky;
    top: 0;
    z-index: 30;
    background: rgba(7, 9, 13, .9);
    border-top: 1px solid #111822;
    border-bottom: 1px solid var(--line);
    backdrop-filter: blur(16px);
  }
  .deck-inner {
    max-width: 1360px;
    margin: 0 auto;
    padding: 12px 24px;
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 10px 20px;
  }
  .control { display: flex; flex-direction: column; gap: 5px; }
  .control-label {
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: .09em;
    text-transform: uppercase;
  }
  .segmented {
    display: flex;
    border: 1px solid var(--line);
    background: #0c1118;
    border-radius: 9px;
    overflow: hidden;
  }
  .segmented button {
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--muted);
    padding: 7px 11px;
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
  }
  .segmented button + button { border-left: 1px solid #18212c; }
  .segmented button.active { background: var(--accent); color: #fff; }
  .segmented button:disabled { opacity: .32; cursor: not-allowed; }
  select {
    color: var(--text);
    background: #0c1118;
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 7px 9px;
    min-width: 74px;
  }
  .target-control select { min-width: 156px; }
  input[type=range] { accent-color: var(--accent); }
  .slider-control input { width: 132px; }
  .slider-control output, .rhythm output {
    color: #b8c5d4;
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
  }
  .color-control input[type=color] {
    width: 54px;
    height: 32px;
    padding: 2px;
    background: #0c1118;
    border: 1px solid var(--line);
    border-radius: 8px;
    cursor: pointer;
  }
  .color-control input:disabled { opacity: .4; cursor: not-allowed; }
  .rhythm { flex-basis: 100%; }
  .rhythm summary {
    color: var(--muted);
    font-size: 11.5px;
    cursor: pointer;
    user-select: none;
    width: fit-content;
  }
  .rhythm-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 22px;
    padding: 8px 0 2px;
  }
  .rhythm-grid label {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--muted);
    font-size: 11.5px;
  }
  .rhythm-grid input { width: 104px; }
  .effective {
    flex-basis: 100%;
    color: var(--muted);
    font-size: 11.5px;
    padding-top: 2px;
  }
  .effective.warn { color: var(--warn); }
  main { max-width: 1360px; margin: 0 auto; padding: 16px 24px 0; }
  .scene-bar { margin: 4px 0 12px; }
  .tabs, .variant-pills {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding-bottom: 3px;
    scrollbar-width: thin;
  }
  .variant-pills { margin-top: 7px; }
  .variant-pills.hidden { display: none; }
  .tabs button, .variant-pills button {
    color: var(--muted);
    background: #0d141d;
    border: 1px solid var(--line);
    border-radius: 999px;
    padding: 6px 12px;
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
  }
  .tabs button.active, .variant-pills button.active {
    color: #fff;
    border-color: var(--accent);
    background: rgba(47, 123, 255, .18);
  }
  .stage {
    border: 1px solid var(--line);
    border-radius: 16px;
    background: linear-gradient(180deg, #0f141c, #0b0f15);
    padding: 18px;
    box-shadow: 0 18px 50px rgba(0, 0, 0, .28);
  }
  .stage-head {
    display: flex;
    justify-content: space-between;
    gap: 18px;
    align-items: flex-start;
    margin-bottom: 12px;
  }
  .stage-head h2 { margin: 0 0 3px; font-size: 19px; }
  .stage-head p { margin: 0; color: var(--muted); font-size: 12.5px; max-width: 880px; }
  .badges { display: flex; flex-wrap: wrap; gap: 5px; justify-content: flex-end; }
  .badges span {
    color: #aeb9c6;
    border: 1px solid #263141;
    border-radius: 999px;
    padding: 2px 8px;
    background: #121923;
    font-size: 10.5px;
    white-space: nowrap;
  }
  .screen {
    border: 1px solid #141c27;
    border-radius: 12px;
    background: #04060a;
    overflow: hidden;
  }
  .screen canvas { display: block; width: 100%; height: auto; }
  .stage-controls {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 12px;
  }
  .stage-controls .play {
    width: 38px;
    height: 32px;
    padding: 0;
    flex: none;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 1px;
    color: var(--text);
    background: #161d27;
    border: 1px solid #273140;
    border-radius: 8px;
    cursor: pointer;
  }
  .stage-controls .play:hover { border-color: #3b4b63; }
  .stage-controls input[type=range] { flex: 1; min-width: 0; }
  .stage-controls .time {
    color: var(--muted);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    min-width: 48px;
    text-align: right;
  }
  .speed {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
  }
  .stage-state {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    margin-top: 7px;
    font-size: 12px;
  }
  .stage-state #stage-state { color: #dbe7f5; font-weight: 600; }
  .stage-state #stage-kind { color: var(--muted); }
  .cues { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 9px; }
  .cues button {
    color: #b9c6d6;
    background: #111823;
    border: 1px solid #222d3c;
    border-radius: 999px;
    padding: 3px 9px;
    font-size: 10.5px;
    cursor: pointer;
  }
  .cues button.active { border-color: var(--accent); color: #fff; background: rgba(47, 123, 255, .18); }
  .panel { max-width: 1360px; margin: 30px auto 0; padding: 0 24px; }
  .transport > summary, .checks-panel > summary {
    cursor: pointer;
    color: var(--muted);
    font-size: 13px;
    font-weight: 600;
    padding: 8px 0;
    user-select: none;
  }
  .checks-panel > summary { color: #7f8b99; }
  .checks-panel[open] > summary { color: #c6d3e1; margin-bottom: 4px; }
  .transport[open] > summary { color: #c6d3e1; margin-bottom: 4px; }
  .transport-note { margin: 0 0 12px; color: var(--muted); font-size: 12.5px; }
  .panel-head h2 { margin: 0 0 4px; font-size: 19px; }
  .panel-head p { margin: 0 0 12px; color: var(--muted); font-size: 13px; }
  .table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; min-width: 760px; }
  th, td { text-align: left; padding: 8px 11px; border-bottom: 1px solid #161e28; white-space: nowrap; }
  th { color: var(--muted); font-weight: 600; background: #0d131b; }
  tr:last-child td { border-bottom: 0; }
  .pass { color: #3fb950; }
  .fail { color: #ff7b72; }
  .problems, .checks {
    margin: 12px 0 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: 5px;
    font-size: 12.5px;
  }
  .checks li { color: var(--muted); }
  .checks li.fail { color: #ff7b72; }
  footer {
    max-width: 1360px;
    margin: 28px auto 0;
    padding: 16px 24px 46px;
    color: #66717e;
    font-size: 11.5px;
    border-top: 1px solid #141b24;
  }
  footer code { color: #93a1b0; }
  .hidden { display: none !important; }
  @media (max-width: 720px) {
    header { padding-top: 28px; }
    .deck { position: static; }
    .stage-head { flex-direction: column; gap: 8px; }
    .badges { justify-content: flex-start; }
    .stage-controls { flex-wrap: wrap; }
    .speed { margin-left: auto; }
  }
</style>
</head>
<body>
<header>
  <div class="eyebrow">dsh-aura 0.2.0 · live renderer</div>
  <h1>灯光仿真台</h1>
  <p>选灯珠类型或设备，改设置即时预览正式渲染效果。</p>
  <div class="meta">
    <span>${totals.scenarios} 场景</span>
    <span>${totals.lampTypes + Math.max(0, (report.devicePresets || []).length - 1)} 预览对象</span>
    <span>实时渲染</span>
  </div>
</header>

<div class="deck">
  <div class="deck-inner">
    <div class="control target-control">
      <span class="control-label">预览对象</span>
      <select id="preview-target">${targetOptions}</select>
    </div>
    <div class="control" id="strip-count-group">
      <span class="control-label">灯珠数</span>
      <select id="strip-count">${countOptions}</select>
    </div>
    <div class="control">
      <span class="control-label">显示模式</span>
      <div class="segmented" id="color-mode">
        <button type="button" data-value="state" class="active">状态色</button>
        <button type="button" data-value="single">单色</button>
      </div>
    </div>
    <div class="control">
      <span class="control-label">动效</span>
      <div class="segmented" id="motion">
        <button type="button" data-value="steady">常亮</button>
        <button type="button" data-value="breath">呼吸</button>
        <button type="button" data-value="flow" class="active">流动</button>
      </div>
    </div>
    <div class="control slider-control">
      <span class="control-label">亮度 <output id="brightness-value">${Math.round(defaults.brightness)}%</output></span>
      <input id="brightness" type="range" min="0" max="100" step="1" value="${defaults.brightness}">
    </div>
    <div class="control color-control">
      <span class="control-label">单色</span>
      <input id="single-color" type="color" value="${escapeHtml(defaults.singleColor)}">
    </div>
    <details class="rhythm">
      <summary>节奏微调</summary>
      <div class="rhythm-grid">
        <label>闪烁 <input id="scale-blink" type="range" min="0.5" max="2" step="0.1" value="${defaults.blinkScale}"><output id="scale-blink-value">${defaults.blinkScale.toFixed(1)}×</output></label>
        <label>呼吸 <input id="scale-breath" type="range" min="0.5" max="2" step="0.1" value="${defaults.breathScale}"><output id="scale-breath-value">${defaults.breathScale.toFixed(1)}×</output></label>
        <label>流动 <input id="scale-flow" type="range" min="0.5" max="2" step="0.1" value="${defaults.flowScale}"><output id="scale-flow-value">${defaults.flowScale.toFixed(1)}×</output></label>
        <label>闪光 <input id="scale-flash" type="range" min="0.5" max="2" step="0.1" value="${defaults.flashScale}"><output id="scale-flash-value">${defaults.flashScale.toFixed(1)}×</output></label>
      </div>
    </details>
    <div class="effective hidden" id="effective-note"></div>
  </div>
</div>

<main>
  <div class="scene-bar">
    <div class="tabs" id="scenario-tabs"></div>
    <div class="variant-pills hidden" id="variant-pills"></div>
  </div>

  <section class="stage">
    <div class="stage-head">
      <div>
        <h2 id="stage-title">—</h2>
        <p id="stage-desc"></p>
      </div>
      <div class="badges" id="stage-badges"></div>
    </div>
    <div class="screen">
      <canvas id="stage-canvas" width="1200" height="240"></canvas>
    </div>
    <div class="stage-controls">
      <button class="play" id="stage-play" type="button" aria-label="播放 / 暂停">▶</button>
      <input id="stage-slider" type="range" min="0" max="10.8" step="0.01" value="0" aria-label="时间轴">
      <span class="time" id="stage-time">0.00s</span>
      <label class="speed">速度
        <select id="speed">
          <option value="0.5">0.5×</option>
          <option value="1" selected>1×</option>
          <option value="2">2×</option>
        </select>
      </label>
    </div>
    <div class="stage-state"><span id="stage-state">—</span><span id="stage-kind"></span></div>
    <div class="cues" id="stage-cues"></div>
  </section>
</main>

${renderWire(report.wire)}
${renderChecks(report.checks)}

<footer>
  由 <code>npm run simulate</code> 生成 · 页面内嵌真实 <code>renderProgram()</code> · 设置即时重绘
</footer>

<script>${safeBundle}</script>
<script type="application/json" id="report-data">${data}</script>
<script>${safeApp}</script>
</body>
</html>`
}
