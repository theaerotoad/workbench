const ACCENT_PRESETS = [
    { name: 'Coral',  hex: '#ff7a50' },
    { name: 'Rose',   hex: '#f43f5e' },
    { name: 'Violet', hex: '#8b5cf6' },
    { name: 'Blue',   hex: '#3b82f6' },
    { name: 'Teal',   hex: '#14b8a6' },
    { name: 'Green',  hex: '#22c55e' },
    { name: 'Amber',  hex: '#f59e0b' },
];

/* Theme table — the single source of truth for the three UI themes.
   `THEMES` is the cycle order used by the sidebar toggle button. Medium is a
   DARK-variant theme (linen ink on warm brown), so it gets the dark
   `color-scheme` and inherits dark's unqualified `:root` CSS; only
   styles/theme-medium.css knows what brown looks like.
   main_2.js re-declares these inline because it is a dependency-free pre-paint
   IIFE that must run before any module body — keep both copies in sync
   (tests/test_theme_medium.py asserts it). */
const THEMES = ['dark', 'medium', 'light'];
const THEME_CLASSES = { dark: [], medium: ['theme-medium'], light: ['theme-light'] };
const THEME_COLOR_SCHEME = { dark: 'dark', medium: 'dark', light: 'light' };

/* Clamp any persisted/unknown value to a known theme. Never throws. */
function normalizeTheme(value) {
    return THEMES.indexOf(value) >= 0 ? value : 'dark';
}

/* Next theme in the cycle, wrapping from the last back to the first. */
function nextTheme(value) {
    const i = THEMES.indexOf(normalizeTheme(value));
    return THEMES[(i + 1) % THEMES.length];
}

const CONFIG_DEFAULTS = {
    'read-lines': '250',
    'thinking-timeout': '-1',
    'tool-timeout': '120',
    'keep-skipped-thinking': 'false',
    'glow-enabled': 'true',
    'accent-color': '#ff7a50',
    'ui-theme': 'dark',
    'compress-enabled': 'true',
    'compress-threshold': '75',
    'compress-preserve': '6',
    'hide-agent-files': 'true',
    'sidebar-width': '314',
    'webdav-sync-agent': 'false',
    'editor-word-wrap': 'false',
    'show-code-preview': 'true',
    'msg-timestamps-always': 'false',
    'split-view-enabled': 'false',
    'split-left-px': '',
    'bg-image-enabled': 'false',
    'bg-image-path': '',
    'bg-image-blur': '10',
    'bg-image-brightness': '100',
    'notify-workspace-changes': 'true',
    'notify-workspace-changes-max': '25',
    'image-retention-enabled': 'true',
    'image-retention-keep': '8',
    'max-request-chars': '10000000',
    'speech-to-text-enabled': 'false',
    'subagent-model': '',
    'subagent-critic-models': [],
    'subagent-critic-allow-parallel': 'false',
    'subagent-critic-max-concurrent': '2',
    'subagent-allow-async': 'false',
    'subagent-allow-parallel': 'false',
    'subagent-max-images-per-call': '4',
    'subagent-max-images-in-context': '6',
    'subagent-max-concurrent': '3',
    'subagent-max-turns': '15',
    'subagent-timeout-sec': '600',
    'subagent-perm-mode': 'ask',
    // 'off' | 'turns' | 'full' — how much budget telemetry a subagent sees mid-run.
    'subagent-budget-nudge': 'turns',
    // 'on' | 'off' — elide stale tool results instead of dying on a context overflow.
    'subagent-context-guard': 'on',
    // How much of a finished report the parent chat card renders (600-20000 chars).
    'subagent-report-preview-chars': '6000',
    // Finished subagent runs are written as workspace files under .agent/subagent/runs/
    // (see modules/subagents_persist.js). Traces hold raw tool output, so they default off.
    'subagent-persist-logs': 'true',
    'subagent-persist-traces': 'false',
    'subagent-log-slug': 'true',
    'office-viewer-enabled': 'false'
    };

const CONFIG_FILE = '.agent/config.json';
const TOOLS_FILE = '.agent/tools.json';
const VIEWERS_FILE = '.agent/viewers.json';

function toolsDefaults() {
    return {
        version: 1,
        permissions: {
            read: 'always',
            edit: 'ask',
            write: 'ask',
            grep: 'always',
            find: 'always',
            rename: 'ask',
            delete: 'ask',
            preview_image: 'always',
            contact_sheet: 'always',
            view_pdf: 'always',
            load_skill: 'always',
            changes: 'always',
            subagent: 'always'
        },
        locks: {
            read: false,
            edit: false,
            write: false,
            grep: false,
            find: false,
            rename: false,
            delete: false,
            preview_image: false,
            contact_sheet: false,
            view_pdf: false,
            load_skill: false,
            changes: false,
            subagent: false
        },
        models: {},
        settings: {},
        subagents: {
            profiles: {
                explore: { grantTools: [...(typeof SUBAGENT_DEFAULT_GRANTS !== 'undefined' ? SUBAGENT_DEFAULT_GRANTS.explore : [])] },
                research: { grantTools: [...(typeof SUBAGENT_DEFAULT_GRANTS !== 'undefined' ? SUBAGENT_DEFAULT_GRANTS.research : [])] },
                critic: { grantTools: [...(typeof SUBAGENT_DEFAULT_GRANTS !== 'undefined' ? SUBAGENT_DEFAULT_GRANTS.critic : [])] }
            }
        },
        customTools: []
    };
}

function viewersDefaults() {
    return {
        version: 1,
        enabled: {},
        locks: {},
        settings: {},
        customViewers: []
    };
}

/* Last-resort shims. storage_guard.js is loaded first and defines these properly;
   these only take effect if constants.js is evaluated on its own (unit harness),
   and keep AppConfig.save()/load() from throwing into the caller. */
if (typeof window.lsSafeSet !== 'function') {
    window.lsSafeSet = function (key, value) {
        try { window.localStorage.setItem(key, value); return { ok: true }; }
        catch (e) { return { ok: false, error: e }; }
    };
}
if (typeof window.lsRead !== 'function') {
    window.lsRead = function (key) {
        try { return window.localStorage.getItem(key); } catch (e) { return null; }
    };
}

