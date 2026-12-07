// Subagents core engine: registry, concurrency semaphore, wall-clock timeout,
// tool filtering, read-only execution loop, and host tool interception.

const SUBAGENT_PROFILES = new Set(['explore', 'research']);

// Explicit mutating/exec denylist guarding against jsutils tools that declare "ask" in modes.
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
    'generate_image'
]);

// Explicit local read-only allowlist for the 'explore' profile.
const SUBAGENT_EXPLORE_ALLOWLIST = new Set([
    'read',
    'grep',
    'find',
    'map',
    'changes',
    'view_pdf',
    'preview_image',
    'contact_sheet',
    'load_skill',
    'diff',
    'hexdump',
    'audio_meta'
]);

const SUBAGENT_WEB_TOOL_NAMES = new Set(['duckduckgo_search', 'fetch_url']);
const SUBAGENT_MAX_IMAGES_PER_CALL = 4;
const SUBAGENT_MAX_IMAGES_IN_CONTEXT = 6;
const SUBAGENT_PERM_TIMEOUT_MS = 90000;

const _subagents = new Map();        // id -> SubagentRecord
let _subagentSeq = 0;
let _activeSlots = 0;
const _slotWaiters = [];             // [{ sa, resolve, reject, cleanup }]
const _missingModelToasted = new Set();

