/**
 * dsh-aura Client half:
 * - Long-polls `/api/dsh-aura` for instant Host state & configuration updates
 * - Arbitrates WebHID fallback / remote SSH passthrough without double-writing local devices
 * - Contributes a native-themed Settings section (`settings.section` + `settings.section.icon`)
 */
import React from 'react'
import {
  AuraController,
  advanceFlowClock,
  createDefaultDriverRegistry,
  programFromSnapshot,
  createProgram,
  previewProgram,
  programIsLive,
  resolvePresentation,
  sampleStrip,
  semanticKindFromProgram,
} from '../core/index.js'
import {
  createWorkerInterval,
  discoverWebHidPorts,
  getWebHidSupport,
  requestWebHidAuthorization,
} from './web-hid-port.js'

const h = React.createElement
const NS = 'dsh-aura'
/** Settings "test play" length. Long enough to cover a full breath cycle
 *  (~4–6s) plus the 520ms crossfade, so slow motions are actually visible. */
const PREVIEW_TEST_MS = 10000

const DICT_ZH = {
  nav: '氛围外设',
  title: 'Aura 外设氛围灯同步',
  subtitle: '将 DSH 实时状态通过免驱 Raw HID 同步至键盘光幕，空闲自动归还板载灯效。',
  previewLabel: '实时灯效预览',
  stateLabel: '当前状态',
  state_idle: '空闲待机',
  state_streaming: '模型思考与生成中',
  state_executing_tool: '工具调用执行中',
  state_orchestrating: '多代理并发编排中',
  state_awaiting_human: '等待人工确认 / 回答',
  state_completed: '回合已完成',
  state_error: '执行异常告警',
  channelHost: '已由本机后台直连 (Raw HID / BLE) — 关闭网页依然生效',
  channelHostIdle: '本机后台已就绪 (Raw HID / BLE) — 当前空闲已归还板载灯效',
  channelWebHidActive: '已由当前浏览器直连 (WebHID) — 远程 SSH / 本地穿透生效中',
  channelWebHidIdle: '浏览器 WebHID 已就绪 — 当前空闲已归还板载灯效',
  channelStandby: '等待设备接入（若使用远程 SSH，可点击右侧授权本地浏览器键盘）',
  channelPaused: '同步已暂停，硬件保持原生板载灯效',
  channelPermission: '检测到键盘，但当前用户无权打开它的 HID 节点 — 请安装 udev 规则',
  channelVendorHost: 'Host 灯光层被占用：已跳过接管',
  vendorHostModeHint: 'Host 灯光层正被占用（G HUB 或另一个进程），dsh-aura 已跳过接管。切到板载模式后即可使用。',
  vendorProfileHint: '已跳过接管：无法读取键盘的板载 profile。',
  vendorModeHint: '已跳过接管：无法读取键盘的灯光模式。',
  permissionHint: '检测到键盘，但当前用户无权打开它的 /dev/hidraw 节点（Linux 默认仅 root 可读写）。执行一次下面的命令安装 udev 规则；最后一行会打印节点权限（正常应为 root:plugdev 660），然后点「重新扫描」：',
  permissionRetryHint: '如果 ls 输出仍是 root:root，再执行一次最后两条 udevadm 命令。',
  permissionCopyBtn: '复制命令',
  permissionCopied: '已复制',
  permissionCopyFailed: '无法写入剪贴板，请手动复制上面的命令。',
  webhidPairBtn: '授权浏览器 WebHID 键盘',
  rescanBtn: '重新扫描',
  insecureHint: '当前页面非安全上下文（非 localhost / HTTPS），浏览器已禁用 WebHID；SSH 远程请使用端口转发访问 127.0.0.1。',
  noWebHidHint: '当前浏览器不支持 WebHID API；如需远程 SSH 穿透驱动本地键盘，请使用 Chrome 或 Edge 打开。',
  noNodeHidHint: '当前 Host 未安装可用的 node-hid 模块，也未找到 macOS BLE 后端；请切换为「自动选路」或「仅浏览器 WebHID」。',
  enableTitle: '启用状态氛围灯同步',
  enableDesc: '关闭后立即释放硬件句柄，恢复键盘自身板载灯效（打开官方改键驱动时可临时关闭）。',
  transportTitle: '传输通道策略',
  transportDesc: '自动模式优先使用 Host 本机后台直连（Raw HID 或 macOS BLE）；远端 Linux 无设备时自动允许浏览器 WebHID 接管。',
  transport_auto: '自动选路（推荐）',
  transport_host: '仅本机 Host (Raw HID / BLE)',
  transport_webhid: '仅浏览器 WebHID',
  zonesTitle: '接管灯区范围',
  zonesDesc: 'MADE90 等双区键盘支持仅点亮顶部光幕灯箱，完全保留按键区原有背光。',
  zones_ambient: '仅顶部氛围光幕',
  zones_both: '顶部光幕 + 按键背光',
  brightnessTitle: '全局最大亮度',
  brightnessDesc: '按比例缩放实时流光输出亮度，不修改键盘板载预设存储。',
  fpsTitle: '事件动画帧率',
  fpsDesc: '呼吸、灯条和事件闪的运行帧率；静态常亮不受此值影响，2.4G 可降到 20–30。',
  fps_20: '20 FPS（省电）',
  fps_30: '30 FPS（均衡）',
  fps_45: '45 FPS（丝滑 · 推荐）',
  fps_60: '60 FPS（极致）',
  colorModeTitle: '颜色模式',
  colorModeDesc: '单色：所有状态同一个颜色，告警用亮度；按状态：不同状态不同颜色，告警用颜色。',
  colorMode_auto: '自动（跟随设备默认）',
  colorMode_single: '单色（亮度告警）',
  colorMode_state: '按状态（彩色告警）',
  motionTitle: '动态',
  motionDesc: '常亮可叠加状态闪烁；呼吸适合单灯/小面积；灯条需要多灯设备。',
  motion_auto: '自动（跟随设备默认）',
  motion_steady: '常亮（可闪烁）',
  motion_breath: '呼吸',
  motion_flow: '灯条 / 空间流动',
  singleColorTitle: '单色颜色',
  singleColorDesc: '仅单色模式使用；按状态模式由设备档案为每个状态配色。',
  rhythmTitle: '节奏缩放',
  rhythmDesc: '缩放设备默认的闪烁/呼吸/灯条/事件闪节奏，不改语义。',
  blinkScale: '常态闪',
  breathScale: '呼吸',
  flowScale: '灯条速度',
  flashScale: '事件闪',
  stateColorsNote: '按状态模式的颜色由设备档案提供；逐状态编辑将在后续版本开放。',
  testTitle: '试播',
  stopTestBtn: '停止',
}

