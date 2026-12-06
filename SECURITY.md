# Security Policy

## Supported versions

Security fixes are provided for the latest `0.2.x` release. This project is pre-1.0 and older minor versions may not receive fixes.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **Security** tab using **Report a vulnerability** (GitHub Security Advisories). Do not open a public issue for a security report.

## Scope

- `dsh-aura` writes to local Raw HID devices and runs no network listener of its own.
- The `/api/dsh-aura` route is served through DSH's authenticated connection layer and only reads or changes lighting configuration.
- Browser WebHID access requires an explicit user gesture and the browser's device permission.
- The plugin does not record or store typed keystrokes; the wireless driver reads only ACK/control reports from the keyboard's raw HID collection.
- Configuration is stored in the DSH profile; the plugin does not store credentials or write onboard flash.

## Out of scope

- Firmware or protocol bugs in vendor keyboards or receivers.
- Malicious USB devices or a compromised local machine.
- Vulnerabilities in DSH, the browser, Node.js, `node-hid`, or other dependencies; report those upstream.

## Response

Triage and fixes are best-effort. No response-time SLA is offered.
