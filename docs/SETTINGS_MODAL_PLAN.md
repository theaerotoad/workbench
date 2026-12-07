# Architectural Plan: Unified Settings Modal Migration

## 1. Executive Summary & Goals

### 1.1 Objective
Consolidate fragmented configuration surfaces across the application into a single, cohesive, tabbed **Settings Modal**:
1. **Workspace & Editor Settings** (currently in the sidebar under `#sidebar-view-settings`).
2. **Model Providers & Configuration** (currently in `#models-modal`).
3. **MCP (Model Context Protocol) Settings & Server Connections** (currently inside `#newtool-modal`).
4. **Security, Tools & Permissions** (currently inside `#settings-popover`).
5. **About Workbench Dialog** (currently in `#about-modal`).

### 1.2 UX Principles & Deep Linking
- **Single Window, Unified Navigation**: Users access all configuration in one place with consistent look-and-feel.
- **Direct Deep-Linking**: Any button across the UI that currently triggers a specific settings dialog (e.g., `#model-select-config-btn`, `#btn-about-toggle`, `#btn-settings-toggle`, sidebar settings) will open the unified modal directly focused on the relevant tab.
- **Sidebar De-cluttering**: Removing settings from `#sidebar` allows the sidebar to focus purely on workspace assets (File Tree, Search, and Changes/Checkpoints).

### 1.3 Key Architectural Constraint: Line-Count Budget (< 600–700 Lines)
Several existing files are already near or above the limit:
- `ui_layout.js` (1,361 lines)
- `tools_ui.js` (1,056 lines)
- `chat_models.js` (799 lines)
- `index.template.html` (1,069 lines)

**Strict Rule**: We will **NOT** dump the new modal orchestration logic into `ui_layout.js` or `tools_ui.js`.
Instead:
- Introduce a dedicated, self-contained module: `unpacked/js/modules/settings_modal.js` (estimated ~320 lines).
- Introduce a dedicated stylesheet: `unpacked/styles/settings-modal.css` (estimated ~300 lines) rather than ballooning `settings.css` or `dialogs.css`.
- Delegate tab content rendering to existing specialized modules (`chat_models.js`, `tools_ui.js`, `ui_dialogs.js`) while shrinking or keeping them stable.

---

## 2. Target Information Architecture

The unified settings modal will feature a standard macOS/VS Code-style two-pane layout: a vertical navigation tab list on the left and a scrollable content viewport on the right.


```

┌────────────────────────────────────────────────────────────────────────┐
│  [icon] Settings                        [esc / close button] [✕]      │
├─────────────────┬──────────────────────────────────────────────────────┤
│  [tabs list]    │  [active tab viewport]                               │
│                 │                                                      │
│  ⚙ Workspace   │  Behavior (timeouts, sync)                           │
│  🎨 Appearance  │  Theme, Accent color, Status glow, Split view        │
│  🤖 Models      │  Providers, URLs, API keys, Proxy, Vision            │
│  🔌 MCP Servers │  SSE Endpoints, Tool list discovery, Bundling        │
│  🛡 Security     │  Built-in & Custom Tool permissions, .agent access   │
│  ℹ️ About       │  Version, repo links, release info                   │
│                 │                                                      │
│  ─────────────  │                                                      │
│  ⚠️ Danger Zone │  (Clear Data quick link in Workspace)                │
└─────────────────┴──────────────────────────────────────────────────────┘

```

### Tab ID Breakdown
1. `workspace`: General behavior, timeout limits, WebDAV sync, context compression thresholds, and editor word-wrap.
2. `appearance`: Dark/Light theme, accent color swatches, widescreen split view, and status glow. *(Can be a sub-section of Workspace or a distinct tab; separating it gives both tabs a clean, focused scope).*
3. `models`: Provider management, API endpoint URLs, keys, proxy checkboxes, and model lists with vision flags.
4. `subagents`: Dedicated subagent controls — subagent model picker, allow-async / allow-parallel toggles, max concurrent, max turns, and timeout (moved out of the Workspace pane; activates `applyConfigToUI()`).
5. `mcp`: MCP Server SSE connections, active endpoints, tool discovery list, and bundled tool creator.
6. `security`: Tool permission switches (`never`/`ask`/`always`), lock toggles, and `.agent` file visibility.
7. `about`: Application branding, logo, version number, documentation/GitHub links, and credits.