function _escHtml(s) {
    return typeof window.escapeHTML === 'function'
        ? window.escapeHTML(String(s ?? ''))
        : String(s ?? '').replace(/[&<>'"]/g, c => ({ '&': '&', '<': '<', '>': '>', "'": ''', '"': '"' }[c]));
}

function _formatCompactTok(n) {
    const num = Number(n) || 0;
    if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
    if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
    return String(Math.round(num));
}

function _formatElapsed(ms) {
    const sec = Math.max(0, Math.round((ms || 0) / 1000));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}m ${s}s`;
}

function isAsyncSubagentsEnabled() {
    return window.AppConfig?.get('subagent-allow-async', 'false') === 'true';
}

function getEffectiveConcurrency() {
    if (window.AppConfig?.get('subagent-allow-parallel', 'false') !== 'true') return 1;
    const raw = parseInt(window.AppConfig?.get('subagent-max-concurrent', '3') || '3', 10);
    if (!Number.isFinite(raw)) return 3;
    return Math.min(Math.max(raw, 2), 8);
}

function getConfiguredMaxTurns() {
    const raw = parseInt(window.AppConfig?.get('subagent-max-turns', '15') || '15', 10);
    if (!Number.isFinite(raw)) return 15;
    return Math.min(Math.max(raw, 3), 50);
}

function getConfiguredTimeoutMs() {
    const raw = parseInt(window.AppConfig?.get('subagent-timeout-sec', '600') || '600', 10);
    const sec = Number.isFinite(raw) ? Math.min(Math.max(raw, 60), 1800) : 600;
    return sec * 1000;
}

function resolveSubagentModel(parentSessionId) {
    const configuredId = String(window.AppConfig?.get('subagent-model', '') || '').trim();
    if (configuredId && typeof window.findModelEntryById === 'function') {
        const entry = window.findModelEntryById(configuredId);
        if (entry) {
            return {
                id: entry.uuid || entry.id || configuredId,
                provider: entry.providerName || '',
                providerName: entry.providerName || '',
                name: entry.name || '',
                displayName: entry.displayName || entry.name || '',
                url: entry.url || '',
                key: entry.key || '',
                hasVision: !!entry.vision,
                vision: !!entry.vision,
                useProxy: !!entry.useProxy,
                contextWindow: entry.contextWindow || window.DEFAULT_CONTEXT_WINDOW || 32768
            };
        }
        if (!_missingModelToasted.has(configuredId)) {
            _missingModelToasted.add(configuredId);
            window.showToast?.('Configured subagent model was not found; falling back to active chat model', 'info', 4000);
        }
    }

    const cur = typeof window.getCurrentModelInfo === 'function'
        ? window.getCurrentModelInfo(parentSessionId)
        : null;
    if (!cur || !cur.url || !cur.model) return null;
    return {
        id: `${cur.providerName || ''}::${cur.model}`,
        provider: cur.providerName || '',
        providerName: cur.providerName || '',
        name: cur.model || '',
        displayName: cur.displayName || cur.model || '',
        url: cur.url || '',
        key: cur.key || '',
        hasVision: !!cur.vision,
        vision: !!cur.vision,
        useProxy: !!cur.useProxy,
        contextWindow: cur.contextWindow || window.DEFAULT_CONTEXT_WINDOW || 32768
    };
}

function getToolsForSubagent(profile, hasVision) {
    if (typeof window.getToolsForMode !== 'function') return [];
    const askTools = window.getToolsForMode('ask', !!hasVision);
    const filtered = [];
    for (const schemaEntry of askTools) {
        const name = schemaEntry?.function?.name;
        if (!name) continue;
        if (SUBAGENT_TOOL_DENYLIST.has(name)) continue;
        const toolObj = window.toolRegistry?.[name];
        if (!toolObj || toolObj.error) continue;
        if (toolObj.interactive === true) continue;
        if (typeof window.getToolIOKind === 'function' && window.getToolIOKind(name) !== 'read') continue;

        if (profile === 'explore') {
            if (!SUBAGENT_EXPLORE_ALLOWLIST.has(name)) continue;
        }
        filtered.push(schemaEntry);
    }
    return filtered;
}

function buildSubagentSystemPrompt(profile, scope, tools) {
    const toolNames = tools.map(t => t?.function?.name).filter(Boolean);
    const hasWebTools = toolNames.some(n => SUBAGENT_WEB_TOOL_NAMES.has(n));
    const hasLoadSkill = toolNames.includes('load_skill');

    const lines = [];
    if (profile === 'research') {
        lines.push(
            'You are an isolated, read-only research subagent working on behalf of a parent coding assistant.',
            'You have NO access to the parent conversation history; rely strictly on the brief provided to you and the tools at your disposal.',
            '',
            'Guidelines:',
            '- Break the inquiry into targeted queries and reads, cross-checking sources before concluding.',
            '- Clearly distinguish verified facts (with exact file paths + line numbers or source URLs) from open questions or gaps.',
            '- You are strictly read-only: never attempt to modify files or execute arbitrary code.',
            '- Conclude with a concise, structured, high-signal report directly answering the brief.'
        );
        if (!hasWebTools) {
            lines.push(
                '- NOTE: Web search and URL fetching tools (duckduckgo_search, fetch_url) are not currently installed or enabled in this workspace. Only local workspace tools are available — do not fabricate web searches or URLs.'
            );
        }
    } else {
        lines.push(
            'You are an isolated, read-only repository exploration subagent working on behalf of a parent coding assistant.',
            'You have NO access to the parent conversation history; rely strictly on the brief provided to you and the workspace tools.',
            '',
            'Guidelines:',
            '- Orient quickly using map, find, grep, or changes before reading files.',
            '- Read targeted line ranges rather than dumping huge files unnecessarily.',
            '- Stay focused on the requested scope when given; only expand outside it to follow direct imports, definitions, or callers.',
            '- You are strictly read-only: never attempt to modify files.',
            '- Conclude with a concise, high-signal report citing exact file paths, symbol names, and line numbers.'
        );
    }

    if (scope && String(scope).trim()) {
        lines.push('', `Preferred scope boundary: ${String(scope).trim()}`);
    }

    if (toolNames.length) {
        lines.push('', `Available tools: ${toolNames.join(', ')}`);
    }

    if (hasLoadSkill && typeof window.formatSkillsSystemPromptSection === 'function') {
        const skillsSec = window.formatSkillsSystemPromptSection();
        if (skillsSec && skillsSec.trim()) {
            lines.push('', skillsSec.trim());
        }
    }

    return lines.join('\n');
}

function _drainSlotQueue() {
    const cap = getEffectiveConcurrency();
    while (_activeSlots < cap && _slotWaiters.length > 0) {
        const waiter = _slotWaiters.shift();
        if (!waiter) continue;
        if (waiter.cleanup) waiter.cleanup();
        if (waiter.sa.abortCtrl.signal.aborted) {
            waiter.resolve(false);
            continue;
        }
        _activeSlots++;
        waiter.sa._holdsSlot = true;
        waiter.resolve(true);
    }
}

function _acquireSlot(sa) {
    if (sa.abortCtrl.signal.aborted) return Promise.resolve(false);
    const cap = getEffectiveConcurrency();
    if (_activeSlots < cap && _slotWaiters.length === 0) {
        _activeSlots++;
        sa._holdsSlot = true;
        return Promise.resolve(true);
    }
    return new Promise((resolve) => {
        const waiter = { sa, resolve, cleanup: null };
        const onAbort = () => {
            const idx = _slotWaiters.indexOf(waiter);
            if (idx >= 0) _slotWaiters.splice(idx, 1);
            resolve(false);
        };
        waiter.cleanup = () => {
            try { sa.abortCtrl.signal.removeEventListener('abort', onAbort); } catch (_) {}
        };
        sa.abortCtrl.signal.addEventListener('abort', onAbort, { once: true });
        _slotWaiters.push(waiter);
    });
}

function _releaseSlot(sa) {
    if (!sa || !sa._holdsSlot) return;
    sa._holdsSlot = false;
    _activeSlots = Math.max(0, _activeSlots - 1);
    _drainSlotQueue();
}

function isSubagentActiveStatus(status) {
    return status === 'queued' || status === 'running';
}

function getSubagent(id) {
    return _subagents.get(id) || null;
}

function getAllSubagents(sessionId = null) {
    const list = Array.from(_subagents.values());
    if (!sessionId) return list;
    return list.filter(sa => sa.parentSessionId === sessionId);
}

function isSubagentRunning(id) {
    const sa = _subagents.get(id);
    return !!(sa && isSubagentActiveStatus(sa.status));
}

function hasActiveSubagents(sessionId = null) {
    for (const sa of _subagents.values()) {
        if (sessionId && sa.parentSessionId !== sessionId) continue;
        if (isSubagentActiveStatus(sa.status)) return true;
    }
    return false;
}

function _recordSubagentUsageOnParentGen(sa) {
    if (!sa || sa._usageAttributed) return;
    const total = Number(sa.usage?.total_tokens) || 0;
    if (total <= 0) return;
    sa._usageAttributed = true;
    if (typeof window.getGenState === 'function') {
        const gen = window.getGenState(sa.parentSessionId);
        if (gen) {
            gen.subagentTokens = (gen.subagentTokens || 0) + total;
        }
    }
}

function formatSubagentReport(sa) {
    const elapsedMs = (sa.endedAt || Date.now()) - (sa.startedAt || sa.createdAt || Date.now());
    const modelLabel = sa.modelEntry ? (sa.modelEntry.displayName || sa.modelEntry.name) : 'unknown';
    const tokTotal = _formatCompactTok(sa.usage?.total_tokens || 0);
    const meta = `Model: ${modelLabel} | Status: ${sa.status} | Turns: ${sa.turn}/${sa.maxTurns} | Tools: ${sa.toolCallCount} | Tokens: ${tokTotal} | Duration: ${_formatElapsed(elapsedMs)}`;
    const body = sa.summary || (sa.error ? `Error: ${sa.error}` : '(No summary produced)');
    return `[SUBAGENT REPORT: ${sa.id} (${sa.profile})]\n${meta}\n\n${body}`;
}

function _buildFallbackParentCardHtml(sa) {
    const statusLabel = sa.status.toUpperCase();
    const statusColor = sa.status === 'done' ? 'var(--green)'
        : (sa.status === 'error' || sa.status === 'timeout' ? 'var(--red)'
        : (sa.status === 'cancelled' ? 'var(--dim)' : 'var(--primary)'));
    const modelLabel = sa.modelEntry ? (sa.modelEntry.displayName || sa.modelEntry.name) : '';
    const elapsed = _formatElapsed((sa.endedAt || Date.now()) - (sa.startedAt || sa.createdAt || Date.now()));
    const tokTotal = _formatCompactTok(sa.usage?.total_tokens || 0);
    const headline = sa.rationale || sa.task || '';
    const shortHeadline = headline.length > 140 ? headline.slice(0, 137) + '…' : headline;
    const summaryText = sa.summary || sa.error || '';
    const preview = summaryText.length > 600 ? summaryText.slice(0, 600) + '…' : summaryText;
    return `
        <div class="tool-ui-wrap subagent-parent-card" data-subagent-id="${_escHtml(sa.id)}">
            <div class="tool-ui-bar">
                <div class="tool-ui-header-info">
                    <span class="icon" style="font-size:13px; color:var(--primary); flex-shrink:0;">${sa.profile === 'research' ? 'travel_explore' : 'account_tree'}</span>
                    <span class="tool-ui-badge" style="color:var(--primary); background:color-mix(in srgb, var(--primary) 15%, transparent);">${_escHtml(sa.profile)} #${sa.seq}</span>
                    <span class="tool-ui-badge" style="color:${statusColor}; background:color-mix(in srgb, ${statusColor} 15%, transparent);">${_escHtml(statusLabel)}</span>
                    ${modelLabel ? `<span style="font-size:11px; color:var(--dim);">${_escHtml(modelLabel)}</span>` : ''}
                </div>
                <div class="tool-ui-header-stats" style="display:flex; align-items:center; gap:8px;">
                    <span style="font-size:11px; color:var(--dim);">Turn ${sa.turn}/${sa.maxTurns} · ${sa.toolCallCount} tools · ${tokTotal} tok · ${elapsed}</span>
                    <button type="button" class="pill-btn subagent-open-thread-btn" data-open-subagent-id="${_escHtml(sa.id)}" style="padding:2px 8px; font-size:11px;">View thread</button>
                </div>
            </div>
            <div class="tool-ui-box" style="padding:8px 10px;">
                <div style="font-size:12px; color:var(--fg); margin-bottom:${preview ? '6px' : '0'};">${_escHtml(shortHeadline)}</div>
                ${preview ? `<div style="font-size:11.5px; color:var(--dim); white-space:pre-wrap; max-height:180px; overflow:auto; border-top:1px solid var(--border); padding-top:6px;">${_escHtml(preview)}</div>` : ''}
            </div>
        </div>
    `;
}

function buildParentCardHtml(sa) {
    if (window.subagentsUI && typeof window.subagentsUI.buildParentCardHtml === 'function') {
        return window.subagentsUI.buildParentCardHtml(sa);
    }
    return _buildFallbackParentCardHtml(sa);
}

function _buildTimeoutFallbackSummary(sa) {
    if (sa.lastAssistantText && sa.lastAssistantText.trim()) {
        return sa.lastAssistantText.trim();
    }
    if (sa.toolLog && sa.toolLog.length) {
        const recent = sa.toolLog.slice(-12).map(it => `- ${it.tool}: ${it.desc}${it.error ? ' (error)' : ''}`).join('\n');
        return `Subagent did not finish synthesizing before timing out. Recent tool activity:\n${recent}`;
    }
    return 'Subagent timed out before collecting findings.';
}

function _updateParentRunningBox(sa, runningBox, headerText) {
    if (!runningBox || !runningBox.isConnected) return;
    if (headerText) {
        const sumEl = runningBox.querySelector('.tool-summary');
        if (sumEl && sumEl.textContent !== headerText) sumEl.textContent = headerText;
    }
    const liveFrame = runningBox.querySelector('.tool-live-frame');
    if (liveFrame) {
        const html = buildParentCardHtml(sa);
        liveFrame.innerHTML = typeof window.normalizeBlockHTML === 'function'
            ? window.normalizeBlockHTML(html)
            : html;
    }
}

function _notifySubagentState(sa) {
    window.subagentsUI?.onSubagentStatus?.(sa);
    window.subagentsUI?.updateStatusBarPill?.();
    if (typeof window.updateTabBusyStates === 'function') window.updateTabBusyStates();
    if (typeof window.remoteLeaseBusyMaybeChanged === 'function') window.remoteLeaseBusyMaybeChanged();
}

function createSubagentRecord({ parentSessionId, profile, task, rationale, scope, isAsync, modelEntry }) {
    const seq = ++_subagentSeq;
    const id = `sa_${seq}`;
    let resolveCompletion;
    const completionPromise = new Promise(res => { resolveCompletion = res; });

    const sa = {
        id,
        seq,
        parentSessionId,
        profile,
        task,
        rationale: rationale || '',
        scope: scope || '',
        isAsync: !!isAsync,
        status: 'queued',
        modelEntry,
        turn: 0,
        maxTurns: getConfiguredMaxTurns(),
        toolCallCount: 0,
        createdAt: Date.now(),
        startedAt: null,
        deadlineAt: null,
        wallClockTimerId: null,
        endedAt: null,
        lastActivity: 'Queued…',
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        _liveTurnUsage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        messages: [],
        toolLog: [],
        lastAssistantText: '',
        summary: '',
        error: null,
        abortCtrl: new AbortController(),
        _timedOut: false,
        _holdsSlot: false,
        _usageAttributed: false,
        deliveredToParent: false,
        completionPromise,
        resolveCompletion,
        uiRoot: null
    };

    _subagents.set(id, sa);
    return sa;
}

async function _executeSubagentToolCall(sa, call, allowedToolMap, turnGroupEl) {
    const toolName = call?.function?.name || '';
    const rawArgs = call?.function?.arguments || '';
    let args = {};
    let parseError = null;
    try {
        const trimmed = String(rawArgs).trim();
        args = trimmed ? JSON.parse(trimmed) : {};
    } catch (e) {
        parseError = e;
    }

    const actionDesc = typeof window.describeToolAction === 'function'
        ? window.describeToolAction(toolName, args)
        : `Run ${toolName}`;

    const validation = typeof window.validateToolArgs === 'function'
        ? window.validateToolArgs(toolName, args, rawArgs, parseError)
        : { valid: !parseError, errors: parseError ? [parseError.message] : [] };

    if (!validation.valid) {
        const errMsg = `ERROR: Invalid arguments for tool "${toolName}":\n- ${validation.errors.join('\n- ')}`;
        sa.toolLog.push({ tool: toolName, desc: actionDesc, error: true });
        window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, null, {
            toolName, args, output: errMsg, displayHtml: null, summary: window.summarizeToolError?.(errMsg) || 'invalid args', isError: true, images: null
        });
        return { call, output: errMsg, images: null };
    }

    if (!allowedToolMap.has(toolName)) {
        const errMsg = `ERROR: Tool "${toolName}" is not permitted inside a read-only ${sa.profile} subagent.`;
        sa.toolLog.push({ tool: toolName, desc: actionDesc, error: true });
        window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, null, {
            toolName, args, output: errMsg, displayHtml: null, summary: 'tool not allowed', isError: true, images: null
        });
        return { call, output: errMsg, images: null };
    }

    const toolMeta = window.toolRegistry?.[toolName];
    if (!toolMeta || toolMeta.error) {
        const errMsg = `ERROR: Tool "${toolName}" is unavailable${toolMeta?.error ? `: ${toolMeta.error}` : ''}.`;
        sa.toolLog.push({ tool: toolName, desc: actionDesc, error: true });
        window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, null, {
            toolName, args, output: errMsg, displayHtml: null, summary: 'tool unavailable', isError: true, images: null
        });
        return { call, output: errMsg, images: null };
    }

    const runningBoxEl = window.subagentsUI?.onSubagentToolStart?.(sa, turnGroupEl, toolName, args) || null;
    sa.lastActivity = actionDesc;
    window.subagentsUI?.onSubagentStatus?.(sa);

    if (sa.abortCtrl.signal.aborted) {
        const errMsg = 'ERROR: Subagent aborted';
        window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, runningBoxEl, {
            toolName, args, output: errMsg, displayHtml: null, summary: 'aborted', isError: true, images: null
        });
        return { call, output: errMsg, images: null };
    }

    const perm = await window.checkPermission(
        toolName,
        actionDesc,
        sa.parentSessionId,
        {
            subagentId: sa.id,
            subagentLabel: `${sa.profile} #${sa.seq}`,
            timeoutMs: SUBAGENT_PERM_TIMEOUT_MS
        }
    );

    if (!perm.allowed) {
        const errMsg = `ERROR: ${perm.error || 'Permission denied.'}`;
        sa.toolLog.push({ tool: toolName, desc: actionDesc, error: true });
        window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, runningBoxEl, {
            toolName, args, output: errMsg, displayHtml: null, summary: window.summarizeToolError?.(errMsg) || 'permission denied', isError: true, images: null
        });
        return { call, output: errMsg, images: null };
    }

    if (sa.abortCtrl.signal.aborted) {
        const errMsg = 'ERROR: Subagent aborted';
        window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, runningBoxEl, {
            toolName, args, output: errMsg, displayHtml: null, summary: 'aborted', isError: true, images: null
        });
        return { call, output: errMsg, images: null };
    }

    try {
        const result = await window.runToolInWorker(toolName, toolMeta, args, sa.parentSessionId, null, {
            headless: true,
            captureDisplayHtml: true,
            mode: 'ask',
            hasVision: !!sa.modelEntry.hasVision,
            poolKey: `subagent:${sa.id}`,
            signal: sa.abortCtrl.signal,
            onHeaderMsg: (msg) => {
                if (msg) sa.lastActivity = `${toolName}: ${msg}`;
                window.subagentsUI?.onSubagentToolHeader?.(sa, runningBoxEl, msg);
            },
            onLiveHtml: (html) => {
                window.subagentsUI?.onSubagentToolLiveHtml?.(sa, runningBoxEl, html);
            }
        });

        const output = result.output === undefined ? '(no output)' : String(result.output);
        const isError = output.startsWith('ERROR:');
        sa.toolCallCount++;
        sa.toolLog.push({ tool: toolName, desc: actionDesc, error: isError });

        const images = [];
        if (Array.isArray(result.images)) {
            for (const it of result.images) {
                if (!it) continue;
                if (typeof it === 'string') images.push({ url: it });
                else if (typeof it.url === 'string') images.push({ url: it.url, label: it.label });
            }
        }
        if (images.length === 0 && typeof result.image === 'string' && result.image) {
            images.push({ url: result.image });
        }
        const cappedImages = images.length ? images.slice(0, SUBAGENT_MAX_IMAGES_PER_CALL) : null;

        window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, runningBoxEl, {
            toolName,
            args,
            output,
            displayHtml: result.displayHtml || null,
            summary: result.summary || (isError ? window.summarizeToolError?.(output) : null),
            isError,
            images: cappedImages
        });

        return { call, output, images: cappedImages };
    } catch (err) {
        const errMsg = `ERROR: Tool "${toolName}" failed: ${err?.message || String(err)}`;
        sa.toolCallCount++;
        sa.toolLog.push({ tool: toolName, desc: actionDesc, error: true });
        window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, runningBoxEl, {
            toolName,
            args,
            output: errMsg,
            displayHtml: null,
            summary: window.summarizeToolError?.(errMsg) || 'failed',
            isError: true,
            images: null
        });
        return { call, output: errMsg, images: null };
    }
}

