# glkvm-viewer

A lightweight native desktop viewer for hardware GLKVM instances — featuring a minimal integrated titlebar, seamless fullscreen keyboard/shortcut passthrough (`Alt+Tab`, `Super`, `Alt+F4`), quick clipboard typing, and on-demand EDID resolution adaptation.

> [!NOTE]
> **Unofficial Community Project:** `glkvm-viewer` is an independent open-source project and is **not** affiliated with, endorsed by, or supported by GL.iNet. All trademarks and product names belong to their respective owners.

## Install

Download the latest installer for your OS from the **[Releases page](https://github.com/thake/glkvm-viewer/releases/latest)**:

- **Ubuntu / Debian (`.deb`)**
  ```bash
  sudo apt install ./glkvm-viewer_*_amd64.deb
  ```
- **Other Linux distros (`.AppImage`)**
  ```bash
  chmod +x "GLKVM Viewer-"*.AppImage
  ./"GLKVM Viewer-"*.AppImage
  ```
  *(Works across GNOME, KDE Plasma, XFCE, Sway, Hyprland, Wayland, and X11.)*
- **Windows (`.exe`)**
  Run `GLKVM Viewer Setup *.exe`.
- **macOS (`.dmg`)**
  Drag **GLKVM Viewer** into `/Applications`. Because release builds are unsigned, run once in Terminal to clear Gatekeeper:
  ```bash
  xattr -cr "/Applications/GLKVM Viewer.app"
  ```

## First-Run Setup

On first launch, the setup screen automatically searches your local network for GLKVM devices (via router DNS hostnames like `glkvm` / `glkvm.local` and an optional **Scan LAN (/24)** button) so you can connect in one click, or enter any URL manually (e.g. `https://192.168.1.100/`). Your choice is saved locally to your user config directory (`~/.config/glkvm-viewer/config.json` on Linux, `%APPDATA%\glkvm-viewer\config.json` on Windows, `~/Library/Application Support/glkvm-viewer/config.json` on macOS).

You can change or override the URL anytime via:
- **In-app**: press `Ctrl+Alt+Shift+U` (or `☰` → *Change GLKVM URL…*)
- **Environment variable**: `GLKVM_URL=https://192.168.1.100/`
- **CLI flag**: `--url=https://192.168.1.100/`

## Features & Shortcuts

### Minimal UI (Default) & Integrated HeaderBar
**Minimal UI** is enabled by default, hiding GLKVM's redundant web toolbar and bottom status bar while displaying live resolution & FPS in the HeaderBar. Every GLKVM control (**Session**, **Toolbox**, **Accessories**, **Virtual Media**, **Apps Center**, **Settings**, **Help**, **Logout**) and Viewer control is available directly from the **`☰` HeaderBar menu** — and in Fullscreen mode by hovering the top-center edge (`☰ Menu`, `Adapt Resolution`, `Exit Fullscreen`).

### Fullscreen Mode (`Ctrl+Alt+Shift+F`)
Enters HTML5 fullscreen and automatically acquires Keyboard Lock (`navigator.keyboard.lock()`). Real **`Alt+Tab`**, **`Alt+Shift+Tab`**, **`Super`**, **`Alt+F4`**, and **`Escape`** pass straight through to the remote machine. With **Auto-adapt EDID in Fullscreen** enabled in `☰`, the remote resolution automatically adapts to your monitor on enter and restores your previous EDID on exit.

### Windowed Mode Shortcut Forwarding
While windowed, host desktop environments reserve `Alt+Tab` / `Alt+F4` for the host OS. Non-conflicting chords forward them cleanly (customizable in `☰` → *Shortcuts & Settings…*):

| Host Shortcut | Sent to Remote Machine | Notes |
|---|---|---|
| `Ctrl+Alt+Backquote` (key above `Tab`: `` ` `` / `^`) | `Alt+Tab` | Hold `Ctrl+Alt` and tap repeatedly to cycle windows; release `Alt` to switch |
| `Ctrl+Alt+Shift+Backquote` | `Alt+Shift+Tab` | Reverse cycle |
| `Ctrl+Alt+Shift+M` | `Super` / `Win` | Opens remote Start menu / Activities |
| `Ctrl+Alt+Shift+4` | `Alt+F4` | Closes focused remote window |
| `Ctrl+Alt+Shift+Delete` or `Backspace` | `Ctrl+Alt+Del` | Remote secure attention sequence |

### App Controls (`☰` Menu & Shortcuts)
- `Ctrl+Alt+Shift+F` — Toggle fullscreen + Keyboard Lock (+ optional auto-adapt EDID)
- `Ctrl+Alt+Shift+H` — Toggle Minimal UI mode (persisted across launches)
- `Ctrl+Alt+Shift+A` — Adapt remote screen resolution to the exact visible viewport size (+ optional 1:1 window auto-fit), or pick a preset from **`☰` → Set Resolution** (`720p`, `1080p`, `1440p`, `UWQHD`, `4K`, `Portrait`, etc.) to apply the EDID and resize the window to match
- `Ctrl+Alt+Shift+V` — Quick-paste local clipboard to the remote machine via HID typing (works even at OS login screens / BIOS; set `"keymap": "de"` in `config.json` to override keyboard layout)
- `Ctrl+Alt+Shift+U` — Change GLKVM URL
- `Ctrl+Alt+Shift+R` — Reload GLKVM page
- `Ctrl+Alt+Shift+I` — Toggle DevTools
- `Ctrl+Alt+Shift+Q` — Quit

## Build from Source

Requires Node.js 20+.

```bash
npm install
npm start
```

Install a local Linux `.desktop` launcher & icon from source:

```bash
npm run install:desktop
# Or pin a specific URL in the launcher:
npm run install:desktop -- https://192.168.1.100/
```

Build release installers locally:

```bash
npm run dist:linux     # .AppImage + .deb into dist/
npm run dist:appimage  # .AppImage only
npm run dist:deb       # .deb only
npm run dist           # Current OS default target
```

## License

[MIT](LICENSE)