const DICT_EN = {
  nav: 'Ambient aura',
  title: 'Aura peripheral sync',
  subtitle: 'Mirror live DSH agent states onto keyboard lightbars over driverless Raw HID, releasing control when idle.',
  previewLabel: 'Live lighting preview',
  stateLabel: 'Active state',
  state_idle: 'Idle',
  state_streaming: 'Thinking & streaming',
  state_executing_tool: 'Executing tool',
  state_orchestrating: 'Multi-agent orchestration',
  state_awaiting_human: 'Awaiting your confirmation',
  state_completed: 'Turn completed',
  state_error: 'Error alert',
  channelHost: 'Connected via Host background (Raw HID / BLE) — stays active when tab closes',
  channelHostIdle: 'Host ready (Raw HID / BLE) — onboard lighting active while idle',
  channelWebHidActive: 'Connected via Browser WebHID — remote SSH / local passthrough active',
  channelWebHidIdle: 'Browser WebHID ready — onboard lighting active while idle',
  channelStandby: 'Standby — plug in a supported keyboard or pair via WebHID for remote SSH hosts',
  channelPaused: 'Sync paused — keyboard retains native onboard lighting',
  channelPermission: 'Keyboard detected but this user cannot open its HID node — install the udev rule',
  channelVendorHost: 'Host lighting layer active: takeover skipped',
  vendorHostModeHint: 'The host lighting layer is owned by G HUB or another process, so dsh-aura skipped takeover. Switch the keyboard to onboard mode to enable it.',
  vendorProfileHint: 'Takeover skipped: could not read the keyboard onboard profile.',
  vendorModeHint: 'Takeover skipped: could not read the keyboard lighting mode.',
  permissionHint: 'The keyboard is detected but this user cannot open its /dev/hidraw node (Linux defaults to root-only). Run the command below once; its last line prints the node permissions (expected root:plugdev 660), then rescan:',
  permissionRetryHint: 'If ls still shows root:root, run the last two udevadm commands again.',
  permissionCopyBtn: 'Copy command',
  permissionCopied: 'Copied',
  permissionCopyFailed: 'Clipboard unavailable — copy the command manually.',
  webhidPairBtn: 'Pair via Browser WebHID',
  rescanBtn: 'Rescan',
  insecureHint: 'WebHID requires a secure context (127.0.0.1 / localhost / HTTPS). Use SSH local port forwarding for remote Linux hosts.',
  noWebHidHint: 'This browser does not expose WebHID. Open DSH in Chrome or Edge to drive local keyboards over remote SSH.',
  noNodeHidHint: 'Host node-hid is unavailable and no macOS BLE backend was found. Switch transport mode to Auto or Browser WebHID.',
  enableTitle: 'Enable ambient state sync',
  enableDesc: 'Turning this off immediately releases the HID handle back to onboard firmware.',
  transportTitle: 'Transport channel mode',
  transportDesc: 'Auto prefers the local Host background (Raw HID or macOS BLE) and falls back to Browser WebHID on remote SSH hosts.',
  transport_auto: 'Auto (Recommended)',
  transport_host: 'Host only (Raw HID / BLE)',
  transport_webhid: 'Browser WebHID only',
  zonesTitle: 'Controlled lighting zones',
  zonesDesc: 'Drive only the top ambient lightbox so per-key backlights keep their onboard profile.',
  zones_ambient: 'Top ambient bar only',
  zones_both: 'Top ambient + key matrix',
  brightnessTitle: 'Master brightness',
  brightnessDesc: 'Scales live shader output in RAM without writing onboard flash.',
  fpsTitle: 'Event animation FPS',
  fpsDesc: 'Frame rate for breath, flow and event flashes. Steady colours are unaffected; 20–30 FPS is friendlier on 2.4GHz.',
  fps_20: '20 FPS (Power saver)',
  fps_30: '30 FPS (Balanced)',
  fps_45: '45 FPS (Smooth · Recommended)',
  fps_60: '60 FPS (Ultra)',
  colorModeTitle: 'Colour mode',
  colorModeDesc: 'Single: one colour for all states, alerts use luminance. State: per-state colours, alerts use colour.',
  colorMode_auto: 'Auto (device default)',
  colorMode_single: 'Single (luminance alerts)',
  colorMode_state: 'Per-state (colour alerts)',
  motionTitle: 'Motion',
  motionDesc: 'Steady can add state blinks; breath suits single LEDs; flow needs a multi-LED lightbar.',
  motion_auto: 'Auto (device default)',
  motion_steady: 'Steady (optional blink)',
  motion_breath: 'Breath',
  motion_flow: 'Lightbar / spatial flow',
  singleColorTitle: 'Single colour',
  singleColorDesc: 'Used by single mode only; per-state mode colours come from the device profile.',
  rhythmTitle: 'Rhythm scale',
  rhythmDesc: 'Scales the device default blink / breath / flow / flash timing without changing semantics.',
  blinkScale: 'Base blink',
  breathScale: 'Breath',
  flowScale: 'Flow speed',
  flashScale: 'Event flash',
  stateColorsNote: 'Per-state colours come from the device profile; a per-state editor is planned for a later release.',
  testTitle: 'Preview',
  stopTestBtn: 'Stop',
}

