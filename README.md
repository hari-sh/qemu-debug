# qemu-debug

VS Code debugging extension for ARM Cortex-M3 firmware running on QEMU (`mps2-an385`), built on GDB/MI2 and QMP.

## Features

- **Launch & Attach Debugging**: Spawns `qemu-system-arm` (`-S -gdb`, `-kernel`) and `arm-none-eabi-gdb` (`--interpreter=mi2`), or attaches to a running QEMU GDB server. Supports breakpoints (conditional and while running), stepping, pause, call stack, locals, hover/watch evaluation, and Debug Console (prefix raw GDB commands with `>`).
- **Registers View**: Compact three-column register view evenly split across columns (on Cortex-M3: `r0`–`r7`, `r8`–`pc`, and status/system registers) with inline click-to-edit (`Enter` or blur to apply, `Escape` to cancel) and drag-select copy.
- **Memory View**: Defaults to 10 rows x 2 columns (two 4-byte words / 8 bytes per row, starting at `0x00000000`) with configurable `memoryRows` / `memoryColumns`, a register-follow dropdown (`Addr`, `SP`, `PC`, `LR`, `MSP`, `PSP`, `R0`–`R12`) beside the inline start-address bar + **Read** button, inline click-to-edit on any 4-byte word, and drag-select copy.
- **Active Scope & Live 8-LED Strip**: Displays all local variables of the current function plus only the global/file-static variables referenced inside that function (expanding structs, unions, and arrays inline, and formatting `uint8_t` / `int8_t` arrays as byte arrays rather than strings), alongside a pinned 8-LED strip polled via QMP every `60ms` while running (or GDB fallback on stop in `attach` mode). Numeric values default to hex; clicking a variable or member name toggles that item between hex and decimal, clicking a scalar value edits it inline (`Enter` or blur to apply, `Escape` to cancel), and drag-select copies across rows.
- **Configurable Disassembly View**: Controlled by `"disassembly"` in `launch.json`: `"side"` (default, right pane), `"bottom"` (below source), or `"off"` / `false` (disabled). Keeps the active source file on top in the first pane and VS Code's built-in Disassembly View (address, hex machine-code bytes, and mnemonics with C source overlay, assembly breakpoints, and instruction stepping) on top in the configured split pane, closing Disassembly when the session ends.
- **`Makefile` Interpolation (`${make:VAR}`)**: Runs `buildCommand` before launch and resolves `${make:VAR}` placeholders from the workspace `Makefile`.

## Prerequisites

- **VS Code** `>= 1.85.0`
- **QEMU**: `qemu-system-arm`
- **ARM GNU Toolchain**: `arm-none-eabi-gdb`

## `.vscode/launch.json`

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "type": "qemu-m3",
      "request": "launch",
      "name": "Debug Firmware",
      "elfFile": "${workspaceFolder}/${make:TARGET}",
      "qemuPath": "${make:QEMU}",
      "gdbPath": "${make:GDB}",
      "gdbPort": 3333,
      "machine": "${make:QEMU_MACH}",
      "buildCommand": "make -C ${workspaceFolder}",
      "ledRegister": "${make:LED_ADDR}",
      "disassembly": "side"
    }
  ]
}
```

`${make:VAR}` reads variables from the `Makefile` in `${workspaceFolder}` (or the `-C <dir>` directory in `buildCommand`).

## Configuration Reference

### `launch`

| Property | Required | Default | Description |
| --- | --- | --- | --- |
| `type` | Yes | — | Must be `"qemu-m3"` |
| `request` | Yes | — | `"launch"` |
| `name` | Yes | — | Configuration name |
| `elfFile` | Yes | — | Path to compiled `.elf` firmware (supports `${workspaceFolder}` and `${make:VAR}`) |
| `qemuPath` | No | `qemu-system-arm` | Path or binary name for QEMU |
| `gdbPath` | No | `arm-none-eabi-gdb` | Path or binary name for ARM GDB |
| `gdbPort` | No | `3333` | TCP port for QEMU GDB server |
| `machine` | No | `mps2-an385` | QEMU `-M` machine name |
| `buildCommand` | No | — | Shell command run before starting QEMU |
| `ledRegister` | No | `0x40028000` | 32-bit MMIO address monitored for the 8-LED strip |
| `stopOnEntry` | No | `true` | Halt at `Reset_Handler` on start (`false` continues immediately) |
| `disassembly` | No | `"side"` | Disassembly View placement: `"side"` (`true`), `"bottom"`, or `"off"` (`false`) |
| `memoryRows` | No | `10` | Number of rows shown in the Memory view |
| `memoryColumns` | No | `2` | Number of 4-byte word columns per row in the Memory view |

### `attach`

| Property | Required | Default | Description |
| --- | --- | --- | --- |
| `type` | Yes | — | Must be `"qemu-m3"` |
| `request` | Yes | — | `"attach"` |
| `name` | Yes | — | Configuration name |
| `elfFile` | No | — | Path to `.elf` symbols file |
| `gdbPath` | No | `arm-none-eabi-gdb` | Path or binary name for ARM GDB |
| `gdbPort` | No | `3333` | TCP port of the running QEMU GDB server |
| `disassembly` | No | `"side"` | Disassembly View placement: `"side"` (`true`), `"bottom"`, or `"off"` (`false`) |
| `memoryRows` | No | `10` | Number of rows shown in the Memory view |
| `memoryColumns` | No | `2` | Number of 4-byte word columns per row in the Memory view |

## Development

```sh
npm install
npm test        # Type-check (tsc --noEmit) and bundle (esbuild)
npm run watch   # Rebuild on changes
npm run package # Build .vsix via vsce
```
