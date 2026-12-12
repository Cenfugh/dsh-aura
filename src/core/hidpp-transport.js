/**
 * HID++ transport-level constants shared by the Logitech driver and the
 * RawHidPort adapters.
 *
 * The vendor interface carries HID++ over two top-level collections: usage 0x01
 * for short (0x10) reports and usage 0x02 for long (0x11) reports.  macOS/Linux
 * hand both report ids to one handle, while Windows lists each collection as
 * its own device path and rejects a write whose size does not match that
 * collection, so port adapters route by report id and watch both collections
 * for replies.
 */

export const HIDPP_USAGE_PAGE = 0xff00
/** Collection that accepts HID++ short (0x10) output reports. */
export const HIDPP_USAGE_SHORT = 0x01
/** Collection that accepts HID++ long (0x11) output reports (Windows TLC). */
export const HIDPP_USAGE_LONG = 0x02
export const HIDPP_SHORT_REPORT_ID = 0x10
export const HIDPP_LONG_REPORT_ID = 0x11

/** True when `usage` names one of the two HID++ vendor collections. */
export function isHidppUsage(usage) {
  return usage === HIDPP_USAGE_SHORT || usage === HIDPP_USAGE_LONG
}

/** True when a descriptor names one of the two HID++ vendor collections. */
export function isHidppCollection(descriptor) {
  return Boolean(descriptor)
    && descriptor.usagePage === HIDPP_USAGE_PAGE
    && isHidppUsage(descriptor.usage)
}

/** Collection usage that accepts `reportId`: long reports live on usage 0x02. */
export function hidppUsageForReport(reportId) {
  return reportId === HIDPP_LONG_REPORT_ID ? HIDPP_USAGE_LONG : HIDPP_USAGE_SHORT
}