const AppConfig = {
    _data: {},
    reload() {
        try {
            const wsKey = window.rootHandle && window.rootHandle.isWebDAV && typeof window.wsStorageName === 'function'
                ? window.wsStorageName(window.rootHandle)
                : null;
            const lsKey = wsKey ? `app_config_${wsKey}` : 'app_config_json';
            // When localStorage is full, hydration keeps the server value in memory
            // instead of writing it (remote_store.js). Prefer that over defaults so a
            // full browser store still boots with the real configuration.
            const pending = typeof window.getUnhydratedSetting === 'function'
                ? (window.getUnhydratedSetting(lsKey) || window.getUnhydratedSetting('app_config_json'))
                : null;
            const stored = JSON.parse(
                localStorage.getItem(lsKey)
                || localStorage.getItem('app_config_json')
                || pending
                || 'null'
            );
            this._data = (stored && typeof stored === 'object' && !Array.isArray(stored))
                ? { ...CONFIG_DEFAULTS, ...stored }
                : { ...CONFIG_DEFAULTS };
        } catch(e) {
            this._data = { ...CONFIG_DEFAULTS };
        }
    },
    load() {
        this.reload();
        // Must never throw: this runs in the DOMContentLoaded boot handler, and a
        // quota exception here used to abort everything after it (Monaco init,
        // session load, and the splash teardown).
        window.lsSafeSet('app_config_json', JSON.stringify(this._data));
    },
    save() {
        window.lsSafeSet('app_config_json', JSON.stringify(this._data));
        if (window.rootHandle && window.rootHandle.isWebDAV && typeof window.wsStorageName === 'function') {
            const wsKey = window.wsStorageName(window.rootHandle);
            if (wsKey) {
                window.lsSafeSet(`app_config_${wsKey}`, JSON.stringify(this._data));
            }
        }
        if (typeof window.writeAgentFileToDisk === 'function') {
            window.writeAgentFileToDisk(CONFIG_FILE, window.configFileText ? window.configFileText() : JSON.stringify(this._data, null, 2));
        }
    },
    get(key, fallback) {
        const val = this._data[key];
        return val === undefined ? (fallback !== undefined ? fallback : CONFIG_DEFAULTS[key]) : val;
    },
    set(key, value) {
        this._data[key] = value;
        this.save();
        if (typeof window.registerConfigVirtualFile === 'function') {
            window.registerConfigVirtualFile();
        }
    },
    all() {
        return { ...this._data };
    },
    replaceAll(obj) {
        this._data = { ...CONFIG_DEFAULTS, ...((obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {}) };
        this.save();
    },
    reset() {
        this._data = { ...CONFIG_DEFAULTS };
        this.save();
    }
};

const ATTACHMENTS_DIR = '.agent/attachments';
const SKILLS_DIR = '.agent/skills';
const BINARY_EXT_AMBIGUOUS = /\.(bin|dat|res|lps|obj|db|img|pb)$/i;
const BINARY_EXT_DEFINITE = /\.(png|jpg|jpeg|gif|ico|bmp|webp|tif|tiff|heic|avif|psd|pdf|zip|tar|gz|xz|bz2|zst|lzma|7z|rar|exe|dll|so|dylib|mp4|mkv|webm|mp3|m4a|aac|wav|flac|ogg|avi|mov|pyc|pyo|ttf|otf|woff|woff2|eot|sqlite|sqlite3|gguf|ggml|ppu|o|a|lib|class|jar|wasm|node|swf|iso|apk|dmg|pkl|npy|npz|parquet|onnx|safetensors|docx|xlsx|pptx|doc|xls|ppt|odt|ods|odp|mdb|accdb|dds|tga|pdb)$/i;
const BINARY_MAGIC = [
    [0x89, 0x50, 0x4E, 0x47],                        // PNG
    [0xFF, 0xD8, 0xFF],                              // JPEG
    [0x47, 0x49, 0x46, 0x38],                        // GIF8
    [0x25, 0x50, 0x44, 0x46, 0x2D],                  // %PDF-
    [0x50, 0x4B, 0x03, 0x04], [0x50, 0x4B, 0x05, 0x06], // ZIP (docx, xlsx, jar, apk ...)
    [0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C],            // 7z
    [0x52, 0x61, 0x72, 0x21, 0x1A, 0x07],            // RAR
    [0x1F, 0x8B],                                    // gzip
    [0x7F, 0x45, 0x4C, 0x46],                        // ELF
    [0xCF, 0xFA, 0xED, 0xFE], [0xCE, 0xFA, 0xED, 0xFE], [0xCA, 0xFE, 0xBA, 0xBE], // Mach-O / Java class
    [0x00, 0x61, 0x73, 0x6D],                        // WASM
    [0x53, 0x51, 0x4C, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6F, 0x72, 0x6D, 0x61, 0x74, 0x20, 0x33, 0x00], // SQLite
    [0x4F, 0x67, 0x67, 0x53],                        // OggS
    [0x66, 0x4C, 0x61, 0x43],                        // fLaC
    [0x52, 0x49, 0x46, 0x46],                        // RIFF (wav, avi, webp)
    [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1] // OLE2 (doc/xls/ppt)
];
const BUILTIN_TOOL_NAMES = ['read', 'edit', 'write', 'grep', 'find', 'rename', 'delete', 'preview_image', 'contact_sheet', 'view_pdf', 'load_skill', 'map', 'changes', 'subagent'];
const CLEARDATA_LS_KEYS = {
    models: ['models_json', 'selected_model', 'models_json_v1_backup', 'models_revision', 'reasoning_effort', 'reasoning_effort_caps', 'request_char_limits', 'model_rejected_params'],
    customTools: ['tool_files_json', 'tool_lock_state', 'tool_deleted_names', 'tool_perm_state', 'tool_settings_state'],
    settings: [
        'app_config_json', 'mode_prompts_json', 'prompt-history', 'last_mode',
        'recent_folders_json'
    ]
};
const COMPRESS_PROMPT = `You are a context compression assistant for a coding agent.
Your job is to produce a concise but complete summary of the conversation so far,
so that the agent can continue working without losing critical information.

Preserve in your summary:
- The user's overall goal and any explicit requirements/constraints.

- Key decisions made and why.

- Files created, modified, or read (with paths).

- Important code snippets, function signatures, or API shapes that were established.

- Any errors encountered and how they were resolved.

- Pending TODOs or next steps.

- Tool calls that produced important results.

- Any "Full report saved to .agent/subagent/runs/..." pointer that appears in a subagent report. Copy the path verbatim; the file on disk is the full report and may be re-read by path.


Format your output as plain text (markdown allowed) with clear sections.
Be thorough on facts, terse on prose. Do NOT omit file paths or identifiers.

Conversation to compress:
---
{{conversation}}
---

Write the summary now.`;
const CUSTOM_TOOLS_DIR = '.agent';
// Host-written subagent run logs (report .md + optional trace .json). Readable by exact
// path only — see isSubagentLogPath in fs_utils.js for the policy matrix.
const SUBAGENT_LOG_DIR = '.agent/subagent';
const SUBAGENT_LOG_RUNS_DIR = '.agent/subagent/runs';
const DB_NAME = 'CodeAgentStore_v34';
const DEFAULT_ACCENT = '#ff7a50';
const DEFAULT_CONTEXT_WINDOW = 32768;
const FILE_ICON_MAP = {
    pas: { icon: 'code', color: 'var(--magenta)' },
    pp: { icon: 'code', color: 'var(--magenta)' },
    lpr: { icon: 'code', color: 'var(--magenta)' },
    lpi: { icon: 'settings_applications', color: 'var(--blue)' },
    lps: { icon: 'view_timeline', color: 'var(--orange)' },
    md: { icon: 'description', color: 'var(--blue)' },
    js: { icon: 'javascript', color: 'var(--yellow)' },
    ts: { icon: 'data_object', color: 'var(--blue)' },
    py: { icon: 'code', color: 'var(--green)' },
    html: { icon: 'html', color: 'var(--orange)' },
    css: { icon: 'css', color: 'var(--primary)' },
    json: { icon: 'data_object', color: 'var(--yellow)' },
    rs: { icon: 'memory', color: 'var(--orange)' },
    go: { icon: 'code', color: 'var(--primary)' },
    c: { icon: 'code', color: 'var(--blue)' },
    cpp: { icon: 'code', color: 'var(--blue)' },
    h: { icon: 'code', color: 'var(--magenta)' },
    ico: { icon: 'star', color: 'var(--yellow)' },
    mp3: { icon: 'music_note', color: 'var(--purple)' },
    ogg: { icon: 'music_note', color: 'var(--purple)' },
    oga: { icon: 'music_note', color: 'var(--purple)' },
    opus: { icon: 'music_note', color: 'var(--purple)' },
    m4a: { icon: 'music_note', color: 'var(--purple)' },
    aac: { icon: 'music_note', color: 'var(--purple)' },
    wav: { icon: 'graphic_eq', color: 'var(--purple)' },
    flac: { icon: 'graphic_eq', color: 'var(--purple)' },
    mp4: { icon: 'movie', color: 'var(--primary)' },
    m4v: { icon: 'movie', color: 'var(--primary)' },
    webm: { icon: 'movie', color: 'var(--primary)' },
    ogv: { icon: 'movie', color: 'var(--primary)' },
    mov: { icon: 'movie', color: 'var(--primary)' },
    avi: { icon: 'movie', color: 'var(--primary)' },
    mkv: { icon: 'movie', color: 'var(--primary)' },
    png: { icon: 'image', color: 'var(--green)' },
    jpg: { icon: 'image', color: 'var(--green)' },
    jpeg: { icon: 'image', color: 'var(--green)' },
    svg: { icon: 'image', color: 'var(--primary)' },
    pdf: { icon: 'picture_as_pdf', color: 'var(--red)' },
    docx: { icon: 'description', color: 'var(--blue)' },
    doc: { icon: 'description', color: 'var(--blue)' },
    odt: { icon: 'description', color: 'var(--blue)' },
    xlsx: { icon: 'table_chart', color: 'var(--green)' },
    xls: { icon: 'table_chart', color: 'var(--green)' },
    ods: { icon: 'table_chart', color: 'var(--green)' },
    pptx: { icon: 'slideshow', color: 'var(--orange)' },
    ppt: { icon: 'slideshow', color: 'var(--orange)' },
    odp: { icon: 'slideshow', color: 'var(--orange)' },
    gguf: { icon: 'deployed_code', color: 'var(--primary)' },
    bin: { icon: 'deployed_code', color: 'var(--dim)' },
    exe: { icon: 'chat', color: 'var(--fg)' },
    res: { icon: 'folder_zip', color: 'var(--red)' },
    gitignore: { icon: 'source_environment', color: 'var(--primary)' }
};
const DEFAULT_TOOLS_SOURCE = '/api/jsutils';
const DEFAULT_VIEWERS_SOURCE = '/api/viewers';
const DEFAULT_SKILLS_SOURCE = '/api/skills';
const GITHUB_TOOLS_BRANCH = 'main';
const GITHUB_TOOLS_PATH = '';
const GITHUB_TOOLS_REPO = 'theaerotoad/workbench-tools';
const GLOW_STATUS_COLORS = {
    generating: 'var(--primary-rgb)',
    asking: '224, 108, 117',
    retrying: '140, 140, 140'
};
let HAS_FS_API = typeof window.showDirectoryPicker === 'function' && window.isSecureContext !== false;
const IGNORED_DIRS = new Set([
    'node_modules', '.git', 'venv', '.venv', '__pycache__',
    '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox',
    'target', 'build', 'dist'
]);
const IMAGE_FILE_EXT_RE = /\.(png|jpg|jpeg|gif|bmp|webp|svg|ico)$/i;
const AUDIO_FILE_EXT_RE = /\.(mp3|ogg|oga|opus|m4a|aac|wav|flac|wma)$/i;
const VIDEO_FILE_EXT_RE = /\.(mp4|m4v|webm|ogv|mov|avi|mkv)$/i;
const MEDIA_FILE_EXT_RE = /\.(mp3|ogg|oga|opus|m4a|aac|wav|flac|wma|mp4|m4v|webm|ogv|mov|avi|mkv)$/i;
const OFFICE_FILE_EXT_RE = /\.(docx?|xlsx?|pptx?|odt|ods|odp)$/i;
const IMG_ZOOM_MAX = 8;
const IMG_ZOOM_MIN = 0.2;
const IMG_ZOOM_STEP_PCT = 20;
const IMPLICIT_DIR_PATTERNS = new Set(['.git', '__pycache__']);
const INTERACTIVE_TOOL_TIMEOUT_MS = 5 * 60 * 1000;
const LANG_MAP = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', py: 'python', html: 'html', htm: 'html',
    css: 'css', scss: 'scss', less: 'less', json: 'json', md: 'markdown',
    xml: 'xml', svg: 'xml', sql: 'sql', yaml: 'yaml', yml: 'yaml',
    sh: 'shell', bash: 'shell', zsh: 'shell', bat: 'bat',
    c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp',
    java: 'java', go: 'go', rs: 'rust', php: 'php', rb: 'ruby',
    swift: 'swift', kt: 'kotlin', lua: 'lua', r: 'r', ini: 'ini',
    toml: 'ini', graphql: 'graphql', pas: 'pascal', pp: 'pascal', lpr: 'pascal', lpi: 'xml', lps: 'xml'
};
const MAX_RECENT_FOLDERS = 5;
const MODE_CONFIG = {
    plan: {
        name: 'PLAN', badgeClass: 'mode-plan', color: 'var(--yellow)', symbolClass: 'yellow',
        icon: 'assignment', placeholder: 'Describe feature to plan in .agent_plan.md...',
        desc: 'Creates step-by-step implementation plan with zero code edits until approved.'
    },
    ask: {
        name: 'ASK', badgeClass: 'mode-ask', color: 'var(--primary)', symbolClass: 'cyan',
        icon: 'chat', placeholder: 'Ask questions about codebase or architecture...',
        desc: 'Safe read-only mode to explore, explain, and query codebase.'
    },
    code: {
        name: 'CODE', badgeClass: 'mode-code', color: 'var(--magenta)', symbolClass: 'magenta',
        icon: 'code', placeholder: 'Ask agent or type / for commands, @ for files...',
        desc: 'Full autonomous implementation with surgical edits.'
    }
};
let MODE_LABELS = { plan: 'Plan', ask: 'Ask', code: 'Code' };
let MODEL_PROVIDERS = [];
let MODEL_DEFAULTS = {};
const MODELS_FILE = '.agent/models.json';
const MODELS_SCHEMA_VERSION = 2;
const MODEL_TYPES = ['llm', 'type1', 'tts', 'stt', 'image_gen', 'image_edit', 'other'];
const MODEL_ROLES = [
    { key: 'primary', label: 'Primary Chat LLM', allowedTypes: ['llm'] },
    { key: 'title', label: 'Title Generation LLM', allowedTypes: ['llm'] },
    { key: 'compression', label: 'Compression LLM', allowedTypes: ['llm'] },
    { key: 'subagent', label: 'Default Subagent Model', allowedTypes: ['llm'] },
    { key: 'type1', label: 'Type 1 Decision Model', allowedTypes: ['type1'] },
    { key: 'image_gen', label: 'Image Generation', allowedTypes: ['image_gen'] },
    { key: 'image_edit', label: 'Image Editing', allowedTypes: ['image_edit'] },
    { key: 'tts', label: 'Text-to-Speech', allowedTypes: ['tts'] },
    { key: 'stt', label: 'Speech-to-Text', allowedTypes: ['stt'] }
];
const MODEL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODE_PROMPT_FILES = {
    system: '.agent/prompts/system.md',
    plan: '.agent/prompts/plan.md',
    ask: '.agent/prompts/ask.md',
    code: '.agent/prompts/code.md',
    title: '.agent/prompts/llm_gen.md'
};
let MODE_PROMPTS = {};
let MONACO = null;

const newToolDefaultSource = `const TOOL_META = {
    name: "my_tool",
    description: "Tool description.",
    parameters: {
        type: "object",
        properties: {
            message: {
                type: "string",
                description: "Message to process and display."
            }
        },
        required: ["message"]
    },
    modes: ["plan", "ask", "code"],
    expanded: true,
    settings: [
        {
            key: "accentColor",
            label: "Accent Color",
            type: "string",
            default: "#4f8cff",
            description: "Badge color for the UI card."
        }
    ]
};

// The handler's return value can be either a plain string, or an object with:
//   - output:      string sent back to the model as the tool result.
//   - summary:      optional final header label for the tool box. If omitted,
//                   the last value passed to api.setHeaderMsg is used, falling
//                   back to the host's arg-based default.
//
// While running, the header can be updated at any time with:
//   await api.setHeaderMsg("Fetching from proxy 2/5…");
//
// UI shown inside the tool box (never sent to the model) is rendered with:
//   await api.showUI(html);                  // final card; the last call wins
//   await api.showUI(html, { live: true });  // transient frame while running
// (Returning { displayHtml } still works but is deprecated.)
async function handler(args, api) {
    const { message } = args;
    const color = await api.getSetting?.("accentColor") || "#4f8cff";

    const output = \`Received message: \${message}\`;

    await api.showUI(\`<div style="padding: 12px; border-radius: 6px; border: 1px solid #333; background: #1e1e1e; font-family: sans-serif;">
        <span style="display: inline-block; padding: 4px 8px; border-radius: 4px; background: \${color}; color: #fff; font-size: 11px; font-weight: 600; line-height: 1;">HELLO WORLD</span>
        <div style="margin-top: 8px; color: #ddd; font-size: 13px;">\${message}</div>
    </div>\`);

    return { output };
}
`;

const newViewerDefaultSource = `const VIEWER_META = {
    id: "my_viewer",
    name: "My Viewer",
    description: "Custom interactive viewer for a specific file type.",
    icon: "preview",
    color: "var(--primary)",
    extensions: [".txt"],
    mode: "text",
    defaultView: "viewer",
    capabilities: ["read"],
    settings: [
        {
            key: "showLineNumbers",
            label: "Show line numbers",
            type: "boolean",
            default: true,
            description: "Display line indices alongside content."
        }
    ]
};

// Runs inside a sandboxed iframe with full DOM, CSS, Canvas, and WebGL access.
// Use Ion CSS variables (var(--bg-main), var(--bg-panel), var(--fg), var(--dim), var(--border), var(--primary)).
async function mount(root, api) {
    const render = async () => {
        const text = await api.readText();
        const showNums = await api.getSetting("showLineNumbers");
        const lines = String(text || "").split(/\\r?\\n/);

        root.innerHTML = "";
        const pre = document.createElement("div");
        pre.style.cssText = "padding: 16px; font-family: var(--font-mono); font-size: 13px; color: var(--fg); white-space: pre-wrap;";
        lines.forEach((line, idx) => {
            const row = document.createElement("div");
            row.textContent = showNums ? \`\${idx + 1}: \${line}\` : line;
            pre.appendChild(row);
        });
        root.appendChild(pre);
    };

    api.onFileChanged(() => render());
    await render();
}
`;