const STYLES = `
.dsh-aura-page {
  display: flex;
  flex-direction: column;
  width: 100%;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
}
.dsh-aura-header {
  padding: 4px 0 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.dsh-aura-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  line-height: 26px;
  color: var(--dsw-alias-label-primary);
}
.dsh-aura-subtitle {
  margin: 4px 0 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-aura-card {
  margin-top: 16px;
  padding: 14px 16px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
}
.dsh-aura-strip-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-aura-strip {
  display: grid;
  grid-template-columns: repeat(48, minmax(0, 1fr));
  gap: 2px;
  padding: 6px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
}
.dsh-aura-led {
  height: 14px;
  border-radius: 2px;
}
.dsh-aura-preview-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
}
.dsh-aura-preview-label {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  margin-right: 2px;
}
.dsh-aura-card-divider {
  height: 1px;
  margin: 12px 0;
  background: var(--dsw-alias-border-l1);
}
.dsh-aura-status-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}
.dsh-aura-badge {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 500;
}
.dsh-aura-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--dsw-alias-state-idle-primary);
}
.dsh-aura-dot[data-online="true"] {
  background: var(--dsw-alias-state-success-primary);
}
.dsh-aura-dot[data-warn="true"] {
  background: var(--dsw-alias-state-warn-primary);
}
.dsh-aura-device-list {
  margin-top: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-aura-error {
  margin-top: 8px;
  font-size: 12px;
  color: var(--dsw-alias-state-error-primary);
}
.dsh-aura-vendor-hint {
  color: var(--dsw-alias-state-warn-primary);
}
.dsh-aura-permission-hint {
  color: var(--dsw-alias-state-warn-primary);
}
.dsh-aura-udev-command {
  margin: 8px 0;
  padding: 10px 12px;
  overflow-x: auto;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 16px;
  white-space: pre;
}
.dsh-aura-udev-retry {
  margin-bottom: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-aura-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 16px;
  padding: 16px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.dsh-aura-row:last-child {
  border-bottom: none;
}
.dsh-aura-row-text {
  flex: 1;
  min-width: 180px;
}
.dsh-aura-row-title {
  font-size: 14px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-aura-row-desc {
  margin-top: 2px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-aura-switch {
  position: relative;
  width: 40px;
  height: 22px;
  border-radius: 11px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
  transition: background-color 140ms ease;
}
.dsh-aura-switch[aria-checked="true"] {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
}
.dsh-aura-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--dsw-alias-bg-base);
  transition: transform 140ms ease;
}
.dsh-aura-switch[aria-checked="true"] .dsh-aura-switch-thumb {
  transform: translateX(18px);
}
.dsh-aura-switch:focus-visible,
.dsh-aura-select:focus-visible,
.dsh-aura-btn:focus-visible,
.dsh-aura-slider:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
.dsh-aura-select {
  height: 32px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  cursor: pointer;
}
.dsh-aura-color {
  width: 40px;
  height: 30px;
  padding: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1);
  cursor: pointer;
}
.dsh-aura-btn-group {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.dsh-aura-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  cursor: pointer;
}
.dsh-aura-btn:hover {
  background: var(--dsw-alias-bg-layer-2);
}
.dsh-aura-btn[data-primary="true"],
.dsh-aura-btn[data-active="true"] {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
.dsh-aura-btn[data-active="true"] {
  background: var(--dsw-alias-bg-layer-2);
  font-weight: 500;
}
.dsh-aura-slider-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
}
.dsh-aura-slider {
  width: 130px;
  accent-color: var(--dsw-alias-brand-primary);
  cursor: pointer;
}
.dsh-aura-slider-val {
  min-width: 38px;
  text-align: right;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary);
}
`

function getCarrierFetch() {
  const hooks = typeof window !== 'undefined' ? window.__DSH_TRANSPORT__ : undefined
  if (hooks && typeof hooks.fetch === 'function') {
    return (route, init) => hooks.fetch(route, init)
  }
  return (route, init) => globalThis.fetch(route, { credentials: 'same-origin', ...init })
}

/**
 * Client-wide singleton coordinator owned by the plugin's Cordis fiber.
 */
class ClientAuraStore {
  constructor() {
    this.doFetch = getCarrierFetch()
    this.registry = createDefaultDriverRegistry()
    this.webHidSupport = getWebHidSupport()
    this.webController = new AuraController({
      registry: this.registry,
      discoverPorts: () => discoverWebHidPorts(this.registry),
      scheduleInterval: createWorkerInterval,
      onStatusChange: () => this._emit(),
    })

    this.hostSnapshot = null
    this.networkError = null
    this.listeners = new Set()
    this.abortPoll = null
    this.disposed = false
    this._onHidDeviceChange = () => {
      if (this._shouldRunWebHid()) {
        void this.webController.scanNow()
      }
    }
  }

  start() {
    if (this.webHidSupport.supported && navigator.hid) {
      navigator.hid.addEventListener('connect', this._onHidDeviceChange)
      navigator.hid.addEventListener('disconnect', this._onHidDeviceChange)
    }
    this._startPolling()
  }

  async dispose() {
    this.disposed = true
    if (this.abortPoll) {
      this.abortPoll.abort()
      this.abortPoll = null
    }
    if (this.webHidSupport.supported && navigator.hid) {
      navigator.hid.removeEventListener('connect', this._onHidDeviceChange)
      navigator.hid.removeEventListener('disconnect', this._onHidDeviceChange)
    }
    await this.webController.dispose()
    this.listeners.clear()
  }

  subscribe(fn) {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  _emit() {
    for (const fn of this.listeners) fn()
  }

  _shouldRunWebHid() {
    if (!this.webHidSupport.supported || !this.hostSnapshot) return false
    const cfg = this.hostSnapshot.config
    if (!cfg || !cfg.enabled) return false
    if (cfg.transportMode === 'host') return false
    if (cfg.transportMode === 'webhid') return true
    // In 'auto' mode, yield whenever local Host node-hid detects or owns a supported device
    return !(this.hostSnapshot.host?.connected || this.hostSnapshot.host?.detected)
  }

  async _applyHostSnapshot(snap) {
    this.hostSnapshot = snap
    this.networkError = null
    const allowWebHid = this._shouldRunWebHid()
    await this.webController.configure({
      enabled: allowWebHid,
      driverId: snap.config.driverId,
      zones: snap.config.zones,
      brightness: snap.config.brightness,
      fps: snap.config.fps ?? 45,
      idleHoldMs: snap.config.idleHoldMs ?? 3000,
      colorMode: snap.config.colorMode,
      motion: snap.config.motion,
      singleColor: snap.config.singleColor,
      blinkScale: snap.config.blinkScale,
      breathScale: snap.config.breathScale,
      flowScale: snap.config.flowScale,
      flashScale: snap.config.flashScale,
    })
    if (allowWebHid) {
      this.webController.setProgramFromSnapshot(snap.lighting)
      if (!this.webController.snapshot().detected) {
        await this.webController.scanNow()
      }
    }
    this._emit()
  }

  _startPolling() {
    const loop = async () => {
      let since = 0
      while (!this.disposed) {
        const ac = new AbortController()
        this.abortPoll = ac
        try {
          const res = await this.doFetch(`api/dsh-aura?since=${since}`, {
            method: 'GET',
            signal: ac.signal,
          })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const data = await res.json()
          if (data && data.ok) {
            since = data.revision || 0
            await this._applyHostSnapshot(data)
          }
        } catch (err) {
          if (ac.signal.aborted || this.disposed) return
          this.networkError = err instanceof Error ? err.message : String(err)
          this._emit()
          await new Promise(r => setTimeout(r, 2500))
        }
      }
    }
    void loop()
  }

  async sendAction(payload) {
    const res = await this.doFetch('api/dsh-aura', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const data = await res.json()
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || `HTTP ${res.status}`)
    }
    await this._applyHostSnapshot(data)
    return data
  }

  async pairWebHid() {
    const driverId = this.hostSnapshot?.config?.driverId || 'auto'
    const filters = this.registry.webHidFilters(driverId)
    const count = await requestWebHidAuthorization(filters)
    if (count > 0 && this._shouldRunWebHid()) {
      await this.webController.scanNow()
      this._emit()
    }
    return count
  }

  getViewState() {
    return {
      hostSnapshot: this.hostSnapshot,
      webSnapshot: this.webController.snapshot(),
      webHidSupport: this.webHidSupport,
      networkError: this.networkError,
    }
  }
}

function AuraSectionIcon({ size = 16 } = {}) {
  return h('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    'aria-hidden': 'true',
  },
  h('rect', { x: 1.5, y: 3, width: 13, height: 3, rx: 1.5, stroke: 'currentColor', strokeWidth: 1.3 }),
  h('rect', { x: 1.5, y: 8, width: 13, height: 5.5, rx: 1.5, stroke: 'currentColor', strokeWidth: 1.3 }),
  h('circle', { cx: 4.5, cy: 10.75, r: 0.8, fill: 'currentColor' }),
  h('circle', { cx: 8, cy: 10.75, r: 0.8, fill: 'currentColor' }),
  h('circle', { cx: 11.5, cy: 10.75, r: 0.8, fill: 'currentColor' }))
}

function createAuraSettingsPage(store, t) {
  return function AuraSettingsPage() {
    const [, forceRender] = React.useState(0)
    const [draftBrightness, setDraftBrightness] = React.useState(null)
    const [localPreview, setLocalPreview] = React.useState(null)
    const [uiError, setUiError] = React.useState(null)
    const [copiedUdev, setCopiedUdev] = React.useState(false)
    const [animClock, setAnimClock] = React.useState(() => Date.now() / 1000)
    const hostProgramRef = React.useRef(createProgram(Date.now()))
    const flowClockRef = React.useRef({ phase: 0, lastMs: 0 })

    React.useEffect(() => store.subscribe(() => forceRender(n => n + 1)), [])
    React.useEffect(() => {
      if (typeof requestAnimationFrame !== 'function') {
        const id = setInterval(() => setAnimClock(Date.now() / 1000), 33)
        return () => clearInterval(id)
      }
      let rafId = 0
      const step = () => {
        setAnimClock(Date.now() / 1000)
        rafId = requestAnimationFrame(step)
      }
      rafId = requestAnimationFrame(step)
      return () => cancelAnimationFrame(rafId)
    }, [])

    const { hostSnapshot, webSnapshot, webHidSupport, networkError } = store.getViewState()
    const cfg = hostSnapshot?.config || {
      enabled: true,
      transportMode: 'auto',
      zones: ['ambient'],
      brightness: 75,
      fps: 45,
      colorMode: 'auto',
      motion: 'auto',
      singleColor: '',
      blinkScale: 1,
      breathScale: 1,
      flowScale: 1,
      flashScale: 1,
    }
    const nowMs = animClock * 1000
    const effectiveBrightness = draftBrightness !== null ? draftBrightness : cfg.brightness

    const hostConnected = Boolean(hostSnapshot?.host?.connected)
    const hostDetected = Boolean(hostSnapshot?.host?.detected) || hostConnected
    const webConnected = Boolean(webSnapshot?.connected)
    const webDetected = Boolean(webSnapshot?.detected) || webConnected
    const hostOwns = hostDetected && cfg.transportMode !== 'webhid'
    const vendorYield = (hostOwns ? hostSnapshot?.host?.vendorYield : webSnapshot?.vendorYield) || null
    const permissionBlocked = Boolean(hostSnapshot?.host?.udev)
    const isReady = cfg.enabled && !vendorYield && !permissionBlocked
      && (hostOwns || (webDetected && cfg.transportMode !== 'host'))

    let statusLabel = t('channelStandby')
    if (!cfg.enabled) statusLabel = t('channelPaused')
    else if (permissionBlocked) statusLabel = t('channelPermission')
    else if (vendorYield) statusLabel = t('channelVendorHost')
    else if (hostOwns) statusLabel = hostConnected ? t('channelHost') : t('channelHostIdle')
    else if (webDetected && cfg.transportMode !== 'host') statusLabel = webConnected ? t('channelWebHidActive') : t('channelWebHidIdle')

    const activeDevices = hostOwns
      ? (hostSnapshot?.host?.devices || [])
      : (webSnapshot?.devices || [])
    const activeDevice = activeDevices[0] || null
    const driver = activeDevice?.driverId ? store.registry.get(activeDevice.driverId) : null
    const resolved = resolvePresentation({
      capabilities: driver?.capabilities || { color: true, layout: 'area' },
      presentation: driver?.presentation,
      config: cfg,
    })
    const stripOptions = {
      ...resolved,
      brightness: effectiveBrightness,
      lampCount: activeDevice?.lampCount || 48,
    }

    const hostProgram = programFromSnapshot(hostSnapshot?.lighting, nowMs, hostProgramRef.current)
    hostProgramRef.current = hostProgram
    const previewActive = Boolean(
      localPreview &&
      nowMs < localPreview.untilMs &&
      programIsLive(localPreview.program, nowMs, stripOptions),
    )
    const activeLocalPreview = previewActive ? localPreview : null
    const displayProgram = activeLocalPreview ? activeLocalPreview.program : hostProgram
    const liveKind = semanticKindFromProgram(displayProgram, nowMs, stripOptions)
    const flowPhase = advanceFlowClock(displayProgram, stripOptions, nowMs, flowClockRef.current)
    const stripRenderOptions = { ...stripOptions, flowPhase, encode: 'srgb' }
    const showStripColor = cfg.enabled || Boolean(activeLocalPreview)
    const previewColors = showStripColor
      ? sampleStrip(displayProgram, 48, nowMs, stripRenderOptions)
      : new Array(48).fill('var(--dsw-alias-bg-layer-1)')

    const runSafe = async (fn) => {
      try {
        setUiError(null)
        await fn()
      } catch (err) {
        setUiError(err instanceof Error ? err.message : String(err))
      }
    }

    const copyUdevCommand = () => {
      const command = hostSnapshot?.host?.udev?.command
      if (!command) return
      void runSafe(async () => {
        if (!navigator.clipboard?.writeText) throw new Error(t('permissionCopyFailed'))
        await navigator.clipboard.writeText(command)
        setCopiedUdev(true)
        setTimeout(() => setCopiedUdev(false), 2000)
      })
    }

    const commitBrightness = () => {
      if (draftBrightness !== null) {
        const val = draftBrightness
        setDraftBrightness(null)
        void runSafe(() => store.sendAction({ action: 'configure', brightness: val }))
      }
    }

    const bothZones = cfg.zones.includes('key') && cfg.zones.includes('ambient')
    const scaleValues = [0.5, 0.75, 1, 1.25, 1.5, 2]
    const scaleRow = (key, title) => {
      const current = Number(cfg[key]) || 1
      const values = scaleValues.includes(current)
        ? scaleValues
        : [...scaleValues, current].sort((a, b) => a - b)
      return h('div', { className: 'dsh-aura-row' },
        h('div', { className: 'dsh-aura-row-text' },
          h('div', { className: 'dsh-aura-row-title' }, t(title)),
        ),
        h('select', {
          className: 'dsh-aura-select',
          value: String(current),
          'aria-label': t(title),
          onChange: e => runSafe(() => store.sendAction({ action: 'configure', [key]: Number(e.target.value) })),
        }, values.map(v => h('option', { key: String(v), value: String(v) }, `${v}×`))),
      )
    }

    const fpsValues = [20, 30, 45, 60]
    const currentFps = Number(cfg.fps) || 45
    const fpsOptions = fpsValues.includes(currentFps)
      ? fpsValues
      : [...fpsValues, currentFps].sort((a, b) => a - b)
    const fpsLabel = (v) => v === 20
      ? t('fps_20')
      : v === 30
        ? t('fps_30')
        : v === 45
          ? t('fps_45')
          : v === 60
            ? t('fps_60')
            : `${v} FPS`

    const previewButtons = [
      { effect: 'streaming', label: t('state_streaming') },
      { effect: 'executing_tool', label: t('state_executing_tool') },
      { effect: 'orchestrating', label: t('state_orchestrating') },
      { effect: 'awaiting_human', label: t('state_awaiting_human') },
      { effect: 'completed', label: t('state_completed') },
      { effect: 'error', label: t('state_error') },
    ]

    return h('div', { className: 'dsh-aura-page' },
      h('div', { className: 'dsh-aura-header' },
        h('h2', { className: 'dsh-aura-title' }, t('title')),
        h('p', { className: 'dsh-aura-subtitle' }, t('subtitle')),
      ),

      h('div', { className: 'dsh-aura-card' },
        h('div', { className: 'dsh-aura-strip-meta' },
          h('span', null, t('previewLabel')),
          h('span', null, `${t('stateLabel')}: ${t('state_' + liveKind) || liveKind}`),
        ),
        h('div', { className: 'dsh-aura-strip', 'aria-hidden': 'true' },
          previewColors.map((color, idx) => h('div', {
            key: idx,
            className: 'dsh-aura-led',
            style: { backgroundColor: color },
          })),
        ),
        h('div', { className: 'dsh-aura-preview-toolbar' },
          h('span', { className: 'dsh-aura-preview-label' }, `${t('testTitle')}:`),
          previewButtons.map(btn => h('button', {
            key: btn.effect,
            type: 'button',
            className: 'dsh-aura-btn',
            'data-active': String(Boolean(activeLocalPreview && activeLocalPreview.kind === btn.effect)),
            onClick: () => {
              const started = Date.now()
              const durationMs = PREVIEW_TEST_MS
              const nextPreview = previewProgram(btn.effect, started)
              if (nextPreview.base && displayProgram.base && nextPreview.base !== displayProgram.base) {
                nextPreview.prevBase = displayProgram.base
                nextPreview.baseChangedAtMs = started
              }
              setLocalPreview({
                kind: btn.effect,
                untilMs: started + durationMs,
                program: nextPreview,
              })
              void runSafe(() => store.sendAction({ action: 'preview', effect: btn.effect, durationMs }))
            },
          }, btn.label)),
          activeLocalPreview
            ? h('button', {
                type: 'button',
                className: 'dsh-aura-btn',
                onClick: () => {
                  setLocalPreview(null)
                  void runSafe(() => store.sendAction({ action: 'clear_preview' }))
                },
              }, t('stopTestBtn'))
            : null,
        ),
        h('div', { className: 'dsh-aura-card-divider' }),
        h('div', { className: 'dsh-aura-status-row' },
          h('div', { className: 'dsh-aura-badge' },
            h('span', {
              className: 'dsh-aura-dot',
              'data-online': String(isReady),
              'data-warn': String(cfg.enabled && !isReady),
            }),
            h('span', null, statusLabel),
          ),
          h('div', { className: 'dsh-aura-btn-group' },
            webHidSupport.supported && cfg.transportMode !== 'host' && (!hostOwns || cfg.transportMode === 'webhid')
              ? h('button', {
                  type: 'button',
                  className: 'dsh-aura-btn',
                  'data-primary': 'true',
                  onClick: () => runSafe(() => store.pairWebHid()),
                }, t('webhidPairBtn'))
              : null,
            h('button', {
              type: 'button',
              className: 'dsh-aura-btn',
              onClick: () => runSafe(async () => {
                await store.sendAction({ action: 'rescan' })
                if (store._shouldRunWebHid()) await store.webController.scanNow()
              }),
            }, t('rescanBtn')),
          ),
        ),
        activeDevices.length > 0
          ? h('div', { className: 'dsh-aura-device-list' },
              activeDevices.map(d => `${d.displayName} (${d.transport === 'ble' ? 'Bluetooth BLE' : (d.productName || 'HID')}, ${d.lampCount} LEDs, ${d.colorMode || 'auto'}/${d.motion || 'auto'})`).join(' · '),
            )
          : null,
        activeDevice?.fallback
          ? h('div', { className: 'dsh-aura-device-list' }, `Fallback: ${activeDevice.fallback}`)
          : null,
        vendorYield
          ? h('div', { className: 'dsh-aura-device-list dsh-aura-vendor-hint' },
              t(vendorYield.reason === 'host-layer-active'
                ? 'vendorHostModeHint'
                : vendorYield.reason === 'profile-unreadable'
                  ? 'vendorProfileHint'
                  : 'vendorModeHint'))
          : null,
        hostSnapshot?.host?.udev
          ? h('div', { className: 'dsh-aura-device-list dsh-aura-permission-hint' },
              h('div', null, t('permissionHint')),
              h('pre', { className: 'dsh-aura-udev-command' }, hostSnapshot.host.udev.command),
              h('div', { className: 'dsh-aura-udev-retry' }, t('permissionRetryHint')),
              h('button', {
                type: 'button',
                className: 'dsh-aura-btn',
                onClick: copyUdevCommand,
              }, copiedUdev ? t('permissionCopied') : t('permissionCopyBtn')),
            )
          : null,
        !webHidSupport.supported && webHidSupport.reason === 'insecure-context' && !hostOwns && cfg.transportMode !== 'host'
          ? h('div', { className: 'dsh-aura-device-list' }, t('insecureHint'))
          : null,
        !webHidSupport.supported && webHidSupport.reason === 'no-webhid-api' && !hostOwns && cfg.transportMode !== 'host'
          ? h('div', { className: 'dsh-aura-device-list' }, t('noWebHidHint'))
          : null,
        cfg.transportMode === 'host' && hostSnapshot && !hostSnapshot.nodeHidReady && !hostSnapshot.ble?.available
          ? h('div', { className: 'dsh-aura-device-list' }, t('noNodeHidHint'))
          : null,
        (uiError || networkError || hostSnapshot?.persist?.error || (permissionBlocked ? null : hostSnapshot?.host?.lastError) || webSnapshot?.lastError)
          ? h('div', {
              className: 'dsh-aura-error',
              title: hostSnapshot?.persist?.error || (permissionBlocked ? '' : hostSnapshot?.host?.lastErrorDetail || ''),
            },
              uiError || networkError || hostSnapshot?.persist?.error || (permissionBlocked ? null : hostSnapshot?.host?.lastError) || webSnapshot?.lastError,
            )
          : null,
      ),

      h('div', { className: 'dsh-aura-row' },
        h('div', { className: 'dsh-aura-row-text' },
          h('div', { className: 'dsh-aura-row-title' }, t('enableTitle')),
          h('div', { className: 'dsh-aura-row-desc' }, t('enableDesc')),
        ),
        h('button', {
          type: 'button',
          role: 'switch',
          className: 'dsh-aura-switch',
          'aria-checked': cfg.enabled,
          'aria-label': t('enableTitle'),
          onClick: () => runSafe(() => store.sendAction({ action: 'configure', enabled: !cfg.enabled })),
        }, h('span', { className: 'dsh-aura-switch-thumb' })),
      ),

      h('div', { className: 'dsh-aura-row' },
        h('div', { className: 'dsh-aura-row-text' },
          h('div', { className: 'dsh-aura-row-title' }, t('transportTitle')),
          h('div', { className: 'dsh-aura-row-desc' }, t('transportDesc')),
        ),
        h('select', {
          className: 'dsh-aura-select',
          value: cfg.transportMode,
          'aria-label': t('transportTitle'),
          onChange: e => runSafe(() => store.sendAction({ action: 'configure', transportMode: e.target.value })),
        },
        h('option', { value: 'auto' }, t('transport_auto')),
        h('option', { value: 'host' }, t('transport_host')),
        h('option', { value: 'webhid' }, t('transport_webhid'))),
      ),

      h('div', { className: 'dsh-aura-row' },
        h('div', { className: 'dsh-aura-row-text' },
          h('div', { className: 'dsh-aura-row-title' }, t('zonesTitle')),
          h('div', { className: 'dsh-aura-row-desc' }, t('zonesDesc')),
        ),
        h('select', {
          className: 'dsh-aura-select',
          value: bothZones ? 'both' : 'ambient',
          'aria-label': t('zonesTitle'),
          onChange: e => runSafe(() => store.sendAction({
            action: 'configure',
            zones: e.target.value === 'both' ? ['ambient', 'key'] : ['ambient'],
          })),
        },
        h('option', { value: 'ambient' }, t('zones_ambient')),
        h('option', { value: 'both' }, t('zones_both'))),
      ),

      h('div', { className: 'dsh-aura-row' },
        h('div', { className: 'dsh-aura-row-text' },
          h('div', { className: 'dsh-aura-row-title' }, t('colorModeTitle')),
          h('div', { className: 'dsh-aura-row-desc' }, t('colorModeDesc')),
        ),
        h('select', {
          className: 'dsh-aura-select',
          value: cfg.colorMode || 'auto',
          'aria-label': t('colorModeTitle'),
          onChange: e => runSafe(() => store.sendAction({ action: 'configure', colorMode: e.target.value })),
        },
        h('option', { value: 'auto' }, t('colorMode_auto')),
        h('option', { value: 'single' }, t('colorMode_single')),
        h('option', { value: 'state' }, t('colorMode_state'))),
      ),

      resolved.colorMode === 'single' && resolved.deviceColor
        ? h('div', { className: 'dsh-aura-row' },
            h('div', { className: 'dsh-aura-row-text' },
              h('div', { className: 'dsh-aura-row-title' }, t('singleColorTitle')),
              h('div', { className: 'dsh-aura-row-desc' }, t('singleColorDesc')),
            ),
            h('input', {
              type: 'color',
              className: 'dsh-aura-color',
              value: cfg.singleColor || resolved.singleColor,
              'aria-label': t('singleColorTitle'),
              onChange: e => runSafe(() => store.sendAction({ action: 'configure', singleColor: e.target.value })),
            }),
          )
        : null,

      h('div', { className: 'dsh-aura-row' },
        h('div', { className: 'dsh-aura-row-text' },
          h('div', { className: 'dsh-aura-row-title' }, t('motionTitle')),
          h('div', { className: 'dsh-aura-row-desc' }, t('motionDesc')),
        ),
        h('select', {
          className: 'dsh-aura-select',
          value: cfg.motion || 'auto',
          'aria-label': t('motionTitle'),
          onChange: e => runSafe(() => store.sendAction({ action: 'configure', motion: e.target.value })),
        },
        h('option', { value: 'auto' }, t('motion_auto')),
        h('option', { value: 'steady' }, t('motion_steady')),
        h('option', { value: 'breath' }, t('motion_breath')),
        h('option', { value: 'flow' }, t('motion_flow'))),
      ),

      h('div', { className: 'dsh-aura-row' },
        h('div', { className: 'dsh-aura-row-text' },
          h('div', { className: 'dsh-aura-row-title' }, t('brightnessTitle')),
          h('div', { className: 'dsh-aura-row-desc' }, t('brightnessDesc')),
        ),
        h('div', { className: 'dsh-aura-slider-wrap' },
          h('input', {
            type: 'range',
            min: 5,
            max: 100,
            step: 5,
            className: 'dsh-aura-slider',
            value: effectiveBrightness,
            'aria-label': t('brightnessTitle'),
            onChange: e => setDraftBrightness(Number(e.target.value)),
            onMouseUp: commitBrightness,
            onTouchEnd: commitBrightness,
            onKeyUp: commitBrightness,
            onBlur: commitBrightness,
          }),
          h('span', { className: 'dsh-aura-slider-val' }, `${effectiveBrightness}%`),
        ),
      ),

      h('div', { className: 'dsh-aura-row' },
        h('div', { className: 'dsh-aura-row-text' },
          h('div', { className: 'dsh-aura-row-title' }, t('fpsTitle')),
          h('div', { className: 'dsh-aura-row-desc' }, t('fpsDesc')),
        ),
        h('select', {
          className: 'dsh-aura-select',
          value: String(currentFps),
          'aria-label': t('fpsTitle'),
          onChange: e => runSafe(() => store.sendAction({ action: 'configure', fps: Number(e.target.value) })),
        },
        fpsOptions.map(v => h('option', { key: String(v), value: String(v) }, fpsLabel(v)))),
      ),

      h('div', { className: 'dsh-aura-row' },
        h('div', { className: 'dsh-aura-row-text' },
          h('div', { className: 'dsh-aura-row-title' }, t('rhythmTitle')),
          h('div', { className: 'dsh-aura-row-desc' }, t('rhythmDesc')),
        ),
      ),
      scaleRow('blinkScale', 'blinkScale'),
      scaleRow('breathScale', 'breathScale'),
      scaleRow('flowScale', 'flowScale'),
      scaleRow('flashScale', 'flashScale'),

      resolved.colorMode === 'state'
        ? h('div', { className: 'dsh-aura-device-list' }, t('stateColorsNote'))
        : null,
    )
  }
}

export const inject = ['slots', 'locale']

export function apply(ctx) {
  ctx.effect(() => {
    const offZh = ctx.locale.register(NS, 'zh', DICT_ZH)
    const offEn = ctx.locale.register(NS, 'en', DICT_EN)
    return () => { offZh(); offEn() }
  }, 'dsh-aura: locale')

  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {}
    const styleEl = document.createElement('style')
    styleEl.setAttribute('data-dsh-aura', 'true')
    styleEl.textContent = STYLES
    document.head.appendChild(styleEl)
    return () => { styleEl.remove() }
  }, 'dsh-aura: styles')

  const store = new ClientAuraStore()
  ctx.effect(() => {
    store.start()
    return () => { void store.dispose() }
  }, 'dsh-aura: store')

  const t = ctx.locale.bind(NS)
  const AuraSettingsPage = createAuraSettingsPage(store, t)

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'dsh-aura',
    order: 65,
    label: () => t('nav'),
    locale: NS,
  }, AuraSettingsPage))

  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon',
    id: 'dsh-aura',
  }, AuraSectionIcon))
}
