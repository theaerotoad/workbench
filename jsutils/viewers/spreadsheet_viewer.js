const VIEWER_META = {
    id: "spreadsheet_viewer",
    name: "Spreadsheet",
    description: "Read-only spreadsheet viewer for XLSX, XLS, ODS, CSV, and TSV powered by Jspreadsheet CE v5 and TabularJS. Preserves Excel tabs, cell formatting, merges, row/column dimensions, hidden items, comments, and formulas.",
    icon: "grid_on",
    color: "var(--green)",
    extensions: [".xlsx", ".xls", ".ods", ".csv", ".tsv"],
    mode: "any",
    defaultView: "viewer",
    capabilities: ["read"],
    settings: [
        {
            key: "rawFormulas",
            label: "Show raw formulas",
            type: "boolean",
            default: false,
            description: "Display raw formula strings instead of evaluated cell values."
        },
        {
            key: "csvFirstRowHeader",
            label: "CSV/TSV first row is header",
            type: "boolean",
            default: true,
            description: "Use row 1 as column headers when viewing CSV or TSV files."
        },
        {
            key: "forceGridlines",
            label: "Always show gridlines",
            type: "boolean",
            default: true,
            description: "Render gridlines even on Excel worksheets configured to hide them."
        },
        {
            key: "forceWrap",
            label: "Wrap text in all cells",
            type: "boolean",
            default: false,
            description: "Force multiline text wrapping across every cell."
        },
        {
            key: "showHidden",
            label: "Show hidden tabs, rows & columns",
            type: "boolean",
            default: false,
            description: "Reveal hidden Excel worksheets, rows, and columns with a dashed indicator."
        },
        {
            key: "defaultZoom",
            label: "Default zoom (%)",
            type: "number",
            default: 100,
            min: 40,
            max: 250,
            description: "Initial zoom percentage applied to the spreadsheet grid (40% to 250%)."
        },
        {
            key: "showInspectorByDefault",
            label: "Show formula & status bar by default",
            type: "boolean",
            default: false,
            description: "Keep the formula bar, search box, and bottom status bar visible on open instead of maximizing grid area."
        }
    ]
};

const CDN_ASSETS = {
    jsuitesCss: [
        "https://cdn.jsdelivr.net/npm/jsuites@5/dist/jsuites.min.css",
        "https://cdn.jsdelivr.net/npm/jsuites@5/dist/jsuites.css"
    ],
    jspreadsheetCss: [
        "https://cdn.jsdelivr.net/npm/jspreadsheet-ce@5/dist/jspreadsheet.min.css",
        "https://cdn.jsdelivr.net/npm/jspreadsheet-ce@5/dist/jspreadsheet.css"
    ],
    jsuitesJs: [
        "https://cdn.jsdelivr.net/npm/jsuites@5/dist/jsuites.min.js",
        "https://cdn.jsdelivr.net/npm/jsuites@5/dist/jsuites.js"
    ],
    jspreadsheetJs: [
        "https://cdn.jsdelivr.net/npm/jspreadsheet-ce@5/dist/index.min.js",
        "https://cdn.jsdelivr.net/npm/jspreadsheet-ce@5/dist/index.js"
    ],
    tabularJs: [
        "https://cdn.jsdelivr.net/npm/tabularjs@2/dist/index.min.js",
        "https://cdn.jsdelivr.net/npm/tabularjs@2/dist/index.js",
        "https://cdn.jsdelivr.net/npm/tabularjs/dist/index.min.js"
    ]
};

const MIME_BY_EXT = {
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".xls": "application/vnd.ms-excel",
    ".ods": "application/vnd.oasis.opendocument.spreadsheet",
    ".csv": "text/csv",
    ".tsv": "text/tab-separated-values"
};

let libsPromise = null;

function loadStylesheet(url) {
    return new Promise((resolve, reject) => {
        if (document.querySelector(`link[data-sheet-cdn="${url}"]`)) {
            resolve(url);
            return;
        }
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.type = "text/css";
        link.href = url;
        link.dataset.sheetCdn = url;
        link.onload = () => resolve(url);
        link.onerror = () => {
            link.remove();
            reject(new Error(`Failed to load stylesheet: ${url}`));
        };
        document.head.appendChild(link);
    });
}

function loadScript(url) {
    return new Promise((resolve, reject) => {
        if (document.querySelector(`script[data-sheet-cdn="${url}"]`)) {
            resolve(url);
            return;
        }
        const script = document.createElement("script");
        script.src = url;
        script.async = false;
        script.dataset.sheetCdn = url;
        script.onload = () => resolve(url);
        script.onerror = () => {
            script.remove();
            reject(new Error(`Failed to load script: ${url}`));
        };
        document.head.appendChild(script);
    });
}

async function loadWithFallback(urls, loader) {
    let lastError = null;
    for (const url of urls) {
        try {
            return await loader(url);
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError || new Error("Failed to load CDN asset.");
}

function ensureLibrariesLoaded() {
    if (libsPromise) return libsPromise;

    libsPromise = (async () => {
        const cssTask = Promise.all([
            loadWithFallback(CDN_ASSETS.jsuitesCss, loadStylesheet),
            loadWithFallback(CDN_ASSETS.jspreadsheetCss, loadStylesheet)
        ]);

        const jssChain = (async () => {
            if (typeof window.jSuites === "undefined") {
                await loadWithFallback(CDN_ASSETS.jsuitesJs, loadScript);
            }
            if (typeof window.jspreadsheet === "undefined") {
                await loadWithFallback(CDN_ASSETS.jspreadsheetJs, loadScript);
            }
        })();

        const tabularTask = (async () => {
            if (typeof window.tabularjs === "undefined") {
                await loadWithFallback(CDN_ASSETS.tabularJs, loadScript);
            }
        })();

        await Promise.all([cssTask, jssChain, tabularTask]);

        const jssFn = typeof window.jspreadsheet === "function"
            ? window.jspreadsheet
            : window.jspreadsheet?.default;
        const tabularFn = typeof window.tabularjs === "function"
            ? window.tabularjs
            : window.tabularjs?.default;

        if (typeof jssFn !== "function") {
            throw new Error("Jspreadsheet CE loaded but did not expose a global constructor.");
        }
        if (typeof tabularFn !== "function") {
            throw new Error("TabularJS loaded but did not expose a global parser function.");
        }

        return { jspreadsheet: jssFn, tabularjs: tabularFn };
    })().catch((err) => {
        libsPromise = null;
        throw err;
    });

    return libsPromise;
}

function colIndexToLetters(index) {
    let n = index;
    let letters = "";
    while (n >= 0) {
        letters = String.fromCharCode((n % 26) + 65) + letters;
        n = Math.floor(n / 26) - 1;
    }
    return letters;
}

function lettersToColIndex(letters) {
    let idx = 0;
    const upper = String(letters || "").toUpperCase();
    for (let i = 0; i < upper.length; i++) {
        idx = idx * 26 + (upper.charCodeAt(i) - 64);
    }
    return idx - 1;
}

function parseCellAddress(addr) {
    const match = /^([A-Za-z]+)(\d+)$/.exec(String(addr || "").trim());
    if (!match) return null;
    return {
        col: lettersToColIndex(match[1]),
        row: parseInt(match[2], 10) - 1
    };
}

function coordsToAddress(col, row) {
    return colIndexToLetters(col) + String(row + 1);
}

function sanitizeInlineCss(css) {
    if (!css || typeof css !== "string") return "";
    // Strip external resource fetches or legacy expressions from untrusted workbook styles
    return css
        .replace(/url\s*\([^)]*\)/gi, "")
        .replace(/expression\s*\([^)]*\)/gi, "")
        .replace(/@import[^;]*;?/gi, "")
        .trim();
}

function appendCssDeclaration(baseCss, prop, value) {
    if (!value) return baseCss;
    const clean = baseCss ? baseCss.trim().replace(/;?\s*$/, "; ") : "";
    return `${clean}${prop}: ${value};`;
}

function buildResolvedStyles(ws, globalStylePalette, rowCount, colCount) {
    const resolved = {};
    const palette = Array.isArray(globalStylePalette) ? globalStylePalette : [];

    const lookupCss = (val) => {
        if (typeof val === "number") {
            return sanitizeInlineCss(palette[val] || "");
        }
        if (typeof val === "string") {
            return sanitizeInlineCss(val);
        }
        return "";
    };

    const assignCss = (addr, css) => {
        if (!css) return;
        if (resolved[addr]) {
            const existing = resolved[addr].trim().replace(/;?\s*$/, "; ");
            resolved[addr] = existing + css;
        } else {
            resolved[addr] = css;
        }
    };

    if (ws.style && typeof ws.style === "object") {
        for (const [key, rawStyle] of Object.entries(ws.style)) {
            const css = lookupCss(rawStyle);
            if (!css) continue;

            if (key.includes(":")) {
                const [startToken, endToken] = key.split(":");
                const colOnly = /^[A-Za-z]+$/.test(startToken) && /^[A-Za-z]+$/.test(endToken);
                const rowOnly = /^\d+$/.test(startToken) && /^\d+$/.test(endToken);

                if (colOnly) {
                    const c1 = lettersToColIndex(startToken);
                    const c2 = Math.min(lettersToColIndex(endToken), colCount - 1);
                    for (let r = 0; r < rowCount; r++) {
                        for (let c = c1; c <= c2; c++) {
                            assignCss(coordsToAddress(c, r), css);
                        }
                    }
                } else if (rowOnly) {
                    const r1 = parseInt(startToken, 10) - 1;
                    const r2 = Math.min(parseInt(endToken, 10) - 1, rowCount - 1);
                    for (let r = r1; r <= r2; r++) {
                        for (let c = 0; c < colCount; c++) {
                            assignCss(coordsToAddress(c, r), css);
                        }
                    }
                } else {
                    const p1 = parseCellAddress(startToken);
                    const p2 = parseCellAddress(endToken);
                    if (p1 && p2) {
                        const rMin = Math.max(0, Math.min(p1.row, p2.row));
                        const rMax = Math.min(rowCount - 1, Math.max(p1.row, p2.row));
                        const cMin = Math.max(0, Math.min(p1.col, p2.col));
                        const cMax = Math.min(colCount - 1, Math.max(p1.col, p2.col));
                        for (let r = rMin; r <= rMax; r++) {
                            for (let c = cMin; c <= cMax; c++) {
                                assignCss(coordsToAddress(c, r), css);
                            }
                        }
                    }
                }
            } else {
                assignCss(key.toUpperCase(), css);
            }
        }
    }

    if (ws.cells && typeof ws.cells === "object") {
        for (const [addrKey, meta] of Object.entries(ws.cells)) {
            if (!meta || typeof meta !== "object") continue;
            const addr = addrKey.toUpperCase();
            let css = resolved[addr] || "";

            if (meta.align && !/text-align\s*:/i.test(css)) {
                css = appendCssDeclaration(css, "text-align", meta.align);
            }
            if (meta.verticalAlign && !/vertical-align\s*:/i.test(css)) {
                css = appendCssDeclaration(css, "vertical-align", meta.verticalAlign);
            }
            if (meta.wrap === true) {
                css = appendCssDeclaration(css, "white-space", "pre-wrap");
                css = appendCssDeclaration(css, "word-break", "break-word");
            }
            if (meta.s !== undefined) {
                const extra = lookupCss(meta.s);
                if (extra) {
                    css = css ? `${css.trim().replace(/;?\s*$/, "; ")}${extra}` : extra;
                }
            }

            if (css) {
                resolved[addr] = css;
            }
        }
    }

    return resolved;
}