const PASTE_LINE_THRESHOLD = 100;
const PERMISSION_LABELS = { never: 'never', ask: 'ask', always: 'always' };
const PLAN_FILE = '.agent_plan.md';
const PROMPT_FILE_HEADERS = {
    system: `# META system prompt. Prepended to the prompt of EVERY mode (plan, ask, code and custom modes).\n# Final system message = this body + the current mode's prompt + the skills list.\n# Variables: {{modeName}} current mode label, {{modes}} all mode labels, {{tools}} tools available now, {{planFile}} plan file path, {{mode}} mode id.`,
    plan: `# PLAN MODE system prompt. Sent as the system message when the mode tab is PLAN.\n# Variables: {{planFile}} plan file path, {{mode}} mode id, {{modeName}} mode label, {{modes}} all mode labels, {{tools}} tools available now.\n# The META prompt in system.md is prepended to this one.`,
    ask: `# ASK MODE system prompt (read-only Q&A). Sent as the system message when the mode tab is ASK.\n# Variables: {{planFile}} plan file path, {{mode}} mode id, {{modeName}} mode label, {{modes}} all mode labels, {{tools}} tools available now.\n# The META prompt in system.md is prepended to this one.`,
    code: `# CODE MODE system prompt (full autonomous implementation). Sent when the mode tab is CODE.\n# Variables: {{planFile}} plan file path, {{mode}} mode id, {{modeName}} mode label, {{modes}} all mode labels, {{tools}} tools available now.\n# The META prompt in system.md is prepended to this one.`,
    title: `# SESSION TITLE GENERATION prompt. Used to name a session from its first prompt.\n# The system message is this body; the task prompt follows as a user message.\n# Variables: {{userPrompt}} the prompt the title is generated from.\n# Lines starting with '#' are comments and are stripped. Blank lines are kept.`
};
const PROMPT_FILE_MODES = Object.entries(MODE_PROMPT_FILES).reduce((acc, [mode, fp]) => {
    acc[fp] = mode; return acc;
}, {});
const PROMPT_MODE_ORDER = ['system', 'plan', 'ask', 'code', 'title'];
const PROMPTS_DIR = '.agent/prompts';
const PROTECTED_PATTERNS = [
    '.git', '.env', '.env.*', '*.key', '*.pem', '*.p12', '*.pfx', '*.jks', '*.keystore',
    'id_rsa', 'id_rsa.*', 'id_dsa', 'id_dsa.*', 'id_ecdsa', 'id_ecdsa.*', 'id_ed25519', 'id_ed25519.*',
    '.ssh/', '.aws/', '.gnupg/', '*credentials*', '*secret*',
    '*.db-journal', '*.db-wal', '*.db-shm', '*.sqlite-journal', '*.sqlite-wal', '*.sqlite-shm', '*.sqlite3-journal', '*.sqlite3-wal', '*.sqlite3-shm',
    '__pycache__/', '*.pyc', 'data/', '.vscode/', '*.crswap'
];
const SEARCH_MAX_FILE_RESULTS = 20;
const SEARCH_MAX_FILE_SIZE = 1024 * 1024;
const SEARCH_MAX_TOTAL_RESULTS = 300;
const SENSITIVE_USER_FILES = [MODELS_FILE, CONFIG_FILE, TOOLS_FILE, VIEWERS_FILE];
const SIDEBAR_BASE_W = 314;
const SIDEBAR_MAX_EXTRA = 420;
const SIDEBAR_MAX_W = SIDEBAR_BASE_W * 1.5;
const SIDEBAR_MIN_W = 264;
let SLASH_COMMANDS = [
    { cmd: '/plan', desc: 'Switch to Plan mode (generates .agent_plan.md)' },
    { cmd: '/ask', desc: 'Switch to Ask mode (read-only Q&A)' },
    { cmd: '/code', desc: 'Switch to Code mode (full execution)' },
    { cmd: '/execute-plan', desc: 'Execute current .agent_plan.md in Code mode' },
    { cmd: '/continue', desc: 'Resume current paused execution' },
    { cmd: '/compact', desc: 'Compress conversation history to free up context' },
    { cmd: '/new', desc: 'Create a new blank session' },
    { cmd: '/session', desc: 'Open session list popover' },
    { cmd: '/clear', desc: 'Reset session: clear messages, chat, and modified files' },
    { cmd: '/restore', desc: 'Discard all modified files to original' },
    { cmd: '/skill', desc: 'Invoke an agent skill from .agent/skills/' },
    { cmd: '/help', desc: 'Show commands and keyboard shortcuts' }
];
const SNIFF_BYTES = 8192;
const STORE_BASELINES = 'baselines';
const STORE_CACHE = 'cache';
const STORE_GIT = 'git_repos';
const STORE_HANDLES = 'handles';
const STORE_SESSIONS = 'sessions';
const STORE_SYNC = 'sync';
const SYNC_LS_KEYS = {
    exact: [
        'app_config_json', 'models_json', 'selected_model', 'mode_prompts_json', 'last_mode',
        'prompt-history', 'tool_files_json', 'tool_lock_state', 'tool_perm_state',
        'tool_settings_state', 'tool_deleted_names', 'tool_github_state', 'tools_browse_location',
        'tools_config_default',
        'viewer_files_json', 'viewer_deleted_names', 'viewer_github_state',
        'viewers_browse_location', 'viewers_config_default'
    ],
    prefixes: [
        'app_config_', 'models_', 'mode_prompts_', 'tools_config_', 'tool_files_',
        'tool_lock_state_', 'tool_perm_state_', 'tool_settings_state_', 'selected_model_',
        'viewers_config_', 'viewer_files_'
    ]
};
const TOAST_ICONS = { success: 'check_circle', info: 'info', error: 'error' };

const GIT_STORE_ALLOWED_TOOLS = new Set(['bash_run', 'bash_git']);
const SAFE_MINIMAL_GIT_CONFIG = [
    '[core]',
    '\trepositoryformatversion = 0',
    '\tfilemode = false',
    '\tbare = false',
    '\tlogallrefupdates = true',
    ''
].join('\n');

function _normalizeGitRelPath(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath) {
        return { error: 'ERROR: Git path must be a non-empty relative path.' };
    }
    if (rawPath.includes('\0') || rawPath.includes('\\')) {
        return { error: `ERROR: Invalid git path: ${rawPath}` };
    }
    if (rawPath.startsWith('/')) {
        return { error: `ERROR: Git path must be relative to .git/: ${rawPath}` };
    }
    const trimmed = rawPath.replace(/\/+$/, '');
    if (!trimmed) {
        return { error: 'ERROR: Git path cannot be empty.' };
    }
    const segs = trimmed.split('/');
    for (const seg of segs) {
        if (!seg || seg === '.' || seg === '..' || /[\x00-\x1f]/.test(seg)) {
            return { error: `ERROR: Unsafe git path segment in "${rawPath}".` };
        }
    }
    if (segs[0].toLowerCase() === 'hooks') {
        return { error: 'ERROR: Access to .git/hooks is blocked for security.' };
    }
    return { path: segs.join('/'), segs };
}

function _isGitConfigPath(relPath) {
    return typeof relPath === 'string' && relPath.toLowerCase() === 'config';
}

