// bash_run - Virtual Bash execution tool powered by just-bash + just-git with MountableFs lazy workspace bridge
const TOOL_META = {
    name: "bash_run",
    description: "Execute Bash commands, shell pipelines, and local Git commands inside a sandboxed, in-browser virtual Bash environment (just-bash + just-git) mounted directly over Ion's workspace at /workspace.\n\nENVIRONMENT & FILESYSTEM MODEL:\n- Live Workspace (`/workspace`): Default working directory. Workspace files are lazily loaded on demand and cached in memory (auto-refreshed when edited outside bash). By default (`syncMode: 'auto'`), all files created, modified, renamed, or deleted under `/workspace` are automatically synced back to Ion's workspace when the command finishes — no separate sync call is needed. Ion's protected paths (`.git`, `.env`, `.agent/`, etc.) remain enforced by the host; in 'auto' mode, host-rejected writes or deletions are automatically reverted in `/workspace` so virtual state never drifts from Ion.\n- Built-in Local Git (`just-git`): Pure-JS `git` runs locally (`network: false`, remote commands disabled by default). In default `gitStorage: 'auto'` mode, if the workspace has a real `.git/` directory it binds directly through Ion's hardened host Git bridge (`api.gitStore`) with crash-safe flush ordering; otherwise `.git/` persists in IndexedDB (`virtual`) without touching disk. `.git/hooks/**` and existing `.git/config` writes are blocked, `preCommit` guards reject secrets and phantom deletions of hidden/unmounted paths, and `ask`/`plan` modes restrict Git to read-only inspection.\n- Scratch Space (`/tmp`, `/home/user`): Pure in-memory scratch directories that persist across calls in the session and are never synced back to Ion's workspace.\n- Supported Built-ins: Standard Unix file/text/data tools including cat, cp, ls, mkdir, mv, rm, stat, touch, tree, find, grep, rg, awk, sed, cut, diff, head, tail, sort, uniq, wc, xargs, tr, printf, base64, sha256sum, jq, git, and full Bash syntax (pipes, redirects, loops, functions, variables, globs, heredocs).\n- Browser Exclusions: python3/python, sqlite3, js-exec, tar, yq, xan, and native OS binaries are NOT available in the browser build. gzip/gunzip/zcat are unavailable in fallback mode.\n- Network: Disabled by default (`curl` requires enabling network access in settings; `git` is always local-only).\n- Built-in Sandbox Command: Run `ion-info` inside bash to inspect runtime, mount, cache, git backing, and sync status.\n- Path Vocabulary: inside bash the root is /workspace, but Ion's file tools (read, edit, write, grep, find, map) and subagents take WORKSPACE-RELATIVE paths with no leading slash — cite paths as \"src/app.js\", not \"/workspace/src/app.js\". Ion corrects a leading \"/workspace/\" in tool arguments, but the relative form is what those tools and subagent briefs expect.",
    parameters: {
        type: "object",
        properties: {
            command: {
                type: "string",
                description: "Bash command or multi-line shell script to execute. May be empty only when 'reset' is true, 'sync' is true, or 'files' are provided.",
                allowEmpty: true
            },
            cwd: {
                type: "string",
                description: "Optional working directory override for this call only (e.g. '/workspace/src' or '/tmp'). Defaults to the current virtual working directory."
            },
            env: {
                type: "object",
                description: "Optional key-value map of environment variables for this execution only.",
                additionalProperties: { type: "string" }
            },
            stdin: {
                type: "string",
                description: "Optional standard input passed to the command.",
                allowEmpty: true
            },
            files: {
                type: "object",
                description: "Optional map of virtual file paths to string contents to write before executing (relative paths resolve against cwd).",
                additionalProperties: { type: "string" }
            },
            sync: {
                type: "boolean",
                description: "Forces syncing any unsynced /workspace changes back to Ion after this command (automatic by default when syncMode is 'auto')."
            },
            reset: {
                type: "boolean",
                description: "If true, clears /tmp, resets cwd to /workspace, and remounts a fresh lazy view of Ion's workspace before running."
            }
        },
        required: ["command"]
    },
    modes: ["plan", "ask", "code"],
    permission: "ask",
    toolBox: 1,
    expanded: false,
    interactive: false,
    settings: [
        {
            key: "version",
            label: "just-bash npm version",
            type: "text",
            default: "3.6.0",
            description: "Published npm version of just-bash to load (e.g. 3.6.0 or latest)."
        },
        {
            key: "cdnProvider",
            label: "CDN loader strategy",
            type: "select",
            options: ["auto", "jsdelivr-patched", "esm.sh"],
            default: "auto",
            description: "'auto' loads the jsDelivr browser bundle with es-module-lexer import inlining (recommended), falling back to esm.sh."
        },
        {
            key: "customModuleUrl",
            label: "Custom browser bundle URL (optional)",
            type: "text",
            default: "",
            description: "Optional direct ESM URL overriding version/CDN provider."
        },
        {
            key: "mountWorkspace",
            label: "Mount Ion workspace lazily at /workspace",
            type: "boolean",
            default: true,
            description: "Exposes Ion workspace files under /workspace on demand via MountableFs. Disable for a completely empty sandbox."
        },
        {
            key: "syncMode",
            label: "Workspace write-back mode",
            type: "select",
            options: ["auto", "staged"],
            default: "auto",
            description: "'auto' (default) writes /workspace changes back to Ion automatically after every command and reverts any host-rejected paths. 'staged' holds edits in memory until you run bash_fs sync (or pass sync: true)."
        },
        {
            key: "syncDeletions",
            label: "Sync file deletions back to Ion workspace",
            type: "boolean",
            default: true,
            description: "When syncing /workspace changes, propagate rm deletions to Ion's workspace (via checkpointed api.deleteFile)."
        },
        {
            key: "enableGit",
            label: "Enable built-in Git (just-git)",
            type: "boolean",
            default: true,
            description: "Loads pure-JS just-git into the sandbox so git commands and bash_git work locally."
        },
        {
            key: "gitVersion",
            label: "just-git npm version",
            type: "text",
            default: "1.10.0",
            description: "Published npm version of just-git to load (e.g. 1.10.0)."
        },
        {
            key: "gitStorage",
            label: "Git repository storage mode",
            type: "select",
            options: ["auto", "workspace", "virtual", "memory"],
            default: "auto",
            description: "'auto' binds to an existing workspace .git/ directory or uses IndexedDB if absent; 'workspace' always uses disk .git/; 'virtual' always uses isolated IndexedDB storage; 'memory' is ephemeral."
        },
        {
            key: "gitAuthorName",
            label: "Git author name",
            type: "text",
            default: "Ion Agent",
            description: "Fallback author/committer name used by just-git when not set in env/config."
        },
        {
            key: "gitAuthorEmail",
            label: "Git author email",
            type: "text",
            default: "agent@ion.local",
            description: "Fallback author/committer email used by just-git when not set in env/config."
        },
        {
            key: "gitDisabledCommands",
            label: "Disabled Git subcommands (comma-separated)",
            type: "text",
            default: "push,pull,fetch,clone,remote",
            description: "Git subcommands disabled in the sandbox (network remotes are always blocked)."
        },
        {
            key: "gitRequireConventionalCommits",
            label: "Require Conventional Commits",
            type: "boolean",
            default: false,
            description: "When enabled, commit messages must match feat/fix/docs/style/refactor/perf/test/build/ci/chore/revert format."
        },
        {
            key: "limitProfile",
            label: "Execution limit profile",
            type: "select",
            options: ["normal", "hardened"],
            default: "normal",
            description: "just-bash resource cap profile."
        },
        {
            key: "timeoutSec",
            label: "Command timeout (seconds)",
            type: "number",
            default: 30,
            min: 1,
            max: 300,
            description: "Wall-clock timeout for a single bash_run execution."
        },
        {
            key: "persistCwd",
            label: "Persist working directory (cd) across calls",
            type: "boolean",
            default: true,
            description: "Tracks directory changes made by 'cd' so subsequent calls inherit the new cwd."
        },
        {
            key: "allowNetwork",
            label: "Allow network access (curl / html-to-markdown)",
            type: "boolean",
            default: false,
            description: "Enables just-bash network commands. Disabled by default."
        },
        {
            key: "allowedUrlPrefixes",
            label: "Allowed URL prefixes (comma-separated, optional)",
            type: "text",
            default: "",
            description: "When network is enabled, restrict curl to these URL prefixes. Leave empty to allow any HTTPS/HTTP URL."
        },
        {
            key: "autoExpand",
            label: "Auto-expand tool card",
            type: "boolean",
            default: false,
            description: "Open the tool box automatically when the command finishes."
        }
    ]
};

// --- Constants ---------------------------------------------------------------
const BASH_MAX_OUTPUT_CHARS = 16000;
const BASH_INIT_TIMEOUT_MS = 60000;
const BASH_LIVE_INTERVAL_MS = 250;
const BASH_TERM_LINES = 28;
const BASH_TERM_BOX = `font-size:11px; line-height:1.5; max-height:calc(${BASH_TERM_LINES} * 1.5em + 16px); overflow:auto;`;
const BASH_MAX_TEXT_FILE = 16 * 1024 * 1024;
const BASH_MAX_BIN_FILE = 32 * 1024 * 1024;
const BASH_BINARY_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|zip|gz|tar|tgz|7z|rar|wasm|npy|npz|pkl|pickle|parquet|feather|h5|hdf5|joblib|bin|onnx|wav|mp3|mp4|mov|avi|woff2?|ttf|otf|eot|exe|dll|so|dylib|sqlite|sqlite3|db)$/i;
const BASH_IGNORED_DIRS = new Set([
    '.agent', '.ion', 'node_modules', '.git', 'venv', '.venv', '__pycache__',
    '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', 'target', 'build', 'dist'
]);

// --- UI & formatting helpers -------------------------------------------------
function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[c]));
}

function clip(text, limit = BASH_MAX_OUTPUT_CHARS) {
    if (text.length <= limit) return text;
    const head = Math.floor(limit / 5);
    const tail = limit - head;
    return `${text.slice(0, head)}\n...[${text.length - limit} chars omitted]...\n${text.slice(-tail)}`;
}