async function _runSubagentLoop(sa, onProgress = null) {
    const emitProgress = (hdr) => {
        if (typeof onProgress === 'function') {
            try { onProgress(sa, hdr); } catch (_) {}
        }
    };

    try {
        _notifySubagentState(sa);
        emitProgress(`${sa.profile} #${sa.seq}: queued…`);

        const gotSlot = await _acquireSlot(sa);
        if (!gotSlot || sa.abortCtrl.signal.aborted) {
            sa.status = 'cancelled';
            sa.summary = 'Subagent was cancelled before starting.';
            return sa;
        }

        const timeoutMs = getConfiguredTimeoutMs();
        sa.status = 'running';
        sa.startedAt = Date.now();
        sa.deadlineAt = sa.startedAt + timeoutMs;
        sa.lastActivity = 'Starting…';
        sa.wallClockTimerId = setTimeout(() => {
            if (!isSubagentActiveStatus(sa.status)) return;
            sa._timedOut = true;
            try { sa.abortCtrl.abort(); } catch (_) {}
        }, timeoutMs);

        _notifySubagentState(sa);
        emitProgress(`${sa.profile} #${sa.seq}: running…`);

        const availableTools = getToolsForSubagent(sa.profile, !!sa.modelEntry.hasVision);
        const allowedToolMap = new Map();
        for (const t of availableTools) {
            if (t?.function?.name) allowedToolMap.set(t.function.name, t);
        }

        const systemPrompt = buildSubagentSystemPrompt(sa.profile, sa.scope, availableTools);
        const userParts = [`Task:\n${sa.task}`];
        if (sa.scope) userParts.push(`Scope:\n${sa.scope}`);
        if (sa.rationale) userParts.push(`Context / Rationale:\n${sa.rationale}`);
        sa.messages.push({ role: 'user', content: userParts.join('\n\n') });

        for (let turn = 1; turn <= sa.maxTurns; turn++) {
            if (sa.abortCtrl.signal.aborted) break;

            sa.turn = turn;
            const isWrapUpTurn = (turn === sa.maxTurns);
            sa.lastActivity = isWrapUpTurn ? `Turn ${turn}/${sa.maxTurns}: synthesizing final report…` : `Turn ${turn}/${sa.maxTurns}: thinking…`;
            sa._liveTurnUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

            const turnUi = window.subagentsUI?.onSubagentTurnStart?.(sa, turn) || null;
            _notifySubagentState(sa);
            emitProgress(`${sa.profile} #${sa.seq}: turn ${turn}/${sa.maxTurns} (${sa.toolCallCount} tools)`);

            let outgoing = sa.messages;
            if (sa.modelEntry.hasVision && typeof window.limitImagesInMessages === 'function') {
                outgoing = window.limitImagesInMessages(sa.messages, SUBAGENT_MAX_IMAGES_IN_CONTEXT, { exact: true });
            } else if (!sa.modelEntry.hasVision && typeof window.stripImagesFromMessages === 'function') {
                outgoing = window.stripImagesFromMessages(sa.messages);
            }

            const streamRes = await window.streamChatCompletion({
                entry: sa.modelEntry,
                messages: [{ role: 'system', content: systemPrompt }, ...outgoing],
                tools: isWrapUpTurn ? [] : availableTools,
                signal: sa.abortCtrl.signal,
                idleTimeoutMs: 90000,
                maxRetries: 3,
                onReasoningDelta: (_chunk, fullReasoning) => {
                    window.subagentsUI?.onSubagentReasoning?.(sa, turnUi, fullReasoning);
                },
                onContentDelta: (_chunk, fullContent) => {
                    if (fullContent && fullContent.trim()) sa.lastAssistantText = fullContent;
                    window.subagentsUI?.onSubagentContent?.(sa, turnUi, fullContent);
                },
                onToolCallsDelta: (toolBuf) => {
                    const names = Object.values(toolBuf).map(t => t.name).filter(Boolean).join(', ');
                    if (names) sa.lastActivity = `Preparing tool: ${names}`;
                },
                onUsage: (u) => {
                    sa._liveTurnUsage = u;
                    window.subagentsUI?.onSubagentStatus?.(sa);
                },
                onRetry: ({ attempt, maxRetries, reason }) => {
                    sa.lastActivity = `Retrying (${attempt}/${maxRetries}): ${reason}`;
                    window.subagentsUI?.onSubagentStatus?.(sa);
                    emitProgress(`${sa.profile} #${sa.seq}: retrying (${attempt}/${maxRetries})…`);
                }
            });

            if (streamRes.usage) {
                sa.usage.prompt_tokens += Number(streamRes.usage.prompt_tokens) || 0;
                sa.usage.completion_tokens += Number(streamRes.usage.completion_tokens) || 0;
                sa.usage.total_tokens += Number(streamRes.usage.total_tokens) ||
                    ((Number(streamRes.usage.prompt_tokens) || 0) + (Number(streamRes.usage.completion_tokens) || 0));
            }
            sa._liveTurnUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

            window.subagentsUI?.onSubagentTurnStreamEnd?.(sa, turnUi, streamRes);

            const assistantText = (streamRes.content || '').trim();
            if (assistantText) sa.lastAssistantText = assistantText;
            const toolCalls = Array.isArray(streamRes.toolCalls) ? streamRes.toolCalls : [];

            sa.messages.push({
                role: 'assistant',
                content: streamRes.content || null,
                ...(toolCalls.length ? { tool_calls: toolCalls } : {})
            });

            if (toolCalls.length === 0) {
                sa.status = 'done';
                sa.summary = assistantText || '(Subagent completed without a text report.)';
                sa.lastActivity = 'Completed';
                return sa;
            }

            const turnGroupEl = window.subagentsUI?.onSubagentToolGroupStart?.(sa, turnUi, toolCalls.length) || null;
            emitProgress(`${sa.profile} #${sa.seq}: turn ${turn}/${sa.maxTurns} — running ${toolCalls.length} tool${toolCalls.length === 1 ? '' : 's'}…`);

            const outcomes = await Promise.all(
                toolCalls.map(call => _executeSubagentToolCall(sa, call, allowedToolMap, turnGroupEl))
            );

            const pendingImageParts = [];
            for (const outcome of outcomes) {
                sa.messages.push({
                    role: 'tool',
                    tool_call_id: outcome.call.id,
                    name: outcome.call.function.name,
                    content: outcome.output
                });
                if (sa.modelEntry.hasVision && Array.isArray(outcome.images) && outcome.images.length) {
                    const name = outcome.call.function.name;
                    pendingImageParts.push({
                        type: 'text',
                        text: `(${outcome.images.length} image result${outcome.images.length === 1 ? '' : 's'} from ${name})`
                    });
                    for (const im of outcome.images) {
                        pendingImageParts.push({ type: 'image_url', image_url: { url: im.url } });
                    }
                }
            }

            if (pendingImageParts.length) {
                sa.messages.push({ role: 'user', content: pendingImageParts });
            }

            if (sa.abortCtrl.signal.aborted) break;

            if (turn === sa.maxTurns - 1) {
                sa.messages.push({
                    role: 'user',
                    content: 'You have reached your turn budget. Do not call any more tools; synthesize everything you have learned so far into your final report.'
                });
            }
        }

        if (sa._timedOut) {
            const elapsedSec = Math.round((Date.now() - (sa.startedAt || sa.createdAt)) / 1000);
            sa.status = 'timeout';
            sa.lastActivity = `Timed out after ${elapsedSec}s`;
            sa.summary = `[Timed out after ${elapsedSec}s — partial findings]\n\n${_buildTimeoutFallbackSummary(sa)}`;
        } else if (sa.abortCtrl.signal.aborted) {
            sa.status = 'cancelled';
            sa.lastActivity = 'Cancelled';
            sa.summary = sa.summary || 'Subagent was cancelled.';
        } else if (sa.status !== 'done') {
            sa.status = 'done';
            sa.lastActivity = 'Completed';
            sa.summary = sa.lastAssistantText || _buildTimeoutFallbackSummary(sa);
        }
        return sa;
    } catch (err) {
        if (sa._timedOut) {
            const elapsedSec = Math.round((Date.now() - (sa.startedAt || sa.createdAt)) / 1000);
            sa.status = 'timeout';
            sa.lastActivity = `Timed out after ${elapsedSec}s`;
            sa.summary = `[Timed out after ${elapsedSec}s — partial findings]\n\n${_buildTimeoutFallbackSummary(sa)}`;
        } else if ((err && err.name === 'AbortError') || sa.abortCtrl.signal.aborted) {
            sa.status = 'cancelled';
            sa.lastActivity = 'Cancelled';
            sa.summary = sa.summary || 'Subagent was cancelled.';
        } else {
            sa.status = 'error';
            sa.error = err?.message || String(err);
            sa.lastActivity = `Error: ${sa.error}`;
            sa.summary = `Subagent failed: ${sa.error}`;
        }
        return sa;
    } finally {
        if (sa.wallClockTimerId !== null) {
            clearTimeout(sa.wallClockTimerId);
            sa.wallClockTimerId = null;
        }
        sa.endedAt = Date.now();
        _releaseSlot(sa);
        window.terminateWorkerPool?.(`subagent:${sa.id}`, { reason: 'Subagent finished', failPending: true });
        window.cancelPendingPermissionsForSubagent?.(sa.id, 'Subagent ended');
        sa.resolveCompletion(sa);
        _notifySubagentState(sa);
    }
}