function _sanitizeGitConfig(text) {
    const lines = String(text || '').split(/\r?\n/);
    const out = [];
    let currentSection = '';
    let skipSection = false;
    const dangerousCoreKeys = new Set([
        'hookspath', 'fsmonitor', 'sshcommand', 'pager', 'editor', 'askpass', 'gitproxy'
    ]);

    for (const rawLine of lines) {
        const secMatch = rawLine.match(/^\s*\[([^\s\]"]+)/);
        if (secMatch) {
            currentSection = secMatch[1].toLowerCase();
            skipSection = (currentSection === 'credential' || currentSection === 'http');
            if (!skipSection) out.push(rawLine);
            continue;
        }
        if (skipSection) continue;

        if (currentSection === 'core') {
            const keyMatch = rawLine.match(/^\s*([A-Za-z0-9_-]+)\s*=/);
            if (keyMatch && dangerousCoreKeys.has(keyMatch[1].toLowerCase())) {
                continue;
            }
        }

        // Redact embedded credentials in URLs (e.g. https://user:token@host -> https://host)
        const redacted = rawLine.replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s\/"'`]+)@/gi, '$1');
        out.push(redacted);
    }
    return out.join('\n');
}

function _toUint8Array(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (Array.isArray(data)) return Uint8Array.from(data);
    if (typeof data === 'string') return new TextEncoder().encode(data);
    return new Uint8Array(0);
}

function _gitWritePriority(relPath) {
    if (relPath.startsWith('objects/pack/') && relPath.endsWith('.pack')) return 0;
    if (relPath.startsWith('objects/')) return 1;
    if (relPath === 'HEAD') return 4;
    if (relPath === 'packed-refs' || relPath.startsWith('refs/')) return 3;
    return 2;
}

async function _probeWorkspaceGit(root) {
    const wsKey = (typeof window.currentWsName === 'function' ? window.currentWsName() : '') || '_default_ws_';
    const readOnly = !!window.isWorkspaceReadOnly?.();
    if (!root) {
        return { exists: false, hasWorkspaceGit: false, isDir: false, wsKey, readOnly, wsKind: 'none' };
    }
    const wsKind = root.isWebDAV ? 'webdav' : (root.isVirtual ? 'virtual-fs' : 'local');

    if (root.isWebDAV) {
        if (typeof root.fetchFastGitTree === 'function') {
            const fast = await root.fetchFastGitTree();
            if (fast) {
                return {
                    exists: !!fast.exists,
                    hasWorkspaceGit: !!(fast.exists && fast.isDir),
                    isDir: !!fast.isDir,
                    wsKey,
                    readOnly,
                    wsKind
                };
            }
        }
        try {
            const h = new window.WebDAVHandle(root.url, root.path + '.git', root.auth, '.git', 'directory');
            const kind = await h._statKind();
            const exists = kind !== null;
            const isDir = kind === 'directory';
            return { exists, hasWorkspaceGit: exists && isDir, isDir, wsKey, readOnly, wsKind };
        } catch (_) {
            return { exists: false, hasWorkspaceGit: false, isDir: false, wsKey, readOnly, wsKind };
        }
    }

    try {
        await root.getDirectoryHandle('.git', { create: false });
        return { exists: true, hasWorkspaceGit: true, isDir: true, wsKey, readOnly, wsKind };
    } catch (e) {
        if (e && e.name === 'TypeMismatchError') {
            return { exists: true, hasWorkspaceGit: false, isDir: false, wsKey, readOnly, wsKind };
        }
        if (e && e.name !== 'NotFoundError') {
            try {
                await root.getFileHandle('.git', { create: false });
                return { exists: true, hasWorkspaceGit: false, isDir: false, wsKey, readOnly, wsKind };
            } catch (_) {}
        }
        return { exists: false, hasWorkspaceGit: false, isDir: false, wsKey, readOnly, wsKind };
    }
}

async function _gitConfigExistsOnDisk(root) {
    if (!root) return false;
    if (root.isWebDAV) {
        try {
            const h = new window.WebDAVHandle(root.url, root.path + '.git/config', root.auth, 'config', 'file');
            return (await h._statKind()) !== null;
        } catch (_) {
            return false;
        }
    }
    try {
        const gitDir = await root.getDirectoryHandle('.git', { create: false });
        await gitDir.getFileHandle('config', { create: false });
        return true;
    } catch (_) {
        return false;
    }
}

async function _walkGitDirHandle(dirHandle, prefix, out, isWebDAV) {
    const dirEntries = [];
    const fileEntries = [];
    for await (const [name, entry] of dirHandle.entries()) {
        if (!prefix && name.toLowerCase() === 'hooks') continue;
        if (entry.kind === 'directory') dirEntries.push([name, entry]);
        else if (entry.kind === 'file') fileEntries.push([name, entry]);
    }
    dirEntries.sort((a, b) => a[0].localeCompare(b[0]));
    fileEntries.sort((a, b) => a[0].localeCompare(b[0]));

    for (const [name, entry] of dirEntries) {
        const rel = prefix ? `${prefix}/${name}` : name;
        out.push({ path: rel, kind: 'directory' });
        await _walkGitDirHandle(entry, rel, out, isWebDAV);
    }
    for (const [name, entry] of fileEntries) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (isWebDAV) {
            out.push({ path: rel, kind: 'file' });
        } else {
            try {
                const f = await window.getFileByPath(rel, { handle: entry, key: 'git:' + rel });
                out.push({
                    path: rel,
                    kind: 'file',
                    size: typeof f.size === 'number' ? f.size : 0,
                    mtime: f.lastModified ? Number((f.lastModified / 1000).toFixed(3)) : 0
                });
            } catch (_) {
                out.push({ path: rel, kind: 'file' });
            }
        }
    }
}

const TOOL_API_METHODS = {
    listModels: async () => window.getAllModelEntries().map(e => ({ id: e.uuid, provider: e.providerName, name: e.name, type: e.type || 'llm', displayName: e.displayName || e.name, contextWindow: e.contextWindow || 0, vision: !!e.vision })),
    getDefaultModel: async (toolName, [role]) => {
        const entry = typeof window.getDefaultModel === 'function' ? window.getDefaultModel(role) : null;
        return entry ? { id: entry.uuid, uuid: entry.uuid, provider: entry.providerName, name: entry.name, type: entry.type || 'llm' } : null;
    },
    getModelParams: async (toolName, [id]) => {
        const entry = window.findModelEntryById(id);
        if (!entry) return null;
        const resolved = entry.resolvedParams || (typeof window.resolveModelParams === 'function' ? window.resolveModelParams(entry) : null);
        if (!resolved) return null;
        // Host-side fields only; never expose url/key/customHeaders/extraBody.
        const { context_window, vision, maxRequestChars, timeoutMs, maxRetries, temperature, maxOutputTokens, maxCompletionTokens, topP, frequencyPenalty, presencePenalty, stopSequences, seed, reasoningEffort } = resolved;
        return { context_window, vision, maxRequestChars, timeoutMs, maxRetries, temperature, maxOutputTokens, maxCompletionTokens, topP, frequencyPenalty, presencePenalty, stopSequences, seed, reasoningEffort, params: entry.params || {}, type: entry.type || 'llm' };
    },
    callModel: async (toolName, [id, opts], sessionId, runEntry) => {
        const entry = window.findModelEntryById(id);
        if (!entry || !window.toolMayUseModel(toolName, entry)) {
            return { error: 'model not found or not assigned to this tool' };
        }
        opts = opts || {};
        const path = String(opts.path || '');
        if (!/^\/[A-Za-z0-9._~\-]+(\/[A-Za-z0-9._~\-]+)*$/.test(path) || path.split('/').includes('..')) {
            return { error: 'invalid path' };
        }
        const base = String(entry.url || '').trim().replace(/\/+$/, '');
        let baseUrl;
        try { baseUrl = new URL(base); } catch (e) { return { error: 'model endpoint is not configured' }; }
        if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') return { error: 'model endpoint is not configured' };
        let p = path;
        if (/\/v1$/i.test(base) && /^\/v1(\/|$)/i.test(p)) p = p.slice(3);   
        if (base.toLowerCase().endsWith(p.toLowerCase())) p = '';                
        let target;
        try { target = new URL(base + p); } catch (e) { return { error: 'invalid path' }; }
        if (target.origin !== baseUrl.origin) return { error: 'invalid path' };
        let requestBody = opts.body;
        const headers = {};
        if (opts.multipart && requestBody && typeof requestBody === 'object' && !Array.isArray(requestBody)) {
            const fd = new FormData();
            for (const [key, val] of Object.entries(requestBody)) {
                if (val instanceof Uint8Array) fd.append(key, new Blob([val]));
                else fd.append(key, val);
            }
            fd.append('model', entry.name);
            requestBody = fd;
        } else {
            let bodyStr = typeof requestBody === 'string' ? requestBody : (requestBody != null ? JSON.stringify(requestBody) : undefined);
            if (bodyStr) {
                try {
                    const o = JSON.parse(bodyStr);
                    if (o && typeof o === 'object' && !Array.isArray(o)) { o.model = entry.name; bodyStr = JSON.stringify(o); }
                } catch (e) {}
                requestBody = bodyStr;
            }
            headers['Content-Type'] = 'application/json';
        }
        if (entry.key) headers['Authorization'] = `Bearer ${entry.key}`;
        // Precedence: call arg > tool setting (via opts.timeoutMs) > model param > provider default > 15s.
        const resolved = entry.resolvedParams || (typeof window.resolveModelParams === 'function' ? window.resolveModelParams(entry) : null);
        const ms = Number(opts.timeoutMs) || (resolved && resolved.timeoutMs) || 15000;
        const timeoutMs = Number.isFinite(ms) && ms > 0 ? Math.min(ms, 600000) : 15000;
        const ctrl = new AbortController();
        runEntry?.abortCtrl?.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetch(target.href, {
                method: 'POST',
                headers,
                body: requestBody,
                signal: ctrl.signal,
                redirect: 'error',
                credentials: 'omit'
            });
            let text = (await res.text()).slice(0, 2000000);
            if (entry.key) text = text.split(entry.key).join('[redacted]');
            return { ok: res.ok, status: res.status, text };
        } catch (e) {
            return { error: e.name === 'AbortError' ? 'timeout' : 'unreachable' };
        } finally {
            clearTimeout(timer);
        }
    },
    httpPost: async (toolName, [url, opts], sessionId, runEntry) => {
        let u;
        try { u = new URL(String(url)); } catch (e) { return { error: 'invalid URL' }; }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'only http(s) URLs are allowed' };
        opts = opts || {};
        const ms = Number(opts.timeoutMs);
        const timeoutMs = Number.isFinite(ms) && ms > 0 ? Math.min(ms, 120000) : 15000;
        const headers = {};
        if (opts.headers && typeof opts.headers === 'object') {
            for (const [k, v] of Object.entries(opts.headers)) headers[String(k)] = String(v);
        }
        const ctrl = new AbortController();
        runEntry?.abortCtrl?.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetch(u.href, {
                method: 'POST',
                headers,
                body: typeof opts.body === 'string' ? opts.body : undefined,
                signal: ctrl.signal
            });
            const text = await res.text();
            return { ok: res.ok, status: res.status, text: text.slice(0, 2000000) };
        } catch (e) {
            return { error: e.name === 'AbortError' ? 'timeout' : (e.message || String(e)) };
        } finally {
            clearTimeout(timer);
        }
    },
    readFile: async (toolName, [fp]) => {
        if (window.isSkillPath && window.isSkillPath(fp)) {
            const content = window.registry?.files?.[fp] !== undefined
                ? window.registry.files[fp]
                : (await window.readFileContent(fp));
            if (content !== undefined && typeof content === 'string') return content;
        }
        const res = await window.readFileContentForTool(fp);
        if (res.error) return res.error;
        return res.content;
    },
    writeFile: async (toolName, [fp, content], sessionId) => {
        if (window.isSecurityProtectedPath(fp)) {
            return `ERROR: ${fp} is a protected path and cannot be written by a tool call.`;
        }
        if (window.isSensitiveUserFile(fp)) {
            return `ERROR: ${fp} is a private user settings file and cannot be written by a tool call.`;
        }
        if (window.shouldHideFromTools(fp)) {
            return `ERROR: ${fp} has .agent extension and is hidden from tool access. You can enable access in Settings > Explorer > Show .agent files to tools.`;
        }
        const res = await window.writeDisk(fp, content, { fromLLMTool: true, sessionId });
        return (res && res.output) ? res.output : null;
    },
    mkdir: async (toolName, [fp], sessionId) => {
        const raw = String(fp || '').trim().replace(/\\/g, '/');
        const normFp = raw.replace(/\/{2,}/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '');
        if (!normFp) return `ERROR: Invalid directory path.`;
        if (normFp.split('/').some(seg => !seg || seg === '.' || seg === '..')) {
            return `ERROR: Path cannot contain "." or ".." segments.`;
        }
        if (window.isSecurityProtectedPath(normFp)) {
            return `ERROR: ${normFp} is a protected path and cannot be created by a tool call.`;
        }
        if (window.isSensitiveUserFile(normFp)) {
            return `ERROR: ${normFp} is a private user settings path and cannot be created by a tool call.`;
        }
        if (window.isAgentPath(normFp)) {
            return `ERROR: ${normFp} is inside .agent and cannot be created by a tool call.`;
        }
        if (window.shouldHideFromTools(normFp)) {
            return `ERROR: ${normFp} has .agent extension and is hidden from tool access.`;
        }
        try {
            const res = await window.fs.mkdir(normFp, { mode: 'tool', sessionId });
            try { await window.syncWorkspace?.(false); } catch (_) {}
            return (res && res.error) ? res.error : null;
        } catch (e) {
            return `ERROR: ${e && e.message ? e.message : e}`;
        }
    },
    readImage: async (toolName, [fp, crop, opts = {}]) => {
        if (typeof fp !== 'string' || !fp) return { error: 'ERROR: filepath is required.' };
        if (window.isSecurityProtectedPath(fp)) {
            return { error: `ERROR: ${fp} is a protected path and cannot be read by a tool call.` };
        }
        if (window.isSensitiveUserFile(fp)) {
            return { error: `ERROR: ${fp} is a private user settings file and cannot be read by a tool call.` };
        }
        if (window.shouldHideFromTools(fp)) {
            return { error: `ERROR: ${fp} has .agent extension and is hidden from tool access. You can enable access in Settings > Explorer > Show .agent files to tools.` };
        }
        if (window.isAgentPath(fp) && !window.isVirtualAgentFile(fp) && !window.isSkillPath?.(fp) && !window.isSubagentLogPath?.(fp)) {
            return { error: `ERROR: ${fp} is inside .agent and cannot be read by a tool call.` };
        }
        const dataUrl = await window.readImageDataUrl(fp);
        if (!dataUrl) {
            return { error: `ERROR: ${fp} is not a readable image. It must be an image file (png/jpg/jpeg/gif/bmp/webp/svg/ico) that exists in the open workspace.` };
        }
        try {
            return await window.cropAndEncodeImage(dataUrl, {
                ...(crop || {}),
                maxMegapixels: (opts && typeof opts.maxMegapixels === 'number') ? opts.maxMegapixels : null,
                format: opts && typeof opts.format === 'string' ? opts.format : undefined,
                quality: opts && typeof opts.quality === 'number' ? opts.quality : undefined
            });
        } catch (e) {
            return { error: `ERROR: Failed to preview ${fp}: ${e.message}` };
        }
    },
    contactSheet: async (toolName, [paths, opts = {}]) => {
        if (!Array.isArray(paths) || paths.length > 64) return { error: 'ERROR: paths must be an array of at most 64 files.' };
        if (typeof window.buildContactSheet !== 'function') return { error: 'ERROR: contact sheet renderer not loaded.' };
        // One entry per requested path, in order; failures become error tiles so numbering stays aligned.
        const entries = [];
        for (const fp of paths) {
            if (typeof fp !== 'string') continue;
            const caption = fp.split('/').pop();
            let guard = null;
            if (window.isSecurityProtectedPath(fp)) guard = { error: `ERROR: ${fp} is a protected path and cannot be read by a tool call.` };
            else if (window.isSensitiveUserFile(fp)) guard = { error: `ERROR: ${fp} is a private user settings file and cannot be read by a tool call.` };
            else if (window.shouldHideFromTools(fp)) guard = { error: `ERROR: ${fp} has .agent extension and is hidden from tool access.` };
            else if (window.isAgentPath(fp) && !window.isVirtualAgentFile(fp) && !window.isSkillPath?.(fp) && !window.isSubagentLogPath?.(fp)) guard = { error: `ERROR: ${fp} is inside .agent and cannot be read by a tool call.` };
            if (guard) { entries.push({ label: fp, caption, error: guard.error }); continue; }
            try {
                const dataUrl = await window.readImageDataUrl(fp);
                if (!dataUrl) { entries.push({ label: fp, caption, error: 'not a readable image' }); continue; }
                const entry = { dataUrl, label: fp, caption };
                if (/\.svg$/i.test(fp)) entry.animated = window.svgDataUrlIsAnimated?.(dataUrl) || false;
                entries.push(entry);
            } catch (e) { entries.push({ label: fp, caption, error: e?.message || 'not a readable image' }); }
        }
        const sheet = await window.buildContactSheet(entries, { ...(opts || {}), numbered: true });
        return { ...sheet, tiles: sheet.tiles.map((t, i) => ({ ...t, filepath: entries[i].label, animated: !!entries[i].animated })) };
    },
    pdfInfo: async (toolName, [fp, opts = {}], sessionId, runEntry) => {
        if (!window.pdfHost || typeof window.pdfHost.pdfInfo !== 'function') {
            return { error: 'ERROR: PDF host module is not loaded.' };
        }
        return await window.pdfHost.pdfInfo(fp, opts || {}, runEntry?.abortCtrl?.signal);
    },
    pdfText: async (toolName, [fp, opts = {}], sessionId, runEntry) => {
        if (!window.pdfHost || typeof window.pdfHost.pdfText !== 'function') {
            return { error: 'ERROR: PDF host module is not loaded.' };
        }
        return await window.pdfHost.pdfText(fp, opts || {}, runEntry?.abortCtrl?.signal);
    },
    pdfRenderPage: async (toolName, [fp, pageNum, opts = {}], sessionId, runEntry) => {
        if (!window.pdfHost || typeof window.pdfHost.pdfRenderPage !== 'function') {
            return { error: 'ERROR: PDF host module is not loaded.' };
        }
        return await window.pdfHost.pdfRenderPage(fp, pageNum, opts || {}, runEntry?.abortCtrl?.signal);
    },
    pdfContactSheet: async (toolName, [fp, pages, opts = {}], sessionId, runEntry) => {
        if (!window.pdfHost || typeof window.pdfHost.pdfContactSheet !== 'function') {
            return { error: 'ERROR: PDF host module is not loaded.' };
        }
        return await window.pdfHost.pdfContactSheet(fp, pages, opts || {}, runEntry?.abortCtrl?.signal);
    },
    officeStatus: async () => {
        return window.officeHost && typeof window.officeHost.getStatus === 'function'
            ? window.officeHost.getStatus()
            : { enabled: false, installed: false, engine: 'unavailable' };
    },
    readFileBytes: async (toolName, [fp]) => {
        const MAX_BYTES = 64 * 1024 * 1024; // 64 MB
        if (window.isSecurityProtectedPath(fp)) {
            return `ERROR: ${fp} is a protected path and cannot be read by a tool call.`;
        }
        if (window.isSensitiveUserFile(fp)) {
            return `ERROR: ${fp} is a private user settings file and cannot be read by a tool call.`;
        }
        if (window.shouldHideFromTools(fp)) {
            return `ERROR: ${fp} has .agent extension and is hidden from tool access. You can enable access in Settings > Explorer > Show .agent files to tools.`;
        }
        if (window.isAgentPath(fp) && !window.isToolFilePath(fp) && !window.isVirtualAgentFile(fp) && !window.isSkillPath?.(fp) && !window.isSubagentLogPath?.(fp)) {
            return `ERROR: ${fp} is inside .agent and cannot be read by a tool call.`;
        }
        try {
            if (window.isVirtualAgentFile(fp) || window.isToolFilePath(fp)) {
                const text = window.registry.files[fp] !== undefined
                    ? window.registry.files[fp]
                    : (await window.readFileContent(fp));
                return new TextEncoder().encode(text || '');
            }
            if (!window.registry.meta[fp]) return `ERROR: ${fp} not found`;
            if (!window.rootHandle) {
                const text = window.registry.files[fp];
                if (text === undefined) return `ERROR: ${fp} not found`;
                return new TextEncoder().encode(text);
            }
            const file = await window.getFileByPath(fp);

            const buf = await file.arrayBuffer();
            return new Uint8Array(buf);
        } catch (e) {
            return `ERROR: ${e.message || String(e)}`;
        }
    },
    renameFile: async (toolName, [oldPath, newPath], sessionId) => {
        const resolved = typeof window.resolveRenamePaths === 'function'
            ? window.resolveRenamePaths(oldPath, newPath)
            : { oldPath, newPath };
        if (resolved.error) return resolved.error;
        const src = resolved.oldPath;
        const dst = resolved.newPath;

        if (window.isSecurityProtectedPath(src)) {
            return `ERROR: ${src} is a protected path and cannot be renamed or moved by a tool call.`;
        }
        if (window.isSecurityProtectedPath(dst)) {
            return `ERROR: ${dst} is a protected path and cannot be renamed or moved by a tool call.`;
        }
        if (window.isSensitiveUserFile(src) || window.isSensitiveUserFile(dst)) {
            return `ERROR: ${window.isSensitiveUserFile(src) ? src : dst} is a private user settings file and cannot be renamed or moved by a tool call.`;
        }
        if (window.isToolOrAgentPath(src) || window.isAgentPath(src)) {
            return `ERROR: ${src} is a virtual settings file and can't be renamed or moved.`;
        }
        if (window.isAgentPath(dst)) {
            return `ERROR: Cannot rename or move files into .agent`;
        }
        if (window.shouldHideFromTools(src)) {
            return `ERROR: ${src} has .agent extension and is hidden from tool access. You can enable access in Settings > Explorer > Show .agent files to tools.`;
        }
        if (window.shouldHideFromTools(dst)) {
            return `ERROR: ${dst} has .agent extension and is hidden from tool access. You can enable access in Settings > Explorer > Show .agent files to tools.`;
        }
        const res = await window.fs.rename(src, dst, { mode: 'tool', sessionId, exactPath: true });
        return (res && res.error) ? res.error : null;
    },
    deleteFile: async (toolName, [fp, opts], sessionId) => {
        const raw = String(fp || '').trim().replace(/\\/g, '/');
        const normFp = raw.replace(/\/{2,}/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '');
        if (!normFp) return `ERROR: Invalid filepath.`;
        if (normFp.split('/').some(seg => !seg || seg === '.' || seg === '..')) {
            return `ERROR: Path cannot contain "." or ".." segments.`;
        }
        if (window.isSecurityProtectedPath(normFp)) {
            return `ERROR: ${normFp} is a protected path and cannot be deleted by a tool call.`;
        }
        if (window.isSensitiveUserFile(normFp)) {
            return `ERROR: ${normFp} is a private user settings file and cannot be deleted by a tool call.`;
        }
        if (window.isAttachmentPath?.(normFp)) {
            return `ERROR: ${normFp} is a read-only session attachment and cannot be deleted by a tool call.`;
        }
        if (window.isToolOrAgentPath(normFp) || window.isAgentPath(normFp)) {
            return `ERROR: ${normFp} is inside .agent and cannot be deleted by a tool call.`;
        }
        if (window.shouldHideFromTools(normFp)) {
            return `ERROR: ${normFp} has .agent extension and is hidden from tool access. You can enable access in Settings > Explorer > Show .agent files to tools.`;
        }

        const meta = window.registry?.meta?.[normFp];
        let isDir = !!(meta && meta.kind === 'directory');
        if (!meta) {
            const diskFile = typeof window.fileExistsOnDisk === 'function' ? await window.fileExistsOnDisk(normFp) : false;
            if (!diskFile) {
                const diskDir = typeof window.workspaceDirExists === 'function' ? await window.workspaceDirExists(normFp) : false;
                if (diskDir) {
                    isDir = true;
                } else if (window.registry?.files?.[normFp] === undefined) {
                    return `ERROR: ${normFp} not found`;
                }
            }
        }

        const recursive = !!(opts && opts.recursive === true);
        if (isDir) {
            if (!recursive) {
                return `ERROR: ${normFp} is a directory. Pass recursive: true to delete a directory and its contents.`;
            }
            const prefix = normFp + '/';
            for (const k of Object.keys(window.registry?.meta || {})) {
                if (k.startsWith(prefix) && (window.isSecurityProtectedPath(k) || window.isSensitiveUserFile(k) || window.isAgentPath(k))) {
                    return `ERROR: Cannot delete directory ${normFp}: contains protected path ${k}.`;
                }
            }
            if (window.rootHandle && typeof window.walkDirectoryOnDisk === 'function') {
                try {
                    let blocked = null;
                    await window.walkDirectoryOnDisk(normFp, (child) => {
                        if (window.isSecurityProtectedPath(child) || window.isSensitiveUserFile(child) || window.isAgentPath(child)) {
                            blocked = child;
                            return false;
                        }
                    }, { skipIgnored: false });
                    if (blocked) {
                        return `ERROR: Cannot delete directory ${normFp}: contains protected path ${blocked}.`;
                    }
                } catch (_) {}
            }
        }

        let delRes = null;
        try {
            delRes = await window.fs.del(normFp, { mode: 'tool', sessionId, isDir });
            if (delRes && delRes.error) return delRes.error;
        } catch (e) {
            return `ERROR: ${e.message || String(e)}`;
        }

        const matchesDeleted = (p) => p === normFp || (isDir && p.startsWith(normFp + '/'));
        if (window.state?.dirtyFiles) {
            for (const p of Array.from(window.state.dirtyFiles)) {
                if (matchesDeleted(p)) window.state.dirtyFiles.delete(p);
            }
        }
        if (window.state?.fileBase) {
            for (const p of Array.from(window.state.fileBase.keys())) {
                if (matchesDeleted(p)) window.state.fileBase.delete(p);
            }
        }
        if (window.sniffCache) {
            for (const p of Array.from(window.sniffCache.keys())) {
                if (matchesDeleted(p)) window.sniffCache.delete(p);
            }
        }
        if (Array.isArray(window.state?.openTabs)) {
            const toClose = window.state.openTabs.filter(t => {
                const base = t.startsWith('filediff:') ? t.slice('filediff:'.length)
                    : (t.startsWith('render:') ? t.slice('render:'.length) : t);
                return matchesDeleted(base);
            });
            for (const t of toClose) {
                if (typeof window.closeTabNoConfirm === 'function') window.closeTabNoConfirm(t);
            }
        }
        if (window.monacoModels) {
            for (const [p, model] of Array.from(window.monacoModels.entries())) {
                if (matchesDeleted(p)) {
                    if (typeof window.monacoEditor !== 'undefined' && window.monacoEditor && window.monacoEditor.getModel() === model) {
                        try { window.monacoEditor.setModel(null); } catch (_) {}
                    }
                    try { model.dispose(); } catch (_) {}
                    window.monacoModels.delete(p);
                }
            }
        }
        if (opts && opts.returnDetails) {
            return {
                ok: true,
                isDir: !!(delRes && typeof delRes.isDir === 'boolean' ? delRes.isDir : isDir),
                deletedFiles: Array.isArray(delRes?.deletedFiles) ? delRes.deletedFiles : []
            };
        }
        return null;
    },
    listFiles: async () => Object.keys(window.registry.meta).filter(f =>
        window.registry.meta[f]?.kind === 'file' &&
        !window.isSecurityProtectedPath(f) &&
        !window.isSensitiveUserFile(f) &&
        !window.shouldHideFromTools(f) &&
        !(window.isAgentPath(f) && !window.isToolFilePath(f) && !window.isVirtualAgentFile(f) && !window.isSkillPath?.(f))
    ).sort(),
    fileExists: async (toolName, [fp]) => !!window.registry.meta[fp] && !window.isSecurityProtectedPath(fp) && !window.isSensitiveUserFile(fp) && !window.shouldHideFromTools(fp),
    statFile: async (toolName, [fp]) => {
        if (typeof fp !== 'string' || !fp) return null;
        if (window.isSecurityProtectedPath(fp) || window.isSensitiveUserFile(fp) || window.shouldHideFromTools(fp)) return null;
        if (window.isAgentPath(fp) && !window.isToolFilePath(fp) && !window.isVirtualAgentFile(fp) && !window.isSkillPath?.(fp)) return null;
        const meta = window.registry?.meta?.[fp];
        if (!meta || meta.kind !== 'file') return null;

        const dirty = typeof window.isFileDirty === 'function' && window.isFileDirty(fp) &&
            typeof window.monacoModels !== 'undefined' && window.monacoModels.has(fp);
        if (dirty) {
            const val = window.monacoModels.get(fp).getValue();
            return { size: new TextEncoder().encode(val).length, mtime: meta.mtime ?? null, isBinary: false };
        }

        const isBin = !!(meta.isBinary || window.BINARY_EXT_DEFINITE?.test(fp));
        if (meta.virtual || !window.rootHandle) {
            const cached = window.registry?.files?.[fp];
            let size = typeof meta.size === 'number' ? meta.size : 0;
            if (typeof cached === 'string') size = new TextEncoder().encode(cached).length;
            else if (cached instanceof Blob) size = cached.size;
            return { size, mtime: meta.mtime ?? null, isBinary: !!meta.isBinary };
        }
        if (window.rootHandle.isWebDAV && typeof meta.size === 'number' && meta.mtime !== undefined) {
            return { size: meta.size, mtime: meta.mtime, isBinary: isBin };
        }
        try {
            const file = await window.getFileByPath(fp, { allowNullHandle: true });
            if (!file) {
                return { size: typeof meta.size === 'number' ? meta.size : 0, mtime: meta.mtime ?? null, isBinary: isBin };
            }
            const size = typeof file.size === 'number' ? file.size : 0;
            const mtime = file.lastModified ? file.lastModified / 1000 : (meta.mtime ?? null);
            meta.size = size;
            if (mtime !== null) meta.mtime = mtime;
            return { size, mtime, isBinary: isBin };
        } catch (e) {
            if (fp === window.PLAN_FILE && typeof window.registry?.files?.[fp] === 'string') {
                return { size: new TextEncoder().encode(window.registry.files[fp]).length, mtime: meta.mtime ?? null, isBinary: false };
            }
            return null;
        }
    },
    getSessionChanges: async (toolName, [targetPath, opts], sessionId) => {
        const sid = sessionId || window.state?.activeSessionId;
        const ctx = typeof window.sessionCtx === 'function' ? window.sessionCtx(sid) : null;
        if (!ctx || ctx.deleted) {
            return { files: [], totalFiles: 0, totalAdded: 0, totalRemoved: 0, allModifiedCount: 0 };
        }

        const normTarget = typeof targetPath === 'string'
            ? targetPath.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '')
            : '';

        if (normTarget) {
            if (window.isSecurityProtectedPath?.(normTarget)) {
                return { error: `ERROR: ${normTarget} is a protected path and cannot be inspected by a tool call.` };
            }
            if (window.isSensitiveUserFile?.(normTarget)) {
                return { error: `ERROR: ${normTarget} is a private user settings file and cannot be inspected by a tool call.` };
            }
            if (window.shouldHideFromTools?.(normTarget)) {
                return { error: `ERROR: ${normTarget} is inside .agent and hidden from tool access. You can enable access in Settings > Explorer > Show .agent files to tools.` };
            }
            if (window.isAgentPath?.(normTarget) &&
                !window.isToolFilePath?.(normTarget) &&
                !window.isVirtualAgentFile?.(normTarget) &&
                !window.isSkillPath?.(normTarget)) {
                return { error: `ERROR: ${normTarget} is inside .agent and cannot be inspected by a tool call.` };
            }
        }

        const isVisible = (fp) => {
            if (!fp || typeof fp !== 'string') return false;
            if (window.isAttachmentPath?.(fp)) return false;
            if (window.isSecurityProtectedPath?.(fp)) return false;
            if (window.isSensitiveUserFile?.(fp)) return false;
            if (window.shouldHideFromTools?.(fp)) return false;
            if (window.isAgentPath?.(fp) &&
                !window.isToolFilePath?.(fp) &&
                !window.isVirtualAgentFile?.(fp) &&
                !window.isSkillPath?.(fp)) {
                return false;
            }
            return true;
        };

        const includeContent = !!(opts && opts.includeContent);
        const rawMaxBytes = Number(opts && opts.maxContentBytes);
        const maxContentBytes = Number.isFinite(rawMaxBytes) && rawMaxBytes > 0
            ? Math.min(rawMaxBytes, 4 * 1024 * 1024)
            : 1024 * 1024;

        const candidateSet = new Set();
        if (ctx.modifiedFiles) {
            for (const fp of ctx.modifiedFiles) {
                if (isVisible(fp)) candidateSet.add(fp);
            }
        }
        if (ctx.isLive && window.state?.dirtyFiles) {
            for (const fp of window.state.dirtyFiles) {
                if (isVisible(fp)) candidateSet.add(fp);
            }
        }

        const allPaths = Array.from(candidateSet).sort();
        const filteredPaths = normTarget
            ? allPaths.filter(fp => fp === normTarget || fp.startsWith(normTarget + '/'))
            : allPaths;

        const root = window.rootHandle || null;
        if (root && filteredPaths.length > 0 && typeof window.refreshPathMeta === 'function') {
            const BATCH = 16;
            for (let i = 0; i < filteredPaths.length; i += BATCH) {
                await Promise.all(filteredPaths.slice(i, i + BATCH).map(fp =>
                    window.refreshPathMeta(fp).catch(() => {})
                ));
            }
        }

        const files = [];
        let totalAdded = 0;
        let totalRemoved = 0;

        for (const fp of filteredPaths) {
            const meta = window.registry?.meta?.[fp];
            const dirty = !!(ctx.isLive &&
                typeof window.isFileDirty === 'function' &&
                window.isFileDirty(fp) &&
                typeof window.monacoModels !== 'undefined' &&
                window.monacoModels.has(fp));

            const hasBaselineKey = Object.prototype.hasOwnProperty.call(ctx.baseline.originalFiles || {}, fp);
            let baselineRaw = hasBaselineKey ? ctx.baseline.originalFiles[fp] : undefined;
            if (!hasBaselineKey && dirty && window.state?.fileBase?.has(fp)) {
                baselineRaw = window.state.fileBase.get(fp);
            }
            const hadBaseline = baselineRaw !== undefined && baselineRaw !== null;
            const beforeText = hadBaseline ? String(baselineRaw) : '';

            const exists = dirty ||
                (meta && meta.kind === 'file') ||
                (!root && window.registry?.files?.[fp] !== undefined) ||
                (fp === window.PLAN_FILE && window.registry?.files?.[fp] !== undefined);

            if (!hadBaseline && !exists) continue;

            const status = !hadBaseline ? 'added' : (!exists ? 'deleted' : 'modified');

            let isBinary = false;
            if (!dirty) {
                if (meta?.isBinary || window.BINARY_EXT_DEFINITE?.test(fp)) {
                    isBinary = true;
                } else if (hadBaseline && typeof window.isBinaryContent === 'function' && window.isBinaryContent(beforeText)) {
                    isBinary = true;
                }
            }

            let afterText = '';
            if (exists && !isBinary) {
                if (dirty) {
                    afterText = window.monacoModels.get(fp).getValue();
                } else {
                    let forceRead = false;
                    if (root && !root.isWebDAV && !root.isVirtual && meta && !meta.virtual && meta.handle && typeof meta.handle.getFile === 'function') {
                        try {
                            const f = await window.getFileByPath(fp, { metaHandleOnly: true });
                            const diskMtime = f.lastModified ? f.lastModified / 1000 : null;
                            if ((diskMtime !== null && meta._syncedMtime !== diskMtime) ||
                                (typeof f.size === 'number' && meta._syncedSize !== f.size)) {
                                forceRead = true;
                            }
                        } catch (_) {}
                    }
                    if (!forceRead && ctx.isLive && window.registry?.files?.[fp] !== undefined) {
                        afterText = window.registry.files[fp];
                    } else if (typeof window.readFileContent === 'function') {
                        afterText = await window.readFileContent(fp, forceRead ? { force: true } : {});
                    }
                    if (typeof window.isBinaryContent === 'function' && window.isBinaryContent(afterText)) {
                        isBinary = true;
                    }
                }
            }

            // Skip dirty-only entries that have been edited back to their baseline.
            if (!ctx.modifiedFiles?.has(fp) && dirty && hadBaseline && !isBinary && afterText === beforeText) {
                continue;
            }

            let added = 0;
            let removed = 0;
            if (!isBinary && typeof window.computeLineDiffCounts === 'function') {
                const counts = window.computeLineDiffCounts(hadBaseline ? beforeText : '', exists ? afterText : '');
                added = counts.added || 0;
                removed = counts.removed || 0;
            }
            totalAdded += added;
            totalRemoved += removed;

            const ops = (ctx.baseline.opsLog && Array.isArray(ctx.baseline.opsLog[fp])) ? ctx.baseline.opsLog[fp] : [];
            const sourceSet = new Set();
            let lastOpTs = null;
            for (const op of ops) {
                if (!op) continue;
                if (op.mode) sourceSet.add(op.mode);
                if (typeof op.ts === 'number' && (lastOpTs === null || op.ts > lastOpTs)) {
                    lastOpTs = op.ts;
                }
            }

            const item = {
                path: fp,
                status,
                added,
                removed,
                isBinary,
                dirty,
                sources: Array.from(sourceSet),
                opCount: ops.length,
                lastOpTs
            };

            if (includeContent) {
                if (isBinary) {
                    item.contentOmitted = 'binary';
                } else if (beforeText.length > maxContentBytes || afterText.length > maxContentBytes) {
                    item.contentOmitted = 'too_large';
                } else {
                    item.before = hadBaseline ? beforeText : null;
                    item.after = exists ? afterText : null;
                }
            }

            files.push(item);
        }

        return {
            files,
            totalFiles: files.length,
            totalAdded,
            totalRemoved,
            allModifiedCount: allPaths.length
        };
    },
    isBinary: async (toolName, [fp]) => window.resolveIsBinary(fp),
    isSensitiveFile: async (toolName, [fp]) => window.isSensitiveUserFile(fp),
    getSetting: async (toolName, [key]) => {
        const v = window.getToolSettingValue(toolName, key);
        const def = ((window.toolRegistry[toolName] && window.toolRegistry[toolName].settings) || []).find(s => s.key === key);
        if (def && def.type === 'model' && v) {
            const e = window.findModelEntryById(v);
            return e ? e.uuid : v;
        }
        return v;
    },
    // Read-only access to another tool's setting, limited to an allowlist.
    getToolSetting: async (toolName, [otherTool, key]) => {
        const ALLOWED = { read: ['maxLines'] };
        if (!(ALLOWED[otherTool] || []).includes(key)) return undefined;
        return window.getToolSettingValue(otherTool, key);
    },
    validateDisplayHtml: async (toolName, [html, opts]) => {
        if (typeof html !== 'string' || !html.trim()) {
            return { ok: false, error: 'Empty displayHtml' };
        }
        const timeoutMs = (opts && opts.timeoutMs) || 4000;
        const okMarker = (opts && opts.okMarker) || '__displayHtmlStatusOk';
        const errMarker = (opts && opts.errMarker) || '__displayHtmlStatusErr';

        return await new Promise((resolve) => {
            let settled = false;
            let iframe = null;
            let hardTimer = null;
            let settleTimer = null;

            const cleanup = () => {
                if (hardTimer) clearTimeout(hardTimer);
                if (settleTimer) clearTimeout(settleTimer);
                window.removeEventListener('message', onMessage);
                try { if (iframe && iframe.parentNode) iframe.parentNode.removeChild(iframe); } catch (e) {}
            };
            const finish = (result) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(result);
            };

            const onMessage = (ev) => {
                const d = ev && ev.data;
                if (!d || typeof d !== 'object') return;
                if (d[okMarker]) finish({ ok: true });
                else if (d[errMarker]) finish({ ok: false, error: d[errMarker] || 'render error' });
            };
            window.addEventListener('message', onMessage);

            iframe = document.createElement('iframe');
            iframe.setAttribute('sandbox', 'allow-scripts');
            iframe.style.position = 'fixed';
            iframe.style.left = '-10000px';
            iframe.style.top = '-10000px';
            iframe.style.width = '1px';
            iframe.style.height = '1px';
            iframe.style.opacity = '0';
            iframe.style.pointerEvents = 'none';

            iframe.addEventListener('load', () => {
                settleTimer = setTimeout(() => finish({ ok: true }), timeoutMs);
            }, { once: true });

            hardTimer = setTimeout(
                () => finish({ ok: false, error: 'Validation timed out' }),
                timeoutMs + 3000
            );

            iframe.srcdoc = html;
            document.body.appendChild(iframe);
        });
    },
    showUI: async (toolName, [html, opts], sessionId, entry) => {
        const hasChoice = typeof html === 'string' && /<[^>]*\sdata-choice\s*=/i.test(html);
        const isInteractive = (opts && opts.autoResolve === false) || (hasChoice && (!opts || !opts.autoResolve));

        if (entry && entry.headless) {
            if (isInteractive) {
                return {
                    choice: null,
                    cancelled: true,
                    error: 'Interactive choice prompts are not supported in headless workflow runs.'
                };
            }
            if (opts && opts.live) {
                if (entry.captureDisplayHtml && typeof entry.onLiveHtml === 'function') {
                    try { entry.onLiveHtml(String(html)); } catch (_) {}
                }
                return { choice: null, autoResolved: true, live: true };
            }
            if (entry.captureDisplayHtml) {
                entry.displayHtml = String(html);
            }
            return { choice: null, autoResolved: true, live: false };
        }

        if (!isInteractive) {
            if (opts && opts.live) {
                window.liveRenderToolBody(entry, html);
                return { choice: null, autoResolved: true, live: true };
            }
            if (entry) entry.displayHtml = html;
            return { choice: null, autoResolved: true };
        }

        return await new Promise((resolve) => {
            const sid = sessionId || window.state.activeSessionId;
            window.reapDeadPendingUI();
            const req = { sessionId: sid, toolName, html, resolve, el: null, done: false, entry: entry || null };

            const finish = (choice, cancelled) => {
                if (req.done) return;
                req.done = true;
                window.pendingUIQueue = window.pendingUIQueue.filter(r => r !== req);
                if (req.el) {
                    req.el.remove();
                }
                window.updateGenGlow();
                resolve(cancelled ? { choice: null, cancelled: true } : { choice });
            };
            req.finish = finish;

            req.mount = () => {
                if (req.done) return;
                if (req.el && req.el.isConnected) return;
                const el = document.createElement('div');
                el.className = 'tool-ui-wait';
                el.innerHTML = req.html;
                el.addEventListener('click', (ev) => {
                    const btn = ev.target.closest('[data-choice]');
                    if (!btn || req.done || btn.disabled) return;
                    el.querySelectorAll('[data-choice]').forEach(b => {
                        if (b !== btn) b.style.opacity = '0.4';
                    });
                    btn.classList.add('selected');
                    btn.style.borderColor = 'var(--accent, #61afef)';
                    finish(btn.dataset.choice, false);
                });
                req.el = el;

                let runningBox = (entry && entry.box && entry.box.isConnected) ? entry.box : null;
                if (!runningBox) runningBox = document.querySelector('.running-tool-box');
                const boxBody = runningBox ? runningBox.querySelector('.tool-box-body') : null;

                if (boxBody) {
                    boxBody.querySelectorAll(':scope > .tool-ui-wait').forEach(n => { if (!window.pendingUIQueue.some(r => r.el === n)) n.remove(); });
                    boxBody.appendChild(el);
                } else {
                    const target = (runningBox && runningBox.parentNode) ? runningBox.parentNode : window.term;
                    target.appendChild(el);
                }
                const grp = el.closest('.tool-group');
                if (grp) grp.classList.remove('collapsed');
                window.smartScroll();
            };

            window.pendingUIQueue.push(req);
            if (sid === window.state.activeSessionId) req.mount();
            window.updateGenGlow();
        });
    },
    setHeaderMsg: async (toolName, [msg], sessionId, entry) => {
        const text = (msg == null) ? '' : String(msg);
        const liveEntry = entry || [...window.toolWorkerPending.values()]
            .find(e => e.toolName === toolName && e.sessionId === (sessionId || window.state.activeSessionId) && (e.poolKey || 'main') === 'main');
        if (liveEntry && liveEntry.headerMsg === (text || null)) return null;
        if (liveEntry) liveEntry.headerMsg = text || null;
        if (liveEntry && liveEntry.headless) {
            if (typeof liveEntry.onHeaderMsg === 'function') {
                try { liveEntry.onHeaderMsg(text); } catch (_) {}
            }
            return null;
        }
        if (!text) return null;
        const box = liveEntry && liveEntry.box;
        if (box && box.isConnected) {
            const summaryEl = box.querySelector('.tool-summary');
            if (summaryEl && summaryEl.textContent !== text) summaryEl.textContent = text;
        }
        return null;
    },
    gitStore: async (toolName, [op, params]) => {
        if (!GIT_STORE_ALLOWED_TOOLS.has(toolName)) {
            return { error: `ERROR: Tool "${toolName}" is not permitted to access gitStore.` };
        }
        params = (params && typeof params === 'object') ? params : {};
        const root = window.rootHandle || null;
        const wsKey = (typeof window.currentWsName === 'function' ? window.currentWsName() : '') || '_default_ws_';

        if (op === 'probe') {
            return await _probeWorkspaceGit(root);
        }

        if (op === 'manifest') {
            if (!root) return { exists: false, isDir: false, entries: [] };
            if (root.isWebDAV && typeof root.fetchFastGitTree === 'function') {
                const fast = await root.fetchFastGitTree();
                if (fast) {
                    const filtered = fast.entries.filter(e => {
                        const p = String(e?.path || '').toLowerCase();
                        return p && p !== 'hooks' && !p.startsWith('hooks/');
                    });
                    return {
                        exists: !!fast.exists,
                        isDir: !!fast.isDir,
                        mtime: fast.mtime ?? null,
                        entries: filtered
                    };
                }
            }
            const probed = await _probeWorkspaceGit(root);
            if (!probed.exists) return { exists: false, isDir: false, entries: [] };
            if (!probed.isDir) return { exists: true, isDir: false, entries: [] };
            try {
                const gitDir = await root.getDirectoryHandle('.git', { create: false });
                const entries = [];
                await _walkGitDirHandle(gitDir, '', entries, !!root.isWebDAV);
                return { exists: true, isDir: true, entries };
            } catch (e) {
                return { error: `ERROR: Failed to scan .git manifest: ${e.message || String(e)}` };
            }
        }

        if (op === 'readBytes') {
            if (!root) return { error: 'ERROR: No workspace open.' };
            const norm = _normalizeGitRelPath(params.path);
            if (norm.error) return { error: norm.error };
            try {
                let curr = await root.getDirectoryHandle('.git', { create: false });
                for (let i = 0; i < norm.segs.length - 1; i++) {
                    curr = await curr.getDirectoryHandle(norm.segs[i], { create: false });
                }
                const fh = await curr.getFileHandle(norm.segs[norm.segs.length - 1], { create: false });
                const file = await window.getFileByPath(norm.path, { handle: fh, key: '.git/' + norm.path });
                let bytes = new Uint8Array(await file.arrayBuffer());
                if (_isGitConfigPath(norm.path)) {
                    const text = new TextDecoder('utf-8').decode(bytes);
                    bytes = new TextEncoder().encode(_sanitizeGitConfig(text));
                }
                return {
                    ok: true,
                    bytes,
                    size: bytes.byteLength,
                    mtime: file.lastModified ? Number((file.lastModified / 1000).toFixed(3)) : null
                };
            } catch (e) {
                if (e && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError')) {
                    return { ok: false, notFound: true, error: `Not found: .git/${norm.path}` };
                }
                return { error: `ERROR: Failed to read .git/${norm.path}: ${e.message || String(e)}` };
            }
        }

        if (op === 'writeBatch') {
            if (window.isWorkspaceReadOnly?.()) {
                return { error: 'ERROR: Workspace is read-only; cannot write to .git/.' };
            }
            if (!root) return { error: 'ERROR: No workspace open.' };
            const rawEntries = Array.isArray(params.entries) ? params.entries : [];
            if (!rawEntries.length) return { ok: true, written: 0 };

            // Refuse to write if .git is a pointer file (worktree/submodule)
            const probed = await _probeWorkspaceGit(root);
            if (probed.exists && !probed.isDir) {
                return { error: 'ERROR: .git is a file (worktree/submodule pointer) and cannot be modified.' };
            }

            // Validate every path and check .git/config policy before writing anything
            const validated = [];
            let configRequested = false;
            for (const item of rawEntries) {
                const norm = _normalizeGitRelPath(item?.path);
                if (norm.error) return { error: norm.error };
                if (_isGitConfigPath(norm.path)) {
                    configRequested = true;
                }
                validated.push({
                    path: norm.path,
                    segs: norm.segs,
                    bytes: _toUint8Array(item?.bytes)
                });
            }

            let configCreatedFromTemplate = false;
            if (configRequested) {
                const configExists = probed.exists && await _gitConfigExistsOnDisk(root);
                if (configExists) {
                    return { error: 'ERROR: Modifying existing .git/config is blocked for security.' };
                }
                const templateBytes = new TextEncoder().encode(SAFE_MINIMAL_GIT_CONFIG);
                for (const entry of validated) {
                    if (_isGitConfigPath(entry.path)) {
                        entry.bytes = templateBytes;
                        configCreatedFromTemplate = true;
                    }
                }
            }

            // Crash-safe Git write ordering: objects -> metadata/index -> refs/packed-refs -> HEAD
            validated.sort((a, b) => {
                const pa = _gitWritePriority(a.path);
                const pb = _gitWritePriority(b.path);
                return pa !== pb ? pa - pb : a.path.localeCompare(b.path);
            });

            try {
                const gitDir = await root.getDirectoryHandle('.git', { create: true });
                const dirCache = new Map([['', gitDir]]);
                const getOrCreateDir = async (segs) => {
                    let key = '';
                    let curr = gitDir;
                    for (const seg of segs) {
                        key = key ? `${key}/${seg}` : seg;
                        let cached = dirCache.get(key);
                        if (!cached) {
                            cached = await curr.getDirectoryHandle(seg, { create: true });
                            dirCache.set(key, cached);
                        }
                        curr = cached;
                    }
                    return curr;
                };

                for (const entry of validated) {
                    const parentDir = await getOrCreateDir(entry.segs.slice(0, -1));
                    const fileName = entry.segs[entry.segs.length - 1];
                    // On WebDAV, create:false avoids redundant PROPFIND + empty PUT before the actual PUT in close().
                    const fh = await parentDir.getFileHandle(fileName, { create: !root.isWebDAV });
                    const writable = await fh.createWritable();
                    try {
                        await writable.write(entry.bytes);
                        await writable.close();
                    } catch (writeErr) {
                        try { await writable.abort(); } catch (_) {}
                        throw writeErr;
                    }
                }

                if (root.isVirtual && typeof window.vfsFlush === 'function') {
                    await window.vfsFlush(root);
                }
                return { ok: true, written: validated.length, configCreatedFromTemplate };
            } catch (e) {
                return { error: `ERROR: Failed to write .git batch: ${e.message || String(e)}` };
            }
        }

        if (op === 'deleteBatch') {
            if (window.isWorkspaceReadOnly?.()) {
                return { error: 'ERROR: Workspace is read-only; cannot delete from .git/.' };
            }
            if (!root) return { error: 'ERROR: No workspace open.' };
            const rawPaths = Array.isArray(params.paths) ? params.paths : [];
            if (!rawPaths.length) return { ok: true, deleted: 0 };

            const validated = [];
            for (const p of rawPaths) {
                const norm = _normalizeGitRelPath(p);
                if (norm.error) return { error: norm.error };
                if (_isGitConfigPath(norm.path)) {
                    return { error: 'ERROR: Deleting .git/config is blocked for security.' };
                }
                validated.push(norm);
            }

            const probed = await _probeWorkspaceGit(root);
            if (!probed.exists) return { ok: true, deleted: 0 };
            if (!probed.isDir) {
                return { error: 'ERROR: .git is a file (worktree/submodule pointer) and cannot be modified.' };
            }

            let deleted = 0;
            try {
                const gitDir = await root.getDirectoryHandle('.git', { create: false });
                for (const norm of validated) {
                    try {
                        let curr = gitDir;
                        for (let i = 0; i < norm.segs.length - 1; i++) {
                            curr = await curr.getDirectoryHandle(norm.segs[i], { create: false });
                        }
                        await curr.removeEntry(norm.segs[norm.segs.length - 1]);
                        deleted++;
                    } catch (delErr) {
                        if (delErr && (delErr.name === 'NotFoundError' || delErr.name === 'TypeMismatchError')) {
                            continue;
                        }
                        throw delErr;
                    }
                }
                if (root.isVirtual && typeof window.vfsFlush === 'function') {
                    await window.vfsFlush(root);
                }
                return { ok: true, deleted };
            } catch (e) {
                return { error: `ERROR: Failed to delete .git entries: ${e.message || String(e)}` };
            }
        }

        if (op === 'virtualLoad') {
            const snapshot = typeof window.loadGitRepoFromDB === 'function'
                ? await window.loadGitRepoFromDB(wsKey)
                : null;
            return { ok: true, wsKey, snapshot: snapshot || null };
        }

        if (op === 'virtualSave') {
            if (window.isWorkspaceReadOnly?.()) {
                return { error: 'ERROR: Workspace is read-only; cannot save virtual git repository.' };
            }
            const rawFiles = Array.isArray(params.files) ? params.files : [];
            const cleanFiles = [];
            for (const f of rawFiles) {
                const norm = _normalizeGitRelPath(f?.path);
                if (norm.error) return { error: norm.error };
                cleanFiles.push({ path: norm.path, bytes: _toUint8Array(f?.bytes) });
            }
            const snapshot = { files: cleanFiles, updated: Date.now() };
            const ok = typeof window.saveGitRepoToDB === 'function'
                ? await window.saveGitRepoToDB(wsKey, snapshot)
                : false;
            if (!ok) return { error: 'ERROR: Failed to save virtual git repository to IndexedDB.' };
            return { ok: true, wsKey, count: cleanFiles.length };
        }

        if (op === 'virtualClear') {
            if (window.isWorkspaceReadOnly?.()) {
                return { error: 'ERROR: Workspace is read-only; cannot clear virtual git repository.' };
            }
            const ok = typeof window.deleteGitRepoFromDB === 'function'
                ? await window.deleteGitRepoFromDB(wsKey)
                : false;
            return { ok: !!ok, wsKey };
        }

        return { error: `ERROR: Unknown gitStore operation: ${String(op)}` };
    }
};

