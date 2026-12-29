// Sandboxed per-tab iframe host + postMessage RPC bridge for filetype viewer plugins.
// Mirrors media_viewer.js (persistent per-tab views) and worker.js (opaque-origin sandbox + RPC).
(function () {
    'use strict';

    const CONTAINER_ID = 'filetype-viewer-container';
    const MAX_LIVE_VIEWS = 8;
    const MAX_BINARY_BYTES = 64 * 1024 * 1024; // 64 MB

    const THEME_VAR_NAMES = [
        '--bg-main', '--bg-panel', '--bg-input', '--bg-hover',
        // --bg-canvas / --bg-card were missing from the bridge, so viewers that
        // paint a card or a backdrop fell back to their own literals. --dim is
        // used by 240+ rules and viewers included.
        '--bg-canvas', '--bg-card',
        '--fg', '--dim', '--border', '--border-highlight',
        '--primary', '--primary-rgb', '--primary-2', '--accent',
        // Accent split into two roles by the medium theme: text tone and the
        // ink that goes on top of a fill. Undefined in dark/light, where
        // getComputedStyle returns '' and the loop below skips them.
        '--primary-text', '--on-accent',
        '--green', '--red', '--yellow', '--blue', '--magenta', '--orange', '--purple',
        '--font-mono', '--font-sans'
    ];

    // Root class(es) a theme installs, as a single string for the iframe's
    // <html>. Reads the shared THEME_CLASSES table when constants.js has loaded
    // and falls back to the historical single-class behaviour otherwise, so a
    // viewer iframe never ends up with a class the parent page does not have.
    function themeClassString(theme) {
        const table = window.THEME_CLASSES;
        if (table && Array.isArray(table[theme])) return table[theme].join(' ');
        return theme === 'light' ? 'theme-light' : '';
    }

    // 'medium' is a dark-variant theme, so it must NOT be forwarded to
    // `color-scheme` verbatim — that property only accepts light|dark|only.
    function themeColorScheme(theme) {
        const table = window.THEME_COLOR_SCHEME;
        if (table && table[theme]) return table[theme];
        return theme === 'light' ? 'light' : 'dark';
    }

    // filepath -> { fp, viewerId, iframe, token, ready, actions, dirty, closed, lastUsedAt, _suppressEcho, activeStreams, activeToolRuns, toolGrants, busy }
    const views = new Map();
    let activeKey = null;
    let messageBound = false;

    function isViewBusy(vs) {
        return !!(vs && !vs.closed && (
            vs.busy ||
            (vs.activeStreams && vs.activeStreams.size > 0) ||
            (vs.activeToolRuns && vs.activeToolRuns.size > 0)
        ));
    }

    function notifyBusyChanged() {
        if (typeof window.updateTabBusyStates === 'function') {
            window.updateTabBusyStates();
        }
        if (typeof window.updateGenGlow === 'function') {
            window.updateGenGlow();
        }
    }

    function baseEl() {
        return document.getElementById(CONTAINER_ID);
    }

    function makeToken() {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
        return 'vt_' + Math.random().toString(36).slice(2) + '_' + Date.now().toString(36);
    }

    function collectThemeSnapshot() {
        const cs = getComputedStyle(document.documentElement);
        const vars = {};
        for (const name of THEME_VAR_NAMES) {
            const val = cs.getPropertyValue(name);
            if (val && val.trim()) vars[name] = val.trim();
        }
        const theme = (window.AppConfig && window.AppConfig.get('ui-theme', 'dark')) || 'dark';
        // Vars are already the *resolved* values (read via getComputedStyle), so
        // a viewer that follows the documented contract in viewer_specs.md
        // adapts to any theme automatically. `classes` is only needed by
        // viewers that key their own CSS off a theme class name.
        return { theme, classes: themeClassString(theme), vars };
    }

    function normalizeRelPath(baseFile, relPath, opts = {}) {
        if (typeof relPath !== 'string' || !relPath.trim()) return { error: 'Path is required.' };
        const raw = relPath.trim().replace(/\\/g, '/');
        if (raw.includes('\0') || /[\x00-\x1f]/.test(raw)) return { error: 'Invalid characters in path.' };

        const rootRelative = !!(opts && opts.rootRelative);
        const baseDir = baseFile.includes('/') ? baseFile.slice(0, baseFile.lastIndexOf('/')) : '';
        const combined = (rootRelative || raw.startsWith('/'))
            ? raw.replace(/^\/+/, '')
            : (baseDir ? `${baseDir}/${raw}` : raw);
        const segs = [];
        for (const seg of combined.split('/')) {
            if (!seg || seg === '.') continue;
            if (seg === '..') {
                if (!segs.length) return { error: 'Path escapes workspace root.' };
                segs.pop();
            } else {
                segs.push(seg);
            }
        }
        if (!segs.length) return { error: 'Empty path.' };
        return { path: segs.join('/') };
    }

    function normalizeDirPrefix(baseFile, rawPrefix, opts = {}) {
        if (typeof rawPrefix !== 'string') return { prefix: '' };
        const trimmed = rawPrefix.trim().replace(/\\/g, '/').replace(/\/+$/, '');
        if (!trimmed || trimmed === '.' || trimmed === '/') {
            if (opts && opts.relative && !trimmed.startsWith('/')) {
                const baseDir = baseFile.includes('/') ? baseFile.slice(0, baseFile.lastIndexOf('/')) : '';
                return { prefix: baseDir };
            }
            return { prefix: '' };
        }
        const res = normalizeRelPath(baseFile, trimmed, { rootRelative: !(opts && opts.relative) });
        if (res.error) return { error: res.error };
        return { prefix: res.path };
    }

    function checkPathGuard(fp) {
        if (window.isSecurityProtectedPath?.(fp)) {
            return `Access denied: ${fp} is a protected path.`;
        }
        if (window.isSensitiveUserFile?.(fp)) {
            return `Access denied: ${fp} is a private settings file.`;
        }
        if (window.isAgentPath?.(fp) && !window.isSubagentLogPath?.(fp)) {
            return `Access denied: ${fp} is inside .agent/.`;
        }
        return null;
    }

    async function readWorkspaceText(fp) {
        if (typeof window.monacoModels !== 'undefined' && window.monacoModels && window.monacoModels.has(fp)) {
            return window.monacoModels.get(fp).getValue();
        }
        if (typeof window.readFileContent === 'function') {
            return await window.readFileContent(fp);
        }
        return (window.registry && window.registry.files && typeof window.registry.files[fp] === 'string')
            ? window.registry.files[fp]
            : '';
    }

    async function readRelatedWorkspaceText(fp) {
        if (typeof window.monacoModels !== 'undefined' && window.monacoModels && window.monacoModels.has(fp)) {
            return window.monacoModels.get(fp).getValue();
        }
        const meta = window.registry?.meta?.[fp];
        if (meta && meta.kind === 'directory') {
            throw new Error(`Path is a directory: ${fp}`);
        }
        if (window.rootHandle) {
            if (!meta && typeof window.fileExistsOnDisk === 'function' && !(await window.fileExistsOnDisk(fp))) {
                throw new Error(`File not found: ${fp}`);
            }
            if (typeof window.readFileContent === 'function') {
                return await window.readFileContent(fp, { throwOnError: true });
            }
        }
        if (window.registry && window.registry.files && typeof window.registry.files[fp] === 'string') {
            return window.registry.files[fp];
        }
        throw new Error(`File not found: ${fp}`);
    }

    function redactSecret(text, secret) {
        const str = String(text ?? '');
        return secret ? str.split(secret).join('[redacted]') : str;
    }

    function toPublicModelInfo(entry) {
        if (!entry) return null;
        return {
            id: entry.id || entry.uuid || `${entry.providerName || ''}::${entry.name || ''}`,
            uuid: entry.uuid || '',
            provider: entry.providerName || '',
            name: entry.name || '',
            displayName: entry.displayName || entry.name || '',
            contextWindow: entry.contextWindow || 0,
            vision: !!entry.vision,
            type: entry.type || 'llm'
        };
    }

    function resolveActiveModelEntry() {
        const info = typeof window.getCurrentModelInfo === 'function' ? window.getCurrentModelInfo() : null;
        if (!info || !info.model) return null;
        const matched = window.findModelEntry?.(info.providerName, info.model)
            || window.findModelEntryFlexible?.(info.providerName, info.model)
            || null;
        if (matched) return matched;
        return {
            id: `${info.providerName || ''}::${info.model}`,
            uuid: '',
            providerName: info.providerName || '',
            name: info.model,
            displayName: info.displayName || info.model,
            url: info.url || '',
            key: info.key || '',
            contextWindow: info.contextWindow || 0,
            vision: !!info.vision,
            useProxy: !!info.useProxy
        };
    }

    function resolveViewerModelEntry(modelSpec) {
        if (!modelSpec || modelSpec === 'active') {
            const active = resolveActiveModelEntry();
            if (!active) throw new Error('No active model is configured. Check Settings → Models.');
            return active;
        }
        const spec = String(modelSpec).trim();
        if (!spec || spec.toLowerCase() === 'active') {
            return resolveViewerModelEntry('active');
        }
        let entry = window.findModelEntryById?.(spec) || null;
        if (!entry && spec.includes('::')) {
            const idx = spec.indexOf('::');
            entry = window.findModelEntryFlexible?.(spec.slice(0, idx), spec.slice(idx + 2)) || null;
        }
        if (!entry && spec.includes('/')) {
            const idx = spec.indexOf('/');
            const provPart = spec.slice(0, idx).trim();
            const modPart = spec.slice(idx + 1).trim();
            const all = typeof window.getAllModelEntries === 'function' ? window.getAllModelEntries() : [];
            const pLower = provPart.toLowerCase();
            const mLower = modPart.toLowerCase();
            entry = all.find(e =>
                e.providerName.toLowerCase() === pLower &&
                (e.name.toLowerCase() === mLower || (e.displayName || '').toLowerCase() === mLower)
            ) || null;
        }
        if (!entry) {
            entry = window.findModelEntryFlexible?.('', spec) || null;
        }
        if (!entry) {
            throw new Error(`Model "${spec}" was not found in Settings → Models.`);
        }
        return entry;
    }

    function sanitizeChatMessages(rawMessages) {
        if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
            throw new Error('chatStream requires a non-empty messages array.');
        }
        const allowedRoles = new Set(['system', 'user', 'assistant']);
        const out = [];
        let imageCount = 0;
        for (const m of rawMessages) {
            if (!m || typeof m !== 'object') throw new Error('Each message must be an object.');
            const role = String(m.role || '').trim().toLowerCase();
            if (!allowedRoles.has(role)) {
                throw new Error(`Unsupported message role: "${m.role}". Allowed: system, user, assistant.`);
            }
            if (Array.isArray(m.content)) {
                const parts = [];
                for (const part of m.content) {
                    if (!part || typeof part !== 'object') {
                        throw new Error('Each message content part must be an object.');
                    }
                    if (part.type === 'text') {
                        parts.push({ type: 'text', text: typeof part.text === 'string' ? part.text : String(part.text ?? '') });
                    } else if (part.type === 'image_url') {
                        const url = part.image_url && typeof part.image_url === 'object' ? part.image_url.url : '';
                        if (typeof url !== 'string' || !url.startsWith('data:image/')) {
                            throw new Error('Invalid image_url part: url must be a data:image/ data URL.');
                        }
                        imageCount++;
                        parts.push({ type: 'image_url', image_url: { url } });
                    } else {
                        throw new Error(`Unsupported message content part type: "${part.type}".`);
                    }
                }
                if (!parts.length) {
                    throw new Error('Message content array cannot be empty.');
                }
                out.push({ role, content: parts });
            } else {
                const content = typeof m.content === 'string' ? m.content : String(m.content ?? '');
                out.push({ role, content });
            }
        }
        return { messages: out, imageCount };
    }

    function resolveToolPermission(toolName, toolObj) {
        const tool = toolObj || window.toolRegistry?.[toolName] || null;
        let level = tool ? (tool.permission || 'ask') : 'ask';
        if (typeof window.getWorkspaceToolsConfig === 'function') {
            const cfg = window.getWorkspaceToolsConfig();
            if (cfg && cfg.permissions && cfg.permissions[toolName]) {
                level = cfg.permissions[toolName];
            }
        } else if (typeof window.loadToolPermState === 'function') {
            const perms = window.loadToolPermState();
            if (perms && perms[toolName]) level = perms[toolName];
        }
        return ['always', 'ask', 'never'].includes(level) ? level : 'ask';
    }

    function inspectWorkspaceTool(toolName) {
        const name = String(toolName || '').trim();
        const tool = (window.toolRegistry && window.toolRegistry[name])
            || (typeof window.getAllTools === 'function' ? window.getAllTools().find(t => t && t.name === name) : null)
            || null;
        if (!tool) {
            return {
                exists: false,
                tool: null,
                name,
                description: '',
                ioKind: 'unknown',
                permission: 'missing',
                builtin: false,
                error: null,
                parameters: { type: 'object', properties: {} }
            };
        }
        const ioKind = typeof window.getToolIOKind === 'function' ? window.getToolIOKind(name) : 'read';
        const permission = resolveToolPermission(name, tool);
        const rawParams = tool.parameters || { type: 'object', properties: {} };
        const parameters = typeof window.stripSchemaExtensions === 'function'
            ? window.stripSchemaExtensions(rawParams)
            : rawParams;
        return {
            exists: true,
            tool,
            name: tool.name,
            description: tool.description || '',
            ioKind,
            permission,
            builtin: !!tool.builtin,
            error: tool.error || null,
            parameters
        };
    }

    function toPublicToolInfo(info) {
        return {
            name: info.name,
            description: info.description,
            ioKind: info.ioKind,
            permission: info.permission,
            builtin: !!info.builtin,
            error: info.error || null,
            parameters: info.parameters
        };
    }

    function startViewerToolRun(vs, req) {
        if (!req || typeof req !== 'object') {
            throw new Error('runTool requires a request object.');
        }
        const toolName = String(req.tool || '').trim();
        if (!toolName) {
            throw new Error('runTool requires a tool name.');
        }
        const info = inspectWorkspaceTool(toolName);
        if (!info.exists) {
            throw new Error(`Tool "${toolName}" is not installed. Install it in Settings → Tools / MCP.`);
        }
        if (info.error) {
            throw new Error(`Tool "${toolName}" is broken: ${info.error}`);
        }
        if (info.permission === 'never') {
            throw new Error(`Tool "${toolName}" is disabled in Settings → Security (permission: never).`);
        }
        if (window.isWorkspaceReadOnly?.() && info.ioKind !== 'read') {
            throw new Error(`Workspace is read-only; cannot run ${info.ioKind} tool "${toolName}".`);
        }
        if (info.permission === 'ask') {
            const grantId = typeof req.grantId === 'string' ? req.grantId.trim() : '';
            const granted = grantId && vs.toolGrants ? vs.toolGrants.get(grantId) : null;
            if (!granted || !granted.has(toolName)) {
                throw new Error(`Tool "${toolName}" requires run approval before execution.`);
            }
        }

        const toolArgs = req.args === undefined ? {} : req.args;
        if (typeof window.validateToolArgs === 'function') {
            const validation = window.validateToolArgs(toolName, toolArgs, null, null);
            if (!validation.valid) {
                throw new Error(`Invalid arguments for tool "${toolName}":\n- ${validation.errors.join('\n- ')}`);
            }
        }

        let timeoutMs;
        if (typeof req.timeoutSec === 'number' && Number.isFinite(req.timeoutSec) && req.timeoutSec > 0) {
            timeoutMs = Math.max(5, Math.min(600, req.timeoutSec)) * 1000;
        }

        const runId = (typeof req.runId === 'string' && req.runId.trim())
            ? req.runId.trim()
            : makeToken();

        if (!vs.activeToolRuns) vs.activeToolRuns = new Map();
        const prev = vs.activeToolRuns.get(runId);
        if (prev) {
            prev.abortedByUser = true;
            try { prev.ctrl.abort(); } catch (_) {}
            vs.activeToolRuns.delete(runId);
        }

        const ctrl = new AbortController();
        const runRec = { ctrl, toolName, abortedByUser: false };
        vs.activeToolRuns.set(runId, runRec);
        notifyBusyChanged();

        const startedAt = performance.now();
        const activeSid = window.state?.activeSessionId || null;

        (async () => {
            try {
                if (typeof window.runToolInWorker !== 'function') {
                    throw new Error('Tool execution worker is unavailable.');
                }
                const result = await window.runToolInWorker(
                    toolName,
                    info.tool,
                    toolArgs,
                    activeSid,
                    null,
                    {
                        headless: true,
                        mode: 'code',
                        hasVision: true,
                        signal: ctrl.signal,
                        timeoutMs,
                        onHeaderMsg: (message) => {
                            if (!vs.closed && !ctrl.signal.aborted) {
                                postEvent(vs, 'toolStatus', {
                                    runId,
                                    message: String(message || '')
                                });
                            }
                        }
                    }
                );

                const output = (result && result.output !== undefined) ? String(result.output) : '(no output)';
                const aborted = !!(result?.aborted || ctrl.signal.aborted || runRec.abortedByUser);

                const images = [];
                if (Array.isArray(result?.images)) {
                    for (const it of result.images) {
                        if (!it) continue;
                        if (typeof it === 'string' && it.startsWith('data:image/')) {
                            images.push({ url: it, label: '' });
                        } else if (typeof it.url === 'string' && it.url.startsWith('data:image/')) {
                            images.push({ url: it.url, label: typeof it.label === 'string' ? it.label : '' });
                        }
                    }
                }
                if (images.length === 0 && typeof result?.image === 'string' && result.image.startsWith('data:image/')) {
                    images.push({ url: result.image, label: '' });
                }

                const ok = !aborted && !output.startsWith('ERROR:');
                const summary = (result && typeof result.summary === 'string' && result.summary)
                    ? result.summary
                    : (!ok && typeof window.summarizeToolError === 'function'
                        ? (window.summarizeToolError(output) || '')
                        : '');

                if (!vs.closed) {
                    postEvent(vs, 'toolDone', {
                        runId,
                        tool: toolName,
                        ok,
                        output,
                        summary,
                        images,
                        elapsedMs: Math.round(performance.now() - startedAt),
                        aborted
                    });
                }
            } catch (err) {
                if (!vs.closed) {
                    const errMsg = (err && err.message) ? err.message : String(err);
                    postEvent(vs, 'toolError', {
                        runId,
                        tool: toolName,
                        error: errMsg,
                        elapsedMs: Math.round(performance.now() - startedAt),
                        aborted: !!(err?.aborted || ctrl.signal.aborted || runRec.abortedByUser)
                    });
                }
            } finally {
                if (vs.activeToolRuns && vs.activeToolRuns.get(runId) === runRec) {
                    vs.activeToolRuns.delete(runId);
                }
                notifyBusyChanged();
            }
        })();

        return { runId, tool: toolName, ioKind: info.ioKind };
    }

    function buildChatRequestBody(entry, messages, rawParams) {
        const body = {
            model: entry.name,
            messages,
            stream: true,
            stream_options: { include_usage: true }
        };
        const params = (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) ? rawParams : {};
        // Fall back to resolved model params for anything not explicitly passed.
        if (typeof window.applyResolvedParamsToBody === 'function') {
            const resolved = entry.resolvedParams || (typeof window.resolveModelParams === 'function' ? window.resolveModelParams(entry) : null);
            if (resolved) {
                const merged = window.applyResolvedParamsToBody({}, resolved);
                Object.keys(merged).forEach(k => { if (params[k] === undefined && body[k] === undefined) body[k] = merged[k]; });
            }
        }

        if (typeof params.temperature === 'number' && Number.isFinite(params.temperature)) {
            body.temperature = params.temperature;
        }
        if (typeof params.top_p === 'number' && Number.isFinite(params.top_p)) {
            body.top_p = params.top_p;
        }
        if (typeof params.max_completion_tokens === 'number' && Number.isFinite(params.max_completion_tokens) && params.max_completion_tokens > 0) {
            body.max_completion_tokens = Math.floor(params.max_completion_tokens);
        }
        if (typeof params.max_tokens === 'number' && Number.isFinite(params.max_tokens) && params.max_tokens > 0) {
            body.max_tokens = Math.floor(params.max_tokens);
        }
        if (typeof params.reasoning_effort === 'string' && params.reasoning_effort.trim()) {
            body.reasoning_effort = params.reasoning_effort.trim().toLowerCase();
        }
        if (typeof params.stop === 'string' && params.stop.length > 0) {
            body.stop = params.stop;
        } else if (Array.isArray(params.stop) && params.stop.length > 0) {
            body.stop = params.stop.map(s => String(s));
        }
        if (params.response_format && typeof params.response_format === 'object' && !Array.isArray(params.response_format)) {
            body.response_format = params.response_format;
        }
        if (typeof params.presence_penalty === 'number' && Number.isFinite(params.presence_penalty)) {
            body.presence_penalty = params.presence_penalty;
        }
        if (typeof params.frequency_penalty === 'number' && Number.isFinite(params.frequency_penalty)) {
            body.frequency_penalty = params.frequency_penalty;
        }
        if (typeof params.seed === 'number' && Number.isFinite(params.seed)) {
            body.seed = Math.floor(params.seed);
        }

        if (params.extra && typeof params.extra === 'object' && !Array.isArray(params.extra)) {
            for (const [k, v] of Object.entries(params.extra)) {
                if (k === 'model' || k === 'messages' || v === undefined) continue;
                body[k] = v;
            }
        }

        if (body.stream === false) {
            delete body.stream_options;
        }
        return body;
    }

    function extractUsageFromPayload(json, prevUsage) {
        if (!json || typeof json !== 'object') return prevUsage || null;
        if (json.usage && typeof json.usage === 'object') {
            return {
                prompt_tokens: json.usage.prompt_tokens ?? prevUsage?.prompt_tokens ?? 0,
                completion_tokens: json.usage.completion_tokens ?? prevUsage?.completion_tokens ?? 0,
                total_tokens: json.usage.total_tokens ?? (
                    (json.usage.prompt_tokens ?? prevUsage?.prompt_tokens ?? 0) +
                    (json.usage.completion_tokens ?? prevUsage?.completion_tokens ?? 0)
                )
            };
        }
        if (json.timings && typeof json.timings === 'object') {
            const promptN = json.timings.prompt_n || prevUsage?.prompt_tokens || 0;
            const predictedN = json.timings.predicted_n || 0;
            return {
                prompt_tokens: promptN,
                completion_tokens: predictedN,
                total_tokens: promptN + predictedN
            };
        }
        return prevUsage || null;
    }

    function startViewerChatStream(vs, req) {
        if (!req || typeof req !== 'object') {
            throw new Error('chatStream requires a request object.');
        }
        const entry = resolveViewerModelEntry(req.model);
        const base = String(entry.url || '').trim().replace(/\/+$/, '');
        if (!base) {
            throw new Error(`No endpoint URL configured for model "${entry.name || 'unknown'}" (${entry.providerName || 'unknown provider'}). Check Settings → Models.`);
        }
        let baseUrl;
        try {
            baseUrl = new URL(base);
        } catch (_) {
            throw new Error(`Invalid endpoint URL for model "${entry.name}" (${entry.providerName}).`);
        }
        if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
            throw new Error(`Unsupported endpoint protocol for model "${entry.name}".`);
        }

        const { messages: cleanMessages, imageCount } = sanitizeChatMessages(req.messages);
        if (imageCount > 0 && !entry.vision) {
            throw new Error(`Step attaches ${imageCount} image(s), but "${entry.displayName || entry.name}" does not have vision enabled in Settings → Models.`);
        }
        const requestBody = buildChatRequestBody(entry, cleanMessages, req.params);
        const targetUrl = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
        const reqUrl = entry.useProxy ? '/proxy' : targetUrl;
        const headers = { 'Content-Type': 'application/json' };
        if (entry.key) headers['Authorization'] = `Bearer ${entry.key}`;
        if (entry.useProxy) headers['x-proxy-target'] = targetUrl;

        const streamId = (typeof req.streamId === 'string' && req.streamId.trim())
            ? req.streamId.trim()
            : makeToken();
        const publicModel = toPublicModelInfo(entry);

        if (!vs.activeStreams) vs.activeStreams = new Map();
        const prev = vs.activeStreams.get(streamId);
        if (prev) {
            try { prev.abortedByUser = true; prev.ctrl.abort(); } catch (_) {}
            vs.activeStreams.delete(streamId);
        }

        const ctrl = new AbortController();
        const streamRec = { ctrl, abortedByUser: false };
        vs.activeStreams.set(streamId, streamRec);
        notifyBusyChanged();

        const startedAt = performance.now();

        (async () => {
            let fullText = '';
            let fullReasoning = '';
            let latestUsage = null;
            let finishReason = null;

            try {
                let resp;
                try {
                    resp = await fetch(reqUrl, {
                        method: 'POST',
                        headers,
                        signal: ctrl.signal,
                        body: JSON.stringify(requestBody)
                    });
                } catch (fetchErr) {
                    if (fetchErr && fetchErr.name === 'AbortError') {
                        if (!vs.closed) {
                            postEvent(vs, 'chatDone', {
                                streamId,
                                text: fullText,
                                reasoning: fullReasoning,
                                usage: latestUsage,
                                finishReason: 'abort',
                                elapsedMs: Math.round(performance.now() - startedAt),
                                model: publicModel,
                                aborted: true
                            });
                        }
                        return;
                    }
                    throw new Error(`Connection reset or server unreachable for model "${entry.name}" (${entry.providerName}). Verify endpoint is running and proxy/CORS settings are configured.`);
                }

                if (!resp.ok) {
                    let detail = '';
                    try {
                        const rawText = await resp.text();
                        try {
                            const errJson = JSON.parse(rawText);
                            detail = errJson.error?.message || (typeof errJson.error === 'string' ? errJson.error : '') || rawText.slice(0, 600);
                        } catch (_) {
                            detail = rawText.slice(0, 600);
                        }
                    } catch (_) {}
                    detail = redactSecret(detail || resp.statusText || '', entry.key).trim();
                    const errMsg = `HTTP ${resp.status}${detail ? ': ' + detail : ''}`;
                    if (!vs.closed) {
                        postEvent(vs, 'chatError', {
                            streamId,
                            error: errMsg,
                            status: resp.status,
                            elapsedMs: Math.round(performance.now() - startedAt)
                        });
                    }
                    return;
                }

                const contentType = (resp.headers.get('content-type') || '').toLowerCase();
                if (requestBody.stream === false || contentType.includes('application/json') || !resp.body) {
                    const rawText = await resp.text();
                    let json;
                    try {
                        json = JSON.parse(rawText);
                    } catch (_) {
                        throw new Error(`Invalid JSON response from model endpoint: ${redactSecret(rawText.slice(0, 300), entry.key)}`);
                    }
                    if (json.error) {
                        const msg = json.error.message || (typeof json.error === 'string' ? json.error : JSON.stringify(json.error));
                        throw new Error(redactSecret(msg, entry.key));
                    }
                    const choice = json.choices && json.choices[0];
                    const msgObj = (choice && choice.message) || {};
                    fullText = typeof msgObj.content === 'string' ? msgObj.content : '';
                    fullReasoning = typeof msgObj.reasoning_content === 'string'
                        ? msgObj.reasoning_content
                        : (typeof msgObj.reasoning === 'string'
                            ? msgObj.reasoning
                            : (typeof msgObj.thinking === 'string' ? msgObj.thinking : ''));
                    latestUsage = extractUsageFromPayload(json, latestUsage);
                    finishReason = (choice && choice.finish_reason) || 'stop';

                    if (!vs.closed) {
                        if (fullText || fullReasoning) {
                            postEvent(vs, 'chatChunk', {
                                streamId,
                                delta: fullText,
                                reasoningDelta: fullReasoning
                            });
                        }
                        postEvent(vs, 'chatDone', {
                            streamId,
                            text: fullText,
                            reasoning: fullReasoning,
                            usage: latestUsage,
                            finishReason,
                            elapsedMs: Math.round(performance.now() - startedAt),
                            model: publicModel,
                            aborted: false
                        });
                    }
                    return;
                }

                const reader = resp.body.getReader();
                const decoder = new TextDecoder();
                let sseBuffer = '';

                const processSseLine = (rawLine) => {
                    const line = rawLine.trim();
                    if (!line.startsWith('data:')) return;
                    const dataStr = line.replace(/^data:\s*/, '').trim();
                    if (!dataStr || dataStr === '[DONE]') return;
                    let json;
                    try {
                        json = JSON.parse(dataStr);
                    } catch (_) {
                        return;
                    }
                    if (json.error) {
                        const msg = json.error.message || (typeof json.error === 'string' ? json.error : JSON.stringify(json.error));
                        const err = new Error(redactSecret(msg, entry.key));
                        err.__sseFatal = true;
                        throw err;
                    }
                    latestUsage = extractUsageFromPayload(json, latestUsage);
                    if (!json.choices || !json.choices.length) return;
                    const choice = json.choices[0];
                    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
                        finishReason = choice.finish_reason;
                    }
                    const delta = choice.delta;
                    if (!delta) return;
                    const deltaText = typeof delta.content === 'string' ? delta.content : '';
                    const reasoningDelta = typeof delta.reasoning_content === 'string'
                        ? delta.reasoning_content
                        : (typeof delta.reasoning === 'string'
                            ? delta.reasoning
                            : (typeof delta.thinking === 'string' ? delta.thinking : ''));
                    if (deltaText) fullText += deltaText;
                    if (reasoningDelta) fullReasoning += reasoningDelta;
                    if ((deltaText || reasoningDelta) && !vs.closed) {
                        postEvent(vs, 'chatChunk', {
                            streamId,
                            delta: deltaText,
                            reasoningDelta
                        });
                    }
                };

                while (true) {
                    if (ctrl.signal.aborted || vs.closed) {
                        try { reader.cancel(); } catch (_) {}
                        break;
                    }
                    let chunk;
                    try {
                        chunk = await reader.read();
                    } catch (readErr) {
                        if (ctrl.signal.aborted || (readErr && readErr.name === 'AbortError')) {
                            break;
                        }
                        throw readErr;
                    }
                    const { done, value } = chunk;
                    if (done) break;
                    sseBuffer += decoder.decode(value, { stream: true });
                    const lines = sseBuffer.split('\n');
                    sseBuffer = lines.pop() || '';
                    for (const rawLine of lines) {
                        processSseLine(rawLine);
                    }
                }

                if (!ctrl.signal.aborted && !vs.closed) {
                    const tail = decoder.decode();
                    if (tail) sseBuffer += tail;
                    if (sseBuffer.trim()) {
                        for (const rawLine of sseBuffer.split('\n')) {
                            processSseLine(rawLine);
                        }
                    }
                }

                if (!vs.closed) {
                    const wasAborted = !!(ctrl.signal.aborted || streamRec.abortedByUser);
                    postEvent(vs, 'chatDone', {
                        streamId,
                        text: fullText,
                        reasoning: fullReasoning,
                        usage: latestUsage,
                        finishReason: wasAborted ? 'abort' : (finishReason || 'stop'),
                        elapsedMs: Math.round(performance.now() - startedAt),
                        model: publicModel,
                        aborted: wasAborted
                    });
                }
            } catch (err) {
                if (!vs.closed) {
                    const errMsg = redactSecret((err && err.message) ? err.message : String(err), entry.key);
                    postEvent(vs, 'chatError', {
                        streamId,
                        error: errMsg,
                        status: err && typeof err.status === 'number' ? err.status : null,
                        elapsedMs: Math.round(performance.now() - startedAt)
                    });
                }
            } finally {
                if (vs.activeStreams && vs.activeStreams.get(streamId) === streamRec) {
                    vs.activeStreams.delete(streamId);
                }
                notifyBusyChanged();
            }
        })();

        return { streamId, model: publicModel };
    }

    async function readWorkspaceBytes(fp) {
        if (window.isFileDirty?.(fp) && typeof window.monacoModels !== 'undefined' && window.monacoModels && window.monacoModels.has(fp)) {
            return new TextEncoder().encode(window.monacoModels.get(fp).getValue());
        }
        const reg = window.registry;
        const stored = reg && reg.files ? reg.files[fp] : undefined;
        if (typeof Blob !== 'undefined' && stored instanceof Blob) {
            if (stored.size > MAX_BINARY_BYTES) throw new Error(`File exceeds ${MAX_BINARY_BYTES / (1024 * 1024)}MB limit.`);
            return new Uint8Array(await stored.arrayBuffer());
        }
        if (!window.rootHandle) {
            if (typeof stored === 'string') return new TextEncoder().encode(stored);
            throw new Error(`File not found: ${fp}`);
        }
        const file = await window.getFileByPath(fp);
        if (file.size > MAX_BINARY_BYTES) throw new Error(`File exceeds ${MAX_BINARY_BYTES / (1024 * 1024)}MB limit.`);
        return new Uint8Array(await file.arrayBuffer());
    }

    function buildBootstrapSrcdoc(token, themeSnapshot) {
        const themeCss = Object.entries(themeSnapshot.vars || {})
            .map(([k, v]) => `${k}: ${v};`)
            .join('\n');

        return `<!DOCTYPE html>
<html lang="en" class="${themeSnapshot.classes || ''}">
<head>
<meta charset="UTF-8">
<style id="ion-theme-vars">
:root {
color-scheme: ${themeColorScheme(themeSnapshot.theme || 'dark')};
${themeCss}
}
</style>
<style>
*, *::before, *::after { box-sizing: border-box; }
html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--bg-main, #1e1e1e);
    color: var(--fg, #e2e8f0);
    font-family: var(--font-sans, Inter, system-ui, -apple-system, sans-serif);
    font-size: 13px;
}
#viewer-root {
    width: 100%;
    height: 100%;
    overflow: auto;
    position: relative;
}
.ion-viewer-error {
    margin: 24px;
    padding: 14px 16px;
    border-radius: 8px;
    border: 1px solid var(--red, #f85149);
    background: rgba(248, 81, 73, 0.08);
    color: var(--fg, #e2e8f0);
    font-family: var(--font-mono, monospace);
    font-size: 12px;
    white-space: pre-wrap;
}
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.25); border-radius: 4px; }
::-webkit-scrollbar-thumb:hover { background: rgba(148, 163, 184, 0.42); }
</style>
</head>
<body>
<div id="viewer-root"></div>
<script>
(function() {
    "use strict";
    const TOKEN = ${JSON.stringify(token)};
    let reqId = 0;
    let streamSeq = 0;
    let toolSeq = 0;
    const pending = new Map();
    const activeStreams = new Map();
    const activeToolRuns = new Map();
    const listeners = {
        fileChanged: new Set(),
        themeChanged: new Set(),
        readOnlyChanged: new Set(),
        settingsChanged: new Set(),
        action: new Set(),
        saveRequested: new Set()
    };
    let teardownFn = null;
    let fileState = null;

    function callHost(method, args, transfer) {
        const id = ++reqId;
        return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            parent.postMessage({ __ionViewer: true, token: TOKEN, type: 'rpc', id, method, args: args || [] }, '*', transfer || []);
        });
    }

    function applyTheme(snap) {
        if (!snap) return;
        // Drive the class list from the snapshot rather than re-deriving it
        // from theme === 'light', so a third theme reaches the iframe too.
        // Unknown classes are dropped by the whitelist below so a snapshot
        // cannot smuggle anything in, and an absent classes field falls back
        // to the old light-only toggle for snapshots made before that field.
        // NOTE: this whole function is emitted as a STRING - it lives inside
        // the srcdoc template literal - so backticks are forbidden in its body
        // and backslashes are consumed by the outer literal, which would
        // silently corrupt a regex. Plain split(' ') + a filter avoids both.
        var wanted = [];
        if (typeof snap.classes === 'string') {
            wanted = snap.classes.split(' ').filter(function (c) {
                return c === 'theme-light' || c === 'theme-medium';
            });
        } else if (snap.theme === 'light') {
            wanted = ['theme-light'];
        }
        ['theme-light', 'theme-medium'].forEach(function (name) {
            document.documentElement.classList.toggle(name, wanted.indexOf(name) !== -1);
        });
        var scheme = (snap.theme || 'dark') === 'light' ? 'light' : 'dark';
        const cssVars = Object.entries(snap.vars || {}).map(([k, v]) => k + ': ' + v + ';').join('\\n');
        const styleEl = document.getElementById('ion-theme-vars');
        if (styleEl) {
            styleEl.textContent = ':root {\\ncolor-scheme: ' + scheme + ';\\n' + cssVars + '\\n}';
        }
    }

    function showFatalError(msg) {
        const root = document.getElementById('viewer-root');
        if (!root) return;
        root.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'ion-viewer-error';
        box.textContent = 'Viewer error: ' + msg;
        root.appendChild(box);
    }

    function onEvent(name, fn) {
        if (typeof fn !== 'function' || !listeners[name]) return () => {};
        listeners[name].add(fn);
        return () => listeners[name].delete(fn);
    }

    function emit(name, payload) {
        const set = listeners[name];
        if (!set) return;
        for (const fn of Array.from(set)) {
            try { fn(payload); } catch (err) { console.error('[viewer listener]', name, err); }
        }
    }

    // App-level shortcuts must be forwarded to the host: a keydown inside this
    // frame is dispatched on this document and never reaches the parent, so
    // Ctrl/Cmd+[ would otherwise do nothing (or, on macOS, navigate Back).
    // Mirrors globalShortcutForKeyEvent() in ui_layout.js. Bracket/page combos
    // reject Alt only; Ctrl/Cmd+S additionally rejects Shift, as before.
    document.addEventListener('keydown', (e) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
        const k = e.key || '';
        if (!e.shiftKey && k.toLowerCase() === 's') {
            e.preventDefault();
            parent.postMessage({ __ionViewer: true, token: TOKEN, type: 'shortcut', key: 'save' }, '*');
            return;
        }
        var skey = null;
        if (k === '[' || e.code === 'BracketLeft') skey = 'sidebar';
        else if (k === ']' || e.code === 'BracketRight') skey = 'splitview';
        else if (k === 'PageUp') skey = 'tabprev';
        else if (k === 'PageDown') skey = 'tabnext';
        if (!skey) return;
        e.preventDefault();
        e.stopPropagation();
        parent.postMessage({ __ionViewer: true, token: TOKEN, type: 'shortcut', key: skey }, '*');
    }, true);

    window.addEventListener('message', async (e) => {
        const msg = e.data;
        if (!msg || !msg.__ionViewerHost || msg.token !== TOKEN) return;

        if (msg.type === 'rpc-result') {
            const p = pending.get(msg.id);
            if (!p) return;
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error));
            else p.resolve(msg.value);
            return;
        }

        if (msg.type === 'event') {
            if (msg.name === 'chatChunk') {
                const p = msg.payload || {};
                const s = activeStreams.get(p.streamId);
                if (s && s.onChunk) {
                    try { s.onChunk(p); } catch (err) { console.error('[viewer chatChunk]', err); }
                }
                return;
            }
            if (msg.name === 'chatDone') {
                const p = msg.payload || {};
                const s = activeStreams.get(p.streamId);
                if (s) {
                    activeStreams.delete(p.streamId);
                    if (s.onDone) {
                        try { s.onDone(p); } catch (err) { console.error('[viewer chatDone]', err); }
                    }
                    s.resolve(p);
                }
                return;
            }
            if (msg.name === 'chatError') {
                const p = msg.payload || {};
                const s = activeStreams.get(p.streamId);
                if (s) {
                    activeStreams.delete(p.streamId);
                    if (s.onError) {
                        try { s.onError(p); } catch (err) { console.error('[viewer chatError]', err); }
                    }
                    const err = new Error(p.error || 'Chat stream error');
                    if (p.status != null) err.status = p.status;
                    s.reject(err);
                }
                return;
            }
            if (msg.name === 'toolStatus') {
                const p = msg.payload || {};
                const t = activeToolRuns.get(p.runId);
                if (t && t.onStatus) {
                    try { t.onStatus(p); } catch (err) { console.error('[viewer toolStatus]', err); }
                }
                return;
            }
            if (msg.name === 'toolDone') {
                const p = msg.payload || {};
                const t = activeToolRuns.get(p.runId);
                if (t) {
                    activeToolRuns.delete(p.runId);
                    if (t.onDone) {
                        try { t.onDone(p); } catch (err) { console.error('[viewer toolDone]', err); }
                    }
                    t.resolve(p);
                }
                return;
            }
            if (msg.name === 'toolError') {
                const p = msg.payload || {};
                const t = activeToolRuns.get(p.runId);
                if (t) {
                    activeToolRuns.delete(p.runId);
                    if (t.onError) {
                        try { t.onError(p); } catch (err) { console.error('[viewer toolError]', err); }
                    }
                    const err = new Error(p.error || 'Tool run error');
                    if (p.aborted) err.aborted = true;
                    t.reject(err);
                }
                return;
            }
            if (msg.name === 'themeChanged') {
                applyTheme(msg.payload);
            } else if (msg.name === 'readOnlyChanged' && fileState) {
                fileState.readOnly = !!(msg.payload && msg.payload.readOnly);
            }
            emit(msg.name, msg.payload);
            return;
        }

        if (msg.type === 'destroy') {
            if (typeof teardownFn === 'function') {
                try { teardownFn(); } catch (_) {}
                teardownFn = null;
            }
            return;
        }

        if (msg.type === 'init') {
            fileState = Object.assign({}, msg.file || {});
            const root = document.getElementById('viewer-root');
            const api = {
                file: fileState,
                readText: () => callHost('readText'),
                readBytes: () => callHost('readBytes'),
                readRelatedText: (relPath, opts) => callHost('readRelatedText', [relPath, opts || {}]),
                readRelatedBytes: (relPath, opts) => callHost('readRelatedBytes', [relPath, opts || {}]),
                readRelatedImageDataUrl: (relPath, opts) => callHost('readRelatedImageDataUrl', [relPath, opts || {}]),
                writeRelatedFile: (relPath, content, opts) => {
                    if (content instanceof Uint8Array) {
                        const copy = content.slice();
                        return callHost('writeRelatedFile', [relPath, copy, opts || {}], [copy.buffer]);
                    }
                    if (content instanceof ArrayBuffer) {
                        const copy = content.slice(0);
                        return callHost('writeRelatedFile', [relPath, new Uint8Array(copy), opts || {}], [copy]);
                    }
                    return callHost('writeRelatedFile', [relPath, content, opts || {}]);
                },
                listFiles: (opts) => callHost('listFiles', [opts || {}]),
                listModels: () => callHost('listModels'),
                getActiveModel: () => callHost('getActiveModel'),
                abortChat: (streamId) => callHost('abortChat', [streamId]),
                listTools: () => callHost('listTools'),
                requestToolApproval: (toolNames, opts) => callHost('requestToolApproval', [toolNames || [], opts || {}]),
                revokeToolApproval: (grantId) => callHost('revokeToolApproval', [grantId]),
                abortTool: (runId) => callHost('abortTool', [runId]),
                runTool: (req, callbacks) => {
                    const rid = 't_' + (++toolSeq) + '_' + Date.now().toString(36);
                    const cbs = (callbacks && typeof callbacks === 'object') ? callbacks : {};
                    let resolveFn, rejectFn;
                    const promise = new Promise((resolve, reject) => {
                        resolveFn = resolve;
                        rejectFn = reject;
                    });
                    activeToolRuns.set(rid, {
                        onStatus: typeof cbs.onStatus === 'function' ? cbs.onStatus : null,
                        onDone: typeof cbs.onDone === 'function' ? cbs.onDone : null,
                        onError: typeof cbs.onError === 'function' ? cbs.onError : null,
                        resolve: resolveFn,
                        reject: rejectFn
                    });
                    const payload = Object.assign({}, req || {}, { runId: rid });
                    callHost('runTool', [payload]).catch((err) => {
                        const entry = activeToolRuns.get(rid);
                        if (!entry) return;
                        activeToolRuns.delete(rid);
                        const errMsg = (err && err.message) ? err.message : String(err);
                        if (entry.onError) {
                            try { entry.onError({ runId: rid, error: errMsg }); } catch (_) {}
                        }
                        entry.reject(new Error(errMsg));
                    });
                    return {
                        runId: rid,
                        abort: () => callHost('abortTool', [rid]),
                        promise
                    };
                },
                chatStream: (req, callbacks) => {
                    const sid = 's_' + (++streamSeq) + '_' + Date.now().toString(36);
                    const cbs = (callbacks && typeof callbacks === 'object') ? callbacks : {};
                    let resolveFn, rejectFn;
                    const promise = new Promise((resolve, reject) => {
                        resolveFn = resolve;
                        rejectFn = reject;
                    });
                    activeStreams.set(sid, {
                        onChunk: typeof cbs.onChunk === 'function' ? cbs.onChunk : null,
                        onDone: typeof cbs.onDone === 'function' ? cbs.onDone : null,
                        onError: typeof cbs.onError === 'function' ? cbs.onError : null,
                        resolve: resolveFn,
                        reject: rejectFn
                    });
                    const payload = Object.assign({}, req || {}, { streamId: sid });
                    callHost('chatStream', [payload]).catch((err) => {
                        const entry = activeStreams.get(sid);
                        if (!entry) return;
                        activeStreams.delete(sid);
                        const errMsg = (err && err.message) ? err.message : String(err);
                        if (entry.onError) {
                            try { entry.onError({ streamId: sid, error: errMsg }); } catch (_) {}
                        }
                        entry.reject(new Error(errMsg));
                    });
                    return {
                        streamId: sid,
                        abort: () => callHost('abortChat', [sid]),
                        promise
                    };
                },
                updateContent: (text, opts) => callHost('updateContent', [text, opts || {}]),
                writeFile: (content) => {
                    if (content instanceof Uint8Array) {
                        const copy = content.slice();
                        return callHost('writeFile', [copy], [copy.buffer]);
                    }
                    if (content instanceof ArrayBuffer) {
                        const copy = content.slice(0);
                        return callHost('writeFile', [new Uint8Array(copy)], [copy]);
                    }
                    return callHost('writeFile', [content]);
                },
                setDirty: (dirty) => callHost('setDirty', [!!dirty]),
                setBusy: (busy) => callHost('setBusy', [!!busy]),
                setActions: (actions) => callHost('setActions', [actions || []]),
                getSetting: (key) => callHost('getSetting', [key]),
                getAllSettings: () => callHost('getAllSettings'),
                showToast: (text, kind) => callHost('showToast', [text, kind || 'info']),
                copyText: (text) => callHost('copyText', [text]),
                openFile: (relPath, opts) => callHost('openFile', [relPath, opts || {}]),
                onAction: (fn) => onEvent('action', fn),
                onFileChanged: (fn) => onEvent('fileChanged', fn),
                onThemeChanged: (fn) => onEvent('themeChanged', fn),
                onReadOnlyChanged: (fn) => onEvent('readOnlyChanged', fn),
                onSettingsChanged: (fn) => onEvent('settingsChanged', fn),
                onSaveRequested: (fn) => onEvent('saveRequested', fn)
            };

            try {
                const factory = new Function(
                    'root',
                    'api',
                    msg.code + '\\nif (typeof mount !== "function") { throw new Error("Viewer plugin must define async function mount(root, api)."); }\\nreturn mount(root, api);'
                );
                const ret = await factory(root, api);
                if (typeof ret === 'function') teardownFn = ret;
                parent.postMessage({ __ionViewer: true, token: TOKEN, type: 'mounted' }, '*');
            } catch (err) {
                const errMsg = (err && err.stack) ? err.stack : String(err);
                showFatalError(errMsg);
                parent.postMessage({ __ionViewer: true, token: TOKEN, type: 'error', error: errMsg }, '*');
            }
        }
    });

    parent.postMessage({ __ionViewer: true, token: TOKEN, type: 'ready' }, '*');
})();
<\/script>
<\/body>
<\/html>`;
    // NOTE: the escaped script tag above is load-bearing -- it stops this srcdoc
    // from terminating the outer script element once this file is inlined into
    // the single-file index.html, and esbuild preserves that escaping.
    //
    // The escaped body/html tags are belt-and-braces only. Verified against a
    // real build: esbuild --minify normalises '<\/body>' back to a raw body
    // close tag, so this file DOES still hand the bundle a literal one. What
    // actually makes the single-file build correct is reserve_body_anchor() in
    // build_esbuild.py, which splices generated blocks at the document's real
    // body close tag instead of the first match. Keep these escapes anyway:
    // they cost nothing, they hold for any un-minified build, and they document
    // why the anchor must be reserved.
    }

    async function handleRpc(vs, method, args) {
        const viewer = window.getViewerById?.(vs.viewerId);
        const caps = new Set((viewer && viewer.capabilities) || ['read']);
        const hasCap = (cap) => caps.has(cap);

        switch (method) {
            case 'readText': {
                const guard = checkPathGuard(vs.fp);
                if (guard) throw new Error(guard);
                return { value: await readWorkspaceText(vs.fp) };
            }
            case 'readBytes': {
                const guard = checkPathGuard(vs.fp);
                if (guard) throw new Error(guard);
                const bytes = await readWorkspaceBytes(vs.fp);
                return { value: bytes, transfer: [bytes.buffer] };
            }
            case 'readRelatedText': {
                if (!hasCap('relatedFiles')) throw new Error('Viewer does not declare "relatedFiles" capability.');
                const opts = (args[1] && typeof args[1] === 'object') ? args[1] : {};
                const res = normalizeRelPath(vs.fp, args[0], opts);
                if (res.error) throw new Error(res.error);
                const guard = checkPathGuard(res.path);
                if (guard) throw new Error(guard);
                return { value: await readRelatedWorkspaceText(res.path) };
            }
            case 'readRelatedBytes': {
                if (!hasCap('relatedFiles')) throw new Error('Viewer does not declare "relatedFiles" capability.');
                const opts = (args[1] && typeof args[1] === 'object') ? args[1] : {};
                const res = normalizeRelPath(vs.fp, args[0], opts);
                if (res.error) throw new Error(res.error);
                const guard = checkPathGuard(res.path);
                if (guard) throw new Error(guard);
                const bytes = await readWorkspaceBytes(res.path);
                return { value: bytes, transfer: [bytes.buffer] };
            }
            case 'readRelatedImageDataUrl': {
                if (!hasCap('relatedFiles')) throw new Error('Viewer does not declare "relatedFiles" capability.');
                const opts = (args[1] && typeof args[1] === 'object') ? args[1] : {};
                const res = normalizeRelPath(vs.fp, args[0], opts);
                if (res.error) throw new Error(res.error);
                const guard = checkPathGuard(res.path);
                if (guard) throw new Error(guard);
                if (typeof window.readImageDataUrl !== 'function') {
                    throw new Error('Workspace image reader is unavailable.');
                }
                const dataUrl = await window.readImageDataUrl(res.path);
                if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
                    throw new Error(`"${res.path}" is not a readable image file in the workspace.`);
                }
                return { value: { dataUrl, path: res.path } };
            }
            case 'writeRelatedFile': {
                if (!hasCap('writeRelated')) throw new Error('Viewer does not declare "writeRelated" capability.');
                if (window.isWorkspaceReadOnly?.()) throw new Error('Workspace is read-only.');
                const opts = (args[2] && typeof args[2] === 'object') ? args[2] : {};
                const res = normalizeRelPath(vs.fp, args[0], opts);
                if (res.error) throw new Error(res.error);
                const targetPath = res.path;
                const guard = checkPathGuard(targetPath);
                if (guard) throw new Error(guard);
                if (window.registry?.meta?.[targetPath]?.kind === 'directory') {
                    throw new Error(`Cannot write to directory: ${targetPath}`);
                }
                const rawContent = args[1];
                const isBin = (rawContent instanceof Uint8Array)
                    || (rawContent instanceof ArrayBuffer)
                    || (typeof Blob !== 'undefined' && rawContent instanceof Blob);
                const content = isBin ? rawContent : String(rawContent ?? '');

                if (opts.sidecar === true) {
                    if (window.fs && typeof window.fs.ensureParentDirs === 'function') {
                        await window.fs.ensureParentDirs(targetPath, { track: false });
                    }
                    await window.rawWrite(targetPath, content);
                    if (!isBin && window.registry?.meta?.[targetPath]) {
                        window.registry.meta[targetPath].size = new TextEncoder().encode(content).byteLength;
                        window.registry.meta[targetPath].mtime = Date.now() / 1000;
                    }
                    if (!isBin && typeof window.monacoModels !== 'undefined' && window.monacoModels && window.monacoModels.has(targetPath)) {
                        const model = window.monacoModels.get(targetPath);
                        if (typeof window.setModelFromDisk === 'function') {
                            window.setModelFromDisk(targetPath, model, content);
                        }
                    }
                    window.renderExplorerTree?.();
                    window.updateStatusInfo?.();
                } else {
                    const writeRes = await window.writeDisk(targetPath, content);
                    if (writeRes && writeRes.output && writeRes.output.startsWith('ERROR:')) {
                        throw new Error(writeRes.output);
                    }
                }
                if (targetPath !== vs.fp) {
                    notifyFileChanged(targetPath, 'viewer');
                }
                return { value: { path: targetPath } };
            }
            case 'listFiles': {
                if (!hasCap('listFiles')) throw new Error('Viewer does not declare "listFiles" capability.');
                const opts = (args[0] && typeof args[0] === 'object') ? args[0] : {};
                const prefRes = normalizeDirPrefix(vs.fp, opts.prefix, opts);
                if (prefRes.error) throw new Error(prefRes.error);
                const prefix = prefRes.prefix;
                const exts = Array.isArray(opts.extensions)
                    ? opts.extensions
                        .filter(x => typeof x === 'string' && x.trim())
                        .map(x => {
                            const s = x.trim().toLowerCase();
                            return s.startsWith('.') ? s : '.' + s;
                        })
                    : null;

                const metaMap = window.registry?.meta || {};
                const list = Object.keys(metaMap).filter(f => {
                    if (metaMap[f]?.kind !== 'file') return false;
                    if (checkPathGuard(f)) return false;
                    if (prefix && f !== prefix && !f.startsWith(prefix + '/')) return false;
                    if (exts && exts.length > 0) {
                        const lower = f.toLowerCase();
                        if (!exts.some(ext => lower.endsWith(ext))) return false;
                    }
                    return true;
                }).sort();
                return { value: list };
            }
            case 'listModels': {
                if (!hasCap('model')) throw new Error('Viewer does not declare "model" capability.');
                const entries = typeof window.getAllModelEntries === 'function' ? window.getAllModelEntries() : [];
                return { value: entries.map(toPublicModelInfo) };
            }
            case 'getActiveModel': {
                if (!hasCap('model')) throw new Error('Viewer does not declare "model" capability.');
                return { value: toPublicModelInfo(resolveActiveModelEntry()) };
            }
            case 'chatStream': {
                if (!hasCap('model')) throw new Error('Viewer does not declare "model" capability.');
                return { value: startViewerChatStream(vs, args[0]) };
            }
            case 'abortChat': {
                if (!hasCap('model')) throw new Error('Viewer does not declare "model" capability.');
                const sid = String(args[0] || '');
                const rec = vs.activeStreams?.get(sid);
                if (rec) {
                    rec.abortedByUser = true;
                    try { rec.ctrl.abort(); } catch (_) {}
                    vs.activeStreams.delete(sid);
                    notifyBusyChanged();
                    return { value: true };
                }
                return { value: false };
            }
            case 'listTools': {
                if (!hasCap('tools')) throw new Error('Viewer does not declare "tools" capability.');
                const all = typeof window.getAllTools === 'function'
                    ? window.getAllTools()
                    : Object.values(window.toolRegistry || {});
                const list = all
                    .filter(t => t && typeof t.name === 'string' && t.name)
                    .map(t => toPublicToolInfo(inspectWorkspaceTool(t.name)))
                    .sort((a, b) => a.name.localeCompare(b.name));
                return { value: list };
            }
            case 'requestToolApproval': {
                if (!hasCap('tools')) throw new Error('Viewer does not declare "tools" capability.');
                const rawNames = Array.isArray(args[0]) ? args[0] : [];
                const opts = (args[1] && typeof args[1] === 'object') ? args[1] : {};
                const uniqueNames = [];
                const seen = new Set();
                for (const n of rawNames) {
                    const s = typeof n === 'string' ? n.trim() : '';
                    if (s && !seen.has(s)) {
                        seen.add(s);
                        uniqueNames.push(s);
                    }
                }
                if (!uniqueNames.length) {
                    return { value: { approved: true, grantId: null, grantedTools: [] } };
                }

                const readOnly = !!window.isWorkspaceReadOnly?.();
                const missing = [];
                const broken = [];
                const blockedNever = [];
                const readOnlyBlocked = [];
                const askTools = [];

                for (const name of uniqueNames) {
                    const info = inspectWorkspaceTool(name);
                    if (!info.exists) {
                        missing.push(name);
                    } else if (info.error) {
                        broken.push({ name, error: info.error });
                    } else if (info.permission === 'never') {
                        blockedNever.push(name);
                    } else if (readOnly && info.ioKind !== 'read') {
                        readOnlyBlocked.push({ name, ioKind: info.ioKind });
                    } else if (info.permission === 'ask') {
                        askTools.push(info);
                    }
                }

                if (missing.length || broken.length || blockedNever.length || readOnlyBlocked.length) {
                    const reasons = [];
                    if (missing.length) {
                        reasons.push(`Not installed: ${missing.join(', ')} (install in Settings → Tools / MCP)`);
                    }
                    if (broken.length) {
                        reasons.push(`Broken: ${broken.map(b => `${b.name} (${b.error})`).join(', ')}`);
                    }
                    if (blockedNever.length) {
                        reasons.push(`Disabled (never): ${blockedNever.join(', ')} (change in Settings → Security)`);
                    }
                    if (readOnlyBlocked.length) {
                        reasons.push(`Blocked in read-only workspace: ${readOnlyBlocked.map(b => `${b.name} (${b.ioKind})`).join(', ')}`);
                    }
                    return {
                        value: {
                            approved: false,
                            blocked: true,
                            error: reasons.join('; '),
                            missing,
                            broken: broken.map(b => b.name),
                            never: blockedNever,
                            readOnlyBlocked: readOnlyBlocked.map(b => b.name)
                        }
                    };
                }

                if (askTools.length > 0) {
                    const wfLabel = (typeof opts.title === 'string' && opts.title.trim())
                        ? `${opts.title.trim()} (${vs.fp})`
                        : vs.fp;
                    const lines = [
                        'Allow tools for this workflow run?',
                        '',
                        `Workflow: ${wfLabel}`
                    ];
                    if (typeof opts.scopeLabel === 'string' && opts.scopeLabel.trim()) {
                        lines.push(`Scope: ${opts.scopeLabel.trim()}`);
                    }
                    lines.push('', 'Tools requesting permission:');
                    for (const t of askTools) {
                        lines.push(`• ${t.name} (${t.ioKind})`);
                    }
                    lines.push('', 'Approval applies only to this run and is revoked automatically when it finishes or stops.');

                    const confirmed = typeof window.confirmDialog === 'function'
                        ? await window.confirmDialog(lines.join('\n'), {
                            confirmLabel: 'Allow for This Run',
                            cancelLabel: 'Cancel',
                            danger: askTools.some(t => t.ioKind !== 'read')
                        })
                        : false;

                    if (!confirmed || vs.closed) {
                        return { value: { approved: false, cancelled: true } };
                    }
                }

                const grantId = 'tg_' + makeToken();
                if (!vs.toolGrants) vs.toolGrants = new Map();
                vs.toolGrants.set(grantId, new Set(uniqueNames));
                return { value: { approved: true, grantId, grantedTools: uniqueNames } };
            }
            case 'revokeToolApproval': {
                if (!hasCap('tools')) throw new Error('Viewer does not declare "tools" capability.');
                const grantId = typeof args[0] === 'string' ? args[0].trim() : '';
                if (grantId && vs.toolGrants) {
                    vs.toolGrants.delete(grantId);
                }
                return { value: true };
            }
            case 'runTool': {
                if (!hasCap('tools')) throw new Error('Viewer does not declare "tools" capability.');
                return { value: startViewerToolRun(vs, args[0]) };
            }
            case 'abortTool': {
                if (!hasCap('tools')) throw new Error('Viewer does not declare "tools" capability.');
                const rid = String(args[0] || '');
                const rec = vs.activeToolRuns?.get(rid);
                if (rec) {
                    rec.abortedByUser = true;
                    try { rec.ctrl.abort(); } catch (_) {}
                    vs.activeToolRuns.delete(rid);
                    notifyBusyChanged();
                    return { value: true };
                }
                return { value: false };
            }
            case 'updateContent': {
                if (!hasCap('write')) throw new Error('Viewer does not declare "write" capability.');
                if (window.isWorkspaceReadOnly?.()) throw new Error('Workspace is read-only.');
                const guard = checkPathGuard(vs.fp);
                if (guard) throw new Error(guard);
                const text = String(args[0] ?? '');
                const opts = args[1] || {};

                vs._suppressEcho = true;
                try {
                    if (typeof window.getOrCreateModel === 'function' && window.MONACO) {
                        const model = window.getOrCreateModel(vs.fp, undefined);
                        if (model && model.getValue() !== text) {
                            if (typeof window.withDirtyTrackingSuppressed === 'function') {
                                window.withDirtyTrackingSuppressed(() => model.setValue(text));
                            } else {
                                model.setValue(text);
                            }
                        }
                    } else if (window.registry && window.registry.files) {
                        window.registry.files[vs.fp] = text;
                    }
                    if (typeof window.markFileDirty === 'function') {
                        window.markFileDirty(vs.fp);
                    }
                    if (opts.save && typeof window.saveEditorFile === 'function' && window.state?.currentEditorPath === vs.fp) {
                        await window.saveEditorFile();
                    }
                } finally {
                    vs._suppressEcho = false;
                }
                return { value: true };
            }
            case 'writeFile': {
                if (!hasCap('write')) throw new Error('Viewer does not declare "write" capability.');
                if (window.isWorkspaceReadOnly?.()) throw new Error('Workspace is read-only.');
                const guard = checkPathGuard(vs.fp);
                if (guard) throw new Error(guard);
                const content = args[0];

                vs._suppressEcho = true;
                try {
                    const res = await window.writeDisk(vs.fp, content);
                    if (res && res.output && res.output.startsWith('ERROR:')) {
                        throw new Error(res.output);
                    }
                    if (typeof content === 'string' && typeof window.monacoModels !== 'undefined' && window.monacoModels.has(vs.fp)) {
                        const model = window.monacoModels.get(vs.fp);
                        if (typeof window.setModelFromDisk === 'function') {
                            window.setModelFromDisk(vs.fp, model, content);
                        }
                    }
                    vs.dirty = false;
                    if (typeof window.clearFileDirty === 'function') window.clearFileDirty(vs.fp);
                } finally {
                    vs._suppressEcho = false;
                }
                return { value: true };
            }
            case 'setDirty': {
                const isDirty = !!args[0];
                vs.dirty = isDirty;
                if (isDirty && typeof window.markFileDirty === 'function') {
                    window.markFileDirty(vs.fp);
                } else if (!isDirty && typeof window.clearFileDirty === 'function') {
                    window.clearFileDirty(vs.fp);
                }
                return { value: isDirty };
            }
            case 'setBusy': {
                const nextBusy = !!args[0];
                if (vs.busy !== nextBusy) {
                    vs.busy = nextBusy;
                    notifyBusyChanged();
                }
                return { value: nextBusy };
            }
            case 'setActions': {
                const raw = Array.isArray(args[0]) ? args[0] : [];
                vs.actions = raw.slice(0, 6)
                    .filter(a => a && typeof a.id === 'string' && a.id.trim())
                    .map(a => ({
                        id: a.id.trim(),
                        label: typeof a.label === 'string' ? a.label.trim() : '',
                        icon: typeof a.icon === 'string' ? a.icon.trim() : '',
                        title: typeof a.title === 'string' ? a.title.trim() : '',
                        active: !!a.active
                    }));
                if (window.state && window.state.activeTab === vs.fp && typeof window.updateDocumentControlBar === 'function') {
                    window.updateDocumentControlBar(vs.fp);
                }
                return { value: true };
            }
            case 'getSetting': {
                const key = String(args[0] || '');
                return { value: window.getViewerSettingValue ? window.getViewerSettingValue(vs.viewerId, key) : undefined };
            }
            case 'getAllSettings': {
                const v = window.getViewerById?.(vs.viewerId);
                return { value: v && v.settingsValues ? { ...v.settingsValues } : {} };
            }
            case 'showToast': {
                if (typeof window.showToast === 'function') {
                    const kind = ['success', 'info', 'error'].includes(args[1]) ? args[1] : 'info';
                    window.showToast(String(args[0] || ''), kind);
                }
                return { value: true };
            }
            case 'copyText': {
                const text = String(args[0] ?? '');
                if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                    await navigator.clipboard.writeText(text);
                    return { value: true };
                }
                throw new Error('Clipboard API unavailable.');
            }
            case 'openFile': {
                const opts = (args[1] && typeof args[1] === 'object') ? args[1] : {};
                const res = normalizeRelPath(vs.fp, args[0], opts);
                if (res.error) throw new Error(res.error);
                const guard = checkPathGuard(res.path);
                if (guard) throw new Error(guard);
                if (typeof window.openFileTab === 'function') {
                    await window.openFileTab(res.path, opts);
                }
                return { value: true };
            }
            default:
                throw new Error(`Unknown viewer API method: ${method}`);
        }
    }

    function ensureMessageListener() {
        if (messageBound) return;
        messageBound = true;
        window.addEventListener('message', (e) => {
            const msg = e.data;
            if (!msg || !msg.__ionViewer || !msg.token) return;

            let vs = null;
            for (const candidate of views.values()) {
                if (candidate.token === msg.token && candidate.iframe && e.source === candidate.iframe.contentWindow) {
                    vs = candidate;
                    break;
                }
            }
            if (!vs || vs.closed) return;

            if (msg.type === 'ready') {
                vs.ready = true;
                const viewer = window.getViewerById?.(vs.viewerId);
                if (!viewer || viewer.error) return;
                const meta = window.registry?.meta?.[vs.fp];
                const name = vs.fp.split('/').pop();
                const dotIdx = name.lastIndexOf('.');
                const ext = dotIdx !== -1 ? name.slice(dotIdx).toLowerCase() : '';
                vs.iframe.contentWindow.postMessage({
                    __ionViewerHost: true,
                    token: vs.token,
                    type: 'init',
                    code: viewer.code,
                    file: {
                        path: vs.fp,
                        name,
                        ext,
                        size: meta?.size || 0,
                        readOnly: !!window.isWorkspaceReadOnly?.()
                    }
                }, '*');
                return;
            }

            if (msg.type === 'shortcut') {
                // Only the viewer the user is actually looking at may drive chrome.
                // Up to 8 frames stay alive but hidden (viewer_specs.md), and a stale
                // focus in one of them must not toggle the sidebar.
                if (window.state?.activeTab !== vs.fp) return;
                if (msg.key === 'save') {
                    const viewer = window.getViewerById?.(vs.viewerId);
                    if (viewer && viewer.mode === 'binary') {
                        postEvent(vs, 'saveRequested', {});
                    } else if (typeof window.saveEditorFile === 'function') {
                        window.saveEditorFile();
                    }
                    return;
                }
                // 'sidebar' | 'splitview' | 'tabprev' | 'tabnext' — the app-level
                // chrome shortcuts, forwarded by the bootstrap keydown handler.
                // Chat artifact frames (preview_html / preview_mermaid / preview_chart)
                // have no bridge like this one, so shortcuts pressed inside them are
                // still swallowed; bridging those would mean a second, unauthenticated
                // listener for little gain.
                if (typeof window.handleGlobalShortcut === 'function') {
                    window.handleGlobalShortcut(msg.key);
                }
                return;
            }

            if (msg.type === 'rpc') {
                (async () => {
                    try {
                        const res = await handleRpc(vs, msg.method, msg.args || []);
                        if (vs.closed || !vs.iframe?.contentWindow) return;
                        vs.iframe.contentWindow.postMessage({
                            __ionViewerHost: true,
                            token: vs.token,
                            type: 'rpc-result',
                            id: msg.id,
                            value: res.value
                        }, '*', res.transfer || []);
                    } catch (err) {
                        if (vs.closed || !vs.iframe?.contentWindow) return;
                        vs.iframe.contentWindow.postMessage({
                            __ionViewerHost: true,
                            token: vs.token,
                            type: 'rpc-result',
                            id: msg.id,
                            error: err.message || String(err)
                        }, '*');
                    }
                })();
            }
        });
    }

    function postEvent(vs, name, payload) {
        if (!vs || vs.closed || !vs.ready || !vs.iframe?.contentWindow) return;
        try {
            vs.iframe.contentWindow.postMessage({
                __ionViewerHost: true,
                token: vs.token,
                type: 'event',
                name,
                payload
            }, '*');
        } catch (_) {}
    }

    function destroyView(vs) {
        if (!vs) return;
        const wasBusy = isViewBusy(vs);
        vs.closed = true;
        vs.busy = false;
        if (vs.activeStreams && vs.activeStreams.size > 0) {
            for (const rec of vs.activeStreams.values()) {
                rec.abortedByUser = true;
                try { rec.ctrl.abort(); } catch (_) {}
            }
            vs.activeStreams.clear();
        }
        if (vs.activeToolRuns && vs.activeToolRuns.size > 0) {
            for (const rec of vs.activeToolRuns.values()) {
                rec.abortedByUser = true;
                try { rec.ctrl.abort(); } catch (_) {}
            }
            vs.activeToolRuns.clear();
        }
        if (vs.toolGrants) {
            vs.toolGrants.clear();
        }
        if (vs.iframe && vs.iframe.contentWindow) {
            try {
                vs.iframe.contentWindow.postMessage({
                    __ionViewerHost: true,
                    token: vs.token,
                    type: 'destroy'
                }, '*');
            } catch (_) {}
        }
        if (vs.iframe && vs.iframe.parentNode) {
            vs.iframe.parentNode.removeChild(vs.iframe);
        }
        views.delete(vs.fp);
        if (activeKey === vs.fp) activeKey = null;
        if (wasBusy) notifyBusyChanged();
    }

    function enforceLruLimit(keepFp) {
        if (views.size <= MAX_LIVE_VIEWS) return;
        const candidates = Array.from(views.values())
            .filter(v => v.fp !== keepFp && !v.dirty && !isViewBusy(v))
            .sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
        while (views.size > MAX_LIVE_VIEWS && candidates.length) {
            destroyView(candidates.shift());
        }
    }

    function open(filepath, viewerId, opts = {}) {
        const container = baseEl();
        if (!container || !filepath || !viewerId) return false;
        const viewer = window.getViewerById?.(viewerId);
        if (!viewer || viewer.error || !viewer.enabled) return false;

        ensureMessageListener();

        // Hide all sibling iframes inside the container
        for (const v of views.values()) {
            if (v.iframe) v.iframe.style.display = 'none';
        }

        let vs = views.get(filepath);
        if (vs && (vs.closed || vs.viewerId !== viewerId || opts.forceReload)) {
            destroyView(vs);
            vs = null;
        }

        if (!vs) {
            const token = makeToken();
            const iframe = document.createElement('iframe');
            iframe.className = 'filetype-viewer-frame';
            iframe.setAttribute('sandbox', 'allow-scripts');
            iframe.setAttribute('title', `${viewer.name}: ${filepath}`);
            iframe.srcdoc = buildBootstrapSrcdoc(token, collectThemeSnapshot());
            container.appendChild(iframe);

            vs = {
                fp: filepath,
                viewerId,
                iframe,
                token,
                ready: false,
                actions: [],
                dirty: false,
                closed: false,
                lastUsedAt: Date.now(),
                _suppressEcho: false,
                activeStreams: new Map(),
                activeToolRuns: new Map(),
                toolGrants: new Map(),
                busy: false
            };
            views.set(filepath, vs);
            enforceLruLimit(filepath);
        } else {
            vs.lastUsedAt = Date.now();
            if (opts.refreshContent) {
                postEvent(vs, 'fileChanged', { path: filepath, source: 'refresh' });
            }
        }

        vs.iframe.style.display = 'block';
        container.style.display = 'flex';
        activeKey = filepath;
        return true;
    }

    function hide() {
        const container = baseEl();
        if (container) container.style.display = 'none';
        activeKey = null;
    }

    function close(filepath) {
        const vs = views.get(filepath);
        if (!vs) return;
        destroyView(vs);
        if (views.size === 0) hide();
    }

    function closeByViewerId(viewerId) {
        for (const vs of Array.from(views.values())) {
            if (vs.viewerId === viewerId) {
                destroyView(vs);
            }
        }
        if (views.size === 0) hide();
    }

    function closeAll() {
        for (const vs of Array.from(views.values())) {
            destroyView(vs);
        }
        hide();
    }

    function getView(filepath) {
        const vs = views.get(filepath);
        if (!vs || vs.closed) return null;
        return {
            fp: vs.fp,
            viewerId: vs.viewerId,
            actions: vs.actions.slice(),
            dirty: !!vs.dirty
        };
    }

    function triggerAction(filepath, actionId) {
        const vs = views.get(filepath);
        if (!vs || vs.closed) return;
        postEvent(vs, 'action', { id: actionId });
    }

    function notifyFileChanged(filepath, source = 'external') {
        const vs = views.get(filepath);
        if (!vs || vs.closed || vs._suppressEcho) return;
        postEvent(vs, 'fileChanged', { path: filepath, source });
    }

    function notifyThemeChanged() {
        if (!views.size) return;
        const snap = collectThemeSnapshot();
        for (const vs of views.values()) {
            postEvent(vs, 'themeChanged', snap);
        }
    }

    function notifyReadOnlyChanged(readOnly) {
        if (!views.size) return;
        const ro = !!readOnly;
        for (const vs of views.values()) {
            postEvent(vs, 'readOnlyChanged', { readOnly: ro });
        }
    }

    function notifySettingsChanged(viewerId) {
        const viewer = window.getViewerById?.(viewerId);
        const settings = viewer && viewer.settingsValues ? { ...viewer.settingsValues } : {};
        for (const vs of views.values()) {
            if (vs.viewerId === viewerId) {
                postEvent(vs, 'settingsChanged', { settings });
            }
        }
    }

    function hasDirtyViewer(filepath) {
        const vs = views.get(filepath);
        return !!(vs && !vs.closed && vs.dirty);
    }

    function isBusy(filepath) {
        return isViewBusy(views.get(filepath));
    }

    function isAnyBusy() {
        for (const vs of views.values()) {
            if (isViewBusy(vs)) return true;
        }
        return false;
    }

    window.viewerHost = {
        open,
        hide,
        close,
        closeByViewerId,
        closeAll,
        getView,
        triggerAction,
        notifyFileChanged,
        notifyThemeChanged,
        notifyReadOnlyChanged,
        notifySettingsChanged,
        hasDirtyViewer,
        isBusy,
        isAnyBusy
    };
})();