/**
 * HID access-failure helpers shared by the Host controller, the Settings page,
 * the `aura_control` status renderer, and the CLI installer.
 *
 * Linux creates `/dev/hidraw*` nodes root-only by default, so a lighting tool
 * that runs as the desktop user can enumerate a keyboard but not open its HID++
 * vendor collection.  Aura cannot elevate itself, so it classifies the failure,
 * scopes a udev rule to the vendor collection's USB interface, and hands the
 * user a copy-paste installer.  Scoping matters: the keyboard's input
 * collections must stay root-only, or a group-readable key node becomes a
 * keylogger.
 */

export const LINUX_UDEV_RULE_PATH = '/etc/udev/rules.d/70-dsh-aura.rules'
export const LINUX_UDEV_GROUP = 'plugdev'

const PERMISSION_ERROR_PATTERN = /permission denied|operation not permitted|\bEACCES\b|\bEPERM\b|access is denied/i
const SAFE_GROUP_PATTERN = /^[a-z_][a-z0-9_-]*$/i

/**
 * True when a HID open/write failure is an OS permission denial (as opposed to
 * a busy device, a sleep timeout, or a protocol error).
 * @param {unknown} error
 */
export function isPermissionDeniedError(error) {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  return PERMISSION_ERROR_PATTERN.test(raw)
}

function hexPad(value, width) {
  return (Number(value) >>> 0).toString(16).padStart(width, '0')
}

/**
 * One identity+permission rule pair per unique vendor/product/interface triple.
 *
 * udev's ATTRS lookup is "sticky": every ATTRS token in a single rule must
 * resolve at the same sysfs level.  `idVendor`/`idProduct` live on the USB
 * device while `bInterfaceNumber` lives on its interface child, so combining
 * them in one rule never matches.  Emit an ENV marker from the USB-device level
 * first, then scope the permission rule with the marker plus the single
 * interface attribute.
 *
 * The interface condition is only emitted when the descriptor carries a real
 * USB interface number; without one the permission rule covers the whole
 * device (still vendor/product scoped) rather than denying access.
 *
 * @param {Array<{ vendorId?: number, productId?: number, interfaceNumber?: number }>} descriptors
 * @param {{ group?: string }} [options]
 * @returns {string[]}
 */
export function buildUdevRuleLines(descriptors, { group = LINUX_UDEV_GROUP } = {}) {
  const safeGroup = SAFE_GROUP_PATTERN.test(String(group ?? '')) ? group : LINUX_UDEV_GROUP
  const lines = []
  const seen = new Set()
  const markers = new Set()
  for (const descriptor of Array.isArray(descriptors) ? descriptors : []) {
    if (!descriptor) continue
    const vendorId = Number(descriptor.vendorId)
    const productId = Number(descriptor.productId)
    if (!Number.isInteger(vendorId) || !Number.isInteger(productId) || vendorId <= 0 || productId <= 0) continue
    const iface = Number(descriptor.interfaceNumber)
    const ifaceText = Number.isInteger(iface) && iface >= 0 ? hexPad(iface, 2) : ''
    const key = `${vendorId}:${productId}:${ifaceText}`
    if (seen.has(key)) continue
    seen.add(key)

    const vendor = hexPad(vendorId, 4)
    const product = hexPad(productId, 4)
    const marker = `DSH_AURA_DEV_${vendor.toUpperCase()}_${product.toUpperCase()}`
    if (!markers.has(marker)) {
      markers.add(marker)
      lines.push(
        `SUBSYSTEM=="hidraw", ATTRS{idVendor}=="${vendor}", `
        + `ATTRS{idProduct}=="${product}", ENV{${marker}}="1"`,
      )
    }
    const ifaceCondition = ifaceText ? `, ATTRS{bInterfaceNumber}=="${ifaceText}"` : ''
    lines.push(
      `SUBSYSTEM=="hidraw", ENV{${marker}}=="1"${ifaceCondition}, `
      + `MODE="0660", GROUP="${safeGroup}", TAG+="uaccess"`,
    )
  }
  return lines
}

/**
 * Ready-to-paste shell commands that install the rule and reload udev.
 * Returns an empty string when no descriptor qualifies.
 *
 * @param {Array<{ vendorId?: number, productId?: number, interfaceNumber?: number }>} descriptors
 * @param {{ group?: string, rulePath?: string }} [options]
 */
export function buildUdevInstallScript(descriptors, { group = LINUX_UDEV_GROUP, rulePath = LINUX_UDEV_RULE_PATH } = {}) {
  const lines = buildUdevRuleLines(descriptors, { group })
  if (lines.length === 0) return ''
  return [
    `sudo tee ${rulePath} >/dev/null <<'EOF'`,
    ...lines,
    'EOF',
    'sudo udevadm control --reload-rules',
    'sudo udevadm trigger --subsystem-match=hidraw --action=change',
    'sudo udevadm settle --timeout=5',
    // A udev worker forked before the reload can evaluate the previous rule set
    // for the first change event; retrigger once so the rule reliably applies.
    'sudo udevadm trigger --subsystem-match=hidraw --action=change',
    'sudo udevadm settle --timeout=5',
    'ls -l /dev/hidraw*',
  ].join('\n')
}

/**
 * Host-facing hint for a snapshot whose supported device could not be opened.
 * Linux-only: other platforms have their own permission models (macOS Input
 * Monitoring, Windows HID sharing) and must not be told to install a udev rule.
 *
 * @param {{ lastErrorCode?: string|null, permissionBlocked?: Array<{ descriptor?: any }> }} hostSnapshot
 * @param {string} platform - `process.platform` of the Host
 * @returns {{ command: string } | null}
 */
export function buildLinuxUdevHint(hostSnapshot, platform) {
  if (platform !== 'linux') return null
  if (hostSnapshot?.lastErrorCode !== 'permission-denied') return null
  const blocked = Array.isArray(hostSnapshot.permissionBlocked) ? hostSnapshot.permissionBlocked : []
  const descriptors = blocked.map(entry => entry?.descriptor).filter(Boolean)
  if (descriptors.length === 0) return null
  const command = buildUdevInstallScript(descriptors)
  return command ? { command } : null
}