// --- Workspace-root tolerance for api.* path arguments ------------------------
// Which positional args of each api method are workspace paths. 'contactSheet' takes an array;
// 'renameFile' has two. Methods whose "path" is an HTTP path (callModel) or which take no path
// (listFiles, getSetting, gitStore, …) are deliberately absent.
//
// tests/test_workspace_path_normalization.py parses TOOL_API_METHODS and fails if a new
// path-taking method appears here without an entry below.
const TOOL_PATH_ARG_SLOTS = {
    readFile: [0], writeFile: [0], mkdir: [0], readImage: [0], readFileBytes: [0],
    pdfInfo: [0], pdfText: [0], pdfRenderPage: [0], pdfContactSheet: [0],
    fileExists: [0], statFile: [0], isBinary: [0], isSensitiveFile: [0],
    deleteFile: [0], getSessionChanges: [0], contactSheet: [0],
    renameFile: [0, 1]
};

// Records one correction on the pending tool-run entry so worker.js can tell the model what
// happened. Best-effort by design: it must never be able to break a tool call.
function _recordToolPathStrip(runEntry, from, to) {
    try {
        if (!runEntry || typeof runEntry !== 'object') return;
        const log = runEntry._strippedPaths || (runEntry._strippedPaths = []);
        if (!log.some(e => e.from === from)) log.push({ from, to });
    } catch (_) { /* never fatal */ }
}