function estimateColumnWidth(data, colIdx, headerTitle) {
    let maxLen = String(headerTitle || "").length;
    const sampleRows = Math.min(data.length, 200);
    for (let r = 0; r < sampleRows; r++) {
        const val = data[r]?.[colIdx];
        if (val !== null && val !== undefined) {
            const firstLine = String(val).split(/\r?\n/)[0];
            if (firstLine.length > maxLen) maxLen = firstLine.length;
        }
    }
    return Math.min(340, Math.max(76, Math.round(maxLen * 8.2 + 26)));
}

function computeSheetDimensions(ws) {
    const rawData = Array.isArray(ws.data) ? ws.data : [];
    let rows = rawData.length;
    let cols = 0;

    for (let r = 0; r < rawData.length; r++) {
        if (Array.isArray(rawData[r]) && rawData[r].length > cols) {
            cols = rawData[r].length;
        }
    }

    if (Array.isArray(ws.minDimensions) && ws.minDimensions.length === 2) {
        cols = Math.max(cols, Number(ws.minDimensions[0]) || 0);
        rows = Math.max(rows, Number(ws.minDimensions[1]) || 0);
    }

    if (Array.isArray(ws.columns)) {
        cols = Math.max(cols, ws.columns.length);
    }

    if (ws.mergeCells && typeof ws.mergeCells === "object") {
        for (const [anchor, span] of Object.entries(ws.mergeCells)) {
            const pos = parseCellAddress(anchor);
            if (pos && Array.isArray(span)) {
                cols = Math.max(cols, pos.col + (Number(span[0]) || 1));
                rows = Math.max(rows, pos.row + (Number(span[1]) || 1));
            }
        }
    }

    return {
        rows: Math.max(1, rows),
        cols: Math.max(1, cols)
    };
}

const ZOOM_MIN = 0.4;
const ZOOM_MAX = 2.5;
const ZOOM_STEP = 0.1;

function clampZoom(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return 1;
    const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, num));
    return Math.round(clamped * 100) / 100;
}

function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function mount(root, api) {
    let destroyed = false;
    let loadSeq = 0;
    let libs = null;

    const supportsCssZoom = typeof CSS !== "undefined" && typeof CSS.supports === "function"
        ? CSS.supports("zoom", "1.2")
        : true;

    const initialSettings = await api.getAllSettings();
    let lastDefaultZoom = Number(initialSettings.defaultZoom) || 100;

    const state = {
        parsedWorkbook: null,
        isDelimited: [".csv", ".tsv"].includes(String(api.file.ext || "").toLowerCase()),
        instances: [],
        sheetMeta: [],
        activeSheetIndex: 0,
        lastSelection: null,
        searchMatches: [],
        searchCursor: -1,
        zoom: clampZoom(lastDefaultZoom / 100),
        ui: {
            showInspector: Boolean(initialSettings.showInspectorByDefault),
            showOptions: false
        },
        options: {
            rawFormulas: Boolean(initialSettings.rawFormulas),
            csvFirstRowHeader: initialSettings.csvFirstRowHeader !== false,
            forceGridlines: initialSettings.forceGridlines !== false,
            forceWrap: Boolean(initialSettings.forceWrap),
            showHidden: Boolean(initialSettings.showHidden)
        }
    };

    const styleEl = document.createElement("style");
    styleEl.textContent = `
        * { box-sizing: border-box; }
        .sv-shell {
            display: flex;
            flex-direction: column;
            width: 100%;
            height: 100%;
            background: var(--bg-main);
            color: var(--fg);
            font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
            overflow: hidden;
        }
        .sv-hidden {
            display: none !important;
        }
        .sv-bar {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 5px 10px;
            background: var(--bg-panel);
            border-bottom: 1px solid var(--border);
            flex-shrink: 0;
            flex-wrap: wrap;
        }
        .sv-options-bar {
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 5px 10px;
            background: var(--bg-panel);
            border-bottom: 1px solid var(--border);
            flex-shrink: 0;
            flex-wrap: wrap;
            font-size: 11.5px;
        }
        .sv-opt-chip {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            height: 24px;
            padding: 0 8px;
            border-radius: 4px;
            border: 1px solid var(--border);
            background: var(--bg-input);
            color: var(--dim);
            font-size: 11.5px;
            cursor: pointer;
            user-select: none;
            white-space: nowrap;
        }
        .sv-opt-chip:hover {
            border-color: var(--primary);
            color: var(--fg);
        }
        .sv-opt-chip.active {
            border-color: var(--primary);
            color: var(--primary-text, var(--primary));
            background: rgba(var(--primary-rgb, 14, 165, 233), 0.14);
            background: color-mix(in srgb, var(--primary, #0284c7) 14%, var(--bg-input));
            font-weight: 500;
        }
        .sv-opt-btn {
            display: inline-flex;
            align-items: center;
            height: 24px;
            padding: 0 8px;
            border-radius: 4px;
            border: 1px solid var(--border);
            background: var(--bg-input);
            color: var(--fg);
            font-size: 11.5px;
            cursor: pointer;
            white-space: nowrap;
        }
        .sv-opt-btn:hover {
            border-color: var(--primary);
            color: var(--primary-text, var(--primary));
        }
        .sv-opt-sep {
            width: 1px;
            height: 16px;
            background: var(--border);
            margin: 0 2px;
        }
        .sv-close-btn {
            height: 24px;
            width: 24px;
            padding: 0;
            margin-left: auto;
            border-radius: 4px;
            border: 1px solid transparent;
            background: transparent;
            color: var(--dim);
            font-size: 15px;
            line-height: 1;
            cursor: pointer;
        }
        .sv-close-btn:hover {
            border-color: var(--border);
            background: var(--bg-input);
            color: var(--fg);
        }
        .sv-zoom-float {
            position: absolute;
            right: 14px;
            bottom: 14px;
            z-index: 15;
            padding: 3px 8px;
            border-radius: 999px;
            border: 1px solid var(--border);
            background: var(--bg-panel);
            color: var(--fg);
            font-family: var(--font-mono, monospace);
            font-size: 11px;
            cursor: pointer;
            opacity: 0.9;
            box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
        }
        .sv-zoom-float:hover {
            opacity: 1;
            border-color: var(--primary);
            color: var(--primary-text, var(--primary));
        }
        .sv-formula-wrap {
            display: flex;
            align-items: center;
            gap: 6px;
            flex: 1 1 280px;
            min-width: 180px;
        }
        .sv-cell-ref {
            min-width: 68px;
            padding: 3px 7px;
            text-align: center;
            font-family: var(--font-mono, monospace);
            font-size: 11px;
            font-weight: 600;
            background: var(--bg-input);
            color: var(--primary-text, var(--primary));
            border: 1px solid var(--border);
            border-radius: 4px;
            user-select: all;
            white-space: nowrap;
        }
        .sv-fx {
            font-family: Georgia, serif;
            font-style: italic;
            font-weight: 700;
            font-size: 12px;
            color: var(--dim);
            user-select: none;
        }
        .sv-formula-input {
            flex: 1;
            min-width: 100px;
            height: 26px;
            padding: 0 8px;
            border-radius: 4px;
            border: 1px solid var(--border);
            background: var(--bg-input);
            color: var(--fg);
            font-family: var(--font-mono, monospace);
            font-size: 11.5px;
            outline: none;
        }
        .sv-comment-chip {
            display: none;
            align-items: center;
            gap: 4px;
            max-width: 240px;
            padding: 3px 7px;
            border-radius: 4px;
            border: 1px solid var(--yellow, #eab308);
            background: var(--bg-card, var(--bg-input));
            color: var(--yellow, #eab308);
            font-size: 11px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .sv-comment-chip.visible {
            display: inline-flex;
        }
        .sv-search-wrap {
            display: flex;
            align-items: center;
            gap: 4px;
        }
        .sv-search {
            height: 26px;
            width: 165px;
            padding: 0 8px;
            border-radius: 4px;
            border: 1px solid var(--border);
            background: var(--bg-input);
            color: var(--fg);
            font-size: 11.5px;
            outline: none;
        }
        .sv-search:focus {
            border-color: var(--primary);
        }
        .sv-search-count {
            font-size: 11px;
            color: var(--dim);
            font-family: var(--font-mono, monospace);
            min-width: 44px;
            text-align: center;
        }
        .sv-nav-btn {
            height: 26px;
            padding: 0 7px;
            border-radius: 4px;
            border: 1px solid var(--border);
            background: var(--bg-input);
            color: var(--fg);
            font-size: 11px;
            cursor: pointer;
        }
        .sv-nav-btn:hover:not(:disabled) {
            border-color: var(--primary);
            color: var(--primary-text, var(--primary));
        }
        .sv-nav-btn:disabled {
            opacity: 0.4;
            cursor: default;
        }
        .sv-workspace {
            position: relative;
            flex: 1;
            min-height: 0;
            width: 100%;
            overflow: hidden;
            background: var(--bg-main);
        }
        .sv-host {
            width: 100%;
            height: 100%;
            overflow: hidden;
        }
        .sv-overlay {
            position: absolute;
            inset: 0;
            display: none;
            align-items: center;
            justify-content: center;
            flex-direction: column;
            gap: 10px;
            padding: 24px;
            text-align: center;
            background: var(--bg-main);
            color: var(--fg);
            z-index: 20;
        }
        .sv-overlay.active {
            display: flex;
        }
        .sv-spinner {
            width: 28px;
            height: 28px;
            border: 2.5px solid var(--border);
            border-top-color: var(--primary);
            border-radius: 50%;
            animation: sv-spin 0.75s linear infinite;
        }
        @keyframes sv-spin {
            to { transform: rotate(360deg); }
        }
        .sv-error-card {
            max-width: 480px;
            padding: 18px 20px;
            border-radius: 8px;
            border: 1px solid var(--red, #ef4444);
            background: var(--bg-panel);
            text-align: left;
        }
        .sv-error-title {
            font-size: 13px;
            font-weight: 600;
            color: var(--red, #ef4444);
            margin-bottom: 6px;
        }
        .sv-error-msg {
            font-size: 12px;
            line-height: 1.45;
            color: var(--fg);
            margin-bottom: 12px;
            word-break: break-word;
        }
        .sv-retry-btn {
            padding: 5px 12px;
            border-radius: 5px;
            border: 1px solid var(--primary);
            background: var(--primary);
            color: var(--on-accent, #ffffff);
            font-size: 12px;
            font-weight: 500;
            cursor: pointer;
        }
        .sv-statusbar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            padding: 4px 10px;
            background: var(--bg-panel);
            border-top: 1px solid var(--border);
            font-size: 11px;
            color: var(--dim);
            font-family: var(--font-mono, monospace);
            flex-shrink: 0;
            white-space: nowrap;
            overflow-x: auto;
        }
        .sv-status-group {
            display: flex;
            align-items: center;
            gap: 12px;
        }
        .sv-status-group strong {
            color: var(--fg);
            font-weight: 600;
        }
        .sv-ro-pill {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            color: var(--fg);
        }
        .sv-ro-dot {
            width: 6px;
            height: 6px;
            border-radius: 50%;
            background: var(--green, #22c55e);
        }
        .sv-zoom-controls {
            display: inline-flex;
            align-items: center;
            gap: 2px;
            padding-left: 8px;
            border-left: 1px solid var(--border);
        }
        .sv-zoom-btn {
            height: 20px;
            min-width: 20px;
            padding: 0 5px;
            border-radius: 3px;
            border: 1px solid transparent;
            background: transparent;
            color: var(--dim);
            font-family: var(--font-mono, monospace);
            font-size: 11px;
            line-height: 1;
            cursor: pointer;
        }
        .sv-zoom-btn:hover:not(:disabled) {
            border-color: var(--border);
            background: var(--bg-input);
            color: var(--fg);
        }
        .sv-zoom-btn:disabled {
            opacity: 0.35;
            cursor: default;
        }
        .sv-zoom-val {
            min-width: 40px;
            text-align: center;
            color: var(--fg);
        }

        /* Jspreadsheet CE v5 Integration & Ion Theme Harmony */
        .sv-host .jss_tabs {
            height: 100%;
            display: flex;
            flex-direction: column;
            background: var(--bg-panel);
        }
        .sv-host .jtabs-headers {
            background: var(--bg-panel) !important;
            border-bottom: 1px solid var(--border) !important;
            flex-shrink: 0;
        }
        .sv-host .jtabs-headers > div {
            color: var(--dim) !important;
            background: transparent !important;
            border-color: var(--border) !important;
            font-size: 12px;
        }
        .sv-host .jtabs-headers > div.jtabs-selected {
            color: var(--fg) !important;
            background: var(--bg-main) !important;
            border-bottom: 2px solid var(--primary) !important;
            font-weight: 600;
        }
        .sv-host .jtabs-content {
            flex: 1;
            min-height: 0;
            overflow: hidden;
        }
        .sv-host .jss_worksheet_container,
        .sv-host .jss_container {
            width: 100%;
            height: 100%;
            background: transparent;
        }
        .sv-host .jss_worksheet thead td,
        .sv-host .jss_worksheet tbody td.jss_row {
            background: var(--bg-panel) !important;
            color: var(--dim) !important;
            border-color: var(--border) !important;
            font-family: var(--font-mono, monospace);
            font-size: 11px;
        }

        /* Delimited files (CSV/TSV) adopt Ion's native theme fully */
        .sv-host.sv-theme-native .jss_content {
            background: var(--bg-main);
        }
        .sv-host.sv-theme-native .jss_worksheet tbody td[data-x][data-y] {
            background-color: var(--bg-main);
            color: var(--fg);
            border-color: var(--border);
            font-family: var(--font-mono, monospace);
            font-size: 12px;
        }

        /* Styled Excel/ODS workbooks keep light paper canvas so embedded font colors & fills stay legible */
        .sv-host.sv-theme-paper .jss_content {
            background: #ffffff;
        }
        .sv-host.sv-theme-paper .jss_worksheet {
            font-family: Calibri, "Segoe UI", Arial, sans-serif;
            color: #0f172a;
        }
        .sv-host.sv-theme-paper .jss_worksheet tbody td[data-x][data-y] {
            background-color: #ffffff;
            color: #0f172a;
            border-color: #e2e8f0;
        }

        /* Strict read-only UI trims: hide add-tab button and selection drag-fill corner */
        .sv-host .jtabs-add,
        .sv-host .jss_worksheet_add,
        .sv-host .jtabs-controls [data-icon="add"],
        .sv-host .jss_corner {
            display: none !important;
        }

        /* Wrap all override */
        .sv-host.force-wrap td[data-x][data-y] {
            white-space: pre-wrap !important;
            word-break: break-word !important;
        }

        /* Honor Excel hidden gridlines */
        .sv-host .no-gridlines td[data-x][data-y] {
            border-color: transparent !important;
        }

        /* Hidden Excel rows & columns */
        .sv-host tr.excel-hidden-row {
            display: none;
        }
        .sv-host.reveal-hidden tr.excel-hidden-row {
            display: table-row;
            opacity: 0.58;
            outline: 1px dashed var(--dim);
        }
        .sv-host .excel-hidden-col {
            display: none !important;
        }
        .sv-host.reveal-hidden .excel-hidden-col {
            display: table-cell !important;
            opacity: 0.58;
        }

        /* Cell & Region Selection Highlight (layered over native themes and inline Excel styles) */
        .sv-host .jss_worksheet tbody td.sv-sel,
        .sv-host .jss_worksheet tbody td.highlight {
            --sv-sel-t: 0 0 0 0 transparent;
            --sv-sel-r: 0 0 0 0 transparent;
            --sv-sel-b: 0 0 0 0 transparent;
            --sv-sel-l: 0 0 0 0 transparent;
            background-image: linear-gradient(
                rgba(var(--primary-rgb, 14, 165, 233), 0.22),
                rgba(var(--primary-rgb, 14, 165, 233), 0.22)
            ) !important;
            background-image: linear-gradient(
                color-mix(in srgb, var(--primary, #0284c7) 22%, transparent),
                color-mix(in srgb, var(--primary, #0284c7) 22%, transparent)
            ) !important;
            box-shadow: var(--sv-sel-t), var(--sv-sel-r), var(--sv-sel-b), var(--sv-sel-l) !important;
        }
        .sv-host .jss_worksheet tbody td.sv-sel-anchor,
        .sv-host .jss_worksheet tbody td.highlight-selected {
            background-image: linear-gradient(
                rgba(var(--primary-rgb, 14, 165, 233), 0.12),
                rgba(var(--primary-rgb, 14, 165, 233), 0.12)
            ) !important;
            background-image: linear-gradient(
                color-mix(in srgb, var(--primary, #0284c7) 12%, transparent),
                color-mix(in srgb, var(--primary, #0284c7) 12%, transparent)
            ) !important;
        }
        .sv-host .jss_worksheet tbody td.sv-sel-top,
        .sv-host .jss_worksheet tbody td.highlight-top {
            --sv-sel-t: inset 0 2px 0 0 var(--primary, #0284c7);
        }
        .sv-host .jss_worksheet tbody td.sv-sel-right,
        .sv-host .jss_worksheet tbody td.highlight-right {
            --sv-sel-r: inset -2px 0 0 0 var(--primary, #0284c7);
        }
        .sv-host .jss_worksheet tbody td.sv-sel-bottom,
        .sv-host .jss_worksheet tbody td.highlight-bottom {
            --sv-sel-b: inset 0 -2px 0 0 var(--primary, #0284c7);
        }
        .sv-host .jss_worksheet tbody td.sv-sel-left,
        .sv-host .jss_worksheet tbody td.highlight-left {
            --sv-sel-l: inset 2px 0 0 0 var(--primary, #0284c7);
        }
        .sv-host .jss_worksheet thead td.selected,
        .sv-host .jss_worksheet thead td.sv-sel-header,
        .sv-host .jss_worksheet tbody td.jss_row.selected,
        .sv-host .jss_worksheet tbody td.sv-sel-header {
            background-color: rgba(var(--primary-rgb, 14, 165, 233), 0.22) !important;
            background-color: color-mix(in srgb, var(--primary, #0284c7) 22%, var(--bg-panel)) !important;
            color: var(--primary-text, var(--primary)) !important;
            font-weight: 700;
        }

        /* Search highlights */
        .sv-host .jss_worksheet tbody td.sv-search-match {
            box-shadow: inset 0 0 0 2px #f59e0b !important;
            background-image: linear-gradient(rgba(245, 158, 11, 0.26), rgba(245, 158, 11, 0.26)) !important;
        }
        .sv-host .jss_worksheet tbody td.sv-search-current {
            box-shadow: inset 0 0 0 2px #ef4444 !important;
            background-image: linear-gradient(rgba(239, 68, 68, 0.30), rgba(239, 68, 68, 0.30)) !important;
        }
    `;
    document.head.appendChild(styleEl);

    const shell = document.createElement("div");
    shell.className = "sv-shell";

    // Formula & Search Bar
    const bar = document.createElement("div");
    bar.className = "sv-bar";

    const formulaWrap = document.createElement("div");
    formulaWrap.className = "sv-formula-wrap";

    const cellRefEl = document.createElement("div");
    cellRefEl.className = "sv-cell-ref";
    cellRefEl.textContent = "—";

    const fxTag = document.createElement("span");
    fxTag.className = "sv-fx";
    fxTag.textContent = "fx";

    const formulaInput = document.createElement("input");
    formulaInput.type = "text";
    formulaInput.className = "sv-formula-input";
    formulaInput.readOnly = true;
    formulaInput.placeholder = "Select any cell to inspect raw value or formula...";
    formulaInput.setAttribute("aria-label", "Selected cell value or formula");

    const commentChip = document.createElement("div");
    commentChip.className = "sv-comment-chip";
    const commentTextEl = document.createElement("span");
    commentChip.appendChild(commentTextEl);

    formulaWrap.append(cellRefEl, fxTag, formulaInput, commentChip);

    const searchWrap = document.createElement("div");
    searchWrap.className = "sv-search-wrap";

    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "sv-search";
    searchInput.placeholder = "Find in active tab...";
    searchInput.spellcheck = false;
    searchInput.autocomplete = "off";

    const searchCountEl = document.createElement("span");
    searchCountEl.className = "sv-search-count";

    const prevMatchBtn = document.createElement("button");
    prevMatchBtn.type = "button";
    prevMatchBtn.className = "sv-nav-btn";
    prevMatchBtn.textContent = "▲";
    prevMatchBtn.title = "Previous match (Shift+Enter)";
    prevMatchBtn.disabled = true;

    const nextMatchBtn = document.createElement("button");
    nextMatchBtn.type = "button";
    nextMatchBtn.className = "sv-nav-btn";
    nextMatchBtn.textContent = "▼";
    nextMatchBtn.title = "Next match (Enter)";
    nextMatchBtn.disabled = true;

    const closeInspectorBtn = document.createElement("button");
    closeInspectorBtn.type = "button";
    closeInspectorBtn.className = "sv-close-btn";
    closeInspectorBtn.textContent = "×";
    closeInspectorBtn.title = "Hide formula, search & status bars";

    searchWrap.append(searchInput, searchCountEl, prevMatchBtn, nextMatchBtn, closeInspectorBtn);
    bar.append(formulaWrap, searchWrap);

    // Collapsible Advanced Options Bar
    const optionsBar = document.createElement("div");
    optionsBar.className = "sv-options-bar";

    const makeOptChip = (label, title) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "sv-opt-chip";
        btn.textContent = label;
        btn.title = title;
        return btn;
    };

    const optFormulasBtn = makeOptChip("Raw Formulas", "Show raw formula strings instead of evaluated values");
    const optWrapBtn = makeOptChip("Wrap All", "Force text wrapping across every cell");
    const optGridlinesBtn = makeOptChip("Gridlines", "Force gridlines on sheets configured without them");
    const optHiddenBtn = makeOptChip("Show Hidden", "Reveal hidden Excel tabs, rows, and columns");
    const optCsvHeaderBtn = makeOptChip("CSV 1st Row Header", "Use row 1 as column headers for CSV/TSV files");

    const optSep = document.createElement("span");
    optSep.className = "sv-opt-sep";

    const optCopyJsonBtn = document.createElement("button");
    optCopyJsonBtn.type = "button";
    optCopyJsonBtn.className = "sv-opt-btn";
    optCopyJsonBtn.textContent = "Copy JSON";
    optCopyJsonBtn.title = "Copy active tab rows as JSON";

    const optReloadBtn = document.createElement("button");
    optReloadBtn.type = "button";
    optReloadBtn.className = "sv-opt-btn";
    optReloadBtn.textContent = "Reload";
    optReloadBtn.title = "Reload file from workspace";

    const closeOptionsBtn = document.createElement("button");
    closeOptionsBtn.type = "button";
    closeOptionsBtn.className = "sv-close-btn";
    closeOptionsBtn.textContent = "×";
    closeOptionsBtn.title = "Hide options bar";

    optionsBar.append(
        optFormulasBtn,
        optWrapBtn,
        optGridlinesBtn,
        optHiddenBtn,
        optCsvHeaderBtn,
        optSep,
        optCopyJsonBtn,
        optReloadBtn,
        closeOptionsBtn
    );

    // Workspace & Overlays
    const workspace = document.createElement("div");
    workspace.className = "sv-workspace";

    const host = document.createElement("div");
    host.className = "sv-host";

    const zoomFloatBtn = document.createElement("button");
    zoomFloatBtn.type = "button";
    zoomFloatBtn.className = "sv-zoom-float sv-hidden";
    zoomFloatBtn.title = "Spreadsheet zoom — click to reset to 100% (Ctrl + 0)";

    const loadingOverlay = document.createElement("div");
    loadingOverlay.className = "sv-overlay active";
    const spinner = document.createElement("div");
    spinner.className = "sv-spinner";
    const loadingText = document.createElement("div");
    loadingText.style.fontSize = "12.5px";
    loadingText.style.color = "var(--dim)";
    loadingText.textContent = "Loading spreadsheet engine...";
    loadingOverlay.append(spinner, loadingText);

    const errorOverlay = document.createElement("div");
    errorOverlay.className = "sv-overlay";
    const errorCard = document.createElement("div");
    errorCard.className = "sv-error-card";
    const errorTitle = document.createElement("div");
    errorTitle.className = "sv-error-title";
    const errorMsg = document.createElement("div");
    errorMsg.className = "sv-error-msg";
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "sv-retry-btn";
    retryBtn.textContent = "Retry";
    errorCard.append(errorTitle, errorMsg, retryBtn);
    errorOverlay.appendChild(errorCard);

    workspace.append(host, zoomFloatBtn, loadingOverlay, errorOverlay);

    // Status Bar
    const statusbar = document.createElement("div");
    statusbar.className = "sv-statusbar";

    const leftStatus = document.createElement("div");
    leftStatus.className = "sv-status-group";

    const roPill = document.createElement("span");
    roPill.className = "sv-ro-pill";
    const roDot = document.createElement("span");
    roDot.className = "sv-ro-dot";
    const roLabel = document.createElement("span");
    roLabel.textContent = "Read-Only";
    roPill.append(roDot, roLabel);

    const sheetInfoEl = document.createElement("span");
    sheetInfoEl.textContent = api.file.name || "Loading...";

    leftStatus.append(roPill, sheetInfoEl);

    const rightStatus = document.createElement("div");
    rightStatus.className = "sv-status-group";

    const rangeMetric = document.createElement("span");
    const rangeStrong = document.createElement("strong");
    rangeStrong.textContent = "—";
    rangeMetric.append("Sel: ", rangeStrong);

    const countMetric = document.createElement("span");
    countMetric.style.display = "none";
    const countStrong = document.createElement("strong");
    countMetric.append("Count: ", countStrong);

    const sumMetric = document.createElement("span");
    sumMetric.style.display = "none";
    const sumStrong = document.createElement("strong");
    sumMetric.append("Sum: ", sumStrong);

    const avgMetric = document.createElement("span");
    avgMetric.style.display = "none";
    const avgStrong = document.createElement("strong");
    avgMetric.append("Avg: ", avgStrong);

    const zoomControls = document.createElement("div");
    zoomControls.className = "sv-zoom-controls";

    const zoomOutBtn = document.createElement("button");
    zoomOutBtn.type = "button";
    zoomOutBtn.className = "sv-zoom-btn";
    zoomOutBtn.textContent = "−";
    zoomOutBtn.title = "Zoom out (Ctrl + - or Ctrl + Scroll Down)";

    const zoomResetBtn = document.createElement("button");
    zoomResetBtn.type = "button";
    zoomResetBtn.className = "sv-zoom-btn sv-zoom-val";
    zoomResetBtn.textContent = `${Math.round(state.zoom * 100)}%`;
    zoomResetBtn.title = "Reset spreadsheet zoom to 100% (Ctrl + 0)";

    const zoomInBtn = document.createElement("button");
    zoomInBtn.type = "button";
    zoomInBtn.className = "sv-zoom-btn";
    zoomInBtn.textContent = "+";
    zoomInBtn.title = "Zoom in (Ctrl + + or Ctrl + Scroll Up)";

    zoomControls.append(zoomOutBtn, zoomResetBtn, zoomInBtn);

    rightStatus.append(rangeMetric, countMetric, sumMetric, avgMetric, zoomControls);
    statusbar.append(leftStatus, rightStatus);

    shell.append(bar, optionsBar, workspace, statusbar);
    root.innerHTML = "";
    root.appendChild(shell);

    function setLoading(active, msg) {
        if (msg) loadingText.textContent = msg;
        loadingOverlay.classList.toggle("active", active);
        if (active) errorOverlay.classList.remove("active");
    }

    function showError(title, message) {
        setLoading(false);
        errorTitle.textContent = title;
        errorMsg.textContent = message;
        errorOverlay.classList.add("active");
    }

    function syncOptionControls() {
        optFormulasBtn.classList.toggle("active", state.options.rawFormulas);
        optWrapBtn.classList.toggle("active", state.options.forceWrap);
        optGridlinesBtn.classList.toggle("active", state.options.forceGridlines);
        optHiddenBtn.classList.toggle("active", state.options.showHidden);
        optCsvHeaderBtn.classList.toggle("active", state.options.csvFirstRowHeader);
        optCsvHeaderBtn.classList.toggle("sv-hidden", !state.isDelimited);
    }

    function syncChromeVisibility() {
        bar.classList.toggle("sv-hidden", !state.ui.showInspector);
        statusbar.classList.toggle("sv-hidden", !state.ui.showInspector);
        optionsBar.classList.toggle("sv-hidden", !state.ui.showOptions);
        updateZoomReadout();
        syncOptionControls();
        requestAnimationFrame(() => syncSpreadsheetHeight());
    }

    function updateDocActions() {
        api.setActions([
            {
                id: "copy_selection",
                label: "Copy",
                icon: "content_copy",
                title: "Copy selected range (or active tab) as TSV (Ctrl+C)"
            },
            {
                id: "toggle_inspector",
                label: "Inspect",
                icon: "search",
                active: state.ui.showInspector,
                title: "Toggle formula bar, search, and status bar (Ctrl+F)"
            },
            {
                id: "toggle_options",
                label: "Options",
                icon: "tune",
                active: state.ui.showOptions,
                title: "Toggle advanced options (formulas, wrap, gridlines, hidden, JSON, reload)"
            }
        ]);
    }

    function resetInspector() {
        cellRefEl.textContent = "—";
        formulaInput.value = "";
        commentChip.classList.remove("visible");
        commentTextEl.textContent = "";
        rangeStrong.textContent = "—";
        countMetric.style.display = "none";
        sumMetric.style.display = "none";
        avgMetric.style.display = "none";
    }

    function destroySpreadsheet() {
        try {
            if (libs?.jspreadsheet && typeof libs.jspreadsheet.destroy === "function") {
                libs.jspreadsheet.destroy(host, true);
            }
        } catch (_err) {
            // Fall back to DOM clear below
        }
        host.innerHTML = "";
        state.instances = [];
        state.sheetMeta = [];
        state.activeSheetIndex = 0;
        state.lastSelection = null;
        state.searchMatches = [];
        state.searchCursor = -1;
        resetInspector();
    }

    function buildWorksheetBundle(ws, index, globalStyles, isDelimited) {
        const useCsvHeader = isDelimited && state.options.csvFirstRowHeader;
        const rawData = Array.isArray(ws.data) ? ws.data : [[]];

        let headerRow = null;
        let bodyRows = rawData;

        if (useCsvHeader && rawData.length > 0) {
            headerRow = rawData[0];
            bodyRows = rawData.slice(1);
            if (bodyRows.length === 0) bodyRows = [[]];
        }

        const dims = computeSheetDimensions({
            ...ws,
            data: bodyRows,
            minDimensions: useCsvHeader && Array.isArray(ws.minDimensions)
                ? [ws.minDimensions[0], Math.max(1, ws.minDimensions[1] - 1)]
                : ws.minDimensions
        });

        const normalizedData = new Array(dims.rows);
        const rawCellMatrix = new Array(dims.rows);

        for (let r = 0; r < dims.rows; r++) {
            const srcRow = Array.isArray(bodyRows[r]) ? bodyRows[r] : [];
            const outRow = new Array(dims.cols);
            const rawRow = new Array(dims.cols);
            for (let c = 0; c < dims.cols; c++) {
                const v = srcRow[c];
                const cleanVal = (v === null || v === undefined) ? "" : v;
                outRow[c] = cleanVal;
                rawRow[c] = cleanVal;
            }
            normalizedData[r] = outRow;
            rawCellMatrix[r] = rawRow;
        }

        const srcCols = Array.isArray(ws.columns) ? ws.columns : [];
        const hiddenCols = new Set();
        const columns = [];

        for (let c = 0; c < dims.cols; c++) {
            const srcCol = srcCols[c] || {};
            const colLetter = colIndexToLetters(c);

            let title = colLetter;
            if (useCsvHeader && headerRow && headerRow[c] !== undefined && String(headerRow[c]).trim() !== "") {
                title = String(headerRow[c]);
            } else if (srcCol.title && String(srcCol.title).trim() !== "" && (isDelimited || srcCol.title !== colLetter)) {
                title = String(srcCol.title);
            }

            if (srcCol.hidden === true || srcCol.visible === false || srcCol.width === 0) {
                hiddenCols.add(c);
            }

            let width;
            if (srcCol.width !== undefined && srcCol.width !== null && srcCol.width !== "") {
                const parsedW = parseFloat(srcCol.width);
                if (!Number.isNaN(parsedW) && parsedW > 0) {
                    width = Math.min(720, Math.max(24, Math.round(parsedW)));
                }
            }
            if (!width) {
                width = isDelimited ? estimateColumnWidth(normalizedData, c, title) : 108;
            }

            const colConfig = {
                title,
                width,
                readOnly: true
            };
            if (srcCol.align) colConfig.align = srcCol.align;
            if (srcCol.mask) colConfig.mask = srcCol.mask;
            if (srcCol.type && ["text", "calendar", "checkbox", "html"].includes(srcCol.type)) {
                colConfig.type = srcCol.type;
            }

            columns.push(colConfig);
        }

        const rowsConfig = {};
        const hiddenRows = new Set();
        const explicitRowHeights = {};

        if (ws.rows && typeof ws.rows === "object") {
            const entries = Array.isArray(ws.rows)
                ? ws.rows.map((item, idx) => [String(idx), item])
                : Object.entries(ws.rows);

            for (const [rowKey, rowMeta] of entries) {
                if (!rowMeta || typeof rowMeta !== "object") continue;
                const rIdx = parseInt(rowKey, 10);
                if (Number.isNaN(rIdx) || rIdx < 0) continue;

                if (rowMeta.hidden === true || rowMeta.visible === false || rowMeta.height === 0) {
                    hiddenRows.add(rIdx);
                }
                if (rowMeta.height !== undefined && rowMeta.height !== null) {
                    const h = parseFloat(rowMeta.height);
                    if (!Number.isNaN(h) && h > 0) {
                        const clampedH = Math.min(600, Math.max(16, Math.round(h)));
                        rowsConfig[rIdx] = { height: clampedH };
                        explicitRowHeights[rIdx] = clampedH;
                    }
                }
            }
        }

        const resolvedStyles = useCsvHeader
            ? {}
            : buildResolvedStyles(ws, globalStyles, dims.rows, dims.cols);

        const mergeCells = {};
        let mergeCount = 0;
        if (!useCsvHeader && ws.mergeCells && typeof ws.mergeCells === "object") {
            for (const [anchor, span] of Object.entries(ws.mergeCells)) {
                const pos = parseCellAddress(anchor);
                if (!pos || !Array.isArray(span)) continue;
                const colspan = Math.max(1, Math.min(Number(span[0]) || 1, dims.cols - pos.col));
                const rowspan = Math.max(1, Math.min(Number(span[1]) || 1, dims.rows - pos.row));
                if (colspan > 1 || rowspan > 1) {
                    mergeCells[anchor.toUpperCase()] = [colspan, rowspan];
                    mergeCount++;
                }
            }
        }

        const comments = (!useCsvHeader && ws.comments && typeof ws.comments === "object")
            ? { ...ws.comments }
            : {};

        const baseName = ws.worksheetName || ws.name || `Sheet ${index + 1}`;
        const isHiddenSheet = ws.worksheetState === "hidden" || ws.worksheetState === "veryHidden";
        const displayName = isHiddenSheet ? `${baseName} [hidden]` : baseName;
        const availableH = Math.max(200, host.clientHeight - 40);

        const worksheetConfig = {
            worksheetName: displayName,
            data: normalizedData,
            columns,
            rows: rowsConfig,
            style: resolvedStyles,
            mergeCells,
            comments,
            minDimensions: [dims.cols, dims.rows],
            tableOverflow: true,
            tableWidth: "100%",
            tableHeight: `${availableH}px`,
            columnResize: true,
            rowResize: false,
            columnSorting: false,
            columnDrag: false,
            rowDrag: false,
            editable: false,
            allowInsertRow: false,
            allowManualInsertRow: false,
            allowInsertColumn: false,
            allowManualInsertColumn: false,
            allowDeleteRow: false,
            allowDeleteColumn: false,
            allowRenameColumn: false,
            allowComments: false,
            parseFormulas: !state.options.rawFormulas,
            defaultColWidth: 108,
            defaultRowHeight: 24,
            freezeColumns: ws.freezeColumns || 0
        };

        const meta = {
            originalName: baseName,
            displayName,
            isHiddenSheet,
            gridline: ws.gridline !== false,
            rowCount: dims.rows,
            colCount: dims.cols,
            mergeCount,
            styleCount: Object.keys(resolvedStyles).length,
            commentCount: Object.keys(comments).length,
            hiddenRows,
            hiddenCols,
            explicitRowHeights,
            resolvedStyles,
            comments,
            rawCellMatrix,
            columnTitles: columns.map((col) => col.title),
            cellsMeta: ws.cells || {}
        };

        return { worksheetConfig, meta };
    }

    function applyPostRenderFidelity() {
        state.instances.forEach((wsInstance, idx) => {
            const meta = state.sheetMeta[idx];
            if (!wsInstance || !meta) return;

            const rootEl = wsInstance.element || wsInstance.el || host;
            const table = rootEl.querySelector ? rootEl.querySelector("table.jss_worksheet") : null;
            if (!table) return;

            const shouldHideGrid = !meta.gridline && !state.options.forceGridlines;
            table.classList.toggle("no-gridlines", shouldHideGrid);

            const tbodyRows = table.querySelectorAll("tbody tr");
            tbodyRows.forEach((tr) => {
                const yAttr = tr.getAttribute("data-y");
                const rIdx = yAttr !== null ? parseInt(yAttr, 10) : -1;
                if (rIdx < 0) return;

                if (meta.explicitRowHeights[rIdx]) {
                    tr.style.height = `${meta.explicitRowHeights[rIdx]}px`;
                }
                if (meta.hiddenRows.has(rIdx)) {
                    tr.classList.add("excel-hidden-row");
                }
            });

            if (meta.hiddenCols.size > 0) {
                table.querySelectorAll("thead td[data-x], tbody td[data-x]").forEach((td) => {
                    const x = parseInt(td.getAttribute("data-x"), 10);
                    if (meta.hiddenCols.has(x)) {
                        td.classList.add("excel-hidden-col");
                    }
                });
            }

            if (meta.styleCount > 0 || meta.commentCount > 0) {
                table.querySelectorAll("tbody td[data-x][data-y]").forEach((td) => {
                    const x = parseInt(td.getAttribute("data-x"), 10);
                    const y = parseInt(td.getAttribute("data-y"), 10);
                    if (Number.isNaN(x) || Number.isNaN(y)) return;
                    const addr = coordsToAddress(x, y);
                    const css = meta.resolvedStyles[addr];
                    if (css) {
                        td.style.cssText = `${td.style.cssText}; ${css}`;
                    }
                    if (meta.comments[addr]) {
                        td.title = `Comment (${addr}): ${meta.comments[addr]}`;
                    }
                });
            }
        });

        applyZoomToTables();
    }

    function updateZoomReadout() {
        const pct = Math.round(state.zoom * 100);
        zoomResetBtn.textContent = `${pct}%`;
        zoomOutBtn.disabled = state.zoom <= ZOOM_MIN;
        zoomInBtn.disabled = state.zoom >= ZOOM_MAX;
        zoomFloatBtn.textContent = `${pct}% ↺`;
        zoomFloatBtn.classList.toggle("sv-hidden", state.ui.showInspector || pct === 100);
    }

    function applyZoomToTables() {
        const tables = host.querySelectorAll("table.jss_worksheet");
        tables.forEach((table) => {
            if (supportsCssZoom) {
                table.style.zoom = state.zoom === 1 ? "" : String(state.zoom);
                table.style.transform = "";
                table.style.transformOrigin = "";
            } else {
                table.style.transformOrigin = "0 0";
                table.style.transform = state.zoom === 1 ? "" : `scale(${state.zoom})`;
            }
        });
        updateZoomReadout();
    }

    function setSpreadsheetZoom(nextZoom, anchor) {
        const clamped = clampZoom(nextZoom);
        if (clamped === state.zoom) return;

        const prevZoom = state.zoom;
        let scrollEl = anchor?.scrollEl || null;
        if (!scrollEl) {
            const activeInst = state.instances[state.activeSheetIndex];
            const activeRoot = activeInst?.element || activeInst?.el || host;
            scrollEl = activeRoot.querySelector ? activeRoot.querySelector(".jss_content") : null;
        }

        let offsetX = 0;
        let offsetY = 0;
        let shouldReanchor = false;

        if (scrollEl && anchor && typeof anchor.clientX === "number" && typeof anchor.clientY === "number") {
            const rect = scrollEl.getBoundingClientRect();
            if (
                anchor.clientX >= rect.left && anchor.clientX <= rect.right &&
                anchor.clientY >= rect.top && anchor.clientY <= rect.bottom
            ) {
                offsetX = anchor.clientX - rect.left;
                offsetY = anchor.clientY - rect.top;
                shouldReanchor = true;
            }
        }

        const prevScrollLeft = scrollEl ? scrollEl.scrollLeft : 0;
        const prevScrollTop = scrollEl ? scrollEl.scrollTop : 0;

        state.zoom = clamped;
        applyZoomToTables();

        if (scrollEl && shouldReanchor) {
            const ratio = clamped / prevZoom;
            scrollEl.scrollLeft = Math.max(0, (prevScrollLeft + offsetX) * ratio - offsetX);
            scrollEl.scrollTop = Math.max(0, (prevScrollTop + offsetY) * ratio - offsetY);
        }
    }

    function syncSpreadsheetHeight() {
        if (destroyed) return;
        const hostH = host.clientHeight;
        if (hostH <= 0) return;
        const tabHeader = host.querySelector(".jtabs-headers");
        const headerH = tabHeader ? tabHeader.offsetHeight : 0;
        const available = Math.max(160, hostH - headerH - 4);
        host.querySelectorAll(".jss_content").forEach((el) => {
            el.style.maxHeight = `${available}px`;
            el.style.height = `${available}px`;
        });
    }

    function resolveWorksheetIndex(worksheet) {
        if (!worksheet) return state.activeSheetIndex;
        const idx = state.instances.indexOf(worksheet);
        if (idx >= 0) return idx;
        if (typeof worksheet.getWorksheetIndex === "function") {
            const i = worksheet.getWorksheetIndex();
            if (typeof i === "number" && i >= 0) return i;
        }
        return state.activeSheetIndex;
    }

    function getCellDisplayValue(inst, meta, col, row) {
        if (inst && typeof inst.getValueFromCoords === "function") {
            const val = inst.getValueFromCoords(col, row, true);
            if (val !== undefined && val !== null) return val;
        }
        return meta?.rawCellMatrix?.[row]?.[col] ?? "";
    }

    function applySelectionHighlight(sheetIdx, cMin, rMin, cMax, rMax, anchorCol, anchorRow) {
        const inst = state.instances[sheetIdx];
        if (!inst) return;
        const rootEl = inst.element || inst.el || host;
        const table = rootEl.querySelector ? rootEl.querySelector("table.jss_worksheet") : null;
        if (!table) return;

        table.querySelectorAll(".sv-sel, .sv-sel-header").forEach((el) => {
            el.classList.remove(
                "sv-sel",
                "sv-sel-anchor",
                "sv-sel-top",
                "sv-sel-right",
                "sv-sel-bottom",
                "sv-sel-left",
                "sv-sel-header"
            );
        });

        table.querySelectorAll("thead td[data-x]").forEach((td) => {
            const x = parseInt(td.getAttribute("data-x"), 10);
            if (!Number.isNaN(x) && x >= cMin && x <= cMax) {
                td.classList.add("sv-sel-header");
            }
        });

        const tbody = table.tBodies?.[0];
        if (!tbody) return;

        const isSingle = cMin === cMax && rMin === rMax;
        const rows = tbody.children;
        for (let i = 0; i < rows.length; i++) {
            const tr = rows[i];
            const yAttr = tr.getAttribute("data-y");
            const y = yAttr !== null ? parseInt(yAttr, 10) : i;
            if (Number.isNaN(y) || y < rMin || y > rMax) continue;

            const rowHeader = tr.firstElementChild;
            if (rowHeader && !rowHeader.hasAttribute("data-x")) {
                rowHeader.classList.add("sv-sel-header");
            }

            const cells = tr.children;
            for (let j = 0; j < cells.length; j++) {
                const td = cells[j];
                const xAttr = td.getAttribute("data-x");
                if (xAttr === null) continue;
                const x = parseInt(xAttr, 10);
                if (Number.isNaN(x)) continue;

                const cSpan = td.colSpan || 1;
                const rSpan = td.rowSpan || 1;
                const cellEndX = x + cSpan - 1;
                const cellEndY = y + rSpan - 1;

                if (cellEndX < cMin || x > cMax || cellEndY < rMin || y > rMax) continue;

                td.classList.add("sv-sel");
                if (
                    isSingle ||
                    (x <= anchorCol && anchorCol <= cellEndX && y <= anchorRow && anchorRow <= cellEndY)
                ) {
                    td.classList.add("sv-sel-anchor");
                }
                if (y <= rMin) td.classList.add("sv-sel-top");
                if (cellEndY >= rMax) td.classList.add("sv-sel-bottom");
                if (x <= cMin) td.classList.add("sv-sel-left");
                if (cellEndX >= cMax) td.classList.add("sv-sel-right");
            }
        }
    }

    function handleSelection(sheetIdx, x1, y1, x2, y2) {
        const meta = state.sheetMeta[sheetIdx];
        const inst = state.instances[sheetIdx];
        if (!meta || !inst) return;

        const cMin = Math.min(x1, x2);
        const cMax = Math.max(x1, x2);
        const rMin = Math.min(y1, y2);
        const rMax = Math.max(y1, y2);

        state.lastSelection = { sheetIdx, x1: cMin, y1: rMin, x2: cMax, y2: rMax };
        applySelectionHighlight(sheetIdx, cMin, rMin, cMax, rMax, x1, y1);

        const startAddr = coordsToAddress(cMin, rMin);
        const endAddr = coordsToAddress(cMax, rMax);
        const rangeLabel = startAddr === endAddr ? startAddr : `${startAddr}:${endAddr}`;

        cellRefEl.textContent = rangeLabel;
        rangeStrong.textContent = `${meta.originalName}!${rangeLabel}`;

        const rawVal = meta.rawCellMatrix[rMin]?.[cMin] ?? "";
        const cellObj = meta.cellsMeta[startAddr];
        const formulaStr = cellObj?.formula || (typeof rawVal === "string" && rawVal.startsWith("=") ? rawVal : null);
        const displayedVal = String(getCellDisplayValue(inst, meta, cMin, rMin));

        if (formulaStr && displayedVal && displayedVal !== formulaStr) {
            formulaInput.value = `${formulaStr}   →   ${displayedVal}`;
        } else if (formulaStr) {
            formulaInput.value = formulaStr;
        } else {
            formulaInput.value = String(rawVal);
        }

        const comment = meta.comments[startAddr];
        if (comment) {
            commentTextEl.textContent = `Note: ${comment}`;
            commentChip.title = String(comment);
            commentChip.classList.add("visible");
        } else {
            commentChip.classList.remove("visible");
        }

        let nonEmptyCount = 0;
        let numericCount = 0;
        let numericSum = 0;
        const totalCells = (cMax - cMin + 1) * (rMax - rMin + 1);

        if (totalCells <= 25000) {
            for (let r = rMin; r <= rMax; r++) {
                for (let c = cMin; c <= cMax; c++) {
                    const val = getCellDisplayValue(inst, meta, c, r);
                    if (val !== "" && val !== null && val !== undefined) {
                        nonEmptyCount++;
                        const cleaned = typeof val === "number"
                            ? val
                            : Number(String(val).replace(/[$,€£%\s,]/g, ""));
                        if (typeof val === "number" || (!Number.isNaN(cleaned) && /^[\s$€£+-]*[\d,.]+%?\s*$/.test(String(val)))) {
                            numericCount++;
                            numericSum += cleaned;
                        }
                    }
                }
            }
        }

        if (totalCells > 1 && nonEmptyCount > 0) {
            countStrong.textContent = nonEmptyCount.toLocaleString();
            countMetric.style.display = "";
            if (numericCount > 0) {
                sumStrong.textContent = Number(numericSum.toFixed(4)).toLocaleString();
                avgStrong.textContent = Number((numericSum / numericCount).toFixed(4)).toLocaleString();
                sumMetric.style.display = "";
                avgMetric.style.display = "";
            } else {
                sumMetric.style.display = "none";
                avgMetric.style.display = "none";
            }
        } else {
            countMetric.style.display = "none";
            sumMetric.style.display = "none";
            avgMetric.style.display = "none";
        }
    }

    function updateStatusBar() {
        const meta = state.sheetMeta[state.activeSheetIndex];
        if (!meta) {
            sheetInfoEl.textContent = api.file.name || "No worksheet";
            return;
        }
        const totalTabs = Array.isArray(state.parsedWorkbook?.worksheets)
            ? state.parsedWorkbook.worksheets.length
            : state.sheetMeta.length;

        const parts = [
            `${meta.displayName} (${state.activeSheetIndex + 1}/${totalTabs})`,
            `${meta.rowCount.toLocaleString()}×${meta.colCount.toLocaleString()}`
        ];
        if (meta.mergeCount > 0) parts.push(`${meta.mergeCount} merges`);
        if (meta.styleCount > 0) parts.push(`${meta.styleCount.toLocaleString()} styles`);
        if (meta.hiddenRows.size > 0) parts.push(`${meta.hiddenRows.size} hidden rows`);
        if (meta.hiddenCols.size > 0) parts.push(`${meta.hiddenCols.size} hidden cols`);
        if (meta.commentCount > 0) parts.push(`${meta.commentCount} comments`);
        const sizeLabel = formatBytes(api.file.size);
        if (sizeLabel) parts.push(sizeLabel);

        sheetInfoEl.textContent = parts.join(" · ");
    }

    function clearSearchHighlights() {
        host.querySelectorAll("td.sv-search-match, td.sv-search-current").forEach((td) => {
            td.classList.remove("sv-search-match", "sv-search-current");
        });
        state.searchMatches = [];
        state.searchCursor = -1;
        searchCountEl.textContent = "";
        prevMatchBtn.disabled = true;
        nextMatchBtn.disabled = true;
    }

    function focusSearchMatch(index) {
        if (!state.searchMatches.length) return;
        state.searchMatches.forEach((td) => td.classList.remove("sv-search-current"));
        const wrapped = ((index % state.searchMatches.length) + state.searchMatches.length) % state.searchMatches.length;
        state.searchCursor = wrapped;
        const target = state.searchMatches[wrapped];
        target.classList.add("sv-search-current");
        target.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
        searchCountEl.textContent = `${wrapped + 1}/${state.searchMatches.length}`;
    }

    function applySearch() {
        clearSearchHighlights();
        const query = searchInput.value.trim().toLowerCase();
        if (!query) return;

        const inst = state.instances[state.activeSheetIndex];
        if (!inst) return;
        const rootEl = inst.element || inst.el || host;
        const matches = [];

        rootEl.querySelectorAll("tbody td[data-x][data-y]").forEach((td) => {
            if (td.textContent.toLowerCase().includes(query)) {
                td.classList.add("sv-search-match");
                matches.push(td);
            }
        });

        state.searchMatches = matches;
        if (matches.length > 0) {
            prevMatchBtn.disabled = false;
            nextMatchBtn.disabled = false;
            focusSearchMatch(0);
        } else {
            searchCountEl.textContent = "0/0";
        }
    }

    async function copySelectionOrSheetTsv() {
        const idx = state.activeSheetIndex;
        const meta = state.sheetMeta[idx];
        const inst = state.instances[idx];
        if (!meta || !inst) return;

        let cMin = 0, rMin = 0, cMax = meta.colCount - 1, rMax = meta.rowCount - 1;
        let label = `sheet "${meta.originalName}"`;

        if (state.lastSelection && state.lastSelection.sheetIdx === idx) {
            ({ x1: cMin, y1: rMin, x2: cMax, y2: rMax } = state.lastSelection);
            const start = coordsToAddress(cMin, rMin);
            const end = coordsToAddress(cMax, rMax);
            label = start === end ? `cell ${start}` : `range ${start}:${end}`;
        }

        const lines = [];
        for (let r = rMin; r <= rMax; r++) {
            const cells = [];
            for (let c = cMin; c <= cMax; c++) {
                const raw = String(getCellDisplayValue(inst, meta, c, r) ?? "");
                cells.push(raw.replace(/\t/g, " ").replace(/\r?\n/g, " "));
            }
            lines.push(cells.join("\t"));
        }

        try {
            await api.copyText(lines.join("\n"));
            api.showToast(`Copied ${label}`, "success");
        } catch (err) {
            api.showToast(`Copy failed: ${err?.message || "Clipboard unavailable"}`, "error");
        }
    }

    async function copyActiveSheetJson() {
        const idx = state.activeSheetIndex;
        const meta = state.sheetMeta[idx];
        const inst = state.instances[idx];
        if (!meta || !inst) return;

        const useRowAsHeader = !state.isDelimited || !state.options.csvFirstRowHeader;
        const rows = [];

        if (useRowAsHeader && meta.rowCount > 1) {
            const keys = [];
            for (let c = 0; c < meta.colCount; c++) {
                const head = String(getCellDisplayValue(inst, meta, c, 0) ?? "").trim();
                keys.push(head || colIndexToLetters(c));
            }
            for (let r = 1; r < meta.rowCount; r++) {
                const obj = {};
                let hasAny = false;
                for (let c = 0; c < meta.colCount; c++) {
                    const v = getCellDisplayValue(inst, meta, c, r);
                    if (v !== "" && v !== null && v !== undefined) hasAny = true;
                    obj[keys[c]] = v;
                }
                if (hasAny) rows.push(obj);
            }
        } else {
            for (let r = 0; r < meta.rowCount; r++) {
                const obj = {};
                for (let c = 0; c < meta.colCount; c++) {
                    obj[meta.columnTitles[c] || colIndexToLetters(c)] = getCellDisplayValue(inst, meta, c, r);
                }
                rows.push(obj);
            }
        }

        try {
            await api.copyText(JSON.stringify(rows, null, 2));
            api.showToast(`Copied ${rows.length} rows from "${meta.originalName}" as JSON`, "success");
        } catch (err) {
            api.showToast(`Copy JSON failed: ${err?.message || "Clipboard unavailable"}`, "error");
        }
    }

    function renderWorkbook() {
        if (destroyed || !state.parsedWorkbook || !libs?.jspreadsheet) return;

        destroySpreadsheet();
        errorOverlay.classList.remove("active");

        const rawSheets = Array.isArray(state.parsedWorkbook.worksheets)
            ? state.parsedWorkbook.worksheets
            : [];

        if (rawSheets.length === 0) {
            showError("Empty Workbook", "No readable worksheets were found in this file.");
            return;
        }

        let sheetsToRender = rawSheets.filter((ws) => {
            if (state.options.showHidden) return true;
            return ws.worksheetState !== "hidden" && ws.worksheetState !== "veryHidden";
        });
        if (sheetsToRender.length === 0) {
            sheetsToRender = rawSheets;
        }

        const globalStyles = Array.isArray(state.parsedWorkbook.style)
            ? state.parsedWorkbook.style
            : [];

        const worksheetsConfig = [];
        const sheetMetaList = [];

        sheetsToRender.forEach((ws, idx) => {
            const bundle = buildWorksheetBundle(ws, idx, globalStyles, state.isDelimited);
            worksheetsConfig.push(bundle.worksheetConfig);
            sheetMetaList.push(bundle.meta);
        });

        state.sheetMeta = sheetMetaList;

        const hasEmbeddedStyles = !state.isDelimited && sheetMetaList.some((m) => m.styleCount > 0);
        host.classList.toggle("sv-theme-native", state.isDelimited || !hasEmbeddedStyles);
        host.classList.toggle("sv-theme-paper", !state.isDelimited && hasEmbeddedStyles);
        host.classList.toggle("force-wrap", state.options.forceWrap);
        host.classList.toggle("reveal-hidden", state.options.showHidden);

        const created = libs.jspreadsheet(host, {
            tabs: true,
            toolbar: false,
            worksheets: worksheetsConfig,
            allowDeleteWorksheet: false,
            allowRenameWorksheet: false,
            allowMoveWorksheet: false,

            contextMenu: () => [
                {
                    title: "Copy selection (Ctrl+C)",
                    onclick: () => copySelectionOrSheetTsv()
                },
                {
                    title: "Copy active tab as JSON",
                    onclick: () => copyActiveSheetJson()
                }
            ],

            onbeforechange: () => false,
            onbeforepaste: () => false,
            onbeforeinsertrow: () => false,
            onbeforedeleterow: () => false,
            onbeforeinsertcolumn: () => false,
            onbeforedeletecolumn: () => false,

            onopenworksheet: (_el, index) => {
                if (typeof index === "number" && index >= 0) {
                    state.activeSheetIndex = index;
                    updateStatusBar();
                    if (searchInput.value.trim()) applySearch();
                }
            },

            onselection: (worksheet, x1, y1, x2, y2) => {
                const idx = resolveWorksheetIndex(worksheet);
                state.activeSheetIndex = idx;
                handleSelection(idx, x1, y1, x2, y2);
            }
        });

        state.instances = Array.isArray(created) ? created : [created];
        setLoading(false);
        syncOptionControls();

        requestAnimationFrame(() => {
            if (destroyed) return;
            applyPostRenderFidelity();
            syncSpreadsheetHeight();
            updateStatusBar();
            if (searchInput.value.trim()) {
                applySearch();
            }
        });
    }

    async function loadFromHost() {
        const seq = ++loadSeq;
        setLoading(true, `Loading ${api.file.name}...`);

        try {
            if (!libs) {
                setLoading(true, "Loading Jspreadsheet CE & TabularJS from jsDelivr...");
                libs = await ensureLibrariesLoaded();
                if (destroyed || seq !== loadSeq) return;
            }

            setLoading(true, `Parsing ${api.file.name}...`);
            const ext = String(api.file.ext || "").toLowerCase();
            state.isDelimited = ext === ".csv" || ext === ".tsv";
            const mime = MIME_BY_EXT[ext] || "application/octet-stream";

            let fileObj;
            if (state.isDelimited) {
                const text = await api.readText();
                if (destroyed || seq !== loadSeq) return;
                if (!text.trim()) {
                    destroySpreadsheet();
                    showError("Empty File", `${api.file.name} does not contain any rows.`);
                    return;
                }
                fileObj = new File([text], api.file.name || `sheet${ext}`, { type: mime });
            } else {
                const bytes = await api.readBytes();
                if (destroyed || seq !== loadSeq) return;
                if (!bytes || bytes.byteLength === 0) {
                    destroySpreadsheet();
                    showError("Empty File", `${api.file.name} is 0 bytes.`);
                    return;
                }
                fileObj = new File([bytes], api.file.name || `workbook${ext}`, { type: mime });
            }

            const parseOptions = {};
            if (ext) {
                parseOptions.extension = ext.replace(/^\./, "");
            }

            const parsed = await libs.tabularjs(fileObj, parseOptions);
            if (destroyed || seq !== loadSeq) return;

            state.parsedWorkbook = parsed;
            renderWorkbook();
        } catch (err) {
            if (destroyed || seq !== loadSeq) return;
            destroySpreadsheet();
            const message = err?.message || String(err);
            const isCdnError = /cdn\.jsdelivr\.net|Failed to load/i.test(message);
            showError(
                isCdnError ? "CDN Library Unavailable" : "Failed to Parse Spreadsheet",
                isCdnError
                    ? `${message} Ensure network access to cdn.jsdelivr.net is available, then click Retry.`
                    : `Could not parse "${api.file.name}": ${message}`
            );
        }
    }

    // UI Event Listeners
    let searchTimer = null;
    const onSearchInput = () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(applySearch, 140);
    };
    const onSearchKeyDown = (e) => {
        if (e.key === "Enter" && state.searchMatches.length > 0) {
            e.preventDefault();
            focusSearchMatch(state.searchCursor + (e.shiftKey ? -1 : 1));
        } else if (e.key === "Escape") {
            if (searchInput.value) {
                searchInput.value = "";
                clearSearchHighlights();
            } else {
                state.ui.showInspector = false;
                updateDocActions();
                syncChromeVisibility();
            }
        }
    };
    const onPrevMatch = () => focusSearchMatch(state.searchCursor - 1);
    const onNextMatch = () => focusSearchMatch(state.searchCursor + 1);
    const onRetry = () => loadFromHost();
    const onZoomOutClick = () => setSpreadsheetZoom(state.zoom - ZOOM_STEP);
    const onZoomResetClick = () => setSpreadsheetZoom(1);
    const onZoomInClick = () => setSpreadsheetZoom(state.zoom + ZOOM_STEP);
    const onCloseInspector = () => {
        state.ui.showInspector = false;
        updateDocActions();
        syncChromeVisibility();
    };
    const onCloseOptions = () => {
        state.ui.showOptions = false;
        updateDocActions();
        syncChromeVisibility();
    };
    const onOptFormulas = () => {
        state.options.rawFormulas = !state.options.rawFormulas;
        syncOptionControls();
        if (state.parsedWorkbook) renderWorkbook();
    };
    const onOptWrap = () => {
        state.options.forceWrap = !state.options.forceWrap;
        host.classList.toggle("force-wrap", state.options.forceWrap);
        syncOptionControls();
    };
    const onOptGridlines = () => {
        state.options.forceGridlines = !state.options.forceGridlines;
        syncOptionControls();
        if (state.instances.length > 0) applyPostRenderFidelity();
    };
    const onOptHidden = () => {
        state.options.showHidden = !state.options.showHidden;
        syncOptionControls();
        if (state.parsedWorkbook) renderWorkbook();
    };
    const onOptCsvHeader = () => {
        state.options.csvFirstRowHeader = !state.options.csvFirstRowHeader;
        syncOptionControls();
        if (state.parsedWorkbook && state.isDelimited) renderWorkbook();
    };
    const onOptCopyJson = () => copyActiveSheetJson();
    const onOptReload = () => loadFromHost();

    // Intercept Ctrl+Wheel / Cmd+Wheel and trackpad pinch to zoom only the spreadsheet grid
    const onWheel = (e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        if (!state.instances.length) return;

        const absY = Math.abs(e.deltaY);
        if (absY === 0) return;

        // Mouse wheel notches send large discrete deltas (~100); trackpad pinch sends small deltas
        const delta = absY >= 40
            ? -Math.sign(e.deltaY) * ZOOM_STEP
            : Math.max(-ZOOM_STEP, Math.min(ZOOM_STEP, -e.deltaY * 0.005));

        const targetScrollEl = e.target?.closest ? e.target.closest(".jss_content") : null;
        setSpreadsheetZoom(state.zoom + delta, {
            clientX: e.clientX,
            clientY: e.clientY,
            scrollEl: targetScrollEl
        });
    };

    const onKeyDown = (e) => {
        const activeTag = document.activeElement?.tagName;
        const inInput = activeTag === "INPUT" || activeTag === "TEXTAREA";

        // Intercept Ctrl/Cmd + (+ / - / 0) to zoom only the spreadsheet grid
        if (e.ctrlKey || e.metaKey) {
            if (e.key === "=" || e.key === "+") {
                e.preventDefault();
                setSpreadsheetZoom(state.zoom + ZOOM_STEP);
                return;
            }
            if (e.key === "-" || e.key === "_") {
                e.preventDefault();
                setSpreadsheetZoom(state.zoom - ZOOM_STEP);
                return;
            }
            if (e.key === "0") {
                e.preventDefault();
                setSpreadsheetZoom(1);
                return;
            }
        }

        // Route Ctrl+C / Cmd+C inside the spreadsheet through Ion's host Clipboard API
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && !inInput) {
            if (state.lastSelection) {
                e.preventDefault();
                copySelectionOrSheetTsv();
            }
            return;
        }

        // Ctrl+F / Cmd+F reveals the inspector bar and focuses the search box
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
            e.preventDefault();
            if (!state.ui.showInspector) {
                state.ui.showInspector = true;
                updateDocActions();
                syncChromeVisibility();
            }
            searchInput.focus();
            searchInput.select();
            return;
        }

        // Block Delete/Backspace mutations inside the read-only grid
        if (!inInput && (e.key === "Delete" || e.key === "Backspace") && host.contains(document.activeElement)) {
            e.preventDefault();
        }
    };

    searchInput.addEventListener("input", onSearchInput);
    searchInput.addEventListener("keydown", onSearchKeyDown);
    prevMatchBtn.addEventListener("click", onPrevMatch);
    nextMatchBtn.addEventListener("click", onNextMatch);
    retryBtn.addEventListener("click", onRetry);
    zoomOutBtn.addEventListener("click", onZoomOutClick);
    zoomResetBtn.addEventListener("click", onZoomResetClick);
    zoomInBtn.addEventListener("click", onZoomInClick);
    zoomFloatBtn.addEventListener("click", onZoomResetClick);
    closeInspectorBtn.addEventListener("click", onCloseInspector);
    closeOptionsBtn.addEventListener("click", onCloseOptions);
    optFormulasBtn.addEventListener("click", onOptFormulas);
    optWrapBtn.addEventListener("click", onOptWrap);
    optGridlinesBtn.addEventListener("click", onOptGridlines);
    optHiddenBtn.addEventListener("click", onOptHidden);
    optCsvHeaderBtn.addEventListener("click", onOptCsvHeader);
    optCopyJsonBtn.addEventListener("click", onOptCopyJson);
    optReloadBtn.addEventListener("click", onOptReload);
    document.addEventListener("wheel", onWheel, { passive: false });
    document.addEventListener("keydown", onKeyDown);

    const resizeObserver = typeof ResizeObserver === "function"
        ? new ResizeObserver(() => syncSpreadsheetHeight())
        : null;
    if (resizeObserver) {
        resizeObserver.observe(workspace);
    }

    // Host Lifecycle Subscriptions
    const unsubs = [
        api.onAction(({ id }) => {
            if (id === "copy_selection") {
                copySelectionOrSheetTsv();
            } else if (id === "toggle_inspector") {
                state.ui.showInspector = !state.ui.showInspector;
                updateDocActions();
                syncChromeVisibility();
                if (state.ui.showInspector) {
                    searchInput.focus();
                }
            } else if (id === "toggle_options") {
                state.ui.showOptions = !state.ui.showOptions;
                updateDocActions();
                syncChromeVisibility();
            }
        }),
        api.onFileChanged(() => {
            loadFromHost();
        }),
        api.onSettingsChanged(({ settings }) => {
            const next = settings || {};
            state.options.rawFormulas = Boolean(next.rawFormulas);
            state.options.csvFirstRowHeader = next.csvFirstRowHeader !== false;
            state.options.forceGridlines = next.forceGridlines !== false;
            state.options.forceWrap = Boolean(next.forceWrap);
            state.options.showHidden = Boolean(next.showHidden);
            state.ui.showInspector = Boolean(next.showInspectorByDefault);
            const nextDefaultZoom = Number(next.defaultZoom) || 100;
            if (nextDefaultZoom !== lastDefaultZoom) {
                lastDefaultZoom = nextDefaultZoom;
                state.zoom = clampZoom(nextDefaultZoom / 100);
            }
            updateDocActions();
            syncChromeVisibility();
            if (state.parsedWorkbook) {
                renderWorkbook();
            }
        }),
        api.onThemeChanged(() => {
            syncSpreadsheetHeight();
        }),
        api.onReadOnlyChanged(() => {
            // Viewer is strictly read-only in all workspace lease states
            updateDocActions();
        })
    ];

    updateDocActions();
    syncChromeVisibility();
    await loadFromHost();

    return () => {
        destroyed = true;
        clearTimeout(searchTimer);
        searchInput.removeEventListener("input", onSearchInput);
        searchInput.removeEventListener("keydown", onSearchKeyDown);
        prevMatchBtn.removeEventListener("click", onPrevMatch);
        nextMatchBtn.removeEventListener("click", onNextMatch);
        retryBtn.removeEventListener("click", onRetry);
        zoomOutBtn.removeEventListener("click", onZoomOutClick);
        zoomResetBtn.removeEventListener("click", onZoomResetClick);
        zoomInBtn.removeEventListener("click", onZoomInClick);
        zoomFloatBtn.removeEventListener("click", onZoomResetClick);
        closeInspectorBtn.removeEventListener("click", onCloseInspector);
        closeOptionsBtn.removeEventListener("click", onCloseOptions);
        optFormulasBtn.removeEventListener("click", onOptFormulas);
        optWrapBtn.removeEventListener("click", onOptWrap);
        optGridlinesBtn.addEventListener && optGridlinesBtn.removeEventListener("click", onOptGridlines);
        optHiddenBtn.removeEventListener("click", onOptHidden);
        optCsvHeaderBtn.removeEventListener("click", onOptCsvHeader);
        optCopyJsonBtn.removeEventListener("click", onOptCopyJson);
        optReloadBtn.removeEventListener("click", onOptReload);
        document.removeEventListener("wheel", onWheel);
        document.removeEventListener("keydown", onKeyDown);
        if (resizeObserver) resizeObserver.disconnect();
        unsubs.forEach((fn) => {
            try { if (typeof fn === "function") fn(); } catch (_err) {}
        });
        destroySpreadsheet();
        styleEl.remove();
    };
}