---

## 3. Deep-Linking & Trigger Routing Map

Every existing trigger element will call the unified router `openSettingsModal(tabId, options)`:

| UI Trigger Element | Location | Target Tab | Existing Action | New Action |
|---|---|---|---|---|
| `#tab-nav-settings` | Sidebar navigation rail | `'workspace'` | `activateSidebarView(..., viewSettings)` | `openSettingsModal('workspace')` |
| `#btn-settings-toggle` | Sidebar bottom rail | `'security'` | Opens `#settings-popover` | `openSettingsModal('security')` |
| `#model-select-config-btn` | Prompt model dropdown | `'models'` | `openModelsModal()` | `openSettingsModal('models')` |
| `.btn-models-edit` | Welcome chat screen | `'models'` | `openModelsModal()` | `openSettingsModal('models')` |
| `#tool-model-config-btn` | Tool parameter picker | `'models'` | `openModelsModal()` | `openSettingsModal('models')` |
| `#btn-about-toggle` | Sidebar bottom rail | `'about'` | Opens `#about-modal-overlay` | `openSettingsModal('about')` |
| MCP Tab in New Tool | `#newtool-modal` | `'mcp'` | Local pane switch | Option to manage directly in Settings |
| Keyboard Shortcut | Global | `'workspace'` | None | `Cmd+,` / `Ctrl+,` opens Settings |

---

## 4. File-by-File Line Budget & Architecture

### 4.1 New Files
1. **`unpacked/js/modules/settings_modal.js`** (~300–350 lines)
   - Modal lifecycle: `openSettingsModal(tabId, opts)`, `closeSettingsModal()`.
   - Tab switching, keyboard trapping (`Escape` to close, `Tab` accessibility).
   - Event delegators for tab triggers.
   - Preserves state of the last active tab across opens.
   - Backward-compatibility shims: `window.openModelsModal = () => openSettingsModal('models')`.
2. **`unpacked/styles/settings-modal.css`** (~280–320 lines)
   - Layout for `#settings-modal-overlay`, `#settings-modal`, sidebar navigation list, content panels.
   - Mobile responsiveness: converts left sidebar into a top tab-bar or drawer on viewports $\le 768\text{px}$.

### 4.2 Modified Files & Line-Impact Control
1. **`unpacked/index.template.html`**
   - **Remove**:
     - `#sidebar-view-settings` and `#danger-zone-footer` from `#sidebar-content` (-190 lines).
     - `#models-modal-overlay` (-35 lines).
     - `#about-modal-overlay` (-25 lines).
     - `#settings-popover` (-28 lines).
   - **Add**:
     - `#settings-modal-overlay` with semantic tab panels (+160 lines).
     - Script tag: `<script type="module" src="./js/modules/settings_modal.js"></script>`.
   - **Net Result**: Reduces `index.template.html` by ~100 lines (stays ~960 lines).
2. **`unpacked/js/modules/chat_models.js`**
   - Keep provider state mutations (`saveModels`, `commitModelsChange`, `wireModelsDetailEvents`).
   - Change DOM mount targets from `#mm-sidebar` / `#mm-detail` to `#settings-models-sidebar` / `#settings-models-detail`.
   - Retain `openModelsModal()` as a thin wrapper calling `openSettingsModal('models')`.
   - **Net Result**: No line growth; remains ~790 lines.
3. **`unpacked/js/modules/ui_dialogs.js`**
   - `applyConfigToUI()` continues binding setting inputs (theme, timeouts, word wrap, glow).
   - Remove obsolete `#about-modal` handlers.
   - Wire `#btn-clear-data` inside the modal's workspace tab.
   - **Net Result**: Slight reduction (~390 lines).
4. **`unpacked/js/modules/ui_layout.js`**
   - Remove `tabNavSettings` and `viewSettings` from `activateSidebarView()`.
   - Wire `#tab-nav-settings` click listener to `openSettingsModal('workspace')`.
   - Add standard `Ctrl+,` / `Cmd+,` shortcut listener.
   - **Net Result**: Slight reduction (~1,340 lines).
5. **`unpacked/js/modules/tools_ui.js`**
   - Expose `renderMcpSettings(container)` or delegate existing `#newtool-col-mcp` wiring so MCP configuration lives in the `mcp` tab.
   - `renderToolsList()` targets `#settings-tools-list` inside the `security` tab.
   - **Net Result**: Stable (~1,050 lines).