// Safety net for tools that hand a bash/Pyodide path straight to api.* without normalizing it
// first — i.e. custom and MCP tools, since the built-ins correct their own arguments tool-side.
// Resolved at CALL time: this file has no imports, and modules/fs_utils.js (which defines the
// helper) is evaluated later in the load order.
(function stripWorkspaceRootInToolApi() {
    for (const [name, slots] of Object.entries(TOOL_PATH_ARG_SLOTS)) {
        const orig = TOOL_API_METHODS[name];
        if (typeof orig !== 'function') continue;
        TOOL_API_METHODS[name] = async (toolName, args, ...rest) => {
            const runEntry = rest[1];
            const a = Array.isArray(args) ? args.slice() : [];
            for (const i of slots) {
                if (typeof a[i] === 'string') {
                    const r = (typeof window.normalizeToolPath === 'function') ? window.normalizeToolPath(a[i]) : null;
                    if (r && r.stripped && r.path) {
                        _recordToolPathStrip(runEntry, a[i], r.path);
                        a[i] = r.path;
                    }
                } else if (Array.isArray(a[i])) {          // contactSheet paths
                    a[i] = a[i].map(p => {
                        const r = (typeof window.normalizeToolPath === 'function') ? window.normalizeToolPath(p) : null;
                        if (r && r.stripped && r.path) {
                            _recordToolPathStrip(runEntry, p, r.path);
                            return r.path;
                        }
                        return p;
                    });
                }
            }
            return orig(toolName, a, ...rest);
        };
    }
})();