function cancelSubagent(id, reason = 'Cancelled by user') {
    const sa = _subagents.get(id);
    if (!sa) return false;
    if (!isSubagentActiveStatus(sa.status)) return false;
    sa.summary = reason;
    sa.deliveredToParent = true;
    try { sa.abortCtrl.abort(); } catch (_) {}
    window.cancelPendingPermissionsForSubagent?.(sa.id, reason);
    window.terminateWorkerPool?.(`subagent:${sa.id}`, { reason, aborted: true });
    return true;
}

function abortSubagentsForSession(sessionId, reason = 'Generation stopped') {
    let count = 0;
    for (const sa of _subagents.values()) {
        if (sa.parentSessionId !== sessionId) continue;
        if (isSubagentActiveStatus(sa.status)) {
            cancelSubagent(sa.id, reason);
            count++;
        }
    }
    return count;
}

function abortAllSubagents(reason = 'Workspace closed') {
    let count = 0;
    for (const sa of _subagents.values()) {
        if (isSubagentActiveStatus(sa.status)) {
            cancelSubagent(sa.id, reason);
            count++;
        }
    }
    return count;
}

function clearSubagentsForSession(sessionId, reason = 'Session cleared') {
    abortSubagentsForSession(sessionId, reason);
    for (const [id, sa] of [..._subagents.entries()]) {
        if (sa.parentSessionId !== sessionId) continue;
        window.subagentsUI?.disposeSubagentView?.(id);
        _subagents.delete(id);
    }
    window.subagentsUI?.updateStatusBarPill?.();
}

function clearAllSubagents(reason = 'Workspace closed') {
    abortAllSubagents(reason);
    for (const id of [..._subagents.keys()]) {
        window.subagentsUI?.disposeSubagentView?.(id);
        _subagents.delete(id);
    }
    window.subagentsUI?.updateStatusBarPill?.();
}

async function executeSubagentTool(args = {}, sessionId, runningBox) {
    const sid = sessionId || window.state?.activeSessionId;
    const asyncAllowed = isAsyncSubagentsEnabled();
    const rawAction = typeof args.action === 'string' && args.action.trim()
        ? args.action.trim().toLowerCase()
        : 'run';

    if (!asyncAllowed && (rawAction !== 'run' || args.async === true)) {
        const msg = 'ERROR: Async background subagents are disabled in Settings. Run subagents synchronously with profile and task (without async/status/wait/cancel).';
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'async disabled' };
    }

    if (rawAction !== 'run') {
        const msg = `ERROR: Subagent action "${rawAction}" is not yet available.`;
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'unsupported action' };
    }

    const profile = typeof args.profile === 'string' ? args.profile.trim().toLowerCase() : '';
    if (!SUBAGENT_PROFILES.has(profile)) {
        const msg = `ERROR: Parameter "profile" is required and must be "explore" or "research".`;
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'invalid profile' };
    }

    const task = typeof args.task === 'string' ? args.task.trim() : '';
    if (!task) {
        const msg = 'ERROR: Parameter "task" must be a non-empty brief for the subagent.';
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'missing task' };
    }

    const modelEntry = resolveSubagentModel(sid);
    if (!modelEntry) {
        const msg = 'ERROR: No model endpoint is configured. Configure a model in Settings -> Model Providers.';
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'no model configured' };
    }

    if (args.async === true) {
        const msg = 'ERROR: Async background subagents are not yet enabled in this build phase.';
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'async pending' };
    }

    const sa = createSubagentRecord({
        parentSessionId: sid,
        profile,
        task,
        rationale: typeof args.rationale === 'string' ? args.rationale.trim() : '',
        scope: typeof args.scope === 'string' ? args.scope.trim() : '',
        isAsync: false,
        modelEntry
    });

    // Link synchronous subagent cancellation to parent session's activeController.
    const parentGen = typeof window.getGenState === 'function' ? window.getGenState(sid) : null;
    const parentSignal = parentGen?.activeController?.signal || null;
    const onParentAbort = () => {
        if (isSubagentActiveStatus(sa.status)) {
            cancelSubagent(sa.id, 'Parent generation stopped');
        }
    };
    if (parentSignal) {
        if (parentSignal.aborted) {
            onParentAbort();
        } else {
            parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
    }

    let lastUiTick = 0;
    const onProgress = (rec, hdr) => {
        const now = performance.now();
        if (now - lastUiTick < 120 && rec.status === 'running') return;
        lastUiTick = now;
        _updateParentRunningBox(rec, runningBox, hdr);
    };

    try {
        await _runSubagentLoop(sa, onProgress);
    } finally {
        if (parentSignal) {
            try { parentSignal.removeEventListener('abort', onParentAbort); } catch (_) {}
        }
    }

    sa.deliveredToParent = true;
    _recordSubagentUsageOnParentGen(sa);

    const cardHtml = buildParentCardHtml(sa);
    const tokTotal = _formatCompactTok(sa.usage?.total_tokens || 0);
    const elapsed = _formatElapsed((sa.endedAt || Date.now()) - (sa.startedAt || sa.createdAt || Date.now()));
    const summaryLabel = `${sa.profile} #${sa.seq} · ${sa.status} · ${sa.turn}t · ${tokTotal} tok · ${elapsed}`;

    if (sa.status === 'error') {
        const out = `ERROR: Subagent ${sa.id} (${sa.profile}) failed: ${sa.error || 'unknown error'}`;
        return { output: out, displayHtml: cardHtml, summary: summaryLabel };
    }
    if (sa.status === 'cancelled') {
        const out = `ERROR: Subagent ${sa.id} (${sa.profile}) was cancelled.`;
        return { output: out, displayHtml: cardHtml, summary: summaryLabel };
    }

    return {
        output: formatSubagentReport(sa),
        displayHtml: cardHtml,
        summary: summaryLabel
    };
}

const subagentsCore = {
    isAsyncSubagentsEnabled,
    getEffectiveConcurrency,
    getConfiguredMaxTurns,
    getConfiguredTimeoutMs,
    resolveSubagentModel,
    getToolsForSubagent,
    buildSubagentSystemPrompt,
    getSubagent,
    getAllSubagents,
    isSubagentRunning,
    hasActiveSubagents,
    formatSubagentReport,
    buildParentCardHtml,
    cancelSubagent,
    abortSubagentsForSession,
    abortAllSubagents,
    clearSubagentsForSession,
    clearAllSubagents,
    executeSubagentTool
};

// --- AST_EXPORTS_START ---
window.subagentsCore = subagentsCore;
// --- AST_EXPORTS_END ---

export { subagentsCore };