6. **`unpacked/styles/sidebar.css`**
   - Remove `#sidebar-view-settings` styling (-15 lines).
7. **`unpacked/styles/dialogs.css`**
   - Remove obsolete `#about-modal` and `#settings-popover` rules (-90 lines).

---

## 5. Detailed Component Specifications

### 5.1 DOM Structure (`index.template.html`)

```html
<div id="settings-modal-overlay" class="modal-overlay" style="display:none;">
    <div id="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-modal-title">
        <!-- Header -->
        <div id="settings-modal-header">
            <div id="settings-modal-title">
                <span class="icon">settings</span>
                <span id="settings-modal-heading">Settings</span>
            </div>
            <button id="settings-modal-close" class="icon-btn" title="Close Settings (Esc)">
                <span class="icon">close</span>
            </button>
        </div>

        <!-- Body -->
        <div id="settings-modal-body">
            <!-- Navigation Sidebar -->
            <nav id="settings-modal-nav" aria-label="Settings categories">
                <button class="settings-nav-tab active" data-tab="workspace">
                    <span class="icon">tune</span>
                    <span>Workspace</span>
                </button>
                <button class="settings-nav-tab" data-tab="appearance">
                    <span class="icon">palette</span>
                    <span>Appearance</span>
                </button>
                <button class="settings-nav-tab" data-tab="models">
                    <span class="icon">smart_toy</span>
                    <span>Model Providers</span>
                </button>
                <button class="settings-nav-tab" data-tab="mcp">
                    <span class="icon">cable</span>
                    <span>MCP Servers</span>
                </button>
                <button class="settings-nav-tab" data-tab="security">
                    <span class="icon">shield</span>
                    <span>Security &amp; Tools</span>
                </button>
                <div class="settings-nav-spacer"></div>
                <button class="settings-nav-tab" data-tab="about">
                    <span class="icon">info</span>
                    <span>About</span>
                </button>
            </nav>

            <!-- Content Panes -->
            <main id="settings-modal-content">
                <!-- Tab: Workspace -->
                <section class="settings-pane active" id="settings-pane-workspace" data-pane="workspace">
                    <!-- General, Timeouts, Compression, Danger Zone -->
                </section>

                <!-- Tab: Appearance -->
                <section class="settings-pane" id="settings-pane-appearance" data-pane="appearance">
                    <!-- Theme, Accent Swatches, Status Glow, Split View -->
                </section>

                <!-- Tab: Models -->
                <section class="settings-pane" id="settings-pane-models" data-pane="models">
                    <!-- Two-pane provider list and model form -->
                </section>

                <!-- Tab: MCP Servers -->
                <section class="settings-pane" id="settings-pane-mcp" data-pane="mcp">
                    <!-- SSE URL input, Connect/Fetch, Tool selection & bundle creator -->
                </section>

                <!-- Tab: Security & Tools -->
                <section class="settings-pane" id="settings-pane-security" data-pane="security">
                    <!-- Tool permissions tri-switches, lock toggles, .agent hide/show -->
                </section>

                <!-- Tab: About -->
                <section class="settings-pane" id="settings-pane-about" data-pane="about">
                    <!-- Logo, App name, version, repo & donation links -->
                </section>
            </main>
        </div>
    </div>
</div>

```

### 5.2 Modal Orchestrator (`settings_modal.js`)

```javascript
// High-level API for unpacked/js/modules/settings_modal.js
let _activeSettingsTab = 'workspace';

export function openSettingsModal(tabId = 'workspace', opts = {}) {
    const overlay = document.getElementById('settings-modal-overlay');
    if (!overlay) return;

    switchSettingsTab(tabId, opts);
    overlay.style.display = 'flex';

    // Hook tab-specific refresh routines
    if (tabId === 'models' && typeof window.renderModelsModal === 'function') {
        window.renderModelsModal(opts.focusField);
    } else if (tabId === 'security' && typeof window.renderToolsList === 'function') {
        window.renderToolsList();
    } else if (tabId === 'appearance' && typeof window.renderAccentSwatches === 'function') {
        window.renderAccentSwatches();
    }
}

export function switchSettingsTab(tabId, opts = {}) {
    _activeSettingsTab = tabId;
    const navTabs = document.querySelectorAll('.settings-nav-tab');
    const panes = document.querySelectorAll('.settings-pane');

    navTabs.forEach(btn => btn.classList.toggle('active', btn.dataset.tab === tabId));
    panes.forEach(pane => pane.classList.toggle('active', pane.dataset.pane === tabId));
}

export function closeSettingsModal() {
    const overlay = document.getElementById('settings-modal-overlay');
    if (overlay) overlay.style.display = 'none';
}

```

---

## 6. Detailed Phased Implementation Roadmap

### Phase 1: Structural Scaffolding

* [ ] Create `unpacked/styles/settings-modal.css` with responsive modal container, sidebar nav, and content views.
* [ ] Add `#settings-modal-overlay` skeleton to `unpacked/index.template.html`.
* [ ] Create `unpacked/js/modules/settings_modal.js` with open/close/switch logic and export to `window`.
* [ ] Add script link in `unpacked/index.template.html`.
* [ ] Add `build_esbuild.py` verification to ensure bundling passes without syntax errors.

### Phase 2: Workspace & Appearance Migration

* [ ] Move form groups (Behavior, Editor, Compression, Layout, Theme, Accent, Glow, Danger Zone) from `#sidebar-view-settings` into `#settings-pane-workspace` and `#settings-pane-appearance`.
* [ ] Remove `#sidebar-view-settings` from sidebar in `index.template.html`.
* [ ] Update `#tab-nav-settings` click handler in `ui_layout.js` to invoke `openSettingsModal('workspace')`.
* [ ] Ensure `applyConfigToUI()` updates inputs properly within the new container.

### Phase 3: Model Providers Migration

* [ ] Embed the two-column provider UI (`#mm-sidebar` + `#mm-detail`) into `#settings-pane-models`.
* [ ] Remove obsolete `#models-modal-overlay` container from `index.template.html`.
* [ ] Redirect all callers of `openModelsModal()` (`#model-select-config-btn`, `.btn-models-edit`, `#tool-model-config-btn`) to `openSettingsModal('models')`.
* [ ] Verify search/add/remove/proxy/vision functionality in the models tab.

### Phase 4: Security & Tools Migration

* [ ] Migrate `#tools-list` and `#shield-agent-switch` from `#settings-popover` into `#settings-pane-security`.
* [ ] Remove obsolete `#settings-popover` container.
* [ ] Update `#btn-settings-toggle` to call `openSettingsModal('security')`.
* [ ] Verify tri-switch permissions (`never`, `ask`, `always`) and lock states operate identically.

### Phase 5: MCP & About Tab Migration

* [ ] Move MCP Server URL input, connect button, and bundle creator into `#settings-pane-mcp`.
* [ ] Move About Workbench logo, version, and links into `#settings-pane-about`.
* [ ] Remove `#about-modal-overlay`.
* [ ] Update `#btn-about-toggle` to call `openSettingsModal('about')`.

### Phase 6: Polish, Shortcuts & Verification

* [ ] Bind global `Ctrl+,` / `Cmd+,` keyboard shortcut to open settings.
* [ ] Ensure `Escape` key closes the settings modal without conflict with Monaco editor or search overlays.
* [ ] Mobile audit: Verify all panes adapt smoothly down to $375\text{px}$ viewports.
* [ ] Line count audit: Verify no JavaScript file exceeds 700 lines (or grows significantly).
* [ ] Run `python3 build_esbuild.py` and execute existing tests (`tests/test_server_webdav_api.py`).

---

## 7. Risk Analysis & Mitigation Strategies

| Risk | Impact | Mitigation |
| --- | --- | --- |
| **Dangling DOM References** | JS trying to access removed elements like `#models-modal-close` or `#settings-popover` could throw `TypeError`. | Thorough audit of all event-listener registrations during removal; replace with unified modal listeners. |
| **Monaco Editor Widget Offset** | Model search picker in Monaco calculates offsets based on editor position. | `showModelPickerWidget` remains unchanged as it operates in Monaco's editor space, not the modal. |
| **Mobile Screen Real Estate** | Two-column settings layouts (like Model Providers) can feel cramped on mobile phones. | Use CSS media queries to stack `#settings-modal-nav` horizontally at the top, or use a drill-down pattern on mobile. |
| **File Bloat** | Violating the user's 600–700 line limit. | All modal routing isolated in `settings_modal.js` (~320 lines) and CSS in `settings-modal.css` (~300 lines). |