const TOOL_IO_READ_ONLY = new Set(['read', 'grep', 'find', 'preview_image', 'contact_sheet', 'view_pdf', 'load_skill', 'changes', 'subagent']);
const TOOL_IO_WRITE = new Set(['edit', 'write', 'rename', 'delete']);

// --- Subagent tool grants -----------------------------------------------------
// Subagents are read-only by construction. These sets encode that promise so the
// grant UI and the engine can never disagree about what is safe to hand over.

// Hard floor: never available to a subagent, whatever the user grants. Everything
// here mutates the workspace, executes code, or spawns nested subagents.
const SUBAGENT_TOOL_DENYLIST = new Set([
    'subagent',
    'edit',
    'write',
    'rename',
    'delete',
    'bash_run',
    'bash_fs',
    'bash_git',
    'py_run',
    'generate_image',
    'speech_to_text'
]);

// Tools that leave the machine. Never pulled in implicitly by the curated defaults
// beyond the profile that already shipped with them; always badged in the UI.
const SUBAGENT_NETWORK_TOOLS = new Set(['duckduckgo_search', 'fetch_url']);

// Core read-only tools every subagent keeps. Shown locked-on in Settings and not
// revocable: without these a subagent cannot explore a workspace at all.
const SUBAGENT_BASELINE_TOOLS = new Set([
    'read',
    'grep',
    'find',
    'map',
    'changes',
    'view_pdf',
    'preview_image',
    'contact_sheet',
    'load_skill'
]);

// The curated catalogue: the only tools offered in Settings -> Subagents. An
// installed read-only tool that is absent from here can still be granted for a
// single run (the `tools` argument), it just is not offered by default.
const SUBAGENT_TOOL_CATALOG = [
    'view_office',
    'diff',
    'hexdump',
    'audio_meta',
    'calculator',
    'crypto_utils',
    'get_time',
    'get_weather',
    'duckduckgo_search',
    'fetch_url'
];

