# Third-Party Notices & Attribution

`zorya-lightroom-ai` is an open-source derivative distributed under the **MIT License**. We gratefully acknowledge and preserve full attribution for the upstream project, bundled open-source creative assets, and open-source software dependencies listed below.

---

## 1. Upstream Base Project — `Automaat/lightroom-mcp`

- **Repository:** https://github.com/Automaat/lightroom-mcp
- **Copyright:** Copyright (c) 2026 Marcin Skalski
- **License:** MIT License
- **Scope in Repository:** Core Lightroom Classic Lua plug-in (`plugin/LightroomMCP.lrplugin/`), local MCP stdio bridge architecture (`server/src/`), bundled skill reference (`skills/raw-photo-lightroom-preset/`), and test harnesses (`plugin/spec/`, `server/tests/`, `tests/`).

```text
MIT License

Copyright (c) 2026 Marcin Skalski

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 2. Bundled Curated Open-Source Presets — `peva3/EmulsionPresets`

- **Repository:** https://github.com/peva3/EmulsionPresets (also referenced as `peva3/Lightroom-Presets`)
- **Copyright:** Copyright (c) 2026 peva3
- **License:** MIT License
- **Scope in Repository:** Six curated XMP film-emulation starting-point presets in `presets/bundled/emulsion-mit/` (`Kodak Portra 160.xmp`, `Kodak Portra 400.xmp`, `Fujifilm Pro 400H.xmp`, `Kodak Gold 200.xmp`, `Fujifilm Classic Chrome.xmp`, `Kodak Tri-X 400.xmp`), accompanied by `presets/bundled/emulsion-mit/LICENSE` and `manifest.json`.

```text
MIT License

Copyright (c) 2026 peva3

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 3. Server Runtime & Build Dependencies (`server/package.json`)

- **`@modelcontextprotocol/server`** — MIT License (Model Context Protocol contributors / Anthropic, PBC)
- **`@modelcontextprotocol/client`** (dev/test) — MIT License (Model Context Protocol contributors / Anthropic, PBC)
- **`ajv`** — MIT License ( Copyright (c) 2015-2021 Evgeny Poberezkin )
- **`jpeg-js`** — BSD-3-Clause License ( Copyright (c) 2014 Eugene Ware )
- **Embedded Lua JSON parser (`plugin/LightroomMCP.lrplugin/JSON.lua`)** — Preserved from upstream `Automaat/lightroom-mcp`.

---

## 4. Non-Bundled External Preset Policy

**Free to use does NOT mean free to redistribute.**

1. **Adobe Lightroom Classic Built-in Presets:** Property of Adobe Inc. Discovered locally at runtime through the Lightroom Classic SDK (`LrApplication.developPresetFolders()`). Never copied, exported into this repository, or redistributed.
2. **Optional Third-Party Free Commercial-Use Packs (Documented Only, Never Bundled):**
   External packs such as *Lu's Art Factory*, *Preseton*, *Cinemora*, *PSD Stack Fuji 400H*, and *Luke Taylor Portra 400 v2* may permit personal or commercial photo editing while prohibiting redistribution of their `.xmp` files. Zorya supports indexing them locally from a user-managed directory outside this repository (`ZORYA_USER_PRESETS_DIR`) and **strictly blocks** bundling, committing, or redistributing their files (`redistribution_allowed: false`).
