# dsh-aura

[English](README.en.md) | 中文

**为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）提供免驱的外设氛围灯同步** —— 同时提供独立、零框架的 Raw HID 灯效核心（`dsh-aura/core`）。

[![License: MIT](https://img.shields.io/badge/License-MIT-0969da.svg)](./LICENSE)
[![CI](https://github.com/Cenfugh/dsh-aura/actions/workflows/ci.yml/badge.svg)](https://github.com/Cenfugh/dsh-aura/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-aura.svg)](https://www.npmjs.com/package/dsh-aura)

![dsh-aura 预览](./docs/preview.svg)

---

## 亮点

- **零厂商后台依赖**：直接通过键盘的 Raw HID 集合（`0xFF60:0x61`）在内存中驱动灯效，无需 MelGeek Hive、Razer Synapse 或 OpenRGB 常驻后台，也**不会擦写键盘板载 Flash**。
- **双通道自适应传输（`node-hid` + 浏览器 `WebHID`）**：
  - **本机 Desktop / Web / CLI**：由 `node-hid` 在后台驱动（关闭或最小化浏览器标签页仍然生效）。
  - **macOS 蓝牙（本地开发版 0.2.8-ble.0）**：MADE90 在蓝牙模式下走 CoreBluetooth 厂商 GATT（`0x3854` / `0x3855` / `0x3856`），由 `native/macos/dsh-aura-ble-bridge` 辅助进程驱动；键盘需先通过 macOS 蓝牙配对并连接。Host 本地驱动不依赖浏览器标签页。
  - **远程 SSH Linux Host + 本地浏览器**：当 `dsh --profile web` 运行在远端 Linux 主机并通过 SSH 端口转发访问（`http://127.0.0.1:<port>`）时，Host 只发送语义状态，本地浏览器通过 **WebHID** 直接驱动你桌面上的键盘（使用不受限的 Web Worker 定时器）。
- **干净的板载灯效交还**：空闲时先把灯效淡出到黑色，并保持 HID 句柄一小段时间（`idleHoldMs`，默认 3 秒），以便下一轮对话从淡出状态平滑交叉淡入；随后发送 `0x85: 0x00` 释放硬件，恢复键盘原生板载灯效。
- **可扩展硬件核心（`dsh-aura/core`）**：
  - 设备无关的 **2 × 3 灯效矩阵** —— `colorMode`（`single` / `state`）× `motion`（`steady` / `breath` / `flow`）。同一套语义程序可以渲染到 201 颗灯的矩阵灯箱、灯条或单灯 VIA 键盘。
  - 内置 **MelGeek MADE90** 驱动：2.4GHz 接收器（`0x3854:0x0303`）已通过硬件实测，可独立控制 **201 颗顶部氛围灯**，不影响按键背光。部分固件会在连接模式切换后把同一 MADE90 Raw HID 接口枚举为 `0x303a:0x8360`（按非无线协议驱动，已实测）；它也兼容 macOS 蓝牙 GATT 通道（最多 15 FPS）。通用 **QMK / VIA** RGB Matrix 驱动覆盖其他键盘，但只做到协议层支持，未做硬件实测。
  - 内置 **Logitech G PRO X TKL RAPID** 驱动（`0x046D:0xC35B`，HID++ 2.0）：整键盘固件常亮/呼吸状态灯（状态色 + 速度），macOS 与 Windows 均已通过真机 smoke；只在键盘板载模式接管，释放时用 fn9 恢复板载光效，host 灯光层被占用（G HUB 或其他进程）时会跳过并提示，不要求退出 G HUB。
  - 新设备只需声明 `color` / `motions` / `flowStyles` / 灯区、灯珠几何和呈现默认值，不需要写状态机。

---

## 兼容性

| 组件 | 支持 / 验证状态 |
| :--- | :--- |
| DSH | `>=0.2.2-rc.1 <0.3.0`；硬件实测 `0.2.2-rc.5`；`0.2.2-rc.1` 已按插件用到的接口核对 |
| Node（DSH Host） | `>=24.9.0`（DSH 自身要求） |
| Node（仅 `dsh-aura/core`） | `>=20.10.0` |
| 操作系统 | macOS：MADE90 2.4GHz、0x303a 有线接口、MADE90 蓝牙 GATT 与 Logitech G PRO X TKL RAPID 已实测。Windows：Logitech 的 Host（`node-hid`）通道已在 Windows 11 实测，HID++ short/long 集合会合并为同一个端口；MADE90 驱动在 Windows 上协议可用但未真机验证。Linux：需要 `hidraw` + udev 规则；Logitech 已在 Debian 13 的 Host（`node-hid`）通道实测。 |
| 浏览器 WebHID | 基于 Chromium 的 Chrome / Edge / Opera。Firefox 和 Safari 不提供 WebHID。Windows 上浏览器会把 HID++ 的 short/long 集合列为两个设备，首次授权时请把两者都选中（该通道的 Windows 合并逻辑已实现，但未做浏览器真机验证；同型号键盘只支持一把）。 |
| 硬件 | MADE90 2.4GHz：已验证。MADE90 有线：best-effort。Logitech G PRO X TKL RAPID：macOS 与 Windows 已验证（整键盘固件常亮/呼吸，G HUB 共存）；Debian 13 的 Linux Host（`node-hid`）已实测（需 udev 规则）。QMK/VIA 通用驱动：协议层支持，未做硬件实测。 |

`dsh-aura` 仍处于 1.0 之前：配置和 `dsh-aura/core` API 可能在小版本之间变化。如果你把 core 嵌入自己的项目，建议锁定版本。

---

## Logitech G PRO X TKL RAPID 与 G HUB 共存

G HUB 不需要退出。驱动以非独占方式打开厂商 HID 接口，G HUB 始终能看到键盘。它**只在键盘处于板载内存模式时接管**（`0x8101 fn6` 的 mode 非 0）；如果 host 灯光层已被占用（mode 0，G HUB 或另一个进程），驱动直接跳过，不碰 host lighting 层。接管时会记录当前板载 profile 的 id / length / crc，释放时先 `mode 3`，再用 **fn9 `Configure`** 重新激活该 profile，板载光效就会恢复。

Windows 会把同一个厂商接口拆成两个顶层集合：short 报告（usage `0x01`）和 long 报告（usage `0x02`）。Host 端发现设备时会把它们合并成一个端口：`0x10` 短请求写到 short 集合，`0x11` 长请求写到 long 集合，读取时同时监听两个集合——因为固件总是用 long 包回复，短请求的回包只会在 long 集合上出现。macOS / Linux 只暴露一个集合，行为保持不变。

- 已验证：macOS + G HUB 2026.8，以及 Windows 11 + `node-hid`，`0x046D:0xC35B`；板载模式接管 + fn9 恢复；host 灯光层被占用时跳过，并在设置页 / `aura_control status` 显示“Host 灯光层被占用：已跳过接管”的持久提示。
- 状态灯由键盘固件的 Fixed / Breathing effect 渲染（`steady` / `breath`）；颜色随 dsh 状态切换，host 只在状态变化时写一次 `0x8071`，不做逐键 `0x8081` 流式刷新。
- 错误 / 待确认告警在固件上表现为一次静态色闪烁（固件同一时刻只有一个 effect），驱动会跳过 250ms 稳定去抖和呼吸最暗点等待，立即上色并保持整个闪烁时长；预览前会先预热 HID 句柄，避免冷接管耗时超过闪烁本身。
- 状态色变化会先量化并稳定 250ms，再等到当前呼吸的**最暗点**才写 effect，避免 preview 闪烁或亮处切换导致呼吸被重置。
- 平台范围：macOS 与 Windows（Host `node-hid`）已验证；Windows 浏览器 WebHID 走同样的 short/long 集合合并，但尚未做浏览器真机验证，首次授权时需同时选中两个集合；Linux 已在 Debian 13 以 Host `node-hid` 实测（需 udev 规则），Linux 浏览器 WebHID 未做浏览器真机验证。
- 不读 G HUB 私有配置；只读键盘自己的 user directory / profile 描述符。
- 只写 volatile 效果，不写键盘板载 Flash / NV 配置。
- 目前 dsh-aura 的状态色是**整键盘单色**（`steady` / `breath`）；逐键 `0x8081` 空间灯效计划在后续版本提供。

---

## 状态到灯效的映射

语义层与设备无关。基础色调表示当前正在发生什么；一次性闪烁表示刚刚发生了什么；结束效果负责收尾并释放键盘。

| 优先级 | 基础色调 | 触发条件 | 典型呈现 |
| :---: | :--- | :--- | :--- |
| **P0** | **琥珀色** | 任意会话在等待审批 / 回答 | 琥珀色底；到达时双闪 |
| **P1** | **紫色** | 子代理或 `workflow` 正在运行 | 紫色底；`flow` 模式下固定数量的彗星漂移 |
| **P2** | **青色** | Shell / 文件 / 网页工具正在执行 | 青色底；`flow` 模式下慢速扫光 |
| **P3** | **蓝色** | 模型 / 会话正在运行 | DeepSeek 蓝；`flow` 模式下慢速波浪 |

| 事件 | 呈现 |
| :--- | :--- |
| 会话完成 | 绿色单次闪烁；如果这是最后一项工作，则播放绿色向内收束的结束效果 |
| 审批 / 提问到达 | 琥珀色双闪（`single` 模式下用亮度间隔区分） |
| 错误 | 红色单次闪烁（`single` 模式下两次亮度间隔）；会取消正在播放的结束效果 |
| 所有工作结束 | 绿色结束效果 → 熄灭；如果仍有确认待处理，则播放琥珀色慢速结束效果 |

> 只有确认待处理、没有其他工作运行时，灯效会播放一次琥珀色慢速结束效果然后释放；不会一直亮着作为提醒。

两条呈现轴：

- `colorMode: single | state` —— 所有状态使用同一种颜色（告警用亮度区分），或每个状态使用各自的语义颜色（告警用颜色区分）。
- `motion: steady | breath | flow` —— 常亮（可叠加状态闪烁）、呼吸，或空间灯条流动。`flow` 需要多灯珠的线形 / 面形设备。

过渡基于时间，与帧率无关：基础色调切换会在 520 ms 内交叉淡化，旧色调继续动画；从空闲开始工作时从黑色升起；冷启动接管会从 45% 软启动而不是先变暗；每次释放都会用三步把最后一帧淡出到黑色。`steady` 模式下的交叉淡化会临时使用动画帧率，结束后回到 5 FPS 的空闲节奏。

设置页提供颜色模式、动态、单色颜色、亮度、动画帧率和四个全局节奏缩放。逐状态的颜色 / 节奏编辑计划在后续版本提供；设备档案会携带默认值。

---

## 安装

> **要求**：DSH `>=0.2.2-rc.1 <0.3.0`（下界取 `0.2.2-rc.1`：插件用到的 Host / Client 接口在该版本已齐备，`0.2.2-rc.5` 为硬件实测版本）。DSH 自身要求 Node `>=24.9.0`；本包的 `engines.node` 下界是 `>=20.10.0`（第一个支持 JSON import attributes 的 Node 版本），因此独立的 `dsh-aura/core` 也可以嵌入 Node 20.10+ 项目。

```bash
# 从 npm 安装（0.2.5+）
dsh plugin --profile web add dsh-aura

# DSH Desktop 使用 "desktop" profile：
dsh plugin --profile desktop add dsh-aura

# 或者从本地 checkout 安装：
git clone https://github.com/Cenfugh/dsh-aura.git
dsh plugin --profile web add /absolute/path/to/dsh-aura
```

> **`node-hid` 预编译包**：安装时 DSH Plugin Manager 可能会要求你批准 `node-hid` 的安装检查（`pkg-prebuilds-verify`）。它会验证随包提供的 N-API 预编译二进制，不需要本地 C++ 编译器。即使跳过，Host 的 `node-hid` 通道不可用，浏览器 WebHID 仍然可以工作。

### 从 0.1.x 升级

- `idleBehavior` 已移除。旧的 `dim` 值会被忽略并从保存的配置中删除；空闲时始终把键盘归还给板载灯效。
- 驱动的 `capabilities.perLed` 被 `color` / `layout` / `motions` / `flowStyles` 取代。
- 旧的 `ShaderMixer` / `sampleShaderRgb` / `renderShaderFrame` / `samplePreviewStrip` 导出已移除。请使用 `dsh-aura/core` 的灯效程序 API（`createProgram`、`renderProgram`、`programFromSnapshot`、`resolvePresentation` 等）。

打开 **设置 → 氛围外设** 可以查看连接状态、在远程 SSH 主机上配对 WebHID 键盘、选择颜色模式 / 动态、调整亮度和节奏，或预览灯效。也可以直接让 agent 通过 `aura_control` 工具操作。

### macOS 蓝牙（0.2.8-ble.0 本地开发版）

MADE90 切到蓝牙模式并已连接 macOS 后，Host 会自动发现 `MADE90 PW-BT1` 的厂商 GATT 服务并接管灯效。控制帧使用等待 GATT 写确认的写入，颜色块走 `writeWithoutResponse`；全局动画速率在 BLE 上封顶 15 FPS，2.4G / Raw HID 保持原速率。

- 需要的辅助二进制：`native/macos/dsh-aura-ble-bridge`（已随包提供，universal arm64 + x86_64）
- 重新构建：`npm run ble:build`（需要 macOS clang 与 CoreBluetooth）
- 目前仅 macOS；Windows / Linux 暂无 BLE 后端
- Bluetooth 配对与系统连接由 macOS 管理；插件只连接已经由系统蓝牙 HID 连接的设备

---

## 远程 SSH + WebUI 配置

当 DSH 运行在远端 Linux 机器，而键盘插在本地 Windows / macOS 笔记本上时：

1. 通过 SSH 转发 DSH Web 端口，让浏览器处于**安全上下文**（`127.0.0.1` / `localhost`）：
   ```bash
   ssh -L 12933:127.0.0.1:12933 user@your-linux-server
   ```
2. 在本地 Chrome 或 Edge 打开终端打印的 `http://127.0.0.1:12933/?token=<launch-token>` URL。
3. 打开 **设置 → 氛围外设**，点击一次 **授权浏览器 WebHID 键盘**。之后通过 `navigator.hid.getDevices()` 自动重连。

---

## Linux `udev` 权限（本机 Linux Host）

Linux 默认把 `/dev/hidraw*` 建成 `root:root 600`：插件能通过 libudev **枚举**到键盘，却打不开厂商接口。安装一次 udev 规则即可（`/etc/udev/rules.d/70-dsh-aura.rules`）：

```udev
# Logitech G PRO X TKL RAPID (046d:c35b) — 只放行 HID++ 厂商接口 (USB iface 2)。
# udev 的 ATTRS 是“粘性”的：一条规则里的 ATTRS 必须在同一 sysfs 层级解析。
# idVendor/idProduct 在 USB 设备层，bInterfaceNumber 在接口层，所以拆成两条：
# 第一条打标记，第二条用标记 + 接口号收紧权限。
SUBSYSTEM=="hidraw", ATTRS{idVendor}=="046d", ATTRS{idProduct}=="c35b", ENV{DSH_AURA_DEV_046D_C35B}="1"
SUBSYSTEM=="hidraw", ENV{DSH_AURA_DEV_046D_C35B}=="1", ATTRS{bInterfaceNumber}=="02", MODE="0660", GROUP="plugdev", TAG+="uaccess"

# MelGeek 键盘和 2.4GHz 接收器
SUBSYSTEM=="hidraw", ATTRS{idVendor}=="3854", MODE="0660", GROUP="plugdev", TAG+="uaccess"

# 其他 QMK/VIA 键盘：把 1234 换成 `lsusb` 看到的 vendor id
SUBSYSTEM=="hidraw", ATTRS{idVendor}=="1234", MODE="0660", GROUP="plugdev", TAG+="uaccess"
```

- 接口限定必须像上面那样**拆成两条规则**（`ENV{DSH_AURA_DEV_…}` 只是内部标记）。udev 的 `ATTRS` 搜索是“粘性”的：同一条规则里的所有 `ATTRS` 必须能在同一层级解析，`idVendor` 在 USB 设备层、`bInterfaceNumber` 在接口层，混在一条里永远不会匹配。
- 这样键盘的按键输入接口保持 `root:root 600`，plugdev 组的其他进程拿不到按键流。
- `GROUP="plugdev"` 适用于无头 / 纯 SSH 主机；没有 logind seat 时 `TAG+="uaccess"` 不生效。本地图形桌面登录的用户也可以只依赖 `uaccess`。
- `plugdev` 是 Debian/Ubuntu 的惯例组；Fedora/openSUSE 等可能没有。若 `getent group plugdev` 为空，把规则里的 `GROUP="plugdev"` 换成你所在且存在的组（例如 `users`），或在本地图形会话下依赖 `uaccess`。
- 当前用户必须在 `plugdev` 组里：`sudo usermod -aG plugdev $USER`（组变更需要重新登录）。

也可以用仓库自带的小工具生成/安装：

```bash
npm run udev               # 只打印检测到的设备对应的规则，不做任何修改
npm run udev -- --install  # 通过 sudo 写入并 reload udev
```

当插件枚举到键盘但打不开时，**设置 → 氛围外设** 会显示同样的规则和「复制命令」按钮，`aura_control status` 与 `npm run doctor` 也会给出提示。手动安装后重新加载规则：

```bash
sudo udevadm control --reload-rules
sudo udevadm trigger --subsystem-match=hidraw --action=change
sudo udevadm settle --timeout=5
# udevd 偶发用旧规则集处理新规则后的第一次 change 事件，再触发一次
sudo udevadm trigger --subsystem-match=hidraw --action=change
sudo udevadm settle --timeout=5
ls -l /dev/hidraw*
```

如果 `ls` 仍显示 `root:root`，再执行一次最后两条 `udevadm` 命令；`npm run udev -- --install` 会自动重试并校验。

当没有匹配平台的预编译二进制、需要从源码构建 `node-hid` 时，需要 libudev 头文件：Debian/Ubuntu 上是 `libudev-dev`，Fedora 上是 `systemd-devel`，openSUSE 上是 `libudev-devel`。

---

## 独立 SDK 用法（`dsh-aura/core`）

`dsh-aura/core` **不依赖 DSH、Node 或 DOM**，可以嵌入任意 JavaScript/TypeScript 项目：

```js
import { AuraController, createProgram, createDefaultDriverRegistry } from 'dsh-aura/core'
import { discoverNodeHidPorts } from 'dsh-aura/host'

const controller = new AuraController({
  registry: createDefaultDriverRegistry(),
  discoverPorts: discoverNodeHidPorts,
})

await controller.configure({
  enabled: true,
  zones: ['ambient'],
  colorMode: 'state',   // 或 'single'
  motion: 'flow',       // 或 'steady' / 'breath'
  brightness: 80,
})

const program = createProgram(Date.now())
program.base = 'blue'
program.working = true
controller.setProgram(program)
```

---

## 排障

- **macOS 或 Windows 上出现 `exclusive access` / `device already open`**：键盘可能处于休眠状态，另一个灯效软件（MelGeek Hive、OpenRGB 等）仍占用 Raw HID 集合，或休眠 / 唤醒后残留了旧句柄。插件在接管或写入失败时会先把键盘归还再关闭；当同一设备以新的 HID 路径重新枚举时，也会释放旧 sink。按一下键盘唤醒，关闭其他灯效软件，然后点击 **重新扫描**。Windows 的 HID 句柄通常可共享，但仍可能被独占打开的厂商软件挡住：关掉该软件后重新插拔键盘或接收器。
- **Linux：能检测到设备但无法打开**：先用 `ls -l /dev/hidraw*` 看节点属组。此时 **设置 → 氛围外设** 会给出针对该设备的 udev 规则和复制按钮，执行后点 **重新扫描**；也可以运行 `npm run udev -- --install`。纯 SSH 会话没有 logind seat，`uaccess` 不生效，所以规则必须带 `GROUP="plugdev"`，且当前用户在 `plugdev` 组里（`sudo usermod -aG plugdev $USER` 后重新登录）。
- **键盘休眠时没有效果**：Raw HID 写入无法可靠唤醒休眠中的键盘。先按键唤醒，再预览或重新扫描。
- **`node-hid` 不可用**：插件仍会继续运行并回退到浏览器 WebHID；设置面板会显示当前使用的通道。
- **浏览器不支持 WebHID**：Firefox 和 Safari 没有实现 WebHID。请使用 Chrome / Edge，或使用本机 Host 的 `node-hid` 通道。

## 测试与模拟

从成本最低到最接近真机：

| 命令 | 需要硬件 | 覆盖内容 |
| :--- | :---: | :--- |
| `npm test` | 否 | 57 个确定性测试套件：CRC / 0x0F / VIA / HID++ 编解码、Mock HID 端口上的驱动生命周期、preview/trough/release flush、板载 profile 检测 / fn9 恢复、目录 CRC 校验与动态长度、profile id/location 匹配、Windows HID++ short/long 集合合并与路由、无 serial 的同型号键盘分组、WebHID 单设备双集合、短闪存告警（error/attention）即时静态色、告警结束后回到呼吸、预览预热、2×3 灯效矩阵、director 事件账本、controller 释放 / 重扫 / host 模式跳过与提示、插件路由 / 工具接线、配置持久化（排队 / 失败 / 重载恢复 / 并发写） |
| `npm run simulate` | 否 | 交互式预览控制台：选择灯珠类型并实时编辑颜色模式 / 动态 / 亮度 / 节奏，每一帧都由真实的 `renderProgram()` 渲染；另外还有完整的 `AuraController` + 驱动回放，运行在内存 Raw HID 端口上 |
| `npm run doctor` | 是 | 枚举匹配的 Raw HID 接口 |
| `npm run smoke` | 是 | 真机五阶段氛围灯序列和干净交还 |

`npm run simulate` 会写一个自包含的控制台到 `.simulation/report.html`。它不再按物理键盘拆分预览。单个 **预览对象** 选择器按从简单到复杂排列：**单色灯珠**、**RGB 灯珠**、**灯条**，然后是 **QMK / VIA**（通用单点 RGB），最后是 **MelGeek MADE90**（201 灯 / 3 行氛围灯布局）等具体型号。然后直接编辑设置：颜色模式（`state` / `single`）、动态（`steady` / `breath` / `flow`）、亮度、单色颜色、灯条长度（24 / 60 / 120 / 201）以及四个节奏缩放。切换设置会立即用浏览器端的同一套 `renderProgram()` 重新渲染当前场景；不支持的组合会自动回退（点状灯珠上 `flow → breath`，单色灯珠上 `state → single`）。

场景现在与设备无关：完整生命周期、真实的 `LightingDirector` 状态、四种基础状态、五种告警 / 结束包络，以及六个预览程序。同一次运行仍会在 Mock HID 传输上回放真实的 controller 和驱动，断言 `0x85` 接管、灯区掩码、12 包分块渲染（`startId 97`）、强制全帧回退、VIA custom-set 包、干净的 `0x85:0x00` 释放和端口关闭。

```bash
npm run simulate                                  # HTML + JSON + 终端摘要
npm run simulate:check                            # 不变量失败时返回非零（CI）
npm run simulate -- --list                        # 列出场景 / 变体 id
npm run simulate -- --scenario lifecycle,alerts   # 只渲染子集
npm run simulate -- --ansi                        # 为三种灯珠类型输出 ANSI 生命周期条
```

生成的 `.simulation/` 目录已在 `.gitignore` 中；直接用浏览器打开 `report.html` 即可。

CI 会在 Linux、macOS 和 Windows（Node 24.9+）上运行 `npm test`，并在提交的 `client.js` 与 `npm run build` 结果不一致时失败。

所有预览界面 —— 设置页灯条、模拟器画布和 `--ansi` 终端条 —— 都会在绘制前对线性 LED 字节做 sRGB 编码，因为屏幕是 gamma 编码的，而键盘驱动接收的是线性 PWM 亮度。不做编码时，暗色状态在屏幕上会比真机暗得多；做了之后，所见即 LED 所得。

## 贡献新键盘

通用流程见 [CONTRIBUTING.md](CONTRIBUTING.md)，硬件支持见 [docs/CONTRIBUTING-DEVICES.md](docs/CONTRIBUTING-DEVICES.md)。新增一个 MelGeek 型号只需要一个脱敏的 JSON 档案和驱动注册表中的一行；新增一个厂商协议只需要一个纯 `Uint8Array` 文件。

```bash
npm run doctor   # 枚举匹配的 HID 接口
npm run smoke    # 运行真机五阶段灯效测试并干净释放
npm test         # 运行离线协议、灯效矩阵、director 和 controller 单元测试
```

## 安全

请通过 GitHub Security Advisories 私下报告漏洞；详见 [SECURITY.md](SECURITY.md)。

## 更新日志

见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

[MIT](./LICENSE)
