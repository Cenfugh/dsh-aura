/**
 * Public entry for `dsh-aura/core`: zero-DSH, zero-DOM, zero-Node-API core SDK.
 */
export { crc16CcittFalse } from './crc16.js'
export {
  LINUX_UDEV_RULE_PATH,
  LINUX_UDEV_GROUP,
  isPermissionDeniedError,
  buildUdevRuleLines,
  buildUdevInstallScript,
  buildLinuxUdevHint,
} from './hid-access.js'
export {
  COLOR_MODES,
  MOTIONS,
  BASE_STATES,
  PROGRAM_VERSION,
  LIGHTING_REVISION,
  BASE_CROSSFADE_MS,
  SRGB_GAMMA,
  srgbByte,
  TONES,
  BASE_TO_KIND,
  TONE_TO_STATE,
  PRESENTATION_DEFAULTS,
  mergePresentation,
  parseHexColor,
  resolvePresentation,
  createProgram,
  advanceFlowClock,
  previewProgram,
  programFromSnapshot,
  flashDurationMs,
  endingDurationMs,
  renderProgram,
  sampleStrip,
  programIsLive,
  programIsSettling,
  baseTransitionActive,
  programNeedsAnimation,
  snapshotFromProgram,
  semanticKindFromProgram,
  steadyFps,
} from './lighting.js'
export { AuraController } from './controller.js'
export {
  DriverRegistry,
  createDefaultDriverRegistry,
} from './drivers/registry.js'
export {
  MELGEEK_RAW_USAGE_PAGE,
  MELGEEK_RAW_USAGE,
  MELGEEK_REPORT_BYTES,
  MELGEEK_MAX_PAYLOAD,
  MELGEEK_LAMPS_PER_PACKET,
  encodeMelgeekPacket,
  parseMelgeekWirelessAck,
  encodeMelgeekColorChunks,
  createMelgeekHiveDriver,
} from './drivers/melgeek-hive.js'
export {
  VIA_RAW_USAGE_PAGE,
  VIA_RAW_USAGE,
  VIA_REPORT_BYTES,
  rgbToViaHsv,
  encodeViaRgbSet,
  createQmkViaDriver,
} from './drivers/qmk-via.js'
export {
  LOGITECH_VENDOR_ID,
  LOGITECH_PRO_X_TKL_RAPID_PID,
  HIDPP_USAGE_PAGE,
  HIDPP_USAGE,
  HIDPP_USAGE_LONG,
  HIDPP_SHORT_REPORT_ID,
  HIDPP_LONG_REPORT_ID,
  HIDPP_FEATURE_RGB_EFFECTS,
  HIDPP_FEATURE_PROFILE_MANAGEMENT,
  HIDPP_MODE_HOST,
  HIDPP_MODE_FIRMWARE,
  encodeHidppPayload,
  normalizeHidppReport,
  createLogitechHidppDriver,
} from './drivers/logitech-hidpp.js'