// --- Nested Worker source (completely self-contained) ------------------------
function __bashWorkerMain() {
    let modApi = null;
    let gitApi = null;
    let gitRepoApi = null;
    let gitCmd = null;
    let bash = null;
    let rootFs = null;
    let wsMount = null;
    let currentCwd = '/workspace';
    let trackedCwd = null;
    let activeMode = 'code';
    let rpcSeq = 0;
    const pendingRpcs = new Map();

    let runtimeMeta = {
        version: '',
        loadedVia: '',
        limitProfile: 'normal',
        allowNetwork: false,
        mountWorkspace: true,
        mountMode: 'in-memory',
        syncMode: 'auto',
        gitEnabled: true,
        gitVersion: '',
        gitLoadedVia: '',
        gitStorage: 'auto',
        gitBacking: 'disabled',
        gitBlockedReason: null,
        gitReadOnly: false,
        gitError: null,
        wsKey: ''
    };

    const post = (msg, transfer) => self.postMessage(msg, transfer || []);

    function hostRpc(method, params) {
        const rpcId = ++rpcSeq;
        return new Promise((resolve, reject) => {
            pendingRpcs.set(rpcId, { resolve, reject });
            post({ type: 'host_rpc', rpcId, method, params: params || {} });
        });
    }

    // Minimal Node.js process shim (works around just-bash Issue #111 in browsers)
    function installProcessShim() {
        if (typeof globalThis.process !== 'undefined') return;
        globalThis.process = {
            env: {},
            cwd: () => currentCwd || '/workspace',
            platform: 'browser',
            version: 'v20.19.0',
            versions: { node: '20.19.0' },
            argv: ['node'],
            nextTick: (fn, ...args) => Promise.resolve().then(() => fn(...args)),
            hrtime: Object.assign(
                (prev) => {
                    const ms = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
                    let sec = Math.floor(ms / 1000);
                    let ns = Math.floor((ms % 1000) * 1e6);
                    if (Array.isArray(prev)) {
                        sec -= prev[0];
                        ns -= prev[1];
                        if (ns < 0) { sec -= 1; ns += 1e9; }
                    }
                    return [sec, ns];
                },
                {
                    bigint: () => {
                        const ms = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
                        return BigInt(Math.floor(ms * 1e6));
                    }
                }
            ),
            stdout: { write: () => true, isTTY: false },
            stderr: { write: () => true, isTTY: false }
        };
    }

    function blockNetwork() {
        const saved = {};
        const errMsg = 'Network access is disabled for just-bash in tool settings.';
        for (const key of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'Worker', 'SharedWorker']) {
            if (!(key in self)) continue;
            saved[key] = self[key];
            try {
                self[key] = key === 'fetch'
                    ? () => Promise.reject(new Error(errMsg))
                    : function () { throw new Error(errMsg); };
            } catch (_) { /* ignore non-writable globals */ }
        }
        return {
            restore() {
                for (const key in saved) {
                    try { self[key] = saved[key]; } catch (_) { /* ignore */ }
                }
            }
        };
    }

    function withTimeout(promise, ms, label) {
        let timer = null;
        return new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
            Promise.resolve(promise).then(
                (v) => { clearTimeout(timer); resolve(v); },
                (e) => { clearTimeout(timer); reject(e); }
            );
        });
    }

    function utf8ToDataUrl(code) {
        const bytes = new TextEncoder().encode(code);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return 'data:text/javascript;base64,' + btoa(bin);
    }

    const toDataUrl = (code) => 'data:text/javascript;charset=utf-8,' + encodeURIComponent(code);

    const ZLIB_DATA_URL = toDataUrl([
        'export const constants = {};',
        'function unavail(fn){ throw new Error("node:zlib " + fn + " is unavailable in browser fallback mode"); }',
        'export function gzipSync(){ unavail("gzipSync"); }',
        'export function gunzipSync(){ unavail("gunzipSync"); }',
        'export function deflateSync(){ unavail("deflateSync"); }',
        'export function inflateSync(){ unavail("inflateSync"); }',
        'export function deflateRawSync(){ unavail("deflateRawSync"); }',
        'export function inflateRawSync(){ unavail("inflateRawSync"); }',
        'export default { constants, gzipSync, gunzipSync, deflateSync, inflateSync, deflateRawSync, inflateRawSync };'
    ].join('\n'));

    const PROCESS_DATA_URL = toDataUrl([
        'const p = globalThis.process || { env: {}, cwd: () => "/workspace", platform: "browser", versions: {} };',
        'export const env = p.env;',
        'export const cwd = p.cwd;',
        'export const platform = p.platform;',
        'export const versions = p.versions;',
        'export const argv = p.argv || ["node"];',
        'export const nextTick = p.nextTick || ((fn, ...a) => Promise.resolve().then(() => fn(...a)));',
        'export default p;'
    ].join('\n'));

    const BUFFER_CDN_URL = 'https://cdn.jsdelivr.net/npm/buffer@6.0.3/+esm';

    const NODE_BUILTINS = new Set([
        'assert', 'buffer', 'child_process', 'crypto', 'dns', 'events', 'fs', 'http', 'https',
        'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'querystring', 'readline',
        'stream', 'string_decoder', 'timers', 'tls', 'tty', 'url', 'util', 'vm', 'worker_threads', 'zlib'
    ]);

    const nodeStubCache = new Map();
    function getNodeBuiltinUrl(spec) {
        let normalized = spec;
        const esmNodeMatch = String(spec || '').match(/^(?:https?:\/\/esm\.sh)?\/node\/([a-z0-9_/-]+)\.mjs(?:\?.*)?$/i);
        if (esmNodeMatch) normalized = 'node:' + esmNodeMatch[1];
        const bare = normalized.startsWith('node:') ? normalized.slice(5) : normalized;
        const root = bare.split('/')[0];
        if (!normalized.startsWith('node:') && !NODE_BUILTINS.has(root)) return null;
        if (root === 'zlib') return ZLIB_DATA_URL;
        if (root === 'process') return PROCESS_DATA_URL;
        if (root === 'buffer') return BUFFER_CDN_URL;
        if (nodeStubCache.has(bare)) return nodeStubCache.get(bare);
        const code = [
            `const err = () => { throw new Error("Node built-in '${normalized}' is unavailable in the browser sandbox."); };`,
            'const stub = new Proxy(err, { get(_t, k) { if (k === "__esModule") return true; if (k === "default") return stub; return err; } });',
            'export default stub;'
        ].join('\n');
        const url = toDataUrl(code);
        nodeStubCache.set(bare, url);
        return url;
    }

    function unwrapExports(mod) {
        if (mod && typeof mod.Bash === 'function') return mod;
        if (mod && mod.default && typeof mod.default.Bash === 'function') return mod.default;
        throw new Error('Module loaded, but no Bash class export was found.');
    }

    function unwrapGitExports(mod) {
        if (mod && typeof mod.createGit === 'function') return mod;
        if (mod && mod.default && typeof mod.default.createGit === 'function') return mod.default;
        throw new Error('just-git loaded, but no createGit export was found.');
    }

    function unwrapGitRepoExports(mod) {
        const target = (mod && typeof mod.walkCommitHistory === 'function')
            ? mod
            : (mod && mod.default && typeof mod.default.walkCommitHistory === 'function' ? mod.default : null);
        if (target) return target;
        throw new Error('just-git/repo loaded, but expected repo helper exports were not found.');
    }

    let cachedEsmParse = null;
    async function getEsmParse(timeoutMs) {
        if (cachedEsmParse) return cachedEsmParse;
        const candidates = [
            'https://cdn.jsdelivr.net/npm/es-module-lexer@1.7.0/+esm',
            'https://cdn.jsdelivr.net/npm/es-module-lexer@1.7.0/dist/lexer.asm.js',
            'https://cdn.jsdelivr.net/npm/es-module-lexer@1.7.0/dist/lexer.js'
        ];
        const errs = [];
        for (const url of candidates) {
            try {
                const mod = await withTimeout(import(url), Math.min(timeoutMs, 15000), 'Loading es-module-lexer');
                const initFn = mod.init || (mod.default && mod.default.init);
                const parseFn = mod.parse || (mod.default && mod.default.parse);
                if (typeof parseFn !== 'function') throw new Error('parse() export missing');
                if (initFn) await initFn;
                cachedEsmParse = parseFn;
                return cachedEsmParse;
            } catch (err) {
                errs.push(`${url}: ${err && err.message ? err.message : err}`);
            }
        }
        throw new Error(`Could not load es-module-lexer:\n- ${errs.join('\n- ')}`);
    }

    function collectImportLiterals(src, parseEsm) {
        const [imports] = parseEsm(src);
        const matches = [];
        for (const imp of imports) {
            if (imp.d === -2) continue;
            const spec = imp.n;
            if (typeof spec !== 'string' || !spec) continue;
            let start;
            let end;
            const chAtS = src[imp.s];
            if ((chAtS === '"' || chAtS === "'") && src[imp.e - 1] === chAtS) {
                start = imp.s;
                end = imp.e;
            } else if (imp.s > 0 && (src[imp.s - 1] === '"' || src[imp.s - 1] === "'") && src[imp.e] === src[imp.s - 1]) {
                start = imp.s - 1;
                end = imp.e + 1;
            } else {
                continue;
            }
            matches.push({ start, end, value: spec });
        }
        return matches;
    }

    function resolveBareNpmCandidates(spec, pkgDeps) {
        let pkgName;
        let subpath = '';
        if (spec.startsWith('@')) {
            const parts = spec.split('/');
            if (parts.length < 2) return [];
            pkgName = `${parts[0]}/${parts[1]}`;
            if (parts.length > 2) subpath = '/' + parts.slice(2).join('/');
        } else {
            const slash = spec.indexOf('/');
            if (slash === -1) {
                pkgName = spec;
            } else {
                pkgName = spec.slice(0, slash);
                subpath = spec.slice(slash);
            }
        }

        let targetPkg = pkgName;
        let versionSpec = pkgDeps && typeof pkgDeps[pkgName] === 'string' ? pkgDeps[pkgName].trim() : '';
        if (versionSpec.startsWith('npm:')) {
            const aliased = versionSpec.slice(4);
            const atIdx = aliased.lastIndexOf('@');
            if (atIdx > 0) {
                targetPkg = aliased.slice(0, atIdx);
                versionSpec = aliased.slice(atIdx + 1);
            } else {
                targetPkg = aliased;
                versionSpec = '';
            }
        }

        const cleanVerMatch = versionSpec.match(/^[\^~]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/);
        const verPart = cleanVerMatch ? `@${cleanVerMatch[1]}` : '';
        return [
            `https://cdn.jsdelivr.net/npm/${targetPkg}${verPart}${subpath}/+esm`,
            `https://esm.sh/${targetPkg}${verPart}${subpath}?bundle`
        ];
    }

    async function fetchPackageDeps(ver, timeoutMs, pkgName = 'just-bash') {
        try {
            const url = `https://cdn.jsdelivr.net/npm/${pkgName}@${ver}/package.json`;
            const resp = await withTimeout(fetch(url, { mode: 'cors', credentials: 'omit' }), Math.min(timeoutMs, 10000), `Fetching ${pkgName} package.json`);
            if (!resp.ok) return {};
            const pkg = await resp.json();
            return (pkg && typeof pkg.dependencies === 'object' && pkg.dependencies) ? pkg.dependencies : {};
        } catch (_) {
            return {};
        }
    }

    async function importPatchedModuleGraph(entryUrl, { pkgDeps = {}, timeoutMs = 25000, unwrap = unwrapExports } = {}) {
        const parseEsm = await getEsmParse(timeoutMs);
        const inlineByUrl = new Map();
        const visiting = new Set();
        const rewrittenLog = new Set();
        let fetchedCount = 0;
        const MAX_MODULES = 80;

        async function fetchFirstOk(urls) {
            const errs = [];
            for (const u of urls) {
                try {
                    const resp = await withTimeout(fetch(u, { mode: 'cors', credentials: 'omit' }), timeoutMs, `Fetching ${u}`);
                    if (!resp.ok) {
                        errs.push(`HTTP ${resp.status} on ${u}`);
                        continue;
                    }
                    const text = await resp.text();
                    return { text, finalUrl: resp.url || u, requestedUrl: u };
                } catch (err) {
                    errs.push(`${u}: ${err && err.message ? err.message : err}`);
                }
            }
            throw new Error(errs.join('; '));
        }

        async function loadAndInline(urls, isEntry) {
            const list = Array.isArray(urls) ? urls : [urls];
            for (const u of list) {
                if (inlineByUrl.has(u)) return inlineByUrl.get(u);
            }
            if (list.some(u => visiting.has(u))) return list[0];
            if (++fetchedCount > MAX_MODULES) {
                throw new Error(`Module graph exceeded ${MAX_MODULES} files while loading ${list[0]}`);
            }

            for (const u of list) visiting.add(u);
            try {
                const { text: src, finalUrl, requestedUrl } = await fetchFirstOk(list);
                if (inlineByUrl.has(finalUrl)) return inlineByUrl.get(finalUrl);
                visiting.add(finalUrl);

                const lits = collectImportLiterals(src, parseEsm);
                const replacements = [];

                for (const lit of lits) {
                    const spec = lit.value;
                    let mapped = null;

                    const nodeUrl = getNodeBuiltinUrl(spec);
                    if (nodeUrl) {
                        mapped = /^https?:\/\//i.test(nodeUrl) ? await loadAndInline(nodeUrl, false) : nodeUrl;
                    } else if (/^(data:|blob:)/i.test(spec)) {
                        mapped = null;
                    } else if (/^https?:\/\//i.test(spec)) {
                        mapped = await loadAndInline(spec, false);
                    } else if (spec.startsWith('/') || spec.startsWith('./') || spec.startsWith('../')) {
                        const resolved = new URL(spec, finalUrl).href;
                        const resolvedNode = getNodeBuiltinUrl(resolved);
                        if (resolvedNode) {
                            mapped = /^https?:\/\//i.test(resolvedNode) ? await loadAndInline(resolvedNode, false) : resolvedNode;
                        } else {
                            mapped = await loadAndInline(resolved, false);
                        }
                    } else {
                        const candidates = resolveBareNpmCandidates(spec, pkgDeps);
                        if (candidates.length) {
                            mapped = await loadAndInline(candidates, false);
                        }
                    }

                    if (mapped && mapped !== spec) {
                        rewrittenLog.add(spec);
                        replacements.push({ start: lit.start, end: lit.end, text: JSON.stringify(mapped) });
                    }
                }

                let out = src;
                if (replacements.length) {
                    replacements.sort((a, b) => a.start - b.start);
                    let cursor = 0;
                    const chunks = [];
                    for (const r of replacements) {
                        if (r.start < cursor) continue;
                        chunks.push(src.slice(cursor, r.start), r.text);
                        cursor = r.end;
                    }
                    chunks.push(src.slice(cursor));
                    out = chunks.join('');
                }

                if (isEntry) return { code: out, finalUrl };

                const dataUrl = utf8ToDataUrl(out);
                inlineByUrl.set(requestedUrl, dataUrl);
                inlineByUrl.set(finalUrl, dataUrl);
                return dataUrl;
            } finally {
                for (const u of list) visiting.delete(u);
            }
        }

        const entry = await loadAndInline(entryUrl, true);
        const rootBlob = URL.createObjectURL(new Blob([entry.code], { type: 'application/javascript' }));
        try {
            try {
                const mod = await withTimeout(import(rootBlob), timeoutMs, `Importing patched module from ${entryUrl}`);
                return typeof unwrap === 'function' ? unwrap(mod) : mod;
            } catch (blobErr) {
                const bMsg = blobErr && blobErr.message ? blobErr.message : String(blobErr);
                if (/dynamically imported module|Failed to fetch|Importing a module/i.test(bMsg)) {
                    const rootData = utf8ToDataUrl(entry.code);
                    const mod = await withTimeout(import(rootData), timeoutMs, `Importing data-URI module from ${entryUrl}`);
                    return typeof unwrap === 'function' ? unwrap(mod) : mod;
                }
                throw blobErr;
            }
        } catch (err) {
            const specs = [...rewrittenLog].slice(0, 12).join(', ');
            const msg = err && err.message ? err.message : String(err);
            throw new Error(specs ? `${msg} [rewrote: ${specs}]` : msg);
        } finally {
            try { URL.revokeObjectURL(rootBlob); } catch (_) { /* ignore */ }
        }
    }

    async function loadJustBash(cfg) {
        installProcessShim();
        const ver = cfg.version || '3.6.0';
        const jsdRawUrl = `https://cdn.jsdelivr.net/npm/just-bash@${ver}/dist/bundle/browser.js`;
        const esmExternals = 'node:zlib,node:buffer,node:process,node:fs,node:path,node:os,node:tty,node:module,node:worker_threads,node:child_process,node:crypto,node:net,node:http,node:https,node:tls,node:dns,node:readline,node:vm';
        const esmUrl = `https://esm.sh/just-bash@${ver}/browser?bundle&external=${esmExternals}`;
        const errors = [];

        if (cfg.customModuleUrl) {
            post({ type: 'status', text: 'Loading just-bash from custom URL...' });
            try {
                const mod = unwrapExports(await withTimeout(import(cfg.customModuleUrl), 25000, 'Custom module import'));
                return { mod, loadedVia: cfg.customModuleUrl };
            } catch (e1) {
                errors.push(`direct custom import: ${e1.message || e1}`);
                post({ type: 'status', text: 'Retrying custom URL with es-module-lexer browser shim...' });
                const pkgDeps = await fetchPackageDeps(ver, 10000);
                const mod = await importPatchedModuleGraph(cfg.customModuleUrl, { pkgDeps, timeoutMs: 25000, unwrap: unwrapExports });
                return { mod, loadedVia: cfg.customModuleUrl + ' (inlined)' };
            }
        }

        const provider = cfg.cdnProvider || 'auto';
        const plan = (provider === 'jsdelivr-patched' || provider === 'jsdelivr' || provider === 'jsdelivr-esm')
            ? ['jsdelivr-patched']
            : provider === 'esm.sh'
                ? ['esm.sh']
                : ['jsdelivr-patched', 'esm.sh'];

        for (const source of plan) {
            try {
                if (source === 'jsdelivr-patched') {
                    post({ type: 'status', text: `Loading just-bash@${ver} from jsDelivr (inlining dependencies)...` });
                    const pkgDeps = await fetchPackageDeps(ver, 10000);
                    const mod = await importPatchedModuleGraph(jsdRawUrl, { pkgDeps, timeoutMs: 30000, unwrap: unwrapExports });
                    return { mod, loadedVia: jsdRawUrl + ' (inlined)' };
                }
                if (source === 'esm.sh') {
                    post({ type: 'status', text: `Loading just-bash@${ver} from esm.sh (inlining dependencies)...` });
                    const mod = await importPatchedModuleGraph(esmUrl, { pkgDeps: {}, timeoutMs: 30000, unwrap: unwrapExports });
                    return { mod, loadedVia: esmUrl + ' (inlined)' };
                }
            } catch (err) {
                errors.push(`${source}: ${err && err.message ? err.message : String(err)}`);
            }
        }

        throw new Error(`Failed to load just-bash@${ver}:\n- ${errors.join('\n- ')}`);
    }

    async function loadJustGit(cfg) {
        const ver = cfg.gitVersion || '1.10.0';
        const jsdDistMain = `https://cdn.jsdelivr.net/npm/just-git@${ver}/dist/index.js`;
        const jsdDistRepo = `https://cdn.jsdelivr.net/npm/just-git@${ver}/dist/repo/index.js`;
        const jsdEsmMain = `https://cdn.jsdelivr.net/npm/just-git@${ver}/+esm`;
        const jsdEsmRepo = `https://cdn.jsdelivr.net/npm/just-git@${ver}/repo/+esm`;
        const esmShMain = `https://esm.sh/just-git@${ver}?bundle`;
        const esmShRepo = `https://esm.sh/just-git@${ver}/repo?bundle`;

        const strategies = [
            { name: 'jsdelivr-dist', main: jsdDistMain, repo: jsdDistRepo, patched: false },
            { name: 'jsdelivr-esm', main: jsdEsmMain, repo: jsdEsmRepo, patched: false },
            { name: 'esm.sh', main: esmShMain, repo: esmShRepo, patched: false },
            { name: 'jsdelivr-patched', main: jsdDistMain, repo: jsdDistRepo, patched: true }
        ];

        const errors = [];
        for (const s of strategies) {
            try {
                post({ type: 'status', text: `Loading just-git@${ver} (${s.name})...` });
                let mainMod;
                let repoMod = null;
                if (!s.patched) {
                    mainMod = unwrapGitExports(await withTimeout(import(s.main), 20000, `Loading just-git (${s.name})`));
                    try {
                        repoMod = unwrapGitRepoExports(await withTimeout(import(s.repo), 15000, `Loading just-git/repo (${s.name})`));
                    } catch (_) {
                        repoMod = null;
                    }
                } else {
                    const pkgDeps = await fetchPackageDeps(ver, 10000, 'just-git');
                    mainMod = await importPatchedModuleGraph(s.main, { pkgDeps, timeoutMs: 25000, unwrap: unwrapGitExports });
                    try {
                        repoMod = await importPatchedModuleGraph(s.repo, { pkgDeps, timeoutMs: 20000, unwrap: unwrapGitRepoExports });
                    } catch (_) {
                        repoMod = null;
                    }
                }
                return {
                    mod: mainMod,
                    repoMod,
                    loadedVia: s.main + (s.patched ? ' (inlined)' : '')
                };
            } catch (err) {
                errors.push(`${s.name}: ${err && err.message ? err.message : String(err)}`);
            }
        }
        throw new Error(`Failed to load just-git@${ver}:\n- ${errors.join('\n- ')}`);
    }

    function normalizePath(p, base) {
        const raw = String(p || '').replace(/\\/g, '/').trim();
        if (!raw) return base || '/workspace';
        const joined = raw.startsWith('/') ? raw : `${(base || '/workspace').replace(/\/+$/, '')}/${raw}`;
        const out = [];
        for (const seg of joined.split('/')) {
            if (!seg || seg === '.') continue;
            if (seg === '..') out.pop();
            else out.push(seg);
        }
        return '/' + out.join('/');
    }

    function parentDir(absPath) {
        const idx = absPath.lastIndexOf('/');
        return idx <= 0 ? '/' : absPath.slice(0, idx);
    }

    async function ensureDir(fs, dirPath) {
        if (!dirPath || dirPath === '/') return;
        if (typeof fs.mkdir === 'function') {
            try {
                await fs.mkdir(dirPath, { recursive: true });
                return;
            } catch (_) { /* fall through */ }
            const parts = dirPath.split('/').filter(Boolean);
            let cur = '';
            for (const part of parts) {
                cur += '/' + part;
                try { await fs.mkdir(cur); } catch (_) { /* ignore EEXIST */ }
            }
        }
    }

    // --- Git security & policy helpers ---------------------------------------
    const SECRET_BASENAME_RES = [
        /^\.env$/i,
        /^\.env\..+$/i,
        /\.key$/i,
        /\.pem$/i,
        /\.p12$/i,
        /\.pfx$/i,
        /\.jks$/i,
        /\.keystore$/i,
        /^id_rsa(\..+)?$/i,
        /^id_dsa(\..+)?$/i,
        /^id_ecdsa(\..+)?$/i,
        /^id_ed25519(\..+)?$/i,
        /credentials/i,
        /secret/i
    ];
    const SECRET_DIR_SEGMENTS = new Set(['.agent', '.ssh', '.aws', '.gnupg']);
    const HIDDEN_DIR_SEGMENTS = new Set([
        '.agent', '.ion', 'node_modules', '.git', 'venv', '.venv', '__pycache__',
        '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', 'target', 'build', 'dist',
        'data', '.vscode', '.ssh', '.aws', '.gnupg'
    ]);
    const HIDDEN_FILE_RES = [
        /\.(db|sqlite3?)-(journal|wal|shm)$/i,
        /\.pyc$/i,
        /\.crswap$/i
    ];

    function isSecretGitPath(relPath) {
        const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!norm) return false;
        const segs = norm.split('/');
        const base = segs[segs.length - 1];
        for (let i = 0; i < segs.length; i++) {
            if (SECRET_DIR_SEGMENTS.has(segs[i].toLowerCase())) return true;
        }
        return SECRET_BASENAME_RES.some(re => re.test(base));
    }

    function isIonHiddenOrIgnoredPath(relPath) {
        const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!norm) return false;
        if (isSecretGitPath(norm)) return true;
        const segs = norm.split('/');
        const base = segs[segs.length - 1];
        for (let i = 0; i < segs.length - 1; i++) {
            if (HIDDEN_DIR_SEGMENTS.has(segs[i])) return true;
        }
        if (HIDDEN_DIR_SEGMENTS.has(base)) return true;
        return HIDDEN_FILE_RES.some(re => re.test(base));
    }

    const ALWAYS_MUTATING_GIT_CMDS = new Set([
        'init', 'add', 'rm', 'mv', 'commit', 'checkout', 'switch', 'restore',
        'reset', 'merge', 'rebase', 'cherry-pick', 'revert', 'clean', 'gc',
        'repack', 'worktree', 'apply', 'am', 'bisect', 'clone', 'pull', 'fetch', 'push'
    ]);

    function isMutatingGitInvocation(subcmd, args) {
        const cmd = String(subcmd || '').toLowerCase();
        const list = Array.isArray(args) ? args.map(String) : [];
        if (ALWAYS_MUTATING_GIT_CMDS.has(cmd)) return true;
        if (cmd === 'branch') {
            const hasMutFlag = list.some(a => /^(-d|-D|-m|-M|-c|-C|-f|--delete|--move|--copy|--force|--set-upstream-to|--unset-upstream|--edit-description)$/.test(a) || a.startsWith('--set-upstream-to='));
            if (hasMutFlag) return true;
            const hasReadFlag = list.some(a => /^(-l|--list|-a|--all|-r|--remotes|-v|-vv|--verbose|--show-current|--contains|--no-contains|--merged|--no-merged)$/.test(a));
            if (hasReadFlag) return false;
            const positional = list.filter(a => !a.startsWith('-'));
            return positional.length > 0;
        }
        if (cmd === 'tag') {
            const hasMutFlag = list.some(a => /^(-a|-s|-u|-f|-d|-m|--annotate|--sign|--force|--delete|--message)$/.test(a) || a.startsWith('-m') || a.startsWith('--message='));
            if (hasMutFlag) return true;
            const hasReadFlag = list.some(a => /^(-l|--list|-v|--verify|-n)$/.test(a) || /^-n\d*$/.test(a));
            if (hasReadFlag) return false;
            const positional = list.filter(a => !a.startsWith('-'));
            return positional.length > 0;
        }
        if (cmd === 'stash') {
            const sub = (list.find(a => !a.startsWith('-')) || 'push').toLowerCase();
            return sub !== 'list' && sub !== 'show';
        }
        if (cmd === 'config') {
            const isReadOnly = list.some(a => /^(-l|--list|--get|--get-all|--get-regexp|--get-urlmatch|--show-origin|--show-scope)$/.test(a));
            if (isReadOnly) return false;
            const isExplicitWrite = list.some(a => /^(--add|--replace-all|--unset|--unset-all|--remove-section|--rename-section)$/.test(a));
            if (isExplicitWrite) return true;
            const positional = list.filter(a => !a.startsWith('-'));
            return positional.length >= 2;
        }
        if (cmd === 'remote') {
            const sub = (list.find(a => !a.startsWith('-')) || '').toLowerCase();
            return !!sub && sub !== 'show' && sub !== 'get-url';
        }
        return false;
    }

    function isDangerousConfigKey(key) {
        const k = String(key || '').toLowerCase();
        return (
            k.startsWith('credential.') ||
            k.startsWith('http.') ||
            k === 'core.hookspath' ||
            k === 'core.fsmonitor' ||
            k === 'core.sshcommand' ||
            k === 'core.pager' ||
            k === 'core.editor' ||
            k === 'core.askpass' ||
            k === 'core.gitproxy'
        );
    }

    function makeFsError(code, msg) {
        const err = new Error(`${code}: ${msg}`);
        err.code = code;
        return err;
    }

    // --- Lazy Workspace Mount (wraps InMemoryFs + partitioned .git InMemoryFs) ---
    function createLazyWorkspaceMount(InMemoryFsCtor, enabled) {
        const mem = new InMemoryFsCtor();
        const gitMem = new InMemoryFsCtor();

        // Workspace tracking
        const hostKnown = new Set();        // mount-relative paths known to exist on Ion host (e.g. '/src/a.js')
        const everKnown = new Set();        // every workspace path ever seen on host or created in session
        const lazySet = new Set();          // paths registered as placeholders, not yet read from Ion
        const materialized = new Map();     // path -> { size, mtime, isBinary } for cached host reads
        const statCache = new Map();        // path -> { size, mtime, isBinary } for lazy stat metadata
        const dirtySet = new Set();         // paths created or modified in /workspace
        const deletedSet = new Set();       // host-known paths deleted in /workspace
        const pendingSync = new Set();      // dirty/deleted paths not yet attempted by auto-sync
        const inFlight = new Map();         // path -> Promise (dedupes concurrent reads)
        const execCounters = { lazyReads: 0, lazyStats: 0, gitLazyReads: 0 };

        // Partitioned .git tracking (strictly isolated from workspace dirtySet/deletedSet)
        let gitActive = false;
        const gitKnown = new Map();         // relPath ('HEAD', 'objects/ab/...') -> { size, mtime }
        const gitLazySet = new Set();       // relPath registered as lazy placeholder in gitMem
        const gitMaterialized = new Map();  // relPath -> { size, mtime }
        const gitStatCache = new Map();     // relPath -> { size, mtime }
        const gitDirtySet = new Set();      // relPath created or modified in gitMem
        const gitDeletedSet = new Set();    // relPath known on host and deleted in gitMem
        const gitInFlight = new Map();      // relPath -> Promise

        function norm(p) {
            return normalizePath(p || '/', '/');
        }

        function toHostRel(mountPath) {
            return mountPath.startsWith('/') ? mountPath.slice(1) : mountPath;
        }

        function parseGitPath(rawPath) {
            let np = norm(rawPath);
            if (np === '/workspace/.git') np = '/.git';
            else if (np.startsWith('/workspace/.git/')) np = np.slice('/workspace'.length);
            if (np === '/.git') {
                return { isGit: true, isRoot: true, rel: '', memPath: '/' };
            }
            if (np.startsWith('/.git/')) {
                const rel = np.slice('/.git/'.length);
                return { isGit: true, isRoot: false, rel, memPath: '/' + rel };
            }
            return { isGit: false, np };
        }

        function isGitHooksRel(rel) {
            const lower = String(rel || '').toLowerCase();
            return lower === 'hooks' || lower.startsWith('hooks/');
        }

        function isGitConfigRel(rel) {
            return String(rel || '').toLowerCase() === 'config';
        }

        function resetExecCounters() {
            execCounters.lazyReads = 0;
            execCounters.lazyStats = 0;
            execCounters.gitLazyReads = 0;
        }

        // --- Workspace lazy materialization ---
        async function resolveSymlinkIfNeeded(p) {
            const np = norm(p);
            if (typeof mem.realpath === 'function') {
                try { return norm(await mem.realpath(np)); } catch (_) { return np; }
            }
            return np;
        }

        async function resolveLazyKey(rawPath) {
            const np = norm(rawPath);
            if (lazySet.has(np)) return np;
            const real = await resolveSymlinkIfNeeded(np);
            if (lazySet.has(real)) return real;
            if (np.startsWith('/workspace/')) {
                const stripped = np.slice('/workspace'.length);
                if (lazySet.has(stripped)) return stripped;
            }
            return null;
        }

        async function materializeOne(rawPath) {
            const p = await resolveLazyKey(rawPath);
            if (!p) return;
            if (inFlight.has(p)) return inFlight.get(p);

            const job = (async () => {
                const rel = toHostRel(p);
                const res = await hostRpc('readFile', { path: rel });
                if (!lazySet.has(p)) return;
                await ensureDir(mem, parentDir(p));
                const payload = res.isBinary
                    ? (res.data instanceof Uint8Array ? res.data : new Uint8Array(res.data || []))
                    : String(res.data == null ? '' : res.data);
                await mem.writeFile(p, payload);
                lazySet.delete(p);
                const meta = {
                    size: typeof res.size === 'number'
                        ? res.size
                        : (payload instanceof Uint8Array ? payload.byteLength : new TextEncoder().encode(payload).byteLength),
                    mtime: typeof res.mtime === 'number' ? res.mtime : null,
                    isBinary: !!res.isBinary
                };
                materialized.set(p, meta);
                statCache.set(p, meta);
                execCounters.lazyReads += 1;
            })();

            inFlight.set(p, job);
            try {
                await job;
            } finally {
                inFlight.delete(p);
            }
        }

        async function materializeSubtree(rawPath) {
            const p = norm(rawPath);
            if (lazySet.has(p)) {
                await materializeOne(p);
                return;
            }
            const prefix = p === '/' ? '/' : p + '/';
            const targets = [];
            for (const lp of lazySet) {
                if (lp === p || lp.startsWith(prefix)) targets.push(lp);
            }
            for (let i = 0; i < targets.length; i += 6) {
                await Promise.all(targets.slice(i, i + 6).map(t => materializeOne(t)));
            }
        }

        // --- .git lazy materialization & management ---
        async function putGitPlaceholder(rel, meta) {
            const memPath = '/' + rel;
            await ensureDir(gitMem, parentDir(memPath));
            await gitMem.writeFile(memPath, new Uint8Array(0));
            gitLazySet.add(rel);
            if (meta) gitStatCache.set(rel, meta);
        }

        async function materializeGitOne(rel) {
            if (!rel || !gitLazySet.has(rel)) return;
            if (gitInFlight.has(rel)) return gitInFlight.get(rel);

            const job = (async () => {
                const res = await hostRpc('gitReadBytes', { path: rel });
                if (!gitLazySet.has(rel)) return;
                const memPath = '/' + rel;
                await ensureDir(gitMem, parentDir(memPath));
                const bytes = res.data instanceof Uint8Array ? res.data : new Uint8Array(res.data || []);
                await gitMem.writeFile(memPath, bytes);
                gitLazySet.delete(rel);
                const meta = {
                    size: typeof res.size === 'number' ? res.size : bytes.byteLength,
                    mtime: typeof res.mtime === 'number' ? res.mtime : null
                };
                gitMaterialized.set(rel, meta);
                gitStatCache.set(rel, meta);
                execCounters.gitLazyReads += 1;
            })();

            gitInFlight.set(rel, job);
            try {
                await job;
            } finally {
                gitInFlight.delete(rel);
            }
        }

        async function materializeGitSubtree(rel) {
            if (!rel) {
                const all = [...gitLazySet];
                for (let i = 0; i < all.length; i += 8) {
                    await Promise.all(all.slice(i, i + 8).map(r => materializeGitOne(r)));
                }
                return;
            }
            if (gitLazySet.has(rel)) {
                await materializeGitOne(rel);
                return;
            }
            const prefix = rel + '/';
            const targets = [];
            for (const lr of gitLazySet) {
                if (lr === rel || lr.startsWith(prefix)) targets.push(lr);
            }
            for (let i = 0; i < targets.length; i += 8) {
                await Promise.all(targets.slice(i, i + 8).map(t => materializeGitOne(t)));
            }
        }

        function listFilesUnderFs(targetFs, p) {
            const np = norm(p);
            const prefix = np === '/' ? '/' : np + '/';
            const all = typeof targetFs.getAllPaths === 'function' ? targetFs.getAllPaths() : [];
            const matches = [];
            for (const item of all) {
                const ni = norm(item);
                if (ni === np || ni.startsWith(prefix)) matches.push(ni);
            }
            return matches;
        }

        async function filterFilesOnlyFs(targetFs, paths) {
            const out = [];
            for (const p of paths) {
                try {
                    const st = await targetFs.lstat(p);
                    const isDir = typeof st.isDirectory === 'function' ? st.isDirectory() : !!st.isDirectory;
                    if (!isDir) out.push(p);
                } catch (_) { /* ignore */ }
            }
            return out;
        }

        async function readBytesFromFs(targetFs, p) {
            let buf;
            if (typeof targetFs.readFileBuffer === 'function') {
                buf = await targetFs.readFileBuffer(p);
            } else if (typeof targetFs.readFileBytes === 'function') {
                // In just-bash v3, readFileBytes() may return a latin1 byte string (not Uint8Array).
                const raw = await targetFs.readFileBytes(p);
                if (typeof raw === 'string') {
                    const out = new Uint8Array(raw.length);
                    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i) & 0xff;
                    return out;
                }
                buf = raw;
            } else {
                const txt = await targetFs.readFile(p);
                buf = txt instanceof Uint8Array ? txt : new TextEncoder().encode(String(txt));
            }
            if (buf instanceof Uint8Array) return new Uint8Array(buf);
            if (buf instanceof ArrayBuffer) return new Uint8Array(buf.slice(0));
            if (ArrayBuffer.isView(buf)) {
                return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
            }
            return new TextEncoder().encode(String(buf == null ? '' : buf));
        }

        function isMutableGitMetaPath(rel) {
            return (
                rel === 'HEAD' ||
                rel === 'index' ||
                rel === 'packed-refs' ||
                rel === 'FETCH_HEAD' ||
                rel === 'ORIG_HEAD' ||
                rel === 'MERGE_HEAD' ||
                rel === 'COMMIT_EDITMSG' ||
                rel.startsWith('refs/') ||
                rel.startsWith('logs/') ||
                rel.startsWith('objects/pack/')
            );
        }

        async function syncGitManifest(manifestData) {
            if (!manifestData || typeof manifestData !== 'object') return { added: 0, removed: 0, invalidated: 0 };
            if (!manifestData.exists || !manifestData.isDir) {
                return { added: 0, removed: 0, invalidated: 0 };
            }

            gitActive = true;
            const entries = Array.isArray(manifestData.entries) ? manifestData.entries : [];
            const incomingFiles = new Map();
            const incomingDirs = [];

            for (const entry of entries) {
                if (!entry || typeof entry.path !== 'string') continue;
                const rel = entry.path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                if (!rel || isGitHooksRel(rel)) continue;
                if (entry.kind === 'directory') {
                    incomingDirs.push(rel);
                } else if (entry.kind === 'file') {
                    incomingFiles.set(rel, {
                        size: typeof entry.size === 'number' ? entry.size : undefined,
                        mtime: typeof entry.mtime === 'number' ? entry.mtime : undefined
                    });
                }
            }

            for (const d of incomingDirs) {
                await ensureDir(gitMem, '/' + d);
            }

            let added = 0;
            let removed = 0;
            let invalidated = 0;

            for (const [rel, meta] of incomingFiles.entries()) {
                if (!gitKnown.has(rel)) {
                    gitKnown.set(rel, meta);
                    if (!gitDirtySet.has(rel) && !gitDeletedSet.has(rel)) {
                        await putGitPlaceholder(rel, meta);
                        added += 1;
                    }
                } else {
                    const prev = gitKnown.get(rel);
                    gitKnown.set(rel, meta);
                    if (!gitDirtySet.has(rel) && !gitDeletedSet.has(rel)) {
                        const mat = gitMaterialized.get(rel);
                        if (mat) {
                            const hasMeta = meta.size !== undefined || meta.mtime !== undefined;
                            const sizeChanged = meta.size !== undefined && mat.size !== undefined && meta.size !== mat.size;
                            const mtimeChanged = meta.mtime !== undefined && mat.mtime !== undefined && Math.abs(meta.mtime - mat.mtime) > 0.001;
                            const prevMtimeChanged = meta.mtime !== undefined && prev && prev.mtime !== undefined && Math.abs(meta.mtime - prev.mtime) > 0.001;
                            const unknownMutable = !hasMeta && isMutableGitMetaPath(rel);
                            if (sizeChanged || mtimeChanged || prevMtimeChanged || unknownMutable) {
                                gitMaterialized.delete(rel);
                                await putGitPlaceholder(rel, meta);
                                invalidated += 1;
                            }
                        } else if (meta.size !== undefined || meta.mtime !== undefined) {
                            gitStatCache.set(rel, meta);
                        }
                    }
                }
            }

            for (const rel of [...gitKnown.keys()]) {
                if (!incomingFiles.has(rel)) {
                    gitKnown.delete(rel);
                    gitDeletedSet.delete(rel);
                    gitStatCache.delete(rel);
                    if (!gitDirtySet.has(rel)) {
                        gitLazySet.delete(rel);
                        gitMaterialized.delete(rel);
                        try { await gitMem.rm('/' + rel, { force: true }); } catch (_) { /* ignore */ }
                        removed += 1;
                    }
                }
            }

            return { added, removed, invalidated };
        }

        async function hydrateGitVirtual(snapshot) {
            if (!snapshot || !Array.isArray(snapshot.files) || snapshot.files.length === 0) return 0;
            gitActive = true;
            let count = 0;
            for (const f of snapshot.files) {
                if (!f || typeof f.path !== 'string') continue;
                const rel = f.path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                if (!rel || isGitHooksRel(rel)) continue;
                const memPath = '/' + rel;
                await ensureDir(gitMem, parentDir(memPath));
                const bytes = f.bytes instanceof Uint8Array ? f.bytes : new Uint8Array(f.bytes || []);
                await gitMem.writeFile(memPath, bytes);
                const meta = { size: bytes.byteLength, mtime: null };
                gitKnown.set(rel, meta);
                gitMaterialized.set(rel, meta);
                gitStatCache.set(rel, meta);
                count += 1;
            }
            return count;
        }

        async function exportGitDirty() {
            const writes = [];
            for (const rel of [...gitDirtySet].sort()) {
                if (isGitHooksRel(rel)) continue;
                try {
                    const bytes = await readBytesFromFs(gitMem, '/' + rel);
                    writes.push({ path: rel, bytes });
                } catch (_) { /* file removed after being marked dirty */ }
            }
            const deletes = [];
            for (const rel of [...gitDeletedSet].sort()) {
                if (isGitHooksRel(rel) || isGitConfigRel(rel)) continue;
                deletes.push(rel);
            }
            return { writes, deletes };
        }

        async function exportGitSnapshot() {
            if (!gitActive) return { files: [] };
            const allPaths = await filterFilesOnlyFs(gitMem, listFilesUnderFs(gitMem, '/'));
            const files = [];
            for (const p of allPaths.sort()) {
                const rel = p.startsWith('/') ? p.slice(1) : p;
                if (!rel || isGitHooksRel(rel)) continue;
                if (gitLazySet.has(rel)) await materializeGitOne(rel);
                const bytes = await readBytesFromFs(gitMem, p);
                files.push({ path: rel, bytes });
            }
            return { files };
        }

        function markGitSynced(writtenPaths, deletedPaths, opts = {}) {
            for (const rel of (writtenPaths || [])) {
                gitDirtySet.delete(rel);
                gitDeletedSet.delete(rel);
                gitLazySet.delete(rel);
                const prev = gitStatCache.get(rel) || { size: undefined, mtime: undefined };
                gitKnown.set(rel, prev);
                gitMaterialized.set(rel, prev);
            }
            for (const rel of (deletedPaths || [])) {
                gitDeletedSet.delete(rel);
                gitDirtySet.delete(rel);
                gitKnown.delete(rel);
                gitLazySet.delete(rel);
                gitMaterialized.delete(rel);
                gitStatCache.delete(rel);
            }
            if (opts.clearAllDirty) {
                for (const rel of [...gitDirtySet]) {
                    gitDirtySet.delete(rel);
                    const prev = gitStatCache.get(rel) || { size: undefined, mtime: undefined };
                    gitKnown.set(rel, prev);
                }
                gitDeletedSet.clear();
            }
            if (opts.invalidateConfig) {
                gitMaterialized.delete('config');
                gitDirtySet.delete('config');
                gitLazySet.add('config');
            }
        }

        async function discardGitDirty() {
            const reverted = [];
            for (const rel of [...gitDirtySet]) {
                gitDirtySet.delete(rel);
                gitMaterialized.delete(rel);
                if (gitKnown.has(rel)) {
                    await putGitPlaceholder(rel, gitKnown.get(rel));
                    reverted.push(rel);
                } else {
                    try { await gitMem.rm('/' + rel, { force: true }); } catch (_) { /* ignore */ }
                    reverted.push(rel);
                }
            }
            for (const rel of [...gitDeletedSet]) {
                gitDeletedSet.delete(rel);
                if (gitKnown.has(rel)) {
                    await putGitPlaceholder(rel, gitKnown.get(rel));
                    reverted.push(rel);
                }
            }
            return reverted;
        }

        async function exportGitStateForReset() {
            const files = [];
            if (gitActive) {
                const allPaths = await filterFilesOnlyFs(gitMem, listFilesUnderFs(gitMem, '/'));
                for (const p of allPaths) {
                    const rel = p.startsWith('/') ? p.slice(1) : p;
                    if (!rel || isGitHooksRel(rel)) continue;
                    if (gitLazySet.has(rel)) {
                        files.push({ rel, lazy: true, bytes: null });
                    } else {
                        const bytes = await readBytesFromFs(gitMem, p);
                        files.push({ rel, lazy: false, bytes });
                    }
                }
            }
            return {
                gitActive,
                files,
                gitKnown: [...gitKnown.entries()],
                gitLazySet: [...gitLazySet],
                gitMaterialized: [...gitMaterialized.entries()],
                gitStatCache: [...gitStatCache.entries()],
                gitDirtySet: [...gitDirtySet],
                gitDeletedSet: [...gitDeletedSet]
            };
        }

        async function restoreGitStateFromReset(saved) {
            if (!saved) return;
            gitActive = !!saved.gitActive;
            for (const [k, v] of (saved.gitKnown || [])) gitKnown.set(k, v);
            for (const [k, v] of (saved.gitMaterialized || [])) gitMaterialized.set(k, v);
            for (const [k, v] of (saved.gitStatCache || [])) gitStatCache.set(k, v);
            for (const k of (saved.gitDirtySet || [])) gitDirtySet.add(k);
            for (const k of (saved.gitDeletedSet || [])) gitDeletedSet.add(k);
            for (const f of (saved.files || [])) {
                const memPath = '/' + f.rel;
                await ensureDir(gitMem, parentDir(memPath));
                if (f.lazy) {
                    await gitMem.writeFile(memPath, new Uint8Array(0));
                    gitLazySet.add(f.rel);
                } else {
                    await gitMem.writeFile(memPath, f.bytes || new Uint8Array(0));
                }
            }
        }

        function getGitStatus() {
            return {
                active: gitActive,
                backing: runtimeMeta.gitBacking,
                blockedReason: runtimeMeta.gitBlockedReason,
                knownCount: gitKnown.size,
                lazyCount: gitLazySet.size,
                materializedCount: gitMaterialized.size,
                dirtyWrites: gitDirtySet.size,
                dirtyDeletes: gitDeletedSet.size,
                dirtyTotal: gitDirtySet.size + gitDeletedSet.size,
                execGitLazyReads: execCounters.gitLazyReads
            };
        }

        // --- Workspace manifest sync / dirty tracking ---
        async function putPlaceholder(p) {
            await ensureDir(mem, parentDir(p));
            await mem.writeFile(p, new Uint8Array(0));
            lazySet.add(p);
        }

        async function syncManifest(manifestRelPaths) {
            if (!enabled) return { added: 0, removed: 0, invalidated: 0 };
            const incoming = new Set();
            for (const rel of (manifestRelPaths || [])) {
                if (typeof rel !== 'string' || !rel.trim()) continue;
                incoming.add(norm('/' + rel.replace(/^\/+/, '')));
            }

            let added = 0;
            let removed = 0;
            let invalidated = 0;

            for (const p of incoming) {
                everKnown.add(p);
                if (!hostKnown.has(p)) {
                    hostKnown.add(p);
                    if (!dirtySet.has(p) && !deletedSet.has(p)) {
                        await putPlaceholder(p);
                        added += 1;
                    }
                }
            }

            for (const p of [...hostKnown]) {
                if (!incoming.has(p)) {
                    hostKnown.delete(p);
                    deletedSet.delete(p);
                    statCache.delete(p);
                    if (!dirtySet.has(p)) {
                        lazySet.delete(p);
                        materialized.delete(p);
                        try { await mem.rm(p, { force: true }); } catch (_) { /* ignore */ }
                        removed += 1;
                    }
                }
            }

            const toCheck = [];
            for (const p of materialized.keys()) {
                if (!dirtySet.has(p) && incoming.has(p)) toCheck.push(p);
            }
            if (toCheck.length > 0) {
                try {
                    const hostStats = await hostRpc('statFiles', { paths: toCheck.map(toHostRel) });
                    for (const p of toCheck) {
                        const rel = toHostRel(p);
                        const cur = hostStats && hostStats[rel];
                        const prev = materialized.get(p);
                        if (!cur) continue;
                        const sizeChanged = typeof cur.size === 'number' && prev && cur.size !== prev.size;
                        const mtimeChanged = typeof cur.mtime === 'number' && prev && typeof prev.mtime === 'number' && cur.mtime !== prev.mtime;
                        if (sizeChanged || mtimeChanged) {
                            materialized.delete(p);
                            statCache.set(p, cur);
                            await putPlaceholder(p);
                            invalidated += 1;
                        }
                    }
                } catch (_) { /* best-effort staleness check */ }
            }

            return { added, removed, invalidated };
        }

        async function exportDirty(filterPaths, pendingOnly = false) {
            const filterSet = Array.isArray(filterPaths) && filterPaths.length
                ? new Set(filterPaths.map(p => norm(String(p).replace(/^\/workspace(?=\/|$)/, '') || '/')))
                : null;

            const writes = [];
            for (const p of [...dirtySet].sort()) {
                if (p === '/.git' || p.startsWith('/.git/')) continue;
                if (filterSet && !filterSet.has(p)) continue;
                if (pendingOnly && !pendingSync.has(p)) continue;
                const bytes = await readBytesFromFs(mem, p);
                writes.push({
                    mountPath: p,
                    relPath: toHostRel(p),
                    existedOnHost: hostKnown.has(p),
                    bytes
                });
            }

            const deletes = [];
            for (const p of [...deletedSet].sort()) {
                if (p === '/.git' || p.startsWith('/.git/')) continue;
                if (filterSet && !filterSet.has(p)) continue;
                if (pendingOnly && !pendingSync.has(p)) continue;
                deletes.push({ mountPath: p, relPath: toHostRel(p) });
            }

            return { writes, deletes };
        }

        async function markSynced(syncedWrites, syncedDeletes, attemptedPaths) {
            for (const rel of (attemptedPaths || [])) {
                const p = norm('/' + String(rel).replace(/^\/+/, ''));
                pendingSync.delete(p);
            }
            for (const item of (syncedWrites || [])) {
                const p = norm('/' + String(item.relPath || item).replace(/^\/+/, ''));
                dirtySet.delete(p);
                deletedSet.delete(p);
                pendingSync.delete(p);
                lazySet.delete(p);
                hostKnown.add(p);
                everKnown.add(p);
                const meta = item.stat || {
                    size: typeof item.size === 'number' ? item.size : 0,
                    mtime: null,
                    isBinary: !!item.isBinary
                };
                materialized.set(p, meta);
                statCache.set(p, meta);
            }
            for (const rel of (syncedDeletes || [])) {
                const p = norm('/' + String(rel).replace(/^\/+/, ''));
                deletedSet.delete(p);
                dirtySet.delete(p);
                pendingSync.delete(p);
                hostKnown.delete(p);
                lazySet.delete(p);
                materialized.delete(p);
                statCache.delete(p);
            }
        }

        async function discardDirty(filterPaths) {
            const filterSet = Array.isArray(filterPaths) && filterPaths.length
                ? new Set(filterPaths.map(p => norm(String(p).replace(/^\/workspace(?=\/|$)/, '') || '/')))
                : null;

            const reverted = [];
            const removedNew = [];

            for (const p of [...dirtySet]) {
                if (filterSet && !filterSet.has(p)) continue;
                dirtySet.delete(p);
                pendingSync.delete(p);
                materialized.delete(p);
                statCache.delete(p);
                if (hostKnown.has(p)) {
                    await putPlaceholder(p);
                    reverted.push(toHostRel(p));
                } else {
                    try { await mem.rm(p, { force: true }); } catch (_) { /* ignore */ }
                    removedNew.push(toHostRel(p));
                }
            }

            for (const p of [...deletedSet]) {
                if (filterSet && !filterSet.has(p)) continue;
                deletedSet.delete(p);
                pendingSync.delete(p);
                if (hostKnown.has(p)) {
                    await putPlaceholder(p);
                    reverted.push(toHostRel(p));
                }
            }

            return { reverted: reverted.sort(), removedNew: removedNew.sort() };
        }

        function getStatus() {
            const created = [];
            const modified = [];
            for (const p of [...dirtySet].sort()) {
                if (p === '/.git' || p.startsWith('/.git/')) continue;
                if (hostKnown.has(p)) modified.push(toHostRel(p));
                else created.push(toHostRel(p));
            }
            const deleted = [...deletedSet]
                .filter(p => p !== '/.git' && !p.startsWith('/.git/'))
                .sort()
                .map(toHostRel);
            return {
                enabled,
                hostKnownCount: hostKnown.size,
                lazyCount: lazySet.size,
                materializedCount: materialized.size,
                created,
                modified,
                deleted,
                dirtyTotal: created.length + modified.length + deleted.length,
                pendingSyncTotal: pendingSync.size,
                execLazyReads: execCounters.lazyReads,
                execLazyStats: execCounters.lazyStats
            };
        }

        function wasEverKnown(relPath) {
            const np = norm('/' + String(relPath || '').replace(/^\/+/, ''));
            return everKnown.has(np) || hostKnown.has(np);
        }

        // Plain-object IFileSystem adapter hiding *Sync methods so just-bash and just-git
        // always take the async path and never read 0-byte placeholders directly.
        const HIDDEN_PROPS = new Set(['writeFileLazy']);
        const PASSTHROUGH_METHODS = new Set([
            'getAllPaths', 'getMemoryUsage', 'toString', 'valueOf', 'resolvePath'
        ]);
        const READ_LIKE_RE = /read|open|stream|byte|buf|text|content|slice|range|chunk|limit|load/i;

        function isHiddenProp(prop) {
            if (typeof prop !== 'string') return false;
            return HIDDEN_PROPS.has(prop) || prop.endsWith('Sync');
        }

        function applyStatMeta(st, meta) {
            const copy = Object.assign(Object.create(Object.getPrototypeOf(st)), st);
            if (meta && typeof meta.size === 'number') copy.size = meta.size;
            if (meta && typeof meta.mtime === 'number' && meta.mtime > 0) {
                copy.mtime = new Date(meta.mtime * 1000);
            } else {
                // Disable just-git's stat-cache skip shortcut when exact mtime is unavailable
                copy.mtime = new Date(0);
            }
            return copy;
        }

        const explicit = {
            async exists(p) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (!gitActive) return false;
                    if (g.isRoot) return true;
                    if (isGitHooksRel(g.rel)) return false;
                    return gitMem.exists(g.memPath);
                }
                return mem.exists(p);
            },
            async readdir(p) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (!gitActive) throw makeFsError('ENOENT', `no such file or directory, scandir '${p}'`);
                    if (isGitHooksRel(g.rel)) throw makeFsError('EACCES', `access to .git/hooks is blocked`);
                    const list = await gitMem.readdir(g.memPath);
                    if (g.isRoot && Array.isArray(list)) {
                        return list.filter(name => String(name).toLowerCase() !== 'hooks');
                    }
                    return list;
                }
                const list = await mem.readdir(p);
                if (g.np === '/' && gitActive && Array.isArray(list) && !list.includes('.git')) {
                    return ['.git', ...list].sort();
                }
                return list;
            },
            async readdirWithFileTypes(p) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (!gitActive) throw makeFsError('ENOENT', `no such file or directory, scandir '${p}'`);
                    if (isGitHooksRel(g.rel)) throw makeFsError('EACCES', `access to .git/hooks is blocked`);
                    if (typeof gitMem.readdirWithFileTypes === 'function') {
                        const list = await gitMem.readdirWithFileTypes(g.memPath);
                        if (g.isRoot && Array.isArray(list)) {
                            return list.filter(e => String(e?.name || '').toLowerCase() !== 'hooks');
                        }
                        return list;
                    }
                    const names = await explicit.readdir(p);
                    const out = [];
                    for (const name of names) {
                        const child = g.memPath === '/' ? `/${name}` : `${g.memPath}/${name}`;
                        const st = await gitMem.lstat(child);
                        out.push({
                            name,
                            isFile: typeof st.isFile === 'function' ? st.isFile() : !!st.isFile,
                            isDirectory: typeof st.isDirectory === 'function' ? st.isDirectory() : !!st.isDirectory,
                            isSymbolicLink: typeof st.isSymbolicLink === 'function' ? st.isSymbolicLink() : !!st.isSymbolicLink
                        });
                    }
                    return out;
                }
                const list = typeof mem.readdirWithFileTypes === 'function'
                    ? await mem.readdirWithFileTypes(p)
                    : [];
                if (g.np === '/' && gitActive && Array.isArray(list) && !list.some(e => e && e.name === '.git')) {
                    const usesMethods = list.length > 0 && typeof list[0]?.isDirectory === 'function';
                    const gitDirent = usesMethods
                        ? { name: '.git', isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false }
                        : { name: '.git', isFile: false, isDirectory: true, isSymbolicLink: false };
                    return [gitDirent, ...list].sort((a, b) => String(a.name).localeCompare(String(b.name)));
                }
                return list;
            },
            async mkdir(p, opts) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (g.isRoot) {
                        gitActive = true;
                        return undefined;
                    }
                    if (isGitHooksRel(g.rel)) {
                        // Allow empty hooks mkdir during `git init` as a no-op without exposing/persisting hooks
                        return undefined;
                    }
                    gitActive = true;
                    return gitMem.mkdir(g.memPath, opts);
                }
                return mem.mkdir(p, opts);
            },
            async readFile(p, opts) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (!gitActive || g.isRoot) throw makeFsError(g.isRoot ? 'EISDIR' : 'ENOENT', `cannot read '${p}'`);
                    if (isGitHooksRel(g.rel)) throw makeFsError('EACCES', 'access to .git/hooks is blocked');
                    await materializeGitOne(g.rel);
                    return gitMem.readFile(g.memPath, opts);
                }
                await materializeOne(p);
                return mem.readFile(p, opts);
            },
            async readFileBytes(p, opts) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (!gitActive || g.isRoot) throw makeFsError(g.isRoot ? 'EISDIR' : 'ENOENT', `cannot read '${p}'`);
                    if (isGitHooksRel(g.rel)) throw makeFsError('EACCES', 'access to .git/hooks is blocked');
                    await materializeGitOne(g.rel);
                    return typeof gitMem.readFileBytes === 'function'
                        ? gitMem.readFileBytes(g.memPath, opts)
                        : gitMem.readFileBuffer(g.memPath);
                }
                await materializeOne(p);
                return typeof mem.readFileBytes === 'function'
                    ? mem.readFileBytes(p, opts)
                    : mem.readFileBuffer(p);
            },
            async readFileBuffer(p, opts) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (!gitActive || g.isRoot) throw makeFsError(g.isRoot ? 'EISDIR' : 'ENOENT', `cannot read '${p}'`);
                    if (isGitHooksRel(g.rel)) throw makeFsError('EACCES', 'access to .git/hooks is blocked');
                    await materializeGitOne(g.rel);
                    return gitMem.readFileBuffer(g.memPath, opts);
                }
                await materializeOne(p);
                return mem.readFileBuffer(p, opts);
            },
            async stat(p) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (!gitActive) throw makeFsError('ENOENT', `no such file or directory, stat '${p}'`);
                    if (g.isRoot) return gitMem.stat('/');
                    if (isGitHooksRel(g.rel)) throw makeFsError('ENOENT', `no such file or directory, stat '${p}'`);
                    const st = await gitMem.stat(g.memPath);
                    if (!gitLazySet.has(g.rel)) return st;
                    return applyStatMeta(st, gitStatCache.get(g.rel) || gitKnown.get(g.rel));
                }
                const np = await resolveLazyKey(p);
                const st = await mem.stat(p);
                if (!np) return st;
                let meta = statCache.get(np);
                if (!meta) {
                    try {
                        meta = await hostRpc('statFile', { path: toHostRel(np) });
                        if (meta) {
                            statCache.set(np, meta);
                            execCounters.lazyStats += 1;
                        }
                    } catch (_) { meta = null; }
                }
                return applyStatMeta(st, meta);
            },
            async lstat(p) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (!gitActive) throw makeFsError('ENOENT', `no such file or directory, lstat '${p}'`);
                    if (g.isRoot) return gitMem.lstat('/');
                    if (isGitHooksRel(g.rel)) throw makeFsError('ENOENT', `no such file or directory, lstat '${p}'`);
                    const st = await gitMem.lstat(g.memPath);
                    if (!gitLazySet.has(g.rel)) return st;
                    return applyStatMeta(st, gitStatCache.get(g.rel) || gitKnown.get(g.rel));
                }
                const np = lazySet.has(norm(p)) ? norm(p) : null;
                const st = await mem.lstat(p);
                if (!np) return st;
                let meta = statCache.get(np);
                if (!meta) {
                    try {
                        meta = await hostRpc('statFile', { path: toHostRel(np) });
                        if (meta) {
                            statCache.set(np, meta);
                            execCounters.lazyStats += 1;
                        }
                    } catch (_) { meta = null; }
                }
                return applyStatMeta(st, meta);
            },
            async writeFile(p, content, opts) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (g.isRoot) throw makeFsError('EISDIR', `illegal operation on a directory '${p}'`);
                    if (isGitHooksRel(g.rel)) {
                        throw makeFsError('EACCES', 'Writing to .git/hooks is blocked for security.');
                    }
                    if (isGitConfigRel(g.rel) && runtimeMeta.gitBacking === 'workspace' && gitKnown.has('config')) {
                        throw makeFsError('EACCES', 'Modifying existing .git/config is blocked for security.');
                    }
                    gitActive = true;
                    gitLazySet.delete(g.rel);
                    gitMaterialized.delete(g.rel);
                    await ensureDir(gitMem, parentDir(g.memPath));
                    const r = await gitMem.writeFile(g.memPath, content, opts);
                    const len = content instanceof Uint8Array
                        ? content.byteLength
                        : new TextEncoder().encode(String(content == null ? '' : content)).byteLength;
                    gitStatCache.set(g.rel, { size: len, mtime: Date.now() / 1000 });
                    gitDirtySet.add(g.rel);
                    gitDeletedSet.delete(g.rel);
                    return r;
                }
                const np = norm(p);
                lazySet.delete(np);
                materialized.delete(np);
                statCache.delete(np);
                const r = await mem.writeFile(p, content, opts);
                everKnown.add(np);
                dirtySet.add(np);
                deletedSet.delete(np);
                pendingSync.add(np);
                return r;
            },
            async appendFile(p, content, opts) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (g.isRoot) throw makeFsError('EISDIR', `illegal operation on a directory '${p}'`);
                    if (isGitHooksRel(g.rel)) {
                        throw makeFsError('EACCES', 'Writing to .git/hooks is blocked for security.');
                    }
                    if (isGitConfigRel(g.rel) && runtimeMeta.gitBacking === 'workspace' && gitKnown.has('config')) {
                        throw makeFsError('EACCES', 'Modifying existing .git/config is blocked for security.');
                    }
                    gitActive = true;
                    if (gitLazySet.has(g.rel)) await materializeGitOne(g.rel);
                    await ensureDir(gitMem, parentDir(g.memPath));
                    const r = await gitMem.appendFile(g.memPath, content, opts);
                    gitMaterialized.delete(g.rel);
                    gitStatCache.delete(g.rel);
                    gitDirtySet.add(g.rel);
                    gitDeletedSet.delete(g.rel);
                    return r;
                }
                const np = norm(p);
                if (lazySet.has(np)) await materializeOne(np);
                const r = await mem.appendFile(p, content, opts);
                materialized.delete(np);
                statCache.delete(np);
                everKnown.add(np);
                dirtySet.add(np);
                deletedSet.delete(np);
                pendingSync.add(np);
                return r;
            },
            async rm(p, opts) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (g.isRoot) {
                        throw makeFsError('EACCES', 'Removing the .git directory is blocked.');
                    }
                    if (isGitHooksRel(g.rel)) {
                        throw makeFsError('EACCES', 'Modifying .git/hooks is blocked for security.');
                    }
                    if (isGitConfigRel(g.rel) && runtimeMeta.gitBacking === 'workspace') {
                        throw makeFsError('EACCES', 'Deleting .git/config is blocked for security.');
                    }
                    const beforeFiles = await filterFilesOnlyFs(gitMem, listFilesUnderFs(gitMem, g.memPath));
                    const r = await gitMem.rm(g.memPath, opts);
                    for (const fp of beforeFiles) {
                        const rel = fp.startsWith('/') ? fp.slice(1) : fp;
                        gitLazySet.delete(rel);
                        gitMaterialized.delete(rel);
                        gitStatCache.delete(rel);
                        gitDirtySet.delete(rel);
                        if (gitKnown.has(rel)) {
                            gitDeletedSet.add(rel);
                        }
                    }
                    return r;
                }
                const np = norm(p);
                const beforeFiles = await filterFilesOnlyFs(mem, listFilesUnderFs(mem, np));
                const r = await mem.rm(p, opts);
                for (const fp of beforeFiles) {
                    lazySet.delete(fp);
                    materialized.delete(fp);
                    statCache.delete(fp);
                    dirtySet.delete(fp);
                    if (hostKnown.has(fp)) {
                        deletedSet.add(fp);
                        pendingSync.add(fp);
                    } else {
                        pendingSync.delete(fp);
                    }
                }
                return r;
            },
            async mv(src, dest) {
                const gs = parseGitPath(src);
                const gd = parseGitPath(dest);
                if (gs.isGit !== gd.isGit) {
                    throw makeFsError('EXDEV', 'Cannot move files across the .git boundary.');
                }
                if (gs.isGit && gd.isGit) {
                    if (gs.isRoot || gd.isRoot) throw makeFsError('EACCES', 'Cannot move .git root directory.');
                    if (isGitHooksRel(gs.rel) || isGitHooksRel(gd.rel)) {
                        throw makeFsError('EACCES', 'Modifying .git/hooks is blocked for security.');
                    }
                    if ((isGitConfigRel(gs.rel) || isGitConfigRel(gd.rel)) && runtimeMeta.gitBacking === 'workspace' && gitKnown.has('config')) {
                        throw makeFsError('EACCES', 'Modifying existing .git/config is blocked for security.');
                    }
                    await materializeGitSubtree(gs.rel);
                    const beforeFiles = await filterFilesOnlyFs(gitMem, listFilesUnderFs(gitMem, gs.memPath));
                    await ensureDir(gitMem, parentDir(gd.memPath));
                    const r = await gitMem.mv(gs.memPath, gd.memPath);
                    for (const oldP of beforeFiles) {
                        const oldRel = oldP.startsWith('/') ? oldP.slice(1) : oldP;
                        const newP = oldP === gs.memPath ? gd.memPath : norm(gd.memPath + oldP.slice(gs.memPath.length));
                        const newRel = newP.startsWith('/') ? newP.slice(1) : newP;
                        gitLazySet.delete(oldRel);
                        gitMaterialized.delete(oldRel);
                        gitStatCache.delete(oldRel);
                        gitDirtySet.delete(oldRel);
                        if (gitKnown.has(oldRel)) gitDeletedSet.add(oldRel);

                        gitLazySet.delete(newRel);
                        gitMaterialized.delete(newRel);
                        gitStatCache.delete(newRel);
                        gitDeletedSet.delete(newRel);
                        gitDirtySet.add(newRel);
                    }
                    return r;
                }
                const ns = norm(src);
                const nd = norm(dest);
                await materializeSubtree(ns);
                const beforeFiles = await filterFilesOnlyFs(mem, listFilesUnderFs(mem, ns));
                const r = await mem.mv(src, dest);
                for (const oldP of beforeFiles) {
                    const newP = oldP === ns ? nd : norm(nd + oldP.slice(ns.length));
                    lazySet.delete(oldP);
                    materialized.delete(oldP);
                    statCache.delete(oldP);
                    dirtySet.delete(oldP);
                    if (hostKnown.has(oldP)) {
                        deletedSet.add(oldP);
                        pendingSync.add(oldP);
                    } else {
                        pendingSync.delete(oldP);
                    }

                    lazySet.delete(newP);
                    materialized.delete(newP);
                    statCache.delete(newP);
                    deletedSet.delete(newP);
                    everKnown.add(newP);
                    dirtySet.add(newP);
                    pendingSync.add(newP);
                }
                return r;
            },
            async cp(src, dest, opts) {
                const gs = parseGitPath(src);
                const gd = parseGitPath(dest);
                if (gd.isGit) {
                    if (isGitHooksRel(gd.rel)) throw makeFsError('EACCES', 'Writing to .git/hooks is blocked for security.');
                    if (isGitConfigRel(gd.rel) && runtimeMeta.gitBacking === 'workspace' && gitKnown.has('config')) {
                        throw makeFsError('EACCES', 'Modifying existing .git/config is blocked for security.');
                    }
                    if (!gs.isGit) {
                        const ns = norm(src);
                        await materializeOne(ns);
                        const bytes = await readBytesFromFs(mem, ns);
                        return explicit.writeFile(dest, bytes);
                    }
                    await materializeGitSubtree(gs.rel);
                    await ensureDir(gitMem, parentDir(gd.memPath));
                    const r = await gitMem.cp(gs.memPath, gd.memPath, opts);
                    const afterFiles = await filterFilesOnlyFs(gitMem, listFilesUnderFs(gitMem, gd.memPath));
                    for (const fp of afterFiles) {
                        const rel = fp.startsWith('/') ? fp.slice(1) : fp;
                        gitLazySet.delete(rel);
                        gitMaterialized.delete(rel);
                        gitStatCache.delete(rel);
                        gitDeletedSet.delete(rel);
                        gitDirtySet.add(rel);
                    }
                    return r;
                }
                if (gs.isGit) {
                    if (isGitHooksRel(gs.rel)) throw makeFsError('EACCES', 'Access to .git/hooks is blocked.');
                    await materializeGitOne(gs.rel);
                    const bytes = await readBytesFromFs(gitMem, gs.memPath);
                    return explicit.writeFile(dest, bytes);
                }
                const ns = norm(src);
                const nd = norm(dest);
                await materializeSubtree(ns);
                const r = await mem.cp(src, dest, opts);
                const afterFiles = await filterFilesOnlyFs(mem, listFilesUnderFs(mem, nd));
                for (const fp of afterFiles) {
                    lazySet.delete(fp);
                    materialized.delete(fp);
                    statCache.delete(fp);
                    deletedSet.delete(fp);
                    everKnown.add(fp);
                    dirtySet.add(fp);
                    pendingSync.add(fp);
                }
                return r;
            },
            async link(existingPath, newPath) {
                const ge = parseGitPath(existingPath);
                const gn = parseGitPath(newPath);
                if (ge.isGit || gn.isGit) {
                    throw makeFsError('EXDEV', 'Hard links across or inside .git are not supported.');
                }
                const ne = norm(existingPath);
                const nn = norm(newPath);
                if (lazySet.has(ne)) await materializeOne(ne);
                const r = await mem.link(existingPath, newPath);
                lazySet.delete(nn);
                deletedSet.delete(nn);
                everKnown.add(nn);
                dirtySet.add(nn);
                pendingSync.add(nn);
                return r;
            },
            async chmod(p, mode) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (isGitHooksRel(g.rel)) throw makeFsError('EACCES', 'Modifying .git/hooks is blocked.');
                    return typeof gitMem.chmod === 'function' ? gitMem.chmod(g.memPath, mode) : undefined;
                }
                return typeof mem.chmod === 'function' ? mem.chmod(p, mode) : undefined;
            },
            async utimes(p, atime, mtime) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    return typeof gitMem.utimes === 'function' ? gitMem.utimes(g.memPath, atime, mtime) : undefined;
                }
                return typeof mem.utimes === 'function' ? mem.utimes(p, atime, mtime) : undefined;
            },
            async symlink(target, linkPath) {
                const g = parseGitPath(linkPath);
                if (g.isGit) throw makeFsError('EACCES', 'Creating symlinks inside .git is blocked.');
                return typeof mem.symlink === 'function' ? mem.symlink(target, linkPath) : undefined;
            },
            async readlink(p) {
                const g = parseGitPath(p);
                if (g.isGit) return gitMem.readlink(g.memPath);
                return mem.readlink(p);
            },
            async realpath(p) {
                const g = parseGitPath(p);
                if (g.isGit) {
                    if (!gitActive) throw makeFsError('ENOENT', `no such file or directory, realpath '${p}'`);
                    if (g.isRoot) return '/.git';
                    const rp = typeof gitMem.realpath === 'function' ? await gitMem.realpath(g.memPath) : g.memPath;
                    return rp === '/' ? '/.git' : '/.git' + rp;
                }
                return typeof mem.realpath === 'function' ? mem.realpath(p) : norm(p);
            }
        };

        const proxy = new Proxy(explicit, {
            has(target, prop) {
                if (isHiddenProp(prop)) return false;
                if (prop in target) return true;
                return prop in mem;
            },
            get(target, prop) {
                if (isHiddenProp(prop)) return undefined;
                if (Object.prototype.hasOwnProperty.call(target, prop)) {
                    return target[prop];
                }
                const val = mem[prop];
                if (typeof val !== 'function') return val;
                if (typeof prop === 'string') {
                    if (PASSTHROUGH_METHODS.has(prop)) {
                        return val.bind(mem);
                    }
                    if (READ_LIKE_RE.test(prop)) {
                        return async (...args) => {
                            if (typeof args[0] === 'string') {
                                const g = parseGitPath(args[0]);
                                if (g.isGit) {
                                    if (isGitHooksRel(g.rel)) throw makeFsError('EACCES', 'Access to .git/hooks is blocked.');
                                    await materializeGitOne(g.rel);
                                    return val.apply(gitMem, [g.memPath, ...args.slice(1)]);
                                }
                                await materializeOne(args[0]);
                            }
                            return val.apply(mem, args);
                        };
                    }
                }
                return val.bind(mem);
            }
        });

        return {
            fs: proxy,
            syncManifest,
            syncGitManifest,
            hydrateGitVirtual,
            exportDirty,
            exportGitDirty,
            exportGitSnapshot,
            exportGitStateForReset,
            restoreGitStateFromReset,
            markSynced,
            markGitSynced,
            discardDirty,
            discardGitDirty,
            getStatus,
            getGitStatus,
            wasEverKnown,
            resetExecCounters
        };
    }

    function buildNetworkOption(cfg) {
        if (!cfg.allowNetwork) return undefined;
        const prefixes = String(cfg.allowedUrlPrefixes || '')
            .split(/[,\n]/)
            .map(s => s.trim())
            .filter(Boolean);
        if (prefixes.length > 0) {
            return {
                allowedUrlPrefixes: prefixes,
                allowedMethods: ['GET', 'HEAD', 'POST']
            };
        }
        return { dangerouslyAllowFullInternetAccess: true };
    }

    function buildGitHooks(cfg) {
        const CONVENTIONAL_RE = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^)]+\))?!?: .+/;
        let lastGitCommandCwd = '/workspace';

        return {
            beforeCommand: async ({ command, args, cwd }) => {
                const normCwd = (typeof cwd === 'string' && cwd) ? normalizePath(cwd, '/') : '/workspace';
                lastGitCommandCwd = normCwd;
                const inWorkspace = normCwd === '/workspace' || normCwd.startsWith('/workspace/');

                if (inWorkspace && runtimeMeta.gitBacking === 'blocked') {
                    return {
                        reject: true,
                        message: runtimeMeta.gitBlockedReason || 'Git repository binding is blocked for this workspace.'
                    };
                }

                const mutating = isMutatingGitInvocation(command, args);
                if (mutating && (activeMode === 'ask' || activeMode === 'plan')) {
                    return {
                        reject: true,
                        message: `Git command "${command}" is blocked in ${activeMode} mode (read-only). Switch to Code mode to modify repository state.`
                    };
                }
                if (inWorkspace && mutating && runtimeMeta.gitBacking === 'workspace' && runtimeMeta.gitReadOnly) {
                    return {
                        reject: true,
                        message: `Workspace is read-only; mutating git command "${command}" is blocked.`
                    };
                }

                if (String(command || '').toLowerCase() === 'config' && mutating) {
                    if (inWorkspace && runtimeMeta.gitBacking === 'workspace') {
                        return {
                            reject: true,
                            message: 'Modifying .git/config is blocked in workspace mode for security.'
                        };
                    }
                    const positional = (Array.isArray(args) ? args : []).filter(a => !String(a).startsWith('-'));
                    if (positional.length > 0 && isDangerousConfigKey(positional[0])) {
                        return {
                            reject: true,
                            message: `Setting git config key "${positional[0]}" is blocked for security.`
                        };
                    }
                }
            },

            preCommit: async ({ repo, index, treeHash }) => {
                const blockedSecrets = [];
                const phantomDeletes = [];
                const repoWorkTree = (repo && typeof repo.workTree === 'string')
                    ? normalizePath(repo.workTree, '/')
                    : null;
                const inWorkspaceRepo = repoWorkTree !== null
                    ? repoWorkTree === '/workspace'
                    : (lastGitCommandCwd === '/workspace' || lastGitCommandCwd.startsWith('/workspace/'));

                let headHash = null;
                if (gitRepoApi && typeof gitRepoApi.resolveRef === 'function') {
                    try { headHash = await gitRepoApi.resolveRef(repo, 'HEAD'); } catch (_) { headHash = null; }
                }

                if (headHash && gitRepoApi && typeof gitRepoApi.readCommit === 'function' && typeof gitRepoApi.diffTrees === 'function') {
                    try {
                        const headCommit = await gitRepoApi.readCommit(repo, headHash);
                        const diffs = await gitRepoApi.diffTrees(repo, headCommit.tree, treeHash);
                        for (const d of diffs) {
                            if (d.status === 'added' || d.status === 'modified') {
                                if (isSecretGitPath(d.path)) blockedSecrets.push(d.path);
                            } else if (d.status === 'deleted' && inWorkspaceRepo) {
                                const hidden = isIonHiddenOrIgnoredPath(d.path);
                                const everSeen = wsMount ? wsMount.wasEverKnown(d.path) : true;
                                if (hidden || !everSeen) {
                                    phantomDeletes.push(d.path);
                                }
                            }
                        }
                    } catch (_) {
                        // Fall back to index inspection below if tree diff fails
                        for (const entry of (index && index.entries ? index.entries : [])) {
                            if (isSecretGitPath(entry.path)) blockedSecrets.push(entry.path);
                        }
                    }
                } else {
                    // Initial (unborn HEAD) commit: check all staged paths for secrets
                    for (const entry of (index && index.entries ? index.entries : [])) {
                        if (isSecretGitPath(entry.path)) blockedSecrets.push(entry.path);
                    }
                }

                if (blockedSecrets.length > 0) {
                    const sample = [...new Set(blockedSecrets)].slice(0, 8).join(', ');
                    return {
                        reject: true,
                        message: `Blocked commit staging protected/secret file(s): ${sample}. Unstage them with \`git restore --staged <path>\` before committing.`
                    };
                }

                if (phantomDeletes.length > 0) {
                    const unique = [...new Set(phantomDeletes)];
                    const sample = unique.slice(0, 8).join(', ');
                    const more = unique.length > 8 ? ` (+${unique.length - 8} more)` : '';
                    return {
                        reject: true,
                        message: `Blocked phantom deletion of hidden/unmounted tracked file(s): ${sample}${more}. These paths are hidden from /workspace by Ion and were not deleted on disk. Run \`git restore --staged <path>\` (or \`git reset\`) and stage only the specific files you modified.`
                    };
                }
            },

            commitMsg: async (event) => {
                if (!cfg.gitRequireConventionalCommits) return;
                const firstLine = String(event && event.message ? event.message : '').trim().split(/\r?\n/)[0] || '';
                if (!CONVENTIONAL_RE.test(firstLine)) {
                    return {
                        reject: true,
                        message: `Commit message "${firstLine}" does not follow Conventional Commits format (expected e.g. "feat: ..." or "fix(scope): ...").`
                    };
                }
            }
        };
    }

    async function createSandbox(cfg, initialManifest, gitInitData, opts = {}) {
        const { Bash, InMemoryFs, MountableFs, defineCommand } = modApi;
        currentCwd = '/workspace';

        const savedGitState = (opts && opts.preserveGit && wsMount && typeof wsMount.exportGitStateForReset === 'function')
            ? await wsMount.exportGitStateForReset()
            : null;

        const wantMount = cfg.mountWorkspace !== false;
        let baseFs = null;

        if (typeof MountableFs === 'function' && typeof InMemoryFs === 'function') {
            baseFs = new InMemoryFs();
            wsMount = createLazyWorkspaceMount(InMemoryFs, wantMount);
            rootFs = new MountableFs({
                base: baseFs,
                mounts: [{ mountPoint: '/workspace', filesystem: wsMount.fs }]
            });
            runtimeMeta.mountMode = wantMount
                ? 'MountableFs (/workspace -> lazy Ion bridge, /tmp -> scratch)'
                : 'MountableFs (/workspace -> scratch InMemoryFs)';
        } else {
            wsMount = createLazyWorkspaceMount(InMemoryFs, false);
            rootFs = wsMount.fs;
            await ensureDir(rootFs, '/workspace');
            runtimeMeta.mountMode = 'InMemoryFs (MountableFs unavailable)';
        }
        await ensureDir(baseFs || rootFs, '/tmp');
        await ensureDir(baseFs || rootFs, '/home/user');

        if (wantMount && Array.isArray(initialManifest) && initialManifest.length > 0) {
            await wsMount.syncManifest(initialManifest);
        }

        // Hydrate or preserve .git partition
        gitCmd = null;
        if (savedGitState) {
            await wsMount.restoreGitStateFromReset(savedGitState);
        } else if (gitInitData && typeof gitInitData === 'object') {
            runtimeMeta.gitBacking = gitInitData.backing || 'disabled';
            runtimeMeta.gitBlockedReason = gitInitData.blockedReason || null;
            runtimeMeta.gitReadOnly = !!gitInitData.readOnly;
            if (gitInitData.backing === 'workspace' && gitInitData.manifest) {
                await wsMount.syncGitManifest(gitInitData.manifest);
            } else if (gitInitData.backing === 'virtual' && gitInitData.snapshot) {
                await wsMount.hydrateGitVirtual(gitInitData.snapshot);
            }
        }

        const customCommands = [];

        // Register just-git command when enabled and loaded
        if (cfg.enableGit !== false && gitApi && typeof gitApi.createGit === 'function') {
            const disabledList = String(cfg.gitDisabledCommands ?? 'push,pull,fetch,clone,remote')
                .split(/[,\s]+/)
                .map(s => s.trim())
                .filter(Boolean);
            gitCmd = gitApi.createGit({
                fs: rootFs,
                cwd: '/workspace',
                identity: {
                    name: cfg.gitAuthorName || 'Ion Agent',
                    email: cfg.gitAuthorEmail || 'agent@ion.local',
                    locked: false
                },
                disabled: disabledList,
                network: false,
                hooks: buildGitHooks(cfg)
            });
            customCommands.push(gitCmd);
        }

        if (typeof defineCommand === 'function') {
            customCommands.push(defineCommand('__ion_track_cwd', async (args, ctx) => {
                if (ctx && typeof ctx.cwd === 'string') trackedCwd = ctx.cwd;
                const code = parseInt(args[0], 10);
                return { stdout: '', stderr: '', exitCode: Number.isFinite(code) ? code : 0 };
            }));

            customCommands.push(defineCommand('ion-info', async (_args, ctx) => {
                const st = wsMount ? wsMount.getStatus() : null;
                const gst = wsMount ? wsMount.getGitStatus() : null;
                const lines = [
                    `runtime: just-bash@${runtimeMeta.version}`,
                    `source: ${runtimeMeta.loadedVia}`,
                    `cwd: ${ctx && ctx.cwd ? ctx.cwd : currentCwd}`,
                    `mode: ${activeMode}`,
                    `profile: ${runtimeMeta.limitProfile}`,
                    `network: ${runtimeMeta.allowNetwork ? 'enabled' : 'disabled'}`,
                    `mount: ${runtimeMeta.mountMode}`,
                    `syncMode: ${runtimeMeta.syncMode}`
                ];
                if (st && st.enabled) {
                    lines.push(
                        `workspace: ${st.hostKnownCount} host files (${st.lazyCount} lazy, ${st.materializedCount} cached)`,
                        `dirty: ${st.created.length} created, ${st.modified.length} modified, ${st.deleted.length} deleted`
                    );
                }
                if (!runtimeMeta.gitEnabled) {
                    lines.push('git: disabled in settings');
                } else if (runtimeMeta.gitError) {
                    lines.push(`git: unavailable (${runtimeMeta.gitError})`);
                } else {
                    const backingLabel = runtimeMeta.gitBacking === 'workspace'
                        ? 'workspace (.git on disk)'
                        : runtimeMeta.gitBacking === 'virtual'
                            ? 'virtual (IndexedDB, isolated from disk)'
                            : runtimeMeta.gitBacking === 'memory'
                                ? 'memory (ephemeral)'
                                : runtimeMeta.gitBacking;
                    lines.push(`git: just-git@${runtimeMeta.gitVersion} | storage: ${runtimeMeta.gitStorage} | backing: ${backingLabel}`);
                    if (runtimeMeta.gitBlockedReason) {
                        lines.push(`git warning: ${runtimeMeta.gitBlockedReason}`);
                    } else if (gst) {
                        lines.push(`git state: ${gst.active ? 'repo active' : 'no repo yet'} (${gst.knownCount} known, ${gst.lazyCount} lazy, ${gst.dirtyTotal} dirty)`);
                    }
                }
                return { stdout: lines.join('\n') + '\n', stderr: '', exitCode: 0 };
            }));
        }

        const baseOpts = {
            fs: rootFs,
            cwd: '/workspace',
            env: {
                HOME: '/home/user',
                PWD: '/workspace',
                TERM: 'xterm-256color',
                ION_SANDBOX: 'just-bash'
            },
            customCommands,
            executionLimits: {
                maxExecutionTimeMs: (cfg.timeoutSec || 30) * 1000
            }
        };
        const netOpt = buildNetworkOption(cfg);
        if (netOpt) baseOpts.network = netOpt;
        if (cfg.limitProfile) baseOpts.executionLimitProfile = cfg.limitProfile;

        try {
            bash = new Bash(baseOpts);
        } catch (err) {
            if (baseOpts.executionLimitProfile && /executionLimitProfile|profile/i.test(String(err && err.message || err))) {
                delete baseOpts.executionLimitProfile;
                bash = new Bash(baseOpts);
            } else {
                throw err;
            }
        }
    }

    async function writeVirtualFile(fs, absPath, content) {
        await ensureDir(fs, parentDir(absPath));
        if (typeof fs.writeFile === 'function') {
            await fs.writeFile(absPath, content);
            return;
        }
        throw new Error('Virtual filesystem does not expose writeFile().');
    }

    async function walkFs(fs, dirPath, maxEntries, out) {
        if (out.length >= maxEntries) return;
        let entries;
        try {
            entries = await fs.readdir(dirPath);
        } catch (_) {
            return;
        }
        if (!Array.isArray(entries)) return;
        entries.sort((a, b) => {
            const na = typeof a === 'string' ? a : (a && a.name) || '';
            const nb = typeof b === 'string' ? b : (b && b.name) || '';
            return na.localeCompare(nb);
        });
        for (const entry of entries) {
            if (out.length >= maxEntries) break;
            const name = typeof entry === 'string' ? entry : (entry && entry.name);
            if (!name || name === '.' || name === '..') continue;
            if (name === '.git' && (dirPath === '/workspace' || dirPath === '/')) continue;
            const full = dirPath === '/' ? `/${name}` : `${dirPath}/${name}`;
            let isDir = false;
            let size = 0;
            try {
                const st = await fs.lstat(full);
                isDir = typeof st.isDirectory === 'function' ? st.isDirectory() : !!(st && st.isDirectory);
                size = typeof st.size === 'number' ? st.size : 0;
            } catch (_) {
                if (entry && typeof entry === 'object') {
                    isDir = typeof entry.isDirectory === 'function' ? entry.isDirectory() : !!entry.isDirectory;
                }
            }
            if (isDir) {
                await walkFs(fs, full, maxEntries, out);
            } else {
                out.push({ path: full, size });
            }
        }
    }

    function makeGitCommandContext() {
        return {
            fs: rootFs,
            cwd: '/workspace',
            env: new Map([
                ['HOME', '/home/user'],
                ['PWD', '/workspace']
            ]),
            stdin: ''
        };
    }

    async function runGitArgs(rawArgs) {
        if (!gitCmd) {
            throw new Error(runtimeMeta.gitError || 'just-git is disabled or unavailable in this sandbox.');
        }
        return await gitCmd.execute(rawArgs, makeGitCommandContext());
    }

    async function handleInit(m) {
        if (m.mode) activeMode = m.mode;
        const loaded = await loadJustBash(m.cfg);
        modApi = loaded.mod;

        gitApi = null;
        gitRepoApi = null;
        let gitLoadedVia = '';
        let gitError = null;
        if (m.cfg.enableGit !== false) {
            try {
                const gLoaded = await loadJustGit(m.cfg);
                gitApi = gLoaded.mod;
                gitRepoApi = gLoaded.repoMod;
                gitLoadedVia = gLoaded.loadedVia;
            } catch (gErr) {
                gitError = gErr && gErr.message ? gErr.message : String(gErr);
            }
        }

        runtimeMeta = {
            version: m.cfg.version || '3.6.0',
            loadedVia: loaded.loadedVia,
            limitProfile: m.cfg.limitProfile || 'normal',
            allowNetwork: !!m.cfg.allowNetwork,
            mountWorkspace: m.cfg.mountWorkspace !== false,
            mountMode: 'initializing',
            syncMode: m.cfg.syncMode || 'auto',
            gitEnabled: m.cfg.enableGit !== false,
            gitVersion: m.cfg.gitVersion || '1.10.0',
            gitLoadedVia,
            gitStorage: m.cfg.gitStorage || 'auto',
            gitBacking: m.gitInit ? m.gitInit.backing : 'disabled',
            gitBlockedReason: m.gitInit ? m.gitInit.blockedReason : null,
            gitReadOnly: !!(m.gitInit && m.gitInit.readOnly),
            gitError,
            wsKey: m.cfg.wsKey || ''
        };

        post({ type: 'status', text: 'Mounting lazy workspace (/workspace) via MountableFs...' });
        await createSandbox(m.cfg, m.manifest, m.gitInit);
        return { ...runtimeMeta, cwd: currentCwd };
    }

    async function handleExec(m) {
        if (m.mode) activeMode = m.mode;
        runtimeMeta.syncMode = (m.cfg && m.cfg.syncMode) || runtimeMeta.syncMode;
        if (m.gitInit && typeof m.gitInit.readOnly === 'boolean') {
            runtimeMeta.gitReadOnly = m.gitInit.readOnly;
        }

        if (m.reset) {
            post({ type: 'status', text: 'Resetting virtual sandbox and remounting /workspace...' });
            await createSandbox(m.cfg, m.manifest, m.gitInit);
        } else {
            if (wsMount && Array.isArray(m.manifest)) {
                await wsMount.syncManifest(m.manifest);
            }
            if (wsMount && m.gitManifest) {
                await wsMount.syncGitManifest(m.gitManifest);
            }
        }

        if (wsMount) wsMount.resetExecCounters();

        const explicitCwd = typeof m.cwd === 'string' && m.cwd.trim() !== '';
        const runCwd = explicitCwd ? normalizePath(m.cwd, currentCwd) : currentCwd;

        if (m.files && typeof m.files === 'object') {
            const entries = Object.entries(m.files);
            if (entries.length) {
                post({ type: 'status', text: `Writing ${entries.length} virtual file(s)...` });
                for (const [fp, content] of entries) {
                    const abs = normalizePath(fp, runCwd);
                    await writeVirtualFile(rootFs, abs, content);
                }
            }
        }

        const rawCmd = typeof m.command === 'string' ? m.command : '';
        let stdout = '';
        let stderr = '';
        let exitCode = 0;
        let timedOut = false;

        if (rawCmd.trim()) {
            const useCwdTracker = !!m.persistCwd && typeof modApi.defineCommand === 'function' && !/\\\s*$/.test(rawCmd);
            const script = useCwdTracker ? `${rawCmd}\n__ion_track_cwd $?` : rawCmd;
            trackedCwd = null;

            const execOpts = { cwd: runCwd };
            if (m.env && typeof m.env === 'object' && Object.keys(m.env).length) execOpts.env = m.env;
            if (typeof m.stdin === 'string' && m.stdin.length > 0) execOpts.stdin = m.stdin;

            const timeoutMs = Math.max(1000, (m.timeoutSec || 30) * 1000);
            const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            let timer = null;
            if (controller) {
                execOpts.signal = controller.signal;
                timer = setTimeout(() => {
                    timedOut = true;
                    try { controller.abort(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s`)); } catch (_) { /* ignore */ }
                }, timeoutMs);
            }

            post({ type: 'status', text: 'Running command in just-bash...' });
            const netGuard = m.cfg && m.cfg.allowNetwork ? null : blockNetwork();
            let res;
            try {
                res = await bash.exec(script, execOpts);
            } finally {
                if (timer) clearTimeout(timer);
                if (netGuard) netGuard.restore();
            }

            if (!explicitCwd && trackedCwd) currentCwd = trackedCwd;
            stdout = typeof res.stdout === 'string' ? res.stdout : String(res.stdout || '');
            stderr = typeof res.stderr === 'string' ? res.stderr : String(res.stderr || '');
            if (useCwdTracker && stderr) {
                stderr = stderr.replace(/^\++ __ion_track_cwd \d+\r?\n?/gm, '');
            }
            exitCode = typeof res.exitCode === 'number' ? res.exitCode : 0;
        }

        const wsStatus = wsMount ? wsMount.getStatus() : null;
        const gitStatus = wsMount ? wsMount.getGitStatus() : null;
        return {
            stdout,
            stderr,
            exitCode,
            cwd: currentCwd,
            runCwd,
            timedOut,
            seeded: m.files ? Object.keys(m.files).length : 0,
            wasReset: !!m.reset,
            wsStatus,
            gitStatus
        };
    }

    async function handleGitOp(m) {
        if (m.mode) activeMode = m.mode;
        if (typeof m.readOnly === 'boolean') runtimeMeta.gitReadOnly = m.readOnly;
        if (wsMount && Array.isArray(m.manifest)) {
            await wsMount.syncManifest(m.manifest);
        }
        if (wsMount && m.gitManifest) {
            await wsMount.syncGitManifest(m.gitManifest);
        }
        if (wsMount) wsMount.resetExecCounters();

        const action = String(m.action || 'status').toLowerCase();
        if (!runtimeMeta.gitEnabled) {
            throw new Error('Git is disabled in bash_run settings (enableGit: false).');
        }
        if (runtimeMeta.gitBacking === 'blocked') {
            return {
                ok: false,
                action,
                exitCode: 1,
                stdout: '',
                stderr: runtimeMeta.gitBlockedReason || 'Git repository binding is blocked.',
                gitMeta: { ...runtimeMeta },
                gitStatus: wsMount ? wsMount.getGitStatus() : null,
                wsStatus: wsMount ? wsMount.getStatus() : null
            };
        }
        if (!gitCmd) {
            throw new Error(runtimeMeta.gitError || 'just-git failed to load.');
        }

        const getHeadInfo = async () => {
            try {
                const repo = await gitCmd.findRepo({ fs: rootFs, cwd: '/workspace' });
                if (!repo) return { hasRepo: false, head: null, repo: null };
                let head = null;
                if (gitRepoApi && typeof gitRepoApi.readHead === 'function') {
                    head = await gitRepoApi.readHead(repo);
                }
                return { hasRepo: true, head, repo };
            } catch (_) {
                return { hasRepo: false, head: null, repo: null };
            }
        };

        if (action === 'init') {
            const res = await runGitArgs(['init']);
            const info = await getHeadInfo();
            return {
                ok: res.exitCode === 0,
                action,
                hasRepo: info.hasRepo,
                head: info.head,
                stdout: res.stdout,
                stderr: res.stderr,
                exitCode: res.exitCode,
                gitMeta: { ...runtimeMeta },
                gitStatus: wsMount ? wsMount.getGitStatus() : null,
                wsStatus: wsMount ? wsMount.getStatus() : null
            };
        }

        const infoBefore = await getHeadInfo();
        if (!infoBefore.hasRepo) {
            return {
                ok: false,
                action,
                hasRepo: false,
                head: null,
                stdout: '',
                stderr: `No git repository found in /workspace (backing: ${runtimeMeta.gitBacking}). Run init first.`,
                exitCode: 128,
                gitMeta: { ...runtimeMeta },
                gitStatus: wsMount ? wsMount.getGitStatus() : null,
                wsStatus: wsMount ? wsMount.getStatus() : null
            };
        }

        if (action === 'status') {
            const por = await runGitArgs(['status', '--porcelain=v1', '-b', '-uall']);
            const full = await runGitArgs(['status']);
            return {
                ok: por.exitCode === 0,
                action,
                hasRepo: true,
                head: infoBefore.head,
                porcelain: por.stdout,
                stdout: full.stdout || por.stdout,
                stderr: full.stderr || por.stderr,
                exitCode: por.exitCode,
                gitMeta: { ...runtimeMeta },
                gitStatus: wsMount ? wsMount.getGitStatus() : null,
                wsStatus: wsMount ? wsMount.getStatus() : null
            };
        }

        if (action === 'commit') {
            const message = String(m.message || '').trim();
            if (!message) {
                return {
                    ok: false,
                    action,
                    hasRepo: true,
                    head: infoBefore.head,
                    stdout: '',
                    stderr: 'Commit message is required.',
                    exitCode: 1,
                    gitMeta: { ...runtimeMeta },
                    gitStatus: wsMount ? wsMount.getGitStatus() : null,
                    wsStatus: wsMount ? wsMount.getStatus() : null
                };
            }

            const sanitizeCliPath = (p) => {
                const rel = String(p || '').replace(/\\/g, '/').replace(/^\/workspace\//, '').replace(/^\/+/, '');
                if (!rel) return '';
                return rel.startsWith('-') ? `./${rel}` : rel;
            };

            const stagePathsSafely = async (pathsToStage) => {
                const existing = [];
                const deleted = [];
                for (const rawP of pathsToStage) {
                    const clean = sanitizeCliPath(rawP);
                    if (!clean) continue;
                    const abs = normalizePath(clean, '/workspace');
                    let exists = false;
                    try { exists = await rootFs.exists(abs); } catch (_) { exists = false; }
                    if (exists) existing.push(clean);
                    else deleted.push(clean);
                }
                if (existing.length > 0) {
                    // Omit '--' because just-git's `git add` only consumes positional path arguments.
                    const addRes = await runGitArgs(['add', ...existing]);
                    if (addRes.exitCode !== 0) return addRes;
                }
                if (deleted.length > 0) {
                    const rmRes = await runGitArgs(['rm', '--cached', ...deleted]);
                    if (rmRes.exitCode !== 0) {
                        const addDelRes = await runGitArgs(['add', ...deleted]);
                        if (addDelRes.exitCode !== 0) return addDelRes;
                    }
                }
                return { exitCode: 0, stdout: '', stderr: '' };
            };

            const explicitPaths = Array.isArray(m.paths)
                ? m.paths.map(p => String(p || '').replace(/\\/g, '/').replace(/^\/workspace\//, '').replace(/^\/+/, '')).filter(Boolean)
                : [];
            const stagedPaths = [];
            const skippedHidden = [];

            if (explicitPaths.length > 0) {
                const addRes = await stagePathsSafely(explicitPaths);
                if (addRes.exitCode !== 0) {
                    return {
                        ok: false,
                        action,
                        hasRepo: true,
                        head: infoBefore.head,
                        stdout: addRes.stdout,
                        stderr: addRes.stderr || 'Failed to stage specified paths.',
                        exitCode: addRes.exitCode,
                        gitMeta: { ...runtimeMeta },
                        gitStatus: wsMount ? wsMount.getGitStatus() : null,
                        wsStatus: wsMount ? wsMount.getStatus() : null
                    };
                }
                stagedPaths.push(...explicitPaths);
            } else {
                // Safe auto-stage: list individual files (-uall) and stage only visible, non-secret changes
                const por = await runGitArgs(['status', '--porcelain=v1', '-uall']);
                const toAdd = [];
                const alreadyStaged = [];
                for (const rawLine of String(por.stdout || '').split(/\r?\n/)) {
                    if (rawLine.length < 4) continue;
                    const x = rawLine[0];
                    const y = rawLine[1];
                    let fp = rawLine.slice(3).trim();
                    const arrowIdx = fp.indexOf(' -> ');
                    if (arrowIdx !== -1) fp = fp.slice(arrowIdx + 4).trim();
                    if ((fp.startsWith('"') && fp.endsWith('"'))) {
                        fp = fp.slice(1, -1);
                    }
                    if (!fp) continue;
                    if (x !== ' ' && x !== '?') alreadyStaged.push(fp);

                    if (y === 'M' || y === 'A' || y === '?' || (x === '?' && y === '?')) {
                        if (isSecretGitPath(fp) || isIonHiddenOrIgnoredPath(fp)) {
                            skippedHidden.push(fp);
                        } else {
                            toAdd.push(fp);
                        }
                    } else if (y === 'D') {
                        const everSeen = wsMount ? wsMount.wasEverKnown(fp) : false;
                        if (everSeen && !isIonHiddenOrIgnoredPath(fp)) {
                            toAdd.push(fp);
                        } else {
                            skippedHidden.push(fp);
                        }
                    }
                }

                if (toAdd.length > 0) {
                    const addRes = await stagePathsSafely(toAdd);
                    if (addRes.exitCode !== 0) {
                        return {
                            ok: false,
                            action,
                            hasRepo: true,
                            head: infoBefore.head,
                            stdout: addRes.stdout,
                            stderr: addRes.stderr || 'Failed to stage workspace changes.',
                            exitCode: addRes.exitCode,
                            gitMeta: { ...runtimeMeta },
                            gitStatus: wsMount ? wsMount.getGitStatus() : null,
                            wsStatus: wsMount ? wsMount.getStatus() : null
                        };
                    }
                    stagedPaths.push(...toAdd);
                } else if (alreadyStaged.length === 0) {
                    return {
                        ok: false,
                        action,
                        hasRepo: true,
                        head: infoBefore.head,
                        skippedHidden,
                        stdout: '',
                        stderr: 'Nothing to commit (working tree clean or only hidden/protected files differ).',
                        exitCode: 1,
                        gitMeta: { ...runtimeMeta },
                        gitStatus: wsMount ? wsMount.getGitStatus() : null,
                        wsStatus: wsMount ? wsMount.getStatus() : null
                    };
                } else {
                    stagedPaths.push(...alreadyStaged);
                }
            }

            const commitRes = await runGitArgs(['commit', '-m', message]);
            const infoAfter = await getHeadInfo();
            return {
                ok: commitRes.exitCode === 0,
                action,
                hasRepo: true,
                head: infoAfter.head,
                stagedPaths,
                skippedHidden,
                stdout: commitRes.stdout,
                stderr: commitRes.stderr,
                exitCode: commitRes.exitCode,
                gitMeta: { ...runtimeMeta },
                gitStatus: wsMount ? wsMount.getGitStatus() : null,
                wsStatus: wsMount ? wsMount.getStatus() : null
            };
        }

        if (action === 'log') {
            const limit = Math.min(Math.max(1, Number(m.limit) || 15), 100);
            const targetRef = m.ref || m.target || 'HEAD';
            const paths = Array.isArray(m.paths) ? m.paths.filter(Boolean).map(String) : [];
            const commits = [];

            if (!m.ref && !m.target && infoBefore.head && !infoBefore.head.hash) {
                return {
                    ok: true,
                    action,
                    hasRepo: true,
                    head: infoBefore.head,
                    commits: [],
                    stdout: `(no commits yet on ${infoBefore.head.branch || 'HEAD'})`,
                    stderr: '',
                    exitCode: 0,
                    gitMeta: { ...runtimeMeta },
                    gitStatus: wsMount ? wsMount.getGitStatus() : null,
                    wsStatus: wsMount ? wsMount.getStatus() : null
                };
            }

            if (gitRepoApi && typeof gitRepoApi.walkCommitHistory === 'function' && infoBefore.repo) {
                try {
                    const startHash = typeof gitRepoApi.revParse === 'function'
                        ? await gitRepoApi.revParse(infoBefore.repo, String(targetRef))
                        : (infoBefore.head ? infoBefore.head.hash : null);
                    if (startHash) {
                        const walkOpts = { limit };
                        if (paths.length) walkOpts.paths = paths;
                        for await (const c of gitRepoApi.walkCommitHistory(infoBefore.repo, startHash, walkOpts)) {
                            const subject = String(c.message || '').split(/\r?\n/)[0] || '';
                            commits.push({
                                hash: c.hash,
                                shortHash: c.hash.slice(0, 7),
                                subject,
                                message: c.message,
                                authorName: c.author ? c.author.name : '',
                                authorEmail: c.author ? c.author.email : '',
                                timestamp: c.author ? c.author.timestamp : 0,
                                parents: c.parents || []
                            });
                        }
                    }
                } catch (_) { /* fall back to CLI log */ }
            }

            const args = ['log', '-n', String(limit), '--oneline'];
            if (m.ref || m.target) args.push(String(m.ref || m.target));
            if (paths.length) args.push('--', ...paths);
            const res = await runGitArgs(args);

            return {
                ok: res.exitCode === 0,
                action,
                hasRepo: true,
                head: infoBefore.head,
                commits,
                stdout: res.stdout,
                stderr: res.stderr,
                exitCode: res.exitCode,
                gitMeta: { ...runtimeMeta },
                gitStatus: wsMount ? wsMount.getGitStatus() : null,
                wsStatus: wsMount ? wsMount.getStatus() : null
            };
        }

        if (action === 'diff') {
            const args = ['diff'];
            if (m.staged) args.push('--staged');
            if (m.ref) args.push(String(m.ref));
            if (m.target) args.push(String(m.target));
            const paths = Array.isArray(m.paths) ? m.paths.filter(Boolean).map(String) : [];
            if (paths.length) args.push('--', ...paths);
            const res = await runGitArgs(args);
            return {
                ok: res.exitCode === 0,
                action,
                hasRepo: true,
                head: infoBefore.head,
                staged: !!m.staged,
                stdout: res.stdout,
                stderr: res.stderr,
                exitCode: res.exitCode,
                gitMeta: { ...runtimeMeta },
                gitStatus: wsMount ? wsMount.getGitStatus() : null,
                wsStatus: wsMount ? wsMount.getStatus() : null
            };
        }

        if (action === 'show') {
            const ref = String(m.ref || m.target || 'HEAD');
            const res = await runGitArgs(['show', ref]);
            return {
                ok: res.exitCode === 0,
                action,
                hasRepo: true,
                head: infoBefore.head,
                ref,
                stdout: res.stdout,
                stderr: res.stderr,
                exitCode: res.exitCode,
                gitMeta: { ...runtimeMeta },
                gitStatus: wsMount ? wsMount.getGitStatus() : null,
                wsStatus: wsMount ? wsMount.getStatus() : null
            };
        }

        if (action === 'branch') {
            const name = String(m.target || m.ref || '').trim();
            let res;
            if (m.create && name) {
                res = m.checkout
                    ? await runGitArgs(['checkout', '-b', name])
                    : await runGitArgs(['branch', name]);
            } else if (m.checkout && name) {
                res = await runGitArgs(['checkout', name]);
            } else {
                res = await runGitArgs(['branch', '-v']);
            }
            const infoAfter = await getHeadInfo();
            let branches = [];
            if (gitRepoApi && typeof gitRepoApi.listBranches === 'function' && infoAfter.repo) {
                try {
                    const refs = await gitRepoApi.listBranches(infoAfter.repo);
                    branches = refs.map(r => ({
                        name: r.name.replace(/^refs\/heads\//, ''),
                        ref: r.name,
                        hash: r.hash,
                        current: !!(infoAfter.head && infoAfter.head.ref === r.name)
                    }));
                } catch (_) { /* ignore */ }
            }
            return {
                ok: res.exitCode === 0,
                action,
                hasRepo: true,
                head: infoAfter.head,
                branches,
                stdout: res.stdout,
                stderr: res.stderr,
                exitCode: res.exitCode,
                gitMeta: { ...runtimeMeta },
                gitStatus: wsMount ? wsMount.getGitStatus() : null,
                wsStatus: wsMount ? wsMount.getStatus() : null
            };
        }

        if (action === 'restore') {
            const paths = Array.isArray(m.paths) ? m.paths.filter(Boolean).map(String) : [];
            if (!paths.length && !m.staged) {
                return {
                    ok: false,
                    action,
                    hasRepo: true,
                    head: infoBefore.head,
                    stdout: '',
                    stderr: 'Explicit paths are required for working-tree restore (pass staged: true to unstage).',
                    exitCode: 1,
                    gitMeta: { ...runtimeMeta },
                    gitStatus: wsMount ? wsMount.getGitStatus() : null,
                    wsStatus: wsMount ? wsMount.getStatus() : null
                };
            }
            const args = ['restore'];
            if (m.staged) args.push('--staged');
            if (m.ref || m.target) args.push(`--source=${String(m.ref || m.target)}`);
            args.push('--', ...(paths.length ? paths : ['.']));
            const res = await runGitArgs(args);
            return {
                ok: res.exitCode === 0,
                action,
                hasRepo: true,
                head: infoBefore.head,
                stdout: res.stdout,
                stderr: res.stderr,
                exitCode: res.exitCode,
                gitMeta: { ...runtimeMeta },
                gitStatus: wsMount ? wsMount.getGitStatus() : null,
                wsStatus: wsMount ? wsMount.getStatus() : null
            };
        }

        if (action === 'revert') {
            const ref = String(m.ref || m.target || '').trim();
            if (!ref) {
                return {
                    ok: false,
                    action,
                    hasRepo: true,
                    head: infoBefore.head,
                    stdout: '',
                    stderr: 'Target commit ref is required for revert.',
                    exitCode: 1,
                    gitMeta: { ...runtimeMeta },
                    gitStatus: wsMount ? wsMount.getGitStatus() : null,
                    wsStatus: wsMount ? wsMount.getStatus() : null
                };
            }
            const res = await runGitArgs(['revert', ref]);
            const infoAfter = await getHeadInfo();
            return {
                ok: res.exitCode === 0,
                action,
                hasRepo: true,
                head: infoAfter.head,
                stdout: res.stdout,
                stderr: res.stderr,
                exitCode: res.exitCode,
                gitMeta: { ...runtimeMeta },
                gitStatus: wsMount ? wsMount.getGitStatus() : null,
                wsStatus: wsMount ? wsMount.getStatus() : null
            };
        }

        throw new Error(`Unknown gitOp action: ${action}`);
    }

    async function handleFsOp(m) {
        if (!rootFs) throw new Error('Virtual filesystem is not initialized.');
        const op = m.op;

        if (op === 'status') {
            return {
                ok: true,
                cwd: currentCwd,
                runtime: { ...runtimeMeta },
                workspace: wsMount ? wsMount.getStatus() : null,
                git: wsMount ? wsMount.getGitStatus() : null
            };
        }

        if (op === 'refresh') {
            if (!wsMount) return { ok: true, added: 0, removed: 0, invalidated: 0, workspace: null };
            const diff = await wsMount.syncManifest(m.manifest || []);
            if (m.gitManifest) await wsMount.syncGitManifest(m.gitManifest);
            return { ok: true, ...diff, cwd: currentCwd, workspace: wsMount.getStatus(), git: wsMount.getGitStatus() };
        }

        if (op === 'reset') {
            await createSandbox(m.cfg, m.manifest, m.gitInit, { preserveGit: !!m.preserveGit });
            return {
                ok: true,
                cwd: currentCwd,
                workspace: wsMount ? wsMount.getStatus() : null,
                git: wsMount ? wsMount.getGitStatus() : null
            };
        }

        if (op === 'unstagePaths') {
            const paths = Array.isArray(m.paths)
                ? m.paths.map(p => String(p || '').replace(/\\/g, '/').replace(/^\/workspace\//, '').replace(/^\/+/, '')).filter(Boolean)
                : [];
            if (gitCmd && wsMount && wsMount.getGitStatus().active && paths.length > 0) {
                for (const fp of paths) {
                    const cliPath = fp.startsWith('-') ? `./${fp}` : fp;
                    try {
                        const r1 = await runGitArgs(['restore', '--staged', '--', cliPath]);
                        if (r1.exitCode !== 0) {
                            await runGitArgs(['rm', '--cached', cliPath]);
                        }
                    } catch (_) { /* best-effort cleanup */ }
                }
            }
            return { ok: true, git: wsMount ? wsMount.getGitStatus() : null };
        }

        if (op === 'exportDirty') {
            if (!wsMount) return { ok: true, writes: [], deletes: [] };
            const exported = await wsMount.exportDirty(m.paths, !!m.pendingOnly);
            return { ok: true, ...exported };
        }

        if (op === 'markSynced') {
            if (wsMount) await wsMount.markSynced(m.syncedWrites, m.syncedDeletes, m.attemptedPaths);
            return { ok: true, workspace: wsMount ? wsMount.getStatus() : null };
        }

        if (op === 'discard') {
            if (!wsMount) return { ok: true, reverted: [], removedNew: [] };
            const res = await wsMount.discardDirty(m.paths);
            return { ok: true, ...res, workspace: wsMount ? wsMount.getStatus() : null };
        }

        if (op === 'exportGitDirty') {
            if (!wsMount) return { ok: true, writes: [], deletes: [] };
            const exported = await wsMount.exportGitDirty();
            return { ok: true, ...exported };
        }

        if (op === 'exportGitSnapshot') {
            if (!wsMount) return { ok: true, files: [] };
            const snap = await wsMount.exportGitSnapshot();
            return { ok: true, ...snap };
        }

        if (op === 'markGitSynced') {
            if (wsMount) {
                wsMount.markGitSynced(m.writtenPaths, m.deletedPaths, {
                    clearAllDirty: !!m.clearAllDirty,
                    invalidateConfig: !!m.invalidateConfig
                });
            }
            return { ok: true, git: wsMount ? wsMount.getGitStatus() : null };
        }

        if (op === 'discardGitDirty') {
            const reverted = wsMount ? await wsMount.discardGitDirty() : [];
            return { ok: true, reverted, git: wsMount ? wsMount.getGitStatus() : null };
        }

        if (op === 'list') {
            const target = normalizePath(m.path || '/workspace', currentCwd);
            const maxEntries = Math.min(Math.max(1, Number(m.maxEntries) || 500), 5000);
            const items = [];
            await walkFs(rootFs, target, maxEntries, items);
            return { ok: true, root: target, cwd: currentCwd, files: items, truncated: items.length >= maxEntries };
        }

        if (op === 'read') {
            const abs = normalizePath(m.path, currentCwd);
            let text;
            if (typeof rootFs.readFile === 'function') {
                const raw = await rootFs.readFile(abs);
                text = raw instanceof Uint8Array ? new TextDecoder('utf-8').decode(raw) : String(raw);
            } else {
                const r = await bash.exec('cat', { args: [abs] });
                if (r.exitCode !== 0) throw new Error(r.stderr || `Failed to read ${abs}`);
                text = r.stdout;
            }
            return { ok: true, path: abs, content: text };
        }

        if (op === 'write') {
            const abs = normalizePath(m.path, currentCwd);
            await writeVirtualFile(rootFs, abs, m.content);
            const bytes = m.content instanceof Uint8Array
                ? m.content.byteLength
                : new TextEncoder().encode(String(m.content || '')).byteLength;
            return { ok: true, path: abs, bytes, workspace: wsMount ? wsMount.getStatus() : null };
        }

        if (op === 'delete') {
            const abs = normalizePath(m.path, currentCwd);
            if (abs === '/' || abs === '/workspace') {
                throw new Error(`Refusing to delete protected virtual directory '${abs}'. Use reset instead.`);
            }
            if (typeof rootFs.rm === 'function') {
                await rootFs.rm(abs, { recursive: !!m.recursive, force: false });
            } else {
                const args = m.recursive ? ['-r', abs] : [abs];
                const r = await bash.exec('rm', { args });
                if (r.exitCode !== 0) throw new Error(r.stderr || `Failed to delete ${abs}`);
            }
            return { ok: true, path: abs, workspace: wsMount ? wsMount.getStatus() : null };
        }

        throw new Error(`Unknown fsOp: ${op}`);
    }

    self.onmessage = async (e) => {
        const m = e.data;
        if (!m) return;

        if (m.type === 'host_rpc_res') {
            const p = pendingRpcs.get(m.rpcId);
            if (p) {
                pendingRpcs.delete(m.rpcId);
                if (m.ok) p.resolve(m.result);
                else p.reject(new Error(m.error || 'Host RPC failed'));
            }
            return;
        }

        try {
            if (m.type === 'init') {
                post({ id: m.id, type: 'ready', info: await handleInit(m) });
            } else if (m.type === 'exec') {
                post({ id: m.id, type: 'result', data: await handleExec(m) });
            } else if (m.type === 'gitOp') {
                post({ id: m.id, type: 'result', data: await handleGitOp(m) });
            } else if (m.type === 'fsOp') {
                const data = await handleFsOp(m);
                let transfer = [];
                if ((m.op === 'exportDirty' || m.op === 'exportGitDirty') && Array.isArray(data.writes)) {
                    transfer = data.writes.filter(w => w.bytes instanceof Uint8Array).map(w => w.bytes.buffer);
                } else if (m.op === 'exportGitSnapshot' && Array.isArray(data.files)) {
                    transfer = data.files.filter(f => f.bytes instanceof Uint8Array).map(f => f.bytes.buffer);
                }
                post({ id: m.id, type: 'result', data }, transfer);
            }
        } catch (err) {
            post({
                id: m.id,
                type: 'error',
                message: String((err && err.message) || err),
                stack: err && err.stack ? String(err.stack) : ''
            });
        }
    };
}

// --- Host-side workspace & git helpers (Tool Worker) -------------------------
async function listWorkspaceManifest(api) {
    if (typeof api?.listFiles !== 'function') return [];
    const all = await api.listFiles();
    if (!Array.isArray(all)) return [];
    return all.filter((p) => {
        if (typeof p !== 'string' || !p) return false;
        const dirs = p.split('/').slice(0, -1);
        return !dirs.some(seg => BASH_IGNORED_DIRS.has(seg));
    });
}

async function resolveGitInitState(cfg, api) {
    if (cfg.enableGit === false) {
        return { backing: 'disabled', blockedReason: null, readOnly: false, manifest: null, snapshot: null };
    }
    const mode = cfg.gitStorage || 'auto';
    if (mode === 'memory') {
        return { backing: 'memory', blockedReason: null, readOnly: false, manifest: null, snapshot: null };
    }
    if (typeof api?.gitStore !== 'function') {
        return {
            backing: 'memory',
            blockedReason: null,
            readOnly: false,
            manifest: null,
            snapshot: null
        };
    }

    const probe = await api.gitStore('probe');
    if (!probe || probe.error) {
        return {
            backing: 'blocked',
            blockedReason: (probe && probe.error) || 'Failed to probe host gitStore.',
            readOnly: false,
            manifest: null,
            snapshot: null
        };
    }

    if (mode === 'virtual') {
        const loaded = await api.gitStore('virtualLoad');
        return {
            backing: 'virtual',
            blockedReason: null,
            readOnly: !!probe.readOnly,
            manifest: null,
            snapshot: loaded && loaded.snapshot ? loaded.snapshot : null
        };
    }

    if (probe.exists && !probe.isDir) {
        return {
            backing: 'blocked',
            blockedReason: 'Workspace .git is a pointer file (worktree/submodule), which is not supported in auto/workspace mode to avoid split-brain state. Switch gitStorage to "virtual" in bash_run settings if you want an isolated IndexedDB repository.',
            readOnly: !!probe.readOnly,
            manifest: null,
            snapshot: null
        };
    }

    if (mode === 'workspace') {
        const manifest = probe.exists && probe.isDir ? await api.gitStore('manifest') : null;
        return {
            backing: 'workspace',
            blockedReason: null,
            readOnly: !!probe.readOnly,
            manifest: (manifest && !manifest.error) ? manifest : null,
            snapshot: null
        };
    }

    // auto mode: bind real .git/ directory if present; otherwise persist in IndexedDB (virtual)
    if (probe.exists && probe.isDir) {
        const manifest = await api.gitStore('manifest');
        return {
            backing: 'workspace',
            blockedReason: null,
            readOnly: !!probe.readOnly,
            manifest: (manifest && !manifest.error) ? manifest : null,
            snapshot: null
        };
    }

    const loaded = await api.gitStore('virtualLoad');
    return {
        backing: 'virtual',
        blockedReason: null,
        readOnly: !!probe.readOnly,
        manifest: null,
        snapshot: loaded && loaded.snapshot ? loaded.snapshot : null
    };
}

async function fetchWorkspaceGitManifestIfNeeded(st, api) {
    if (!st || !st.info || st.info.gitBacking !== 'workspace') return null;
    if (typeof api?.gitStore !== 'function') return null;
    try {
        const m = await api.gitStore('manifest');
        return (m && !m.error) ? m : null;
    } catch (_) {
        return null;
    }
}

async function syncGitToHost(st, api, gitStatus) {
    if (!st || !st.info) return { flushed: false, written: 0, deleted: 0, errors: [] };
    const backing = (gitStatus && gitStatus.backing) || st.info.gitBacking;
    if (backing !== 'workspace' && backing !== 'virtual') {
        return { flushed: false, written: 0, deleted: 0, errors: [] };
    }
    if (!gitStatus || !gitStatus.dirtyTotal) {
        return { flushed: false, written: 0, deleted: 0, errors: [] };
    }
    if (typeof api?.gitStore !== 'function') {
        return { flushed: false, written: 0, deleted: 0, errors: ['Host api.gitStore is unavailable.'] };
    }

    const errors = [];
    if (backing === 'workspace') {
        const expRes = await bashCall(
            st,
            { type: 'fsOp', cfg: st.cfg, op: 'exportGitDirty' },
            [],
            null,
            30000,
            'Exporting dirty .git files timed out.',
            api
        );
        const { writes = [], deletes = [] } = expRes.data || {};
        let writtenCount = 0;
        let deletedCount = 0;
        let configCreatedFromTemplate = false;

        if (writes.length > 0) {
            const wRes = await api.gitStore('writeBatch', { entries: writes });
            if (!wRes || wRes.error) {
                errors.push((wRes && wRes.error) || 'Failed to flush .git writes to workspace.');
                // Revert failed dirty .git entries so in-worker state stays aligned with disk
                try {
                    await bashCall(st, { type: 'fsOp', cfg: st.cfg, op: 'discardGitDirty' }, [], null, 15000, 'Reverting .git state timed out.', api);
                } catch (_) { /* ignore */ }
                return { flushed: false, written: 0, deleted: 0, errors };
            }
            writtenCount = typeof wRes.written === 'number' ? wRes.written : writes.length;
            configCreatedFromTemplate = !!wRes.configCreatedFromTemplate;
        }

        // Only delete removed .git entries after all object/ref writes succeeded
        if (deletes.length > 0) {
            const dRes = await api.gitStore('deleteBatch', { paths: deletes });
            if (!dRes || dRes.error) {
                errors.push((dRes && dRes.error) || 'Failed to delete removed .git entries.');
            } else {
                deletedCount = typeof dRes.deleted === 'number' ? dRes.deleted : deletes.length;
            }
        }

        const markRes = await bashCall(
            st,
            {
                type: 'fsOp',
                cfg: st.cfg,
                op: 'markGitSynced',
                writtenPaths: writes.map(w => w.path),
                deletedPaths: errors.length ? [] : deletes,
                invalidateConfig: configCreatedFromTemplate
            },
            [],
            null,
            15000,
            'Marking .git synced timed out.',
            api
        );
        return {
            flushed: true,
            backing: 'workspace',
            written: writtenCount,
            deleted: deletedCount,
            errors,
            gitStatus: markRes.data ? markRes.data.git : null
        };
    }

    // virtual mode -> save full snapshot to IndexedDB
    const snapRes = await bashCall(
        st,
        { type: 'fsOp', cfg: st.cfg, op: 'exportGitSnapshot' },
        [],
        null,
        30000,
        'Exporting virtual .git snapshot timed out.',
        api
    );
    const files = (snapRes.data && Array.isArray(snapRes.data.files)) ? snapRes.data.files : [];
    const saveRes = await api.gitStore('virtualSave', { files });
    if (!saveRes || saveRes.error) {
        errors.push((saveRes && saveRes.error) || 'Failed to persist virtual .git to IndexedDB.');
        return { flushed: false, backing: 'virtual', written: 0, deleted: 0, errors };
    }
    const markRes = await bashCall(
        st,
        { type: 'fsOp', cfg: st.cfg, op: 'markGitSynced', clearAllDirty: true },
        [],
        null,
        15000,
        'Marking virtual .git synced timed out.',
        api
    );
    return {
        flushed: true,
        backing: 'virtual',
        written: files.length,
        deleted: 0,
        errors,
        gitStatus: markRes.data ? markRes.data.git : null
    };
}

async function handleHostRpc(st, req) {
    const api = st.activeApi;
    const reply = (ok, resultOrErr, transfer) => {
        if (!st.alive) return;
        try {
            if (ok) {
                st.worker.postMessage({ type: 'host_rpc_res', rpcId: req.rpcId, ok: true, result: resultOrErr }, transfer || []);
            } else {
                st.worker.postMessage({ type: 'host_rpc_res', rpcId: req.rpcId, ok: false, error: String(resultOrErr) });
            }
        } catch (_) { /* worker terminated */ }
    };

    if (!api) {
        return reply(false, 'No active Ion tool API context for host_rpc.');
    }

    try {
        const method = req.method;
        const params = req.params || {};

        if (method === 'gitReadBytes') {
            if (typeof api.gitStore !== 'function') {
                return reply(false, 'Host api.gitStore is unavailable.');
            }
            const res = await api.gitStore('readBytes', { path: String(params.path || '') });
            if (!res || res.error || res.ok === false) {
                return reply(false, (res && res.error) || `Failed to read .git/${params.path}`);
            }
            const copy = new Uint8Array(res.bytes || []);
            return reply(
                true,
                { data: copy, size: typeof res.size === 'number' ? res.size : copy.byteLength, mtime: res.mtime ?? null },
                [copy.buffer]
            );
        }

        if (method === 'statFile') {
            const fp = String(params.path || '');
            let stat = null;
            if (typeof api.statFile === 'function') {
                stat = await api.statFile(fp);
            }
            if (!stat && typeof api.fileExists === 'function') {
                const exists = await api.fileExists(fp);
                if (exists) {
                    const isBinary = BASH_BINARY_EXT.test(fp) || (typeof api.isBinary === 'function' && await api.isBinary(fp));
                    stat = { size: 0, mtime: null, isBinary: !!isBinary };
                }
            }
            return reply(true, stat);
        }

        if (method === 'statFiles') {
            const paths = Array.isArray(params.paths) ? params.paths : [];
            const out = {};
            if (typeof api.statFile === 'function') {
                for (let i = 0; i < paths.length; i += 8) {
                    const batch = paths.slice(i, i + 8);
                    const results = await Promise.all(batch.map(p => api.statFile(p).catch(() => null)));
                    for (let j = 0; j < batch.length; j++) out[batch[j]] = results[j];
                }
            }
            return reply(true, out);
        }

        if (method === 'readFile') {
            const fp = String(params.path || '');
            let stat = null;
            if (typeof api.statFile === 'function') {
                try { stat = await api.statFile(fp); } catch (_) { stat = null; }
            }
            const binary = (stat && stat.isBinary)
                || BASH_BINARY_EXT.test(fp)
                || (typeof api.isBinary === 'function' && await api.isBinary(fp));

            if (binary && typeof api.readFileBytes === 'function') {
                const bytes = await api.readFileBytes(fp);
                if (!(bytes instanceof Uint8Array)) {
                    return reply(false, typeof bytes === 'string' ? bytes : `Cannot read binary file '${fp}'`);
                }
                if (bytes.byteLength > BASH_MAX_BIN_FILE) {
                    return reply(false, `File '${fp}' exceeds ${BASH_MAX_BIN_FILE >> 20} MB binary read limit.`);
                }
                const copy = new Uint8Array(bytes);
                return reply(
                    true,
                    { isBinary: true, data: copy, size: copy.byteLength, mtime: stat ? stat.mtime : null },
                    [copy.buffer]
                );
            }

            const text = await api.readFile(fp);
            if (typeof text !== 'string' || text.startsWith('ERROR:')) {
                if (typeof api.readFileBytes === 'function') {
                    const bytes = await api.readFileBytes(fp);
                    if (bytes instanceof Uint8Array) {
                        if (bytes.byteLength > BASH_MAX_BIN_FILE) {
                            return reply(false, `File '${fp}' exceeds ${BASH_MAX_BIN_FILE >> 20} MB binary read limit.`);
                        }
                        const copy = new Uint8Array(bytes);
                        return reply(
                            true,
                            { isBinary: true, data: copy, size: copy.byteLength, mtime: stat ? stat.mtime : null },
                            [copy.buffer]
                        );
                    }
                }
                return reply(false, typeof text === 'string' ? text : `Failed to read '${fp}'`);
            }
            if (text.length > BASH_MAX_TEXT_FILE) {
                return reply(false, `File '${fp}' exceeds ${BASH_MAX_TEXT_FILE >> 20} MB text read limit.`);
            }
            return reply(true, {
                isBinary: false,
                data: text,
                size: stat && typeof stat.size === 'number' ? stat.size : new TextEncoder().encode(text).byteLength,
                mtime: stat ? stat.mtime : null
            });
        }

        return reply(false, `Unknown host_rpc method: ${method}`);
    } catch (err) {
        return reply(false, err && err.message ? err.message : String(err));
    }
}

async function ensureHostParentDir(api, filePath) {
    const slash = filePath.lastIndexOf('/');
    if (slash <= 0) return;
    const parts = filePath.slice(0, slash).split('/').filter(Boolean);
    let cur = '';
    for (const part of parts) {
        cur = cur ? `${cur}/${part}` : part;
        for (const method of ['mkdir', 'createDirectory', 'createFolder', 'mkdirp', 'mkdirTree']) {
            if (typeof api?.[method] === 'function') {
                try { await api[method](cur); } catch (_) { /* ignore */ }
                break;
            }
        }
    }
}

async function syncDirtyWorkspaceToHost(st, api, { filterPaths = null, syncDeletions = true, pendingOnly = false, revertOnError = false } = {}) {
    const exportedRes = await bashCall(
        st,
        { type: 'fsOp', cfg: st.cfg, op: 'exportDirty', paths: filterPaths, pendingOnly },
        [],
        null,
        30000,
        'Exporting dirty virtual files timed out.',
        api
    );
    const { writes = [], deletes = [] } = exportedRes.data || {};
    const dec = new TextDecoder('utf-8', { fatal: true });

    const syncedWrites = [];
    const syncedDeletes = [];
    const attemptedPaths = [];
    const failedPaths = [];
    const errors = [];

    for (const w of writes) {
        attemptedPaths.push(w.relPath);
        try {
            await ensureHostParentDir(api, w.relPath);
            const bytes = w.bytes instanceof Uint8Array ? w.bytes : new Uint8Array(w.bytes || []);
            let payload = bytes;
            let isBinary = true;
            if (!BASH_BINARY_EXT.test(w.relPath) && !bytes.includes(0)) {
                try {
                    payload = dec.decode(bytes);
                    isBinary = false;
                } catch (_) {
                    payload = bytes;
                }
            }
            const res = await api.writeFile(w.relPath, payload);
            if (typeof res === 'string' && res.startsWith('ERROR:')) {
                failedPaths.push(w.relPath);
                errors.push(`write ${w.relPath}: ${res.replace(/^ERROR:\s*/, '')}`);
            } else {
                let stat = null;
                if (typeof api.statFile === 'function') {
                    try { stat = await api.statFile(w.relPath); } catch (_) { stat = null; }
                }
                syncedWrites.push({ relPath: w.relPath, stat, size: bytes.byteLength, isBinary });
            }
        } catch (err) {
            failedPaths.push(w.relPath);
            errors.push(`write ${w.relPath}: ${err && err.message ? err.message : err}`);
        }
    }

    for (const d of deletes) {
        attemptedPaths.push(d.relPath);
    }

    if (syncDeletions && typeof api?.deleteFile === 'function') {
        for (const d of deletes) {
            try {
                const res = await api.deleteFile(d.relPath);
                if (typeof res === 'string' && res.startsWith('ERROR:')) {
                    failedPaths.push(d.relPath);
                    errors.push(`delete ${d.relPath}: ${res.replace(/^ERROR:\s*/, '')}`);
                } else {
                    syncedDeletes.push(d.relPath);
                }
            } catch (err) {
                failedPaths.push(d.relPath);
                errors.push(`delete ${d.relPath}: ${err && err.message ? err.message : err}`);
            }
        }
    }

    let wsStatus = null;
    if (syncedWrites.length || syncedDeletes.length || attemptedPaths.length) {
        const markRes = await bashCall(
            st,
            { type: 'fsOp', cfg: st.cfg, op: 'markSynced', syncedWrites, syncedDeletes, attemptedPaths },
            [],
            null,
            15000,
            'Updating synced state timed out.',
            api
        );
        wsStatus = markRes.data ? markRes.data.workspace : null;
    }

    let reverted = [];
    if (revertOnError && failedPaths.length > 0) {
        try {
            const discardRes = await bashCall(
                st,
                { type: 'fsOp', cfg: st.cfg, op: 'discard', paths: failedPaths },
                [],
                null,
                15000,
                'Reverting rejected virtual files timed out.',
                api
            );
            const d = discardRes.data || {};
            reverted = [...(d.reverted || []), ...(d.removedNew || [])].sort();
            if (d.workspace) wsStatus = d.workspace;
        } catch (err) {
            errors.push(`auto-revert failed: ${err && err.message ? err.message : err}`);
        }
    }

    return {
        written: syncedWrites.map(s => s.relPath),
        deleted: syncedDeletes,
        skippedDeletes: !syncDeletions ? deletes.map(d => d.relPath) : [],
        reverted,
        errors,
        wsStatus
    };
}

// --- Worker lifecycle & shared bridge (reused by bash_fs & bash_git) ---------
function defaultBashCfg(api) {
    return {
        version: '3.6.0',
        cdnProvider: 'auto',
        customModuleUrl: '',
        mountWorkspace: true,
        syncMode: 'auto',
        syncDeletions: true,
        enableGit: true,
        gitVersion: '1.10.0',
        gitStorage: 'auto',
        gitAuthorName: 'Ion Agent',
        gitAuthorEmail: 'agent@ion.local',
        gitDisabledCommands: 'push,pull,fetch,clone,remote',
        gitRequireConventionalCommits: false,
        limitProfile: 'normal',
        timeoutSec: 30,
        allowNetwork: false,
        allowedUrlPrefixes: '',
        wsKey: (api && typeof api.wsKey === 'string') ? api.wsKey : ''
    };
}

function bashRuntimeSig(cfg) {
    const raw = JSON.stringify({
        ws: cfg.wsKey || '',
        v: cfg.version,
        p: cfg.cdnProvider,
        u: cfg.customModuleUrl,
        mw: cfg.mountWorkspace,
        lp: cfg.limitProfile,
        n: cfg.allowNetwork,
        ap: cfg.allowedUrlPrefixes,
        eg: cfg.enableGit !== false,
        gv: cfg.gitVersion || '1.10.0',
        gs: cfg.gitStorage || 'auto',
        gan: cfg.gitAuthorName || 'Ion Agent',
        gae: cfg.gitAuthorEmail || 'agent@ion.local',
        gdc: cfg.gitDisabledCommands ?? 'push,pull,fetch,clone,remote',
        gcc: !!cfg.gitRequireConventionalCommits
    }) + __bashWorkerMain.toString();
    let h = 2166136261;
    for (let i = 0; i < raw.length; i++) {
        h ^= raw.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
}

function bashKill() {
    const st = self.__ionBash;
    self.__ionBash = null;
    if (!st) return;
    st.alive = false;
    st.activeApi = null;
    try { st.worker.terminate(); } catch (_) { /* ignore */ }
    try { URL.revokeObjectURL(st.url); } catch (_) { /* ignore */ }
    for (const l of [...st.listeners]) l({ type: 'fatal', message: 'just-bash worker was terminated.' });
}

function bashGet(cfg) {
    let st = self.__ionBash;
    const sig = bashRuntimeSig(cfg);
    if (st && st.alive && st.sig === sig) {
        st.cfg = cfg;
        return st;
    }
    if (st) bashKill();
    if (typeof Worker === 'undefined') {
        throw new Error('Nested Web Workers are unavailable in this browser.');
    }
    const url = URL.createObjectURL(new Blob([`(${__bashWorkerMain.toString()})()`], { type: 'application/javascript' }));
    const worker = new Worker(url);
    st = { worker, url, sig, cfg, alive: true, seq: 0, listeners: new Set(), ready: null, info: null, activeApi: null };
    worker.onmessage = (e) => {
        if (e.data && e.data.type === 'host_rpc') {
            handleHostRpc(st, e.data);
            return;
        }
        for (const l of [...st.listeners]) l(e.data);
    };
    worker.onerror = (e) => {
        const msg = (e && e.message) ? e.message : 'just-bash worker crashed unexpectedly.';
        st.alive = false;
        for (const l of [...st.listeners]) l({ type: 'fatal', message: msg });
    };
    self.__ionBash = st;
    return st;
}

function bashCall(st, msg, transfer, onEvent, timeoutMs, timeoutMessage, activeApi) {
    const id = ++st.seq;
    const prevApi = st.activeApi;
    if (activeApi) st.activeApi = activeApi;
    return new Promise((resolve, reject) => {
        let timer = null;
        const done = (fn, val) => {
            if (timer) clearTimeout(timer);
            st.listeners.delete(listener);
            if (activeApi) st.activeApi = prevApi;
            fn(val);
        };
        const listener = (d) => {
            if (d.type === 'fatal') return done(reject, new Error(d.message));
            if (d.id === id) {
                if (d.type === 'error') return done(reject, new Error(d.message));
                return done(resolve, d);
            }
            if (onEvent && d.type === 'status') onEvent(d);
        };
        st.listeners.add(listener);
        if (timeoutMs) {
            timer = setTimeout(() => {
                done(reject, Object.assign(new Error(timeoutMessage || 'Command timed out.'), { timedOut: true }));
            }, timeoutMs);
        }
        st.worker.postMessage({ ...msg, id }, transfer || []);
    });
}

function bashExclusive(fn) {
    const prev = self.__ionBashLock || Promise.resolve();
    const next = prev.catch(() => { }).then(fn);
    self.__ionBashLock = next.catch(() => { });
    return next;
}

async function ensureBashReady(cfg, manifest, onEvent, activeApi) {
    const st = bashGet(cfg);
    if (!st.ready) {
        const gitInit = await resolveGitInitState(cfg, activeApi);
        st.ready = bashCall(
            st,
            { type: 'init', cfg, manifest, gitInit, mode: activeApi && activeApi.mode ? activeApi.mode : 'code' },
            [],
            onEvent,
            BASH_INIT_TIMEOUT_MS,
            'Timed out while loading just-bash/just-git from CDN. Check your network connection or try another CDN provider in Settings.',
            activeApi
        ).then((r) => {
            st.info = r.info || null;
            return r;
        });
        st.ready.catch(() => { });
    }
    try {
        await st.ready;
    } catch (err) {
        bashKill();
        throw err;
    }
    return st;
}

// Shared bridge on Tool Worker global so bash_fs and bash_git share the exact same MountableFs + lazy workspace + git runtime.
self.__ionBashMeta = self.__ionBashMeta || { lastCfg: null, lastError: null };
self.__ionBashBridge = {
    isReady: () => !!(self.__ionBash && self.__ionBash.alive && self.__ionBash.info),
    getInfo: () => (self.__ionBash && self.__ionBash.info) ? { ...self.__ionBash.info } : null,
    getConfig: () => (self.__ionBash && self.__ionBash.cfg) ? { ...self.__ionBash.cfg } : (self.__ionBashMeta.lastCfg ? { ...self.__ionBashMeta.lastCfg } : null),
    getLastError: () => self.__ionBashMeta.lastError || null,
    listWorkspaceManifest,
    fsOp: (payload, api, transfer, onEvent) => bashExclusive(async () => {
        let st = self.__ionBash;
        const wsKey = (api && typeof api.wsKey === 'string') ? api.wsKey : '';
        const wsChanged = !!(st && st.cfg && wsKey && st.cfg.wsKey && st.cfg.wsKey !== wsKey);
        if ((!st || !st.alive || !st.ready || wsChanged) && self.__ionBashMeta.lastCfg) {
            const bootCfg = { ...self.__ionBashMeta.lastCfg, wsKey };
            const manifest = bootCfg.mountWorkspace !== false ? await listWorkspaceManifest(api) : [];
            st = await ensureBashReady(bootCfg, manifest, onEvent, api);
            self.__ionBashMeta.lastError = null;
        }
        if (!st || !st.alive || !st.ready) {
            throw new Error('just-bash sandbox is not running yet. Run a command with bash_run first to start it.');
        }
        await st.ready;
        const extra = {};
        if ((payload.op === 'refresh' || payload.op === 'reset') && st.cfg && st.cfg.mountWorkspace !== false) {
            extra.manifest = await listWorkspaceManifest(api);
        }
        // bash_fs is intentionally outside the host gitStore allowlist; preserve the active .git partition across bash_fs reset.
        if (payload.op === 'reset') {
            extra.preserveGit = true;
        }
        const res = await bashCall(
            st,
            { type: 'fsOp', cfg: st.cfg, ...payload, ...extra },
            transfer || [],
            onEvent,
            30000,
            'Virtual filesystem operation timed out.',
            api
        );
        return res.data;
    }),
    gitOp: (payload, api, onEvent) => bashExclusive(async () => {
        const wsKey = (api && typeof api.wsKey === 'string') ? api.wsKey : '';
        const baseCfg = self.__ionBashMeta.lastCfg
            ? { ...self.__ionBashMeta.lastCfg, wsKey }
            : defaultBashCfg(api);
        const manifest = baseCfg.mountWorkspace !== false ? await listWorkspaceManifest(api) : [];
        const st = await ensureBashReady(baseCfg, manifest, onEvent, api);
        self.__ionBashMeta.lastError = null;

        const gitManifest = await fetchWorkspaceGitManifestIfNeeded(st, api);
        let readOnly = !!(st.info && st.info.gitReadOnly);
        if (typeof api?.gitStore === 'function') {
            try {
                const p = await api.gitStore('probe');
                if (p && !p.error) readOnly = !!p.readOnly;
            } catch (_) { /* ignore */ }
        }

        const res = await bashCall(
            st,
            {
                type: 'gitOp',
                cfg: st.cfg,
                mode: (api && api.mode) ? api.mode : 'code',
                readOnly,
                manifest,
                gitManifest,
                ...payload
            },
            [],
            onEvent,
            Math.max(30000, ((st.cfg && st.cfg.timeoutSec) || 30) * 1000),
            'Git operation timed out.',
            api
        );
        const data = res.data || {};

        // Flush dirty .git state back to workspace or IndexedDB
        let gitSyncReport = null;
        if (data.gitStatus && data.gitStatus.dirtyTotal > 0) {
            gitSyncReport = await syncGitToHost(st, api, data.gitStatus);
            if (gitSyncReport.gitStatus) data.gitStatus = gitSyncReport.gitStatus;
        }

        // Flush any working-tree changes produced by checkout/restore/revert back to Ion workspace
        let wsSyncReport = null;
        const syncMode = (st.cfg && st.cfg.syncMode) || 'auto';
        if (st.cfg && st.cfg.mountWorkspace !== false && syncMode === 'auto' && data.wsStatus && data.wsStatus.pendingSyncTotal > 0) {
            wsSyncReport = await syncDirtyWorkspaceToHost(st, api, {
                syncDeletions: st.cfg.syncDeletions !== false,
                pendingOnly: true,
                revertOnError: true
            });
            if (wsSyncReport.wsStatus) data.wsStatus = wsSyncReport.wsStatus;
        }

        return { ...data, gitSyncReport, wsSyncReport };
    }),
    syncToHost: (api, opts) => bashExclusive(async () => {
        const st = self.__ionBash;
        if (!st || !st.alive || !st.ready) {
            throw new Error('just-bash sandbox is not running yet. Run bash_run first.');
        }
        await st.ready;
        const syncDeletions = opts && typeof opts.syncDeletions === 'boolean'
            ? opts.syncDeletions
            : (st.cfg ? st.cfg.syncDeletions !== false : true);
        return await syncDirtyWorkspaceToHost(st, api, {
            filterPaths: opts && opts.paths ? opts.paths : null,
            syncDeletions
        });
    }),
    kill: bashKill
};

// --- Card UI rendering -------------------------------------------------------
const BASH_COPY_JS = `(function(b){
    var c=b.closest('[data-bash-card]');
    var k=c.querySelector('[data-bash-pane=cmd]');
    var p=k&&k.style.display!=='none'?k:c.querySelector('[data-bash-pane=out]');
    var t=p?p.querySelector('[data-bash-copy]'):null;
    var s=t?(t.value!==undefined?t.value:t.textContent):'';
    var i=b.querySelector('.icon');
    var ok=function(){if(!i)return;var o=i.textContent;i.textContent='check';i.style.color='var(--green,#98c379)';setTimeout(function(){i.textContent=o;i.style.color=''},1500)};
    function fb(){
        var a=document.createElement('textarea');
        a.value=s;a.style.position='fixed';a.style.opacity='0';
        document.body.appendChild(a);a.select();
        try{document.execCommand('copy');ok()}catch(e){}
        document.body.removeChild(a);
    }
    if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(s).then(ok,fb)}else{fb()}
})(this)`.replace(/\s*\n\s*/g, '');

const BASH_TOGGLE_JS = `(function(b){
    var c=b.closest('[data-bash-card]');
    var o=c.querySelector('[data-bash-pane=out]');
    var k=c.querySelector('[data-bash-pane=cmd]');
    var cb=c.querySelector('[data-bash-copy-btn]');
    var i=b.querySelector('.icon');
    var showCmd=k.style.display==='none';
    k.style.display=showCmd?'block':'none';
    o.style.display=showCmd?'none':'flex';
    if(i)i.textContent=showCmd?'terminal':'code';
    b.title=showCmd?'View output':'View command';
    b.setAttribute('aria-label',b.title);
    if(cb){cb.title=showCmd?'Copy command':'Copy output';cb.setAttribute('aria-label',cb.title)}
})(this)`.replace(/\s*\n\s*/g, '');

function buildBashCard({ label, badge, secs, cwd, stdout = '', stderr = '', command = '', status = '', note = '', live = false }) {
    let body = '';
    if (live) {
        body = `<div style="color:var(--dim,#85858f); font-size:11px; padding:4px 2px;">${esc(status || 'Running...')}</div>`;
    } else {
        const cleanOut = clip(stdout.trimEnd());
        const cleanErr = clip(stderr.trimEnd());
        const combinedForCopy = cleanOut && cleanErr
            ? `${cleanOut}\n\n[stderr]\n${cleanErr}`
            : (cleanOut || cleanErr || '');

        body += `<textarea data-bash-copy hidden>${esc(combinedForCopy)}</textarea>`;
        if (cleanOut) {
            body += `<div style="background:var(--bg-input,#1a1a1d); border:1px solid var(--border); border-radius:6px; padding:8px; white-space:pre-wrap; word-break:break-word; color:var(--fg,#dcdfe7); ${BASH_TERM_BOX}">${esc(cleanOut)}</div>`;
        }
        if (cleanErr) {
            body += `<div style="background:rgba(224,108,117,0.08); border:1px solid rgba(224,108,117,0.35); border-radius:6px; padding:8px; white-space:pre-wrap; word-break:break-word; color:var(--red,#e06c75); ${BASH_TERM_BOX}">${esc(cleanErr)}</div>`;
        }
        if (!cleanOut && !cleanErr) {
            body += `<div style="color:var(--dim,#85858f); font-size:11px; padding:4px 2px;">(no output)</div>`;
        }
        if (note) {
            body += `<div style="font-size:10.5px; color:var(--dim,#85858f); padding:2px 2px 0;">${esc(note)}</div>`;
        }
    }

    const buttons = live ? '' : `
        <button type="button" class="icon-btn" title="View command" aria-label="View command" onclick="${esc(BASH_TOGGLE_JS)}">
            <span class="icon" style="font-size:15px; color:var(--primary,#56b6c2); pointer-events:none;">code</span>
        </button>
        <button type="button" class="icon-btn" data-bash-copy-btn title="Copy output" aria-label="Copy output" onclick="${esc(BASH_COPY_JS)}">
            <span class="icon" style="font-size:14px; pointer-events:none;">content_copy</span>
        </button>`;

    const cmdPane = live ? '' : `
        <div data-bash-pane="cmd" style="display:none;">
            <textarea data-bash-copy hidden>${esc(command)}</textarea>
            <div style="background:var(--bg-input,#1a1a1d); border:1px solid var(--border); border-radius:6px; padding:8px; white-space:pre-wrap; word-break:break-word; color:var(--fg,#ececf1); ${BASH_TERM_BOX}">${esc(command || '(no command)')}</div>
        </div>`;

    const metaBits = ['just-bash', `${secs}s`];
    if (cwd) metaBits.push(cwd);

    return `<div data-bash-card style="width:100%; border:1px solid var(--border,#2e2e2e); border-radius:8px; overflow:hidden; background:var(--bg-panel,#181818); margin:2px 0; font-family:var(--font-mono, monospace);">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:6px 10px; background:var(--bg-input,rgba(0,0,0,0.25)); border-bottom:1px solid var(--border,#2e2e2e);">
            <div style="display:flex; align-items:center; gap:7px; min-width:0; font-size:11.5px; color:var(--fg,#dcdfe7);">
                <span class="icon" style="font-size:14px; color:var(--primary,#56b6c2); flex-shrink:0;">${live ? 'hourglass_top' : 'terminal'}</span>
                <span style="font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(label)}</span>
                <span style="font-size:10px; background:${badge[2]}; color:${badge[1]}; padding:1px 6px; border-radius:3px; font-weight:700; flex-shrink:0;">${esc(badge[0])}</span>
                <span style="font-size:10px; color:var(--dim,#85858f); flex-shrink:0;">${esc(metaBits.join(' · '))}</span>
            </div>
            <div style="display:flex; align-items:center; gap:3px; flex-shrink:0;">${buttons}</div>
        </div>
        <div style="padding:8px;">
            <div data-bash-pane="out" style="display:flex; flex-direction:column; gap:6px;">${body}</div>
            ${cmdPane}
        </div>
    </div>`;
}

function makeLive(api, getState) {
    const canShow = typeof api?.showUI === 'function';
    let timer = null;
    let heartbeat = null;
    let lastRun = 0;
    let stopped = false;
    let busy = false;
    let dirty = false;

    function push() {
        if (stopped || timer) return;
        timer = setTimeout(render, Math.max(0, BASH_LIVE_INTERVAL_MS - (Date.now() - lastRun)));
    }

    function render() {
        timer = null;
        if (stopped) return;
        if (busy) { dirty = true; return; }
        lastRun = Date.now();
        dirty = false;
        const s = getState();
        if (!canShow) return;
        busy = true;
        const html = buildBashCard({
            label: s.label,
            badge: ['RUNNING', '#61afef', 'rgba(97,175,239,0.18)'],
            secs: ((Date.now() - s.startedAt) / 1000).toFixed(1),
            cwd: s.cwd,
            status: s.status,
            live: true
        });
        Promise.resolve(api.showUI(html, { live: true })).catch(() => { }).then(() => {
            busy = false;
            if (dirty && !stopped) push();
        });
    }

    heartbeat = setInterval(push, 1000);
    push();
    return {
        push,
        stop() {
            stopped = true;
            clearTimeout(timer);
            clearInterval(heartbeat);
            timer = heartbeat = null;
        }
    };
}

// --- Tool handler ------------------------------------------------------------
async function handler(args, api) {
    const command = typeof args.command === 'string' ? args.command : '';
    const reset = !!args.reset;
    const forceSync = !!args.sync;
    const files = (args.files && typeof args.files === 'object' && !Array.isArray(args.files)) ? args.files : null;

    if (!command.trim() && !reset && !forceSync && (!files || Object.keys(files).length === 0)) {
        return { output: "ERROR: 'command' must be non-empty unless 'reset', 'sync', or 'files' is provided." };
    }

    const version = String((await api?.getSetting?.('version')) || '3.6.0').trim();
    const cdnProvider = String((await api?.getSetting?.('cdnProvider')) || 'auto').trim();
    const customModuleUrl = String((await api?.getSetting?.('customModuleUrl')) || '').trim();
    const mountWorkspace = (await api?.getSetting?.('mountWorkspace')) !== false;
    const syncMode = String((await api?.getSetting?.('syncMode')) || 'auto').trim();
    const syncDeletions = (await api?.getSetting?.('syncDeletions')) !== false;
    const enableGit = (await api?.getSetting?.('enableGit')) !== false;
    const gitVersion = String((await api?.getSetting?.('gitVersion')) || '1.10.0').trim();
    const gitStorage = String((await api?.getSetting?.('gitStorage')) || 'auto').trim();
    const gitAuthorName = String((await api?.getSetting?.('gitAuthorName')) || 'Ion Agent').trim();
    const gitAuthorEmail = String((await api?.getSetting?.('gitAuthorEmail')) || 'agent@ion.local').trim();
    const rawDisabled = await api?.getSetting?.('gitDisabledCommands');
    const gitDisabledCommands = rawDisabled == null ? 'push,pull,fetch,clone,remote' : String(rawDisabled).trim();
    const gitRequireConventionalCommits = !!(await api?.getSetting?.('gitRequireConventionalCommits'));
    const limitProfile = String((await api?.getSetting?.('limitProfile')) || 'normal').trim();
    const timeoutSec = Math.min(300, Math.max(1, Number(await api?.getSetting?.('timeoutSec')) || 30));
    const persistCwd = (await api?.getSetting?.('persistCwd')) !== false;
    const allowNetwork = !!(await api?.getSetting?.('allowNetwork'));
    const allowedUrlPrefixes = String((await api?.getSetting?.('allowedUrlPrefixes')) || '').trim();

    if (!customModuleUrl && version !== 'latest' && !/^\d+\.\d+\.\d+([-.][A-Za-z0-9.]+)?$/.test(version)) {
        return { output: `ERROR: Invalid just-bash version '${version}'.` };
    }
    if (enableGit && gitVersion !== 'latest' && !/^\d+\.\d+\.\d+([-.][A-Za-z0-9.]+)?$/.test(gitVersion)) {
        return { output: `ERROR: Invalid just-git version '${gitVersion}'.` };
    }
    if (customModuleUrl && !/^https?:\/\//i.test(customModuleUrl)) {
        return { output: "ERROR: 'Custom browser bundle URL' must start with http:// or https://." };
    }

    const cfg = {
        wsKey: (api && typeof api.wsKey === 'string') ? api.wsKey : '',
        version,
        cdnProvider,
        customModuleUrl,
        mountWorkspace,
        syncMode,
        syncDeletions,
        enableGit,
        gitVersion,
        gitStorage,
        gitAuthorName,
        gitAuthorEmail,
        gitDisabledCommands,
        gitRequireConventionalCommits,
        limitProfile,
        timeoutSec,
        allowNetwork,
        allowedUrlPrefixes
    };
    self.__ionBashMeta.lastCfg = cfg;

    const firstLine = command.trim().split('\n')[0] || (reset ? 'reset sandbox' : forceSync ? 'sync workspace' : 'write virtual files');
    const shortLabel = firstLine.length > 68 ? firstLine.slice(0, 65) + '...' : firstLine;
    const startedAt = Date.now();
    let status = 'Starting just-bash...';

    const setStatus = (msg) => {
        status = msg;
        if (typeof api?.setHeaderMsg === 'function') {
            Promise.resolve(api.setHeaderMsg(msg)).catch(() => { });
        }
    };

    const live = makeLive(api, () => ({
        label: `$ ${shortLabel}`,
        cwd: args.cwd || '',
        status,
        startedAt
    }));

    let result;
    let syncReport = null;
    let gitSyncReport = null;
    try {
        const manifest = mountWorkspace ? await listWorkspaceManifest(api) : [];

        result = await bashExclusive(async () => {
            const onEvent = (d) => {
                if (d.type === 'status') {
                    setStatus(d.text);
                    live.push();
                }
            };
            const st = await ensureBashReady(cfg, manifest, onEvent, api);
            self.__ionBashMeta.lastError = null;

            let gitInit = null;
            let gitManifest = null;
            if (reset) {
                gitInit = await resolveGitInitState(cfg, api);
            } else if (enableGit && /\b(git|ion-info)\b/.test(command)) {
                // Lightweight host manifest sync so external terminal git commits are visible before running git
                gitManifest = await fetchWorkspaceGitManifestIfNeeded(st, api);
            }

            const hardTimeoutMs = (timeoutSec + 5) * 1000;
            let execData;
            try {
                const resp = await bashCall(
                    st,
                    {
                        type: 'exec',
                        cfg,
                        mode: (api && api.mode) ? api.mode : 'code',
                        manifest,
                        gitInit,
                        gitManifest,
                        command,
                        cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
                        env: (args.env && typeof args.env === 'object') ? args.env : undefined,
                        stdin: typeof args.stdin === 'string' ? args.stdin : undefined,
                        files,
                        reset,
                        persistCwd,
                        timeoutSec
                    },
                    [],
                    onEvent,
                    hardTimeoutMs,
                    `Command exceeded hard timeout (${timeoutSec}s); virtual shell worker terminated.`,
                    api
                );
                execData = resp.data;
            } catch (err) {
                if (err && err.timedOut) bashKill();
                throw err;
            }

            const shouldSync = mountWorkspace && (forceSync || syncMode === 'auto');
            const pendingCount = execData.wsStatus
                ? (forceSync ? execData.wsStatus.dirtyTotal : execData.wsStatus.pendingSyncTotal)
                : 0;
            if (shouldSync && pendingCount > 0) {
                setStatus('Syncing /workspace changes to Ion...');
                live.push();
                syncReport = await syncDirtyWorkspaceToHost(st, api, {
                    syncDeletions,
                    pendingOnly: !forceSync,
                    revertOnError: syncMode === 'auto'
                });
                if (syncReport.wsStatus) execData.wsStatus = syncReport.wsStatus;
            }

            // If host auto-sync rejected & reverted protected files (e.g. .env), also unstage them so no phantom index entry lingers
            if (syncReport && Array.isArray(syncReport.reverted) && syncReport.reverted.length > 0 && execData.gitStatus && execData.gitStatus.active) {
                try {
                    const unRes = await bashCall(
                        st,
                        { type: 'fsOp', cfg: st.cfg, op: 'unstagePaths', paths: syncReport.reverted },
                        [],
                        null,
                        15000,
                        'Unstaging host-rejected paths timed out.',
                        api
                    );
                    if (unRes.data && unRes.data.git) execData.gitStatus = unRes.data.git;
                } catch (_) { /* best-effort cleanup */ }
            }

            // Flush .git changes through dedicated host gitStore bridge (never through workspace writeFile)
            if (execData.gitStatus && execData.gitStatus.dirtyTotal > 0) {
                setStatus('Syncing .git state...');
                live.push();
                gitSyncReport = await syncGitToHost(st, api, execData.gitStatus);
                if (gitSyncReport.gitStatus) execData.gitStatus = gitSyncReport.gitStatus;
            }

            return execData;
        });
    } catch (err) {
        live.stop();
        const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
        const errMsg = err && err.message ? err.message : String(err);
        self.__ionBashMeta.lastError = errMsg;
        const isTimeout = !!(err && err.timedOut);
        const badge = isTimeout
            ? ['TIMED OUT', '#e5c07b', 'rgba(229,192,123,0.18)']
            : ['ERROR', '#e06c75', 'rgba(224,108,117,0.18)'];
        try {
            await api.showUI(buildBashCard({
                label: `$ ${shortLabel}`,
                badge,
                secs,
                stderr: errMsg,
                command
            }));
        } catch (_) { /* best-effort UI */ }
        return {
            output: `ERROR: ${errMsg}`,
            summary: isTimeout ? `bash_run timed out (${secs}s)` : 'bash_run failed'
        };
    }

    live.stop();
    const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
    const stdout = result.stdout || '';
    const stderr = result.stderr || '';
    const exitCode = typeof result.exitCode === 'number' ? result.exitCode : 0;
    const cwd = result.cwd || '/workspace';
    const ws = result.wsStatus || null;
    const gs = result.gitStatus || null;

    const badge = result.timedOut
        ? ['TIMED OUT', '#e5c07b', 'rgba(229,192,123,0.18)']
        : (exitCode === 0 && (!gitSyncReport || !gitSyncReport.errors.length))
            ? ['EXIT 0', '#98c379', 'rgba(152,195,121,0.18)']
            : [`EXIT ${exitCode || 1}`, '#e06c75', 'rgba(224,108,117,0.18)'];

    const footer = [];
    if (result.wasReset) footer.push('sandbox reset');
    if (result.seeded > 0) footer.push(`seeded ${result.seeded} file(s)`);
    footer.push(`exit: ${exitCode}`);
    footer.push(cwd === '/workspace' || cwd.startsWith('/workspace/') ? `cwd: ${cwd}` : `cwd: ${cwd} (scratch, not synced to workspace)`);
    if (result.timedOut) footer.push('timed out');

    const cardNotes = [];
    if (ws && ws.enabled) {
        if (ws.execLazyReads > 0) {
            footer.push(`lazy-read: ${ws.execLazyReads}`);
            cardNotes.push(`lazy-loaded ${ws.execLazyReads} file(s) from workspace`);
        }
        if (syncReport) {
            if (syncReport.written.length) {
                footer.push(`synced writes: ${syncReport.written.join(', ')}`);
                cardNotes.push(`synced ${syncReport.written.length} write(s) to workspace`);
            }
            if (syncReport.deleted.length) {
                footer.push(`synced deletes: ${syncReport.deleted.join(', ')}`);
                cardNotes.push(`deleted ${syncReport.deleted.length} file(s) in workspace`);
            }
            if (syncReport.errors.length) {
                footer.push(`sync errors: ${syncReport.errors.join('; ')}`);
                cardNotes.push(`sync errors: ${syncReport.errors.length}`);
            }
            if (syncReport.reverted && syncReport.reverted.length) {
                footer.push(`reverted in /workspace: ${syncReport.reverted.join(', ')}`);
                cardNotes.push(`reverted ${syncReport.reverted.length} rejected path(s) in /workspace`);
            }
        }
        if (ws.dirtyTotal > 0) {
            const parts = [];
            if (ws.created.length) parts.push(`${ws.created.length} created`);
            if (ws.modified.length) parts.push(`${ws.modified.length} modified`);
            if (ws.deleted.length) parts.push(`${ws.deleted.length} deleted`);
            if (syncMode === 'auto') {
                footer.push(`unsynced: ${parts.join(', ')}`);
                cardNotes.push(`unsynced in /workspace: ${parts.join(', ')}`);
            } else {
                footer.push(`staged dirty: ${parts.join(', ')}`);
                cardNotes.push(`staged in /workspace: ${parts.join(', ')} (use bash_fs sync to apply)`);
            }
        }
    }

    if (gs && gs.execGitLazyReads > 0) {
        footer.push(`git-lazy-read: ${gs.execGitLazyReads}`);
    }
    if (gitSyncReport) {
        if (gitSyncReport.flushed) {
            const target = gitSyncReport.backing === 'virtual' ? 'IndexedDB' : '.git/';
            footer.push(`git-synced (${target}): ${gitSyncReport.written}w/${gitSyncReport.deleted}d`);
            cardNotes.push(`flushed git state to ${target}`);
        }
        if (gitSyncReport.errors.length) {
            footer.push(`git-sync errors: ${gitSyncReport.errors.join('; ')}`);
            cardNotes.push(`git sync error: ${gitSyncReport.errors[0]}`);
        }
    }

    const extraStderr = (gitSyncReport && gitSyncReport.errors.length)
        ? (stderr ? `${stderr.trimEnd()}\n[git-sync] ${gitSyncReport.errors.join('; ')}` : `[git-sync] ${gitSyncReport.errors.join('; ')}`)
        : stderr;

    try {
        await api.showUI(buildBashCard({
            label: `$ ${shortLabel}`,
            badge,
            secs,
            cwd,
            stdout,
            stderr: extraStderr,
            command,
            note: cardNotes.join(' · ')
        }));
    } catch (_) { /* best-effort UI */ }

    const parts = [];
    if (stdout.trimEnd()) parts.push(clip(stdout.trimEnd()));
    if (extraStderr.trimEnd()) parts.push(`[stderr]\n${clip(extraStderr.trimEnd())}`);
    if (!parts.length) parts.push('(no output)');

    const output = `${parts.join('\n\n')}\n\n[${footer.join(' | ')}]`;
    return {
        output: typeof api?.cleanupText === 'function' ? api.cleanupText(output) : output,
        summary: `$ ${shortLabel} (${badge[0]})`
    };
}