// Default curated grants per profile, used for a fresh workspace and by the Reset
// button. `research` keeps web access because that is what it shipped with.
const SUBAGENT_DEFAULT_GRANTS = {
    explore: ['view_office', 'diff', 'hexdump', 'audio_meta'],
    research: ['view_office', 'diff', 'hexdump', 'audio_meta', 'duckduckgo_search', 'fetch_url'],
    critic: ['view_office', 'diff', 'hexdump', 'audio_meta', 'duckduckgo_search', 'fetch_url']
};

// Array form, for UI iteration. subagents_core.js keeps its own Set used for
// `has()` validation, so this is named differently to avoid shadowing confusion.
const SUBAGENT_PROFILE_LIST = ['explore', 'research', 'critic'];
const TOOLS_DIR = '.agent/tools';
const VIEWERS_DIR = '.agent/viewers';
const TOOL_SETTING_TYPES = ['number', 'text', 'boolean', 'select', 'model'];
const TOOL_TIMEOUT_DEFAULT_MS = 120000;
const TRANSIENT_LIVE_SELECTOR = '[data-live-spinner], .retry-status, [data-pending-tool], .tool-ui-wait';
const VFS_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', pdf: 'application/pdf', mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac', mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime', avi: 'video/x-msvideo', mkv: 'video/x-matroska', db: 'application/vnd.sqlite3', sqlite: 'application/vnd.sqlite3', sqlite3: 'application/vnd.sqlite3' };
const VIRTUAL_AGENT_FILES = [MODELS_FILE, CONFIG_FILE, TOOLS_FILE, VIEWERS_FILE];

window.ACCENT_PRESETS = ACCENT_PRESETS;
window.AppConfig = AppConfig;
window.ATTACHMENTS_DIR = ATTACHMENTS_DIR;
window.AUDIO_FILE_EXT_RE = AUDIO_FILE_EXT_RE;
window.BINARY_EXT_AMBIGUOUS = BINARY_EXT_AMBIGUOUS;
window.BINARY_EXT_DEFINITE = BINARY_EXT_DEFINITE;
window.BINARY_MAGIC = BINARY_MAGIC;
window.BUILTIN_TOOL_NAMES = BUILTIN_TOOL_NAMES;
window.CLEARDATA_LS_KEYS = CLEARDATA_LS_KEYS;
window.COMPRESS_PROMPT = COMPRESS_PROMPT;
window.CONFIG_DEFAULTS = CONFIG_DEFAULTS;
window.CONFIG_FILE = CONFIG_FILE;
window.CUSTOM_TOOLS_DIR = CUSTOM_TOOLS_DIR;
window.DB_NAME = DB_NAME;
window.DEFAULT_ACCENT = DEFAULT_ACCENT;
window.DEFAULT_CONTEXT_WINDOW = DEFAULT_CONTEXT_WINDOW;
window.FILE_ICON_MAP = FILE_ICON_MAP;
window.DEFAULT_TOOLS_SOURCE = DEFAULT_TOOLS_SOURCE;
window.GITHUB_TOOLS_BRANCH = GITHUB_TOOLS_BRANCH;
window.GITHUB_TOOLS_PATH = GITHUB_TOOLS_PATH;
window.GITHUB_TOOLS_REPO = GITHUB_TOOLS_REPO;
window.GLOW_STATUS_COLORS = GLOW_STATUS_COLORS;
window.HAS_FS_API = HAS_FS_API;
window.IGNORED_DIRS = IGNORED_DIRS;
window.IMAGE_FILE_EXT_RE = IMAGE_FILE_EXT_RE;
window.IMG_ZOOM_MAX = IMG_ZOOM_MAX;
window.IMG_ZOOM_MIN = IMG_ZOOM_MIN;
window.IMG_ZOOM_STEP_PCT = IMG_ZOOM_STEP_PCT;
window.MEDIA_FILE_EXT_RE = MEDIA_FILE_EXT_RE;
window.OFFICE_FILE_EXT_RE = OFFICE_FILE_EXT_RE;
window.IMPLICIT_DIR_PATTERNS = IMPLICIT_DIR_PATTERNS;
window.INTERACTIVE_TOOL_TIMEOUT_MS = INTERACTIVE_TOOL_TIMEOUT_MS;
window.LANG_MAP = LANG_MAP;
window.MAX_RECENT_FOLDERS = MAX_RECENT_FOLDERS;
window.MODE_CONFIG = MODE_CONFIG;
window.MODE_LABELS = MODE_LABELS;
window.MODEL_PROVIDERS = MODEL_PROVIDERS;
window.MODEL_DEFAULTS = MODEL_DEFAULTS;
window.MODELS_FILE = MODELS_FILE;
window.MODELS_SCHEMA_VERSION = MODELS_SCHEMA_VERSION;
window.MODEL_TYPES = MODEL_TYPES;
window.MODEL_ROLES = MODEL_ROLES;
window.MODEL_UUID_RE = MODEL_UUID_RE;
window.MODE_PROMPT_FILES = MODE_PROMPT_FILES;
window.MODE_PROMPTS = MODE_PROMPTS;
window.MONACO = MONACO;
window.newToolDefaultSource = newToolDefaultSource;
window.PASTE_LINE_THRESHOLD = PASTE_LINE_THRESHOLD;
window.PERMISSION_LABELS = PERMISSION_LABELS;
window.PLAN_FILE = PLAN_FILE;
window.PROMPT_FILE_HEADERS = PROMPT_FILE_HEADERS;
window.PROMPT_FILE_MODES = PROMPT_FILE_MODES;
window.PROMPT_MODE_ORDER = PROMPT_MODE_ORDER;
window.PROMPTS_DIR = PROMPTS_DIR;
window.PROTECTED_PATTERNS = PROTECTED_PATTERNS;
window.SEARCH_MAX_FILE_RESULTS = SEARCH_MAX_FILE_RESULTS;
window.SEARCH_MAX_FILE_SIZE = SEARCH_MAX_FILE_SIZE;
window.SEARCH_MAX_TOTAL_RESULTS = SEARCH_MAX_TOTAL_RESULTS;
window.SENSITIVE_USER_FILES = SENSITIVE_USER_FILES;
window.SIDEBAR_BASE_W = SIDEBAR_BASE_W;
window.SKILLS_DIR = SKILLS_DIR;
window.SIDEBAR_MAX_EXTRA = SIDEBAR_MAX_EXTRA;
window.SUBAGENT_LOG_DIR = SUBAGENT_LOG_DIR;
window.SUBAGENT_LOG_RUNS_DIR = SUBAGENT_LOG_RUNS_DIR;
window.SIDEBAR_MAX_W = SIDEBAR_MAX_W;
window.SIDEBAR_MIN_W = SIDEBAR_MIN_W;
window.SLASH_COMMANDS = SLASH_COMMANDS;
window.SNIFF_BYTES = SNIFF_BYTES;
window.STORE_BASELINES = STORE_BASELINES;
window.STORE_CACHE = STORE_CACHE;
window.STORE_GIT = STORE_GIT;
window.STORE_HANDLES = STORE_HANDLES;
window.STORE_SESSIONS = STORE_SESSIONS;
window.STORE_SYNC = STORE_SYNC;
window.SYNC_LS_KEYS = SYNC_LS_KEYS;
window.THEME_CLASSES = THEME_CLASSES;
window.THEME_COLOR_SCHEME = THEME_COLOR_SCHEME;
window.THEMES = THEMES;
window.nextTheme = nextTheme;
window.normalizeTheme = normalizeTheme;
window.TOAST_ICONS = TOAST_ICONS;
window.TOOL_API_METHODS = TOOL_API_METHODS;
// Both are read by ui_chat.js's outer wrapper (a module, so it cannot see these consts
// directly) and by tests/test_workspace_path_normalization.py.
window.TOOL_PATH_ARG_SLOTS = TOOL_PATH_ARG_SLOTS;
window.recordToolPathStrip = _recordToolPathStrip;
window.TOOL_IO_READ_ONLY = TOOL_IO_READ_ONLY;
window.TOOL_IO_WRITE = TOOL_IO_WRITE;
window.SUBAGENT_TOOL_DENYLIST = SUBAGENT_TOOL_DENYLIST;
window.SUBAGENT_NETWORK_TOOLS = SUBAGENT_NETWORK_TOOLS;
window.SUBAGENT_BASELINE_TOOLS = SUBAGENT_BASELINE_TOOLS;
window.SUBAGENT_TOOL_CATALOG = SUBAGENT_TOOL_CATALOG;
window.SUBAGENT_DEFAULT_GRANTS = SUBAGENT_DEFAULT_GRANTS;
window.SUBAGENT_PROFILE_LIST = SUBAGENT_PROFILE_LIST;
window.TOOLS_DIR = TOOLS_DIR;
window.TOOLS_FILE = TOOLS_FILE;
window.toolsDefaults = toolsDefaults;
window.TOOL_SETTING_TYPES = TOOL_SETTING_TYPES;
window.TOOL_TIMEOUT_DEFAULT_MS = TOOL_TIMEOUT_DEFAULT_MS;
window.TRANSIENT_LIVE_SELECTOR = TRANSIENT_LIVE_SELECTOR;
window.DEFAULT_VIEWERS_SOURCE = DEFAULT_VIEWERS_SOURCE;
window.DEFAULT_SKILLS_SOURCE = DEFAULT_SKILLS_SOURCE;
window.newViewerDefaultSource = newViewerDefaultSource;
window.VFS_MIME = VFS_MIME;
window.VIDEO_FILE_EXT_RE = VIDEO_FILE_EXT_RE;
window.VIEWERS_DIR = VIEWERS_DIR;
window.VIEWERS_FILE = VIEWERS_FILE;
window.viewersDefaults = viewersDefaults;
window.VIRTUAL_AGENT_FILES = VIRTUAL_AGENT_FILES;

export {
    ACCENT_PRESETS, CONFIG_DEFAULTS, CONFIG_FILE, TOOLS_FILE, VIEWERS_FILE, THEMES, THEME_CLASSES, THEME_COLOR_SCHEME, normalizeTheme, nextTheme, toolsDefaults, viewersDefaults, AppConfig, ATTACHMENTS_DIR, AUDIO_FILE_EXT_RE, BINARY_EXT_AMBIGUOUS, BINARY_EXT_DEFINITE, BINARY_MAGIC, BUILTIN_TOOL_NAMES, CLEARDATA_LS_KEYS, COMPRESS_PROMPT, CUSTOM_TOOLS_DIR, SUBAGENT_LOG_DIR, SUBAGENT_LOG_RUNS_DIR, DB_NAME, DEFAULT_ACCENT, DEFAULT_CONTEXT_WINDOW, DEFAULT_TOOLS_SOURCE, DEFAULT_VIEWERS_SOURCE, DEFAULT_SKILLS_SOURCE, FILE_ICON_MAP, GITHUB_TOOLS_BRANCH, GITHUB_TOOLS_PATH, GITHUB_TOOLS_REPO, GLOW_STATUS_COLORS, HAS_FS_API, IGNORED_DIRS, IMAGE_FILE_EXT_RE, IMG_ZOOM_MAX, IMG_ZOOM_MIN, IMG_ZOOM_STEP_PCT, IMPLICIT_DIR_PATTERNS, MEDIA_FILE_EXT_RE, OFFICE_FILE_EXT_RE, INTERACTIVE_TOOL_TIMEOUT_MS, LANG_MAP, MAX_RECENT_FOLDERS, MODE_CONFIG, MODE_LABELS, MODEL_PROVIDERS, MODEL_DEFAULTS, MODELS_FILE, MODELS_SCHEMA_VERSION, MODEL_TYPES, MODEL_ROLES, MODEL_UUID_RE, MODE_PROMPT_FILES, MODE_PROMPTS, MONACO, newToolDefaultSource, newViewerDefaultSource, PASTE_LINE_THRESHOLD, PERMISSION_LABELS, PLAN_FILE, PROMPT_FILE_HEADERS, PROMPT_FILE_MODES, PROMPT_MODE_ORDER, PROMPTS_DIR, PROTECTED_PATTERNS, SEARCH_MAX_FILE_RESULTS, SEARCH_MAX_FILE_SIZE, SEARCH_MAX_TOTAL_RESULTS, SENSITIVE_USER_FILES, SIDEBAR_BASE_W, SIDEBAR_MAX_EXTRA, SIDEBAR_MAX_W, SIDEBAR_MIN_W, SKILLS_DIR, SLASH_COMMANDS, SNIFF_BYTES, STORE_BASELINES, STORE_CACHE, STORE_GIT, STORE_HANDLES, STORE_SESSIONS, STORE_SYNC, SYNC_LS_KEYS, TOAST_ICONS, TOOL_API_METHODS, TOOL_IO_READ_ONLY, TOOL_IO_WRITE, SUBAGENT_TOOL_DENYLIST, SUBAGENT_NETWORK_TOOLS, SUBAGENT_BASELINE_TOOLS, SUBAGENT_TOOL_CATALOG, SUBAGENT_DEFAULT_GRANTS, SUBAGENT_PROFILE_LIST, TOOLS_DIR, VIEWERS_DIR, TOOL_SETTING_TYPES, TOOL_TIMEOUT_DEFAULT_MS, TRANSIENT_LIVE_SELECTOR, VFS_MIME, VIDEO_FILE_EXT_RE, VIRTUAL_AGENT_FILES
};