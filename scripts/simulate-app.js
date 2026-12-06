/* Browser controller for the dsh-aura simulation console. */
/* global AuraLighting */
(function () {
  'use strict'

  var L = window.AuraLighting
  var DATA = JSON.parse(document.getElementById('report-data').textContent)
  if (!L) {
    var fatal = document.getElementById('effective-note')
    if (fatal) {
      fatal.textContent = '浏览器灯光渲染器加载失败，请重新生成报告。'
      fatal.classList.add('warn')
    }
    return
  }
  var typeMap = {}
  DATA.lampTypes.forEach(function (type) { typeMap[type.id] = type })
  var deviceMap = {}
  ;(DATA.devicePresets || []).forEach(function (device) { deviceMap[device.id] = device })

  var COLOR_LABEL = { state: '状态色', single: '单色' }
  var MOTION_LABEL = { steady: '常亮', breath: '呼吸', flow: '流动' }

  var settings = normalize(Object.assign({}, DATA.defaults))
  var selectedScenarioId = ''
  var selectedVariantId = ''
  var player = null
  var reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches

  function num(value, fallback) {
    var number = Number(value)
    return Number.isFinite(number) ? number : fallback
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value))
  }

  function normalize(input) {
    var deviceId = deviceMap[input.device] ? input.device : 'generic'
    var preset = deviceMap[deviceId]
    var typeId = preset && preset.id !== 'generic'
      ? preset.type
      : (typeMap[input.type] ? input.type : DATA.lampTypes[0].id)
    var type = typeMap[typeId]
    var requestedCount = num(input.stripCount, type.defaultCount)
    var stripCount = typeId === 'strip'
      ? (type.counts.indexOf(requestedCount) >= 0 ? requestedCount : type.defaultCount)
      : (requestedCount >= 2 ? requestedCount : DATA.defaults.stripCount)
    if (preset && preset.id !== 'generic' && preset.type === 'strip') stripCount = preset.lamps.length
    var colorMode = input.colorMode === 'single' ? 'single' : 'state'
    var motion = ['steady', 'breath', 'flow'].indexOf(input.motion) >= 0 ? input.motion : 'steady'
    if (typeId === 'mono') colorMode = 'single'
    if (typeId !== 'strip' && motion === 'flow') motion = 'breath'
    return {
      device: deviceId,
      type: typeId,
      stripCount: stripCount,
      colorMode: colorMode,
      motion: motion,
      brightness: clamp(num(input.brightness, DATA.defaults.brightness), 0, 100),
      singleColor: typeof input.singleColor === 'string' && /^#[0-9a-f]{6}$/i.test(input.singleColor)
        ? input.singleColor
        : DATA.defaults.singleColor,
      blinkScale: clamp(num(input.blinkScale, 1), 0.5, 2),
      breathScale: clamp(num(input.breathScale, 1), 0.5, 2),
      flowScale: clamp(num(input.flowScale, 1), 0.5, 2),
      flashScale: clamp(num(input.flashScale, 1), 0.5, 2)
    }
  }

  function lampsFor(typeId, count) {
    if (typeId !== 'strip') return [{ id: 0, zone: 'ambient', u: 0.5, v: 0.5 }]
    var total = clamp(Math.round(count), 2, 512)
    var lamps = []
    for (var index = 0; index < total; index++) {
      lamps.push({ id: index, zone: 'ambient', u: total > 1 ? index / (total - 1) : 0.5, v: 0.5 })
    }
    return lamps
  }

  function resolveFor(current) {
    var preset = deviceMap[current.device]
    var generic = !preset || preset.id === 'generic'
    var type = typeMap[generic ? current.type : preset.type]
    var lamps = generic ? lampsFor(current.type, current.stripCount) : preset.lamps
    var resolved = L.resolvePresentation({
      capabilities: generic ? type.capabilities : preset.capabilities,
      presentation: generic ? null : preset.presentation,
      config: current
    })
    return {
      type: type,
      device: preset,
      lamps: lamps,
      resolved: resolved,
      options: Object.assign({}, resolved, {
        brightness: current.brightness,
        lampCount: lamps.length
      })
    }
  }

  function programAt(programs, timeMs) {
    var current = programs[0]
    for (var index = 0; index < programs.length; index++) {
      if (programs[index].at <= timeMs) current = programs[index]
      else break
    }
    return current ? current.program : null
  }

  function cueAt(programs, timeMs) {
    var current = programs[0]
    for (var index = 0; index < programs.length; index++) {
      if (programs[index].at <= timeMs) current = programs[index]
      else break
    }
    return current || null
  }

  function formatTime(ms) {
    return (ms / 1000).toFixed(2) + 's'
  }

  // Renderer bytes are linear PWM levels (what an LED driver receives). The
  // canvas is sRGB, so painting them raw under-reports dim states by ~gamma 2.2.
  // Encode them with the shared core helper so every preview matches the hardware.
  function srgbByte(value) {
    return L.srgbByte(value)
  }

  function rgbString(buffer, offset) {
    return 'rgb(' + srgbByte(buffer[offset]) + ',' + srgbByte(buffer[offset + 1]) + ',' + srgbByte(buffer[offset + 2]) + ')'
  }

  function roundRect(context, x, y, width, height, radius) {
    var r = Math.min(radius, width / 2, height / 2)
    context.beginPath()
    context.moveTo(x + r, y)
    context.arcTo(x + width, y, x + width, y + height, r)
    context.arcTo(x + width, y + height, x, y + height, r)
    context.arcTo(x, y + height, x, y, r)
    context.arcTo(x, y, x + width, y, r)
    context.closePath()
  }

  function StagePlayer() {
    this.canvas = document.getElementById('stage-canvas')
    this.context = this.canvas.getContext('2d')
    this.playButton = document.getElementById('stage-play')
    this.slider = document.getElementById('stage-slider')
    this.timeLabel = document.getElementById('stage-time')
    this.stateLabel = document.getElementById('stage-state')
    this.kindLabel = document.getElementById('stage-kind')
    this.cueHost = document.getElementById('stage-cues')

    this.variant = null
    this.options = null
    this.resolved = null
    this.lamps = []
    this.buffer = null
    this.cueButtons = []
    this.time = 0
    this.playing = false
    this.raf = 0
    this.speed = 1
    this.flowClock = { phase: 0, lastMs: -1 }

    var self = this
    this.playButton.addEventListener('click', function () {
      if (self.playing) self.pause()
      else self.play()
    })
    this.slider.addEventListener('input', function () {
      self.pause()
      self.seek(num(self.slider.value, 0) * 1000)
    })
  }

  StagePlayer.prototype.resetClock = function () {
    this.flowClock = { phase: 0, lastMs: this.time > 0 ? this.time : -1 }
  }

  StagePlayer.prototype.setRender = function (lamps, options, resolved) {
    this.lamps = lamps
    this.options = options
    this.resolved = resolved
    var needed = lamps.length * 3
    if (!this.buffer || this.buffer.length !== needed) this.buffer = new Uint8Array(needed)
    else this.buffer.fill(0)
    this.render()
  }

  StagePlayer.prototype.setVariant = function (variant) {
    var wasPlaying = this.playing
    this.pause()
    this.variant = variant
    this.time = Math.min(variant.durationMs, Math.max(0, variant.posterMs || 0))
    this.slider.max = (variant.durationMs / 1000).toFixed(2)
    this.resetClock()
    this.buildCues()
    this.render()
    if (wasPlaying) this.play()
  }

  StagePlayer.prototype.buildCues = function () {
    var self = this
    this.cueHost.innerHTML = ''
    this.cueButtons = []
    if (!this.variant) return
    this.variant.programs.forEach(function (entry) {
      var button = document.createElement('button')
      button.type = 'button'
      button.dataset.at = String(entry.at)
      button.textContent = entry.label + ' ' + formatTime(entry.at)
      button.addEventListener('click', function () {
        self.pause()
        self.seek(entry.at)
      })
      self.cueHost.appendChild(button)
      self.cueButtons.push(button)
    })
  }

  StagePlayer.prototype.render = function () {
    if (!this.variant || !this.buffer || !this.options) return
    var program = programAt(this.variant.programs, this.time)
    var flowPhase = L.advanceFlowClock(program, this.options, this.time, this.flowClock)
    var renderOptions = Object.assign({}, this.options, { flowPhase: flowPhase })
    L.renderProgram(program, this.lamps, this.time, renderOptions, this.buffer)
    this.draw()

    this.slider.value = (this.time / 1000).toFixed(2)
    this.timeLabel.textContent = formatTime(this.time)
    var cue = cueAt(this.variant.programs, this.time)
    this.stateLabel.textContent = cue ? cue.label : '—'
    this.kindLabel.textContent = this.resolved
      ? COLOR_LABEL[this.resolved.colorMode] + ' · ' + MOTION_LABEL[this.resolved.motion]
      : ''
    if (cue) {
      this.cueButtons.forEach(function (button) {
        button.classList.toggle('active', Number(button.dataset.at) === cue.at)
      })
    }
  }

  StagePlayer.prototype.draw = function () {
    var width = this.canvas.width
    var height = this.canvas.height
    var context = this.context
    context.clearRect(0, 0, width, height)
    context.fillStyle = '#04060a'
    context.fillRect(0, 0, width, height)

    var count = this.lamps.length
    if (count === 1) {
      var r = srgbByte(this.buffer[0])
      var g = srgbByte(this.buffer[1])
      var b = srgbByte(this.buffer[2])
      var cx = width / 2
      var cy = height / 2
      var radius = Math.min(width, height) * 0.24
      var glow = context.createRadialGradient(cx, cy, 0, cx, cy, radius * 2.4)
      glow.addColorStop(0, 'rgba(' + r + ',' + g + ',' + b + ',0.92)')
      glow.addColorStop(0.36, 'rgba(' + r + ',' + g + ',' + b + ',0.32)')
      glow.addColorStop(1, 'rgba(' + r + ',' + g + ',' + b + ',0)')
      context.fillStyle = glow
      context.fillRect(0, 0, width, height)
      context.beginPath()
      context.arc(cx, cy, radius, 0, Math.PI * 2)
      context.fillStyle = rgbString(this.buffer, 0)
      context.fill()
      context.strokeStyle = 'rgba(255,255,255,.14)'
      context.lineWidth = 1.5
      context.stroke()
      return
    }

    var pad = 46
    var padY = 26
    var usable = width - pad * 2
    var usableH = height - padY * 2
    var rowCounts = {}
    this.lamps.forEach(function (lamp) {
      var key = String(lamp.v)
      rowCounts[key] = (rowCounts[key] || 0) + 1
    })
    var rowKeys = Object.keys(rowCounts)
    var maxRow = 1
    rowKeys.forEach(function (key) { maxRow = Math.max(maxRow, rowCounts[key]) })
    var size = Math.min(18, Math.max(4, usable / maxRow * 0.62))

    context.fillStyle = '#0a1018'
    rowKeys.forEach(function (key) {
      var y = padY + (1 - Number(key)) * usableH
      roundRect(context, pad - 16, y - 18, usable + 32, 36, 18)
      context.fill()
    })

    for (var index = 0; index < count; index++) {
      var lamp = this.lamps[index]
      var x = pad + lamp.u * usable
      var y = padY + (1 - lamp.v) * usableH
      var offset = index * 3
      var color = rgbString(this.buffer, offset)

      context.globalAlpha = 0.16
      context.fillStyle = color
      roundRect(context, x - size * 1.7, y - size * 1.9, size * 3.4, size * 3.8, size)
      context.fill()

      context.globalAlpha = 1
      context.fillStyle = color
      roundRect(context, x - size / 2, y - size / 2, size, size, size * 0.34)
      context.fill()
    }
    context.globalAlpha = 1
  }

  StagePlayer.prototype.play = function () {
    if (this.playing || !this.variant || !this.buffer) return
    this.playing = true
    this.playButton.textContent = 'II'
    this.base = this.time >= this.variant.durationMs ? 0 : this.time
    this.anchor = performance.now()
    var self = this
    var tick = function (now) {
      if (!self.playing) return
      var time = self.base + (now - self.anchor) * self.speed
      if (time >= self.variant.durationMs) {
        time = 0
        self.base = 0
        self.anchor = now
        self.resetClock()
      }
      self.time = time
      self.render()
      self.raf = requestAnimationFrame(tick)
    }
    this.raf = requestAnimationFrame(tick)
  }

  StagePlayer.prototype.pause = function () {
    if (!this.playing) return
    this.playing = false
    this.playButton.textContent = '▶'
    cancelAnimationFrame(this.raf)
  }

  StagePlayer.prototype.seek = function (ms) {
    if (!this.variant) return
    this.time = clamp(ms, 0, this.variant.durationMs)
    this.resetClock()
    this.render()
  }

  StagePlayer.prototype.setSpeed = function (speed) {
    this.speed = speed
    if (this.playing) {
      this.base = this.time
      this.anchor = performance.now()
    }
  }

  // -------------------------------------------------------------------------
  // Settings deck
  // -------------------------------------------------------------------------

  var elements = {
    target: document.getElementById('preview-target'),
    stripCountGroup: document.getElementById('strip-count-group'),
    stripCount: document.getElementById('strip-count'),
    colorMode: document.getElementById('color-mode'),
    motion: document.getElementById('motion'),
    brightness: document.getElementById('brightness'),
    brightnessValue: document.getElementById('brightness-value'),
    singleColor: document.getElementById('single-color'),
    scaleBlink: document.getElementById('scale-blink'),
    scaleBlinkValue: document.getElementById('scale-blink-value'),
    scaleBreath: document.getElementById('scale-breath'),
    scaleBreathValue: document.getElementById('scale-breath-value'),
    scaleFlow: document.getElementById('scale-flow'),
    scaleFlowValue: document.getElementById('scale-flow-value'),
    scaleFlash: document.getElementById('scale-flash'),
    scaleFlashValue: document.getElementById('scale-flash-value'),
    effective: document.getElementById('effective-note'),
    scenarioTabs: document.getElementById('scenario-tabs'),
    variantPills: document.getElementById('variant-pills'),
    stageTitle: document.getElementById('stage-title'),
    stageDesc: document.getElementById('stage-desc'),
    stageBadges: document.getElementById('stage-badges'),
    speed: document.getElementById('speed')
  }

  function setSegmentActive(container, attribute, value) {
    Array.prototype.forEach.call(container.querySelectorAll('[' + attribute + ']'), function (button) {
      button.classList.toggle('active', button.getAttribute(attribute) === value)
    })
  }

  function syncControls() {
    elements.target.value = settings.device === 'generic'
      ? 'type:' + settings.type
      : settings.device
    setSegmentActive(elements.colorMode, 'data-value', settings.colorMode)
    setSegmentActive(elements.motion, 'data-value', settings.motion)

    var strip = settings.type === 'strip' && settings.device === 'generic'
    elements.stripCountGroup.classList.toggle('hidden', !strip)
    elements.stripCount.value = String(settings.stripCount)
    elements.stripCount.disabled = !strip

    elements.brightness.value = String(settings.brightness)
    elements.brightnessValue.textContent = Math.round(settings.brightness) + '%'
    elements.singleColor.value = settings.singleColor
    elements.singleColor.disabled = settings.type === 'mono' || settings.colorMode !== 'single'
    elements.singleColor.title = settings.type === 'mono'
      ? '单色灯珠只使用亮度，颜色会被忽略'
      : settings.colorMode !== 'single'
        ? '单色只在「单色」显示模式下生效'
        : ''

    elements.scaleBlink.value = String(settings.blinkScale)
    elements.scaleBlinkValue.textContent = settings.blinkScale.toFixed(1) + '×'
    elements.scaleBreath.value = String(settings.breathScale)
    elements.scaleBreathValue.textContent = settings.breathScale.toFixed(1) + '×'
    elements.scaleFlow.value = String(settings.flowScale)
    elements.scaleFlowValue.textContent = settings.flowScale.toFixed(1) + '×'
    elements.scaleFlash.value = String(settings.flashScale)
    elements.scaleFlashValue.textContent = settings.flashScale.toFixed(1) + '×'

    var stateButton = elements.colorMode.querySelector('[data-value="state"]')
    if (stateButton) stateButton.disabled = settings.type === 'mono'
    var flowButton = elements.motion.querySelector('[data-value="flow"]')
    if (flowButton) flowButton.disabled = settings.type !== 'strip'
  }

  function updateBadges() {
    var type = typeMap[settings.type]
    var device = deviceMap[settings.device]
    var lamps = player.lamps.length
    var resolved = player.resolved
    var badges = [
      device && device.id !== 'generic' ? device.label : type.label,
      lamps + ' 颗',
      resolved ? COLOR_LABEL[resolved.colorMode] : COLOR_LABEL[settings.colorMode],
      resolved ? MOTION_LABEL[resolved.motion] : MOTION_LABEL[settings.motion],
      Math.round(settings.brightness) + '%'
    ]
    elements.stageBadges.innerHTML = ''
    badges.forEach(function (text) {
      var span = document.createElement('span')
      span.textContent = text
      elements.stageBadges.appendChild(span)
    })
  }

  function applySettings() {
    var previous = {
      type: settings.type,
      colorMode: settings.colorMode,
      motion: settings.motion
    }
    settings = normalize(settings)

    var notes = []
    if (previous.colorMode === 'state' && settings.colorMode === 'single' && settings.type === 'mono') {
      notes.push('状态色已自动切到单色亮度')
    }
    if (previous.motion === 'flow' && settings.motion !== 'flow') {
      notes.push('点光源不支持流动，已切到呼吸')
    }

    var resolved = resolveFor(settings)
    player.setRender(resolved.lamps, resolved.options, resolved.resolved)
    syncControls()
    updateBadges()

    elements.effective.textContent = notes.join('；')
    elements.effective.classList.toggle('warn', notes.length > 0)
    elements.effective.classList.toggle('hidden', notes.length === 0)
  }

  // -------------------------------------------------------------------------
  // Scenario switching
  // -------------------------------------------------------------------------

  var scenarioMap = {}
  DATA.scenarios.forEach(function (scenario) { scenarioMap[scenario.id] = scenario })

  function buildScenarioTabs() {
    elements.scenarioTabs.innerHTML = ''
    DATA.scenarios.forEach(function (scenario) {
      var button = document.createElement('button')
      button.type = 'button'
      button.dataset.scenario = scenario.id
      button.textContent = scenario.title
      button.addEventListener('click', function () {
        selectScenario(scenario.id)
      })
      elements.scenarioTabs.appendChild(button)
    })
  }

  function specActiveScenario() {
    setSegmentActive(elements.scenarioTabs, 'data-scenario', selectedScenarioId)
  }

  function renderVariantPills(scenario) {
    elements.variantPills.innerHTML = ''
    if (!scenario || scenario.variants.length <= 1) {
      elements.variantPills.classList.add('hidden')
      return
    }
    elements.variantPills.classList.remove('hidden')
    scenario.variants.forEach(function (variant) {
      var button = document.createElement('button')
      button.type = 'button'
      button.dataset.variant = variant.id
      button.textContent = variant.label
      button.addEventListener('click', function () {
        selectedVariantId = variant.id
        applyVariant()
      })
      elements.variantPills.appendChild(button)
    })
  }

  function updateStageHeader() {
    var scenario = scenarioMap[selectedScenarioId]
    if (!scenario) return
    elements.stageTitle.textContent = scenario.title
    elements.stageDesc.textContent = scenario.description
    setSegmentActive(elements.variantPills, 'data-variant', selectedVariantId)
  }

  function applyVariant() {
    var scenario = scenarioMap[selectedScenarioId]
    if (!scenario) return
    var variant = scenario.variants.find(function (item) { return item.id === selectedVariantId })
      || scenario.variants[0]
    selectedVariantId = variant.id
    updateStageHeader()
    player.setVariant(variant)
    updateBadges()
  }

  function selectScenario(id) {
    if (!scenarioMap[id]) return
    selectedScenarioId = id
    selectedVariantId = scenarioMap[id].variants[0].id
    specActiveScenario()
    renderVariantPills(scenarioMap[id])
    updateStageHeader()
    applyVariant()
  }

  // -------------------------------------------------------------------------
  // Wiring
  // -------------------------------------------------------------------------

  elements.target.addEventListener('change', function () {
    var value = elements.target.value
    if (value.indexOf('type:') === 0) {
      settings.device = 'generic'
      settings.type = value.slice(5)
    } else {
      settings.device = value
    }
    applySettings()
  })

  elements.colorMode.addEventListener('click', function (event) {
    var button = event.target.closest('[data-value]')
    if (!button || button.disabled) return
    settings.colorMode = button.dataset.value
    applySettings()
  })

  elements.motion.addEventListener('click', function (event) {
    var button = event.target.closest('[data-value]')
    if (!button || button.disabled) return
    settings.motion = button.dataset.value
    applySettings()
  })

  elements.stripCount.addEventListener('change', function () {
    settings.stripCount = num(elements.stripCount.value, settings.stripCount)
    applySettings()
  })

  elements.brightness.addEventListener('input', function () {
    settings.brightness = num(elements.brightness.value, settings.brightness)
    applySettings()
  })

  elements.singleColor.addEventListener('input', function () {
    settings.singleColor = elements.singleColor.value
    applySettings()
  })

  function bindScale(element, key, output) {
    element.addEventListener('input', function () {
      settings[key] = num(element.value, settings[key])
      output.textContent = settings[key].toFixed(1) + '×'
      applySettings()
    })
  }

  bindScale(elements.scaleBlink, 'blinkScale', elements.scaleBlinkValue)
  bindScale(elements.scaleBreath, 'breathScale', elements.scaleBreathValue)
  bindScale(elements.scaleFlow, 'flowScale', elements.scaleFlowValue)
  bindScale(elements.scaleFlash, 'flashScale', elements.scaleFlashValue)

  elements.speed.addEventListener('change', function () {
    player.setSpeed(num(elements.speed.value, 1))
  })

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) player.pause()
  })

  buildScenarioTabs()
  player = new StagePlayer()
  player.setSpeed(num(elements.speed.value, 1))
  applySettings()
  selectScenario(DATA.scenarios[0].id)
  if (!reducedMotion) player.play()
})()
