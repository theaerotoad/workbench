// Read-only subagent tab surface, live streaming transcript renderer,
// parent chat summary card builder, and prioritized statusbar pill.

const _elapsedTimers = new Map(); // id -> intervalId
let _subagentPopoverSessionId = null;
let _subagentPopoverBound = false;

function _esc(s) {
    return typeof window.escapeHTML === 'function'
        ? window.escapeHTML(String(s ?? ''))
        : String(s ?? '').replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
}

function _fmtTok(n) {
    const num = Number(n) || 0;
    if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
    if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
    return String(Math.round(num));
}

function _fmtElapsed(ms) {
    const sec = Math.max(0, Math.round((ms || 0) / 1000));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}m ${s}s`;
}

// Characters are NOT tokens: the `c` suffix keeps a char count from being read as tokens.
function _fmtChars(n) {
    const num = Number(n) || 0;
    if (num >= 1000000) return `${(num / 1000000).toFixed(1)}Mc`;
    if (num >= 1000) return `${(num / 1000).toFixed(1)}kc`;
    return `${num}c`;
}

// Mirrors subagents_core.js _usageSummary — the header and the parent card must never
// disagree about what a number means. Headline = billed tokens (cost); peak context and
// character totals go in the tooltip. Estimates are always marked.
function _usageSummary(sa) {
    const billed = (Number(sa.usage?.total_tokens) || 0) + (Number(sa._liveTurnUsage?.total_tokens) || 0);
    const est = Number(sa.estimatedTokens) || 0;
    const reportedTurns = sa.usageSrc?.reportedTurns || 0;
    const estimatedTurns = sa.usageSrc?.estimatedTurns || 0;
    const calls = reportedTurns + estimatedTurns;

    const parts = [];
    if (calls === 0) {
        parts.unshift('no model call yet — nothing billed');
    } else if (reportedTurns > 0) {
        parts.unshift(`${billed} billed tokens across ${calls} model call(s)`);
        if (est) parts.push(`~${_fmtTok(est)} tok estimated for ${estimatedTurns} unreported call(s)`);
    } else {
        parts.unshift('provider reported no usage — chars/4 estimate');
    }
    if (sa.peakPromptTokens) {
        parts.push(`peak context ${_fmtTok(sa.peakPromptTokens)} tok`);
    } else if (sa.peakRequestChars) {
        // No provider figures at all: derive context from the largest request body.
        parts.push(`peak context ~${_fmtTok(Math.round(sa.peakRequestChars / 4))} tok (est.)`);
    }
    if (sa.readChars) parts.push(`${_fmtChars(sa.readChars)} read from tools`);
    if (sa.modelChars) parts.push(`${_fmtChars(sa.modelChars)} produced`);

    const rejected = Number(sa.rejectedCallCount) || 0;
    const rejectedChars = Number(sa.rejectedChars) || 0;
    const errored = Number(sa.errorResultCount) || 0;
    const tools = `${sa.toolCallCount || 0} tools` +
        (rejected ? ` · ${rejected} rejected` : '') +
        (errored ? ` · ${errored} errored` : '');
    // Rejected calls never ran, so their error text is reported apart from real reads.
    if (rejected) parts.push(`${_fmtChars(rejectedChars)} from ${rejected} rejected call(s)`);

    // No model call yet (queued): nothing billed, nothing estimated — claim neither.
    const label = calls === 0
        ? '— tok'
        : (reportedTurns > 0
            ? `${_fmtTok(billed)} tok`
            : `~${_fmtTok(est || Math.round(((sa.readChars || 0) + (sa.modelChars || 0)) / 4))} tok (est.)`);

    return { label, tools, title: parts.join(' · ') };
}

function _isNearBottom(el) {
    if (!el) return true;
    return (el.scrollHeight - el.scrollTop - el.clientHeight) < 36;
}

function _scrollTranscriptIfPinned(sa) {
    const transcript = sa && sa._uiTranscript;
    if (!transcript || !transcript.isConnected) return;
    if (sa._uiPinned !== false) {
        transcript.scrollTop = transcript.scrollHeight;
    }
}

function _isActiveStatus(status) {
    return status === 'queued' || status === 'running';
}

function _profileIcon(saOrProfile) {
    const profile = typeof saOrProfile === 'string' ? saOrProfile : saOrProfile?.profile;
    if (profile === 'critic') return 'rate_review';
    return profile === 'research' ? 'travel_explore' : 'account_tree';
}

function _modelLabel(sa) {
    if (sa?.isCriticPanel) return `${sa.criticMembers?.length || 0} critic models`;
    return sa?.modelEntry ? (sa.modelEntry.displayName || sa.modelEntry.name) : 'default';
}

function _criticMemberLinks(sa) {
    if (!sa?.isCriticPanel || !Array.isArray(sa.criticMembers)) return '';
    return `<div class="subagent-critic-members">${sa.criticMembers.map((member, index) => {
        const label = member.modelEntry?.displayName || member.modelEntry?.name || `Critic ${index + 1}`;
        const report = member._logReportPersisted && member._logReportPath
            ? `<button type="button" class="pill-btn" data-open-subagent-report-id="${_esc(member.id)}" title="${_esc(member._logReportPath)}">Report</button>` : '';
        return `<button type="button" class="pill-btn subagent-open-thread-btn" data-open-subagent-id="${_esc(member.id)}" title="Open ${_esc(label)} transcript">${_esc(label)} · ${_esc(member.status)}</button>${report}`;
    }).join('')}</div>`;
}

function _startElapsedTicker(sa) {
    if (!sa || _elapsedTimers.has(sa.id)) return;
    const tid = setInterval(() => {
        const cur = window.subagentsCore?.getSubagent?.(sa.id);
        if (!cur || !_isActiveStatus(cur.status)) {
            _stopElapsedTicker(sa.id);
            if (cur) _refreshHeader(cur);
            return;
        }
        _refreshHeader(cur);
    }, 1000);
    _elapsedTimers.set(sa.id, tid);
}

function _stopElapsedTicker(id) {
    const tid = _elapsedTimers.get(id);
    if (tid !== undefined) {
        clearInterval(tid);
        _elapsedTimers.delete(id);
    }
}

function _refreshHeader(sa) {
    if (!sa || !sa.uiRoot) return;
    const statusEl = sa.uiRoot.querySelector('.subagent-status-pill');
    if (statusEl) {
        statusEl.className = `subagent-status-pill status-${sa.status}`;
        statusEl.textContent = sa.status;
    }

    const statsEl = sa.uiRoot.querySelector('.subagent-meta-stats');
    if (statsEl) {
        const elapsedMs = (sa.endedAt || Date.now()) - (sa.startedAt || sa.createdAt || Date.now());
        const u = _usageSummary(sa);
        // Deliberately no "X in / Y out": the per-turn prompt sum is not a context size,
        // and showing it as "in" overstated a multi-turn run by several multiples.
        statsEl.textContent = `Turn ${sa.turn}/${sa.maxTurns} · ${u.tools} · ${u.label} · ${_fmtElapsed(elapsedMs)}`;
        statsEl.title = u.title;
    }

    if (sa.isCriticPanel && sa.uiRoot) {
        const membersEl = sa.uiRoot.querySelector('.subagent-critic-members');
        if (membersEl) membersEl.outerHTML = _criticMemberLinks(sa);
        const modelEl = sa.uiRoot.querySelector('.subagent-model-pill');
        if (modelEl) {
            const label = _modelLabel(sa);
            modelEl.textContent = label;
            modelEl.title = label;
        }
    }

    const stopBtn = sa.uiRoot.querySelector('.subagent-btn-stop');
    if (stopBtn) {
        stopBtn.style.display = _isActiveStatus(sa.status) ? 'inline-flex' : 'none';
    }

    const copyBtn = sa.uiRoot.querySelector('.subagent-btn-copy');
    if (copyBtn) {
        const hasSummary = !!(sa.summary && sa.summary.trim());
        copyBtn.style.display = (!_isActiveStatus(sa.status) && hasSummary) ? 'inline-flex' : 'none';
    }
}

function ensureSubagentRoot(sa) {
    if (!sa) return null;
    if (sa.uiRoot) return sa.uiRoot;

    const root = document.createElement('div');
    root.className = 'subagent-thread-root';
    root.dataset.subagentId = sa.id;

    const profileIcon = _profileIcon(sa);
    const modelLabel = _modelLabel(sa);
    const briefHeadline = sa.rationale || sa.task || 'Subagent task';
    const briefTitleShort = briefHeadline.length > 110 ? briefHeadline.slice(0, 107) + '…' : briefHeadline;

    root.innerHTML = `
        <div class="subagent-header-bar">
            <div class="subagent-header-left">
                <span class="subagent-badge profile-${_esc(sa.profile)}">
                    <span class="icon" style="font-size:13px;">${profileIcon}</span>
                    <span>${_esc(sa.profile)} #${sa.seq}</span>
                </span>
                <span class="subagent-status-pill status-${_esc(sa.status)}">${_esc(sa.status)}</span>
                <span class="subagent-model-pill" title="${_esc(modelLabel)}">${_esc(modelLabel)}</span>
            </div>
            <div class="subagent-header-right">
                <span class="subagent-meta-stats">Turn 0/${sa.maxTurns} · 0 tools · — tok · 0s</span>
                <button type="button" class="pill-btn subagent-btn-copy" style="display:none;" title="Copy final subagent summary">
                    <span class="icon" style="font-size:13px;">content_copy</span>
                    <span>Copy Summary</span>
                </button>
                <button type="button" class="pill-btn danger subagent-btn-stop" title="Stop this subagent">
                    <span class="icon" style="font-size:13px;">stop</span>
                    <span>Stop</span>
                </button>
            </div>
        </div>
        <details class="subagent-brief-card">
            <summary class="subagent-brief-summary">
                <span class="icon icon-chevron" style="font-size:14px;">expand_more</span>
                <span class="subagent-brief-title">${_esc(briefTitleShort)}</span>
                ${sa.scope ? `<span class="subagent-brief-scope" title="${_esc(sa.scope)}">${_esc(sa.scope)}</span>` : ''}
            </summary>
            <div class="subagent-brief-body">
                ${sa.rationale ? `<div class="subagent-brief-section-label">Rationale</div><div class="subagent-brief-text">${_esc(sa.rationale)}</div>` : ''}
                ${sa.scope ? `<div class="subagent-brief-section-label">Scope</div><div class="subagent-brief-text">${_esc(sa.scope)}</div>` : ''}
                <div class="subagent-brief-section-label">Task Brief</div>
                <div class="subagent-brief-text">${_esc(sa.task)}</div>
            </div>
        </details>
        ${_criticMemberLinks(sa)}
        <div class="subagent-transcript"></div>
    `;

    const transcript = root.querySelector('.subagent-transcript');
    sa.uiRoot = root;
    sa._uiTranscript = transcript;
    sa._uiPinned = true;

    transcript.addEventListener('scroll', () => {
        sa._uiPinned = _isNearBottom(transcript);
    }, { passive: true });

    root.querySelector('.subagent-btn-stop')?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        window.subagentsCore?.cancelSubagent?.(sa.id, 'Cancelled by user');
    });

    root.querySelector('.subagent-btn-copy')?.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!sa.summary) return;
        try {
            await navigator.clipboard.writeText(sa.summary);
            window.showToast?.('Subagent summary copied', 'info', 1600);
        } catch (_) {}
    });

    // Delegated transcript interactions (collapsible thoughts/tools, copy code, image zoom).
    transcript.addEventListener('click', (e) => {
        const copyBtn = e.target.closest('.btn-copy-code');
        if (copyBtn) {
            const codeEl = copyBtn.closest('.code-box')?.querySelector('pre code');
            if (codeEl && navigator.clipboard) {
                navigator.clipboard.writeText(codeEl.innerText).catch(() => {});
                const icon = copyBtn.querySelector('.icon');
                if (icon) {
                    icon.textContent = 'check';
                    icon.style.color = 'var(--green)';
                    setTimeout(() => { icon.textContent = 'content_copy'; icon.style.color = ''; }, 1500);
                }
            }
            return;
        }
        const thoughtHdr = e.target.closest('.thought-header');
        if (thoughtHdr) {
            thoughtHdr.closest('.thought-box')?.classList.toggle('collapsed');
            return;
        }
        const toolHdr = e.target.closest('.tool-box-header');
        if (toolHdr) {
            toolHdr.closest('.tool-box')?.classList.toggle('collapsed');
            e.stopPropagation();
            return;
        }
        const groupHdr = e.target.closest('.tool-group-header');
        if (groupHdr) {
            groupHdr.closest('.tool-group')?.classList.toggle('collapsed');
            return;
        }
        const imgThumb = e.target.closest('.subagent-image-thumb');
        if (imgThumb) {
            imgThumb.classList.toggle('expanded');
        }
    });

    _refreshHeader(sa);
    if (_isActiveStatus(sa.status)) _startElapsedTicker(sa);
    return root;
}

function onSubagentStatus(sa) {
    if (!sa) return;
    ensureSubagentRoot(sa);
    _refreshHeader(sa);

    if (_isActiveStatus(sa.status)) {
        _startElapsedTicker(sa);
    } else {
        _stopElapsedTicker(sa.id);
        if (sa.status === 'error' && sa.error && sa._uiTranscript && !sa._uiErrorRendered) {
            sa._uiErrorRendered = true;
            const errEl = document.createElement('div');
            errEl.className = 'subagent-error-banner';
            errEl.innerHTML = `<span class="icon" style="font-size:15px;">error</span><span>${_esc(sa.error)}</span>`;
            sa._uiTranscript.appendChild(errEl);
            _scrollTranscriptIfPinned(sa);
        }
    }

    if (typeof window.renderTabs === 'function' && window.state?.openTabs?.includes(`subagent:${sa.id}`)) {
        window.updateTabBusyStates?.();
    }
}

function onSubagentTurnStart(sa, turn) {
    ensureSubagentRoot(sa);
    const turnEl = document.createElement('div');
    turnEl.className = 'subagent-turn';
    turnEl.dataset.turn = String(turn);
    turnEl.innerHTML = `<div class="subagent-turn-divider">Turn ${turn}</div>`;
    sa._uiTranscript.appendChild(turnEl);
    _scrollTranscriptIfPinned(sa);

    return {
        turn,
        turnEl,
        thoughtBox: null,
        thoughtBody: null,
        thoughtTimerEl: null,
        thoughtStartTs: 0,
        contentEl: null,
        lastContentRenderTs: 0,
        lastReasoningText: '',
        lastContentText: ''
    };
}

function onSubagentReasoning(sa, turnUi, fullReasoning) {
    if (!turnUi || !fullReasoning) return;
    turnUi.lastReasoningText = fullReasoning;
    if (!turnUi.thoughtBox) {
        turnUi.thoughtStartTs = Date.now();
        const box = document.createElement('div');
        box.className = 'thought-box collapsed';
        box.innerHTML = `
            <div class="thought-header">
                <span class="icon icon-chevron">expand_more</span>
                <span class="icon" style="font-size:14px; color:var(--dim);">psychology</span>
                <span class="thought-timer">Thinking…</span>
            </div>
            <div class="thought-body"></div>
        `;
        turnUi.turnEl.appendChild(box);
        turnUi.thoughtBox = box;
        turnUi.thoughtBody = box.querySelector('.thought-body');
        turnUi.thoughtTimerEl = box.querySelector('.thought-timer');
    }
    if (turnUi.thoughtBody) {
        turnUi.thoughtBody.textContent = fullReasoning;
    }
    _scrollTranscriptIfPinned(sa);
}

function _renderTurnMarkdown(sa, turnUi, fullContent) {
    if (!turnUi || !fullContent || !fullContent.trim()) return;
    if (!turnUi.contentEl) {
        const el = document.createElement('div');
        el.className = 'subagent-turn-content md-content';
        turnUi.turnEl.appendChild(el);
        turnUi.contentEl = el;
    }
    const html = typeof window.formatMarkdownSnippet === 'function'
        ? window.normalizeBlockHTML(window.formatMarkdownSnippet(fullContent))
        : _esc(fullContent);
    if (typeof window.patchMarkdownStream === 'function') {
        window.patchMarkdownStream(turnUi.contentEl, html);
    } else {
        turnUi.contentEl.innerHTML = html;
    }
    _scrollTranscriptIfPinned(sa);
}

function onSubagentContent(sa, turnUi, fullContent) {
    if (!turnUi) return;
    turnUi.lastContentText = fullContent || '';
    const now = performance.now();
    if (now - turnUi.lastContentRenderTs < 60) return;
    turnUi.lastContentRenderTs = now;
    _renderTurnMarkdown(sa, turnUi, turnUi.lastContentText);
}

function onSubagentTurnStreamEnd(sa, turnUi, streamRes) {
    if (!turnUi) return;
    if (turnUi.thoughtBox && turnUi.thoughtTimerEl) {
        const elapsed = turnUi.thoughtStartTs ? Date.now() - turnUi.thoughtStartTs : 0;
        turnUi.thoughtTimerEl.textContent = elapsed >= 500
            ? `Thought for ${_fmtElapsed(elapsed)}`
            : 'Thought';
        if (turnUi.thoughtBody && streamRes?.reasoning) {
            turnUi.thoughtBody.textContent = streamRes.reasoning;
        }
    }
    const finalContent = streamRes?.content || turnUi.lastContentText || '';
    if (finalContent && finalContent.trim()) {
        _renderTurnMarkdown(sa, turnUi, finalContent);
    }
    _refreshHeader(sa);
}

function onSubagentToolGroupStart(sa, turnUi, count) {
    ensureSubagentRoot(sa);
    const parentEl = turnUi?.turnEl || sa._uiTranscript;
    if (!count || count <= 1) return parentEl;

    const grp = document.createElement('div');
    grp.className = 'tool-group';
    grp.innerHTML = `
        <div class="tool-group-header">
            <span class="icon icon-chevron">expand_more</span>
            <span class="icon tool-group-result-icon" title="Running..."></span>
            <span class="tool-badge">tools</span>
            <span class="tool-summary">${count} read tool calls</span>
        </div>
        <div class="tool-group-body"></div>
    `;
    parentEl.appendChild(grp);
    _scrollTranscriptIfPinned(sa);
    return grp;
}

function onSubagentToolStart(sa, turnGroupEl, toolName, args) {
    ensureSubagentRoot(sa);
    const container = turnGroupEl || sa._uiTranscript;
    if (typeof window.renderRunningToolBox !== 'function') return null;
    const box = window.renderRunningToolBox(toolName, args, container, sa.parentSessionId, { forceContainer: true });
    _scrollTranscriptIfPinned(sa);
    return box;
}

function onSubagentToolHeader(sa, runningBoxEl, msg) {
    if (!runningBoxEl || !msg) return;
    const sumEl = runningBoxEl.querySelector('.tool-summary');
    if (sumEl && sumEl.textContent !== msg) sumEl.textContent = msg;
}

function onSubagentToolLiveHtml(sa, runningBoxEl, html) {
    if (!runningBoxEl || !runningBoxEl.classList.contains('running-tool-box')) return;
    const body = runningBoxEl.querySelector('.tool-box-body');
    if (!body) return;
    const prev = [...body.querySelectorAll('[data-live-scroll]')].map(el => ({
        top: el.scrollTop,
        pinned: el.scrollHeight - el.scrollTop - el.clientHeight < 24
    }));
    const target = body.querySelector('.tool-live-frame') || body;
    target.innerHTML = typeof window.normalizeBlockHTML === 'function'
        ? window.normalizeBlockHTML(String(html))
        : String(html);
    body.querySelectorAll('[data-live-scroll]').forEach((el, i) => {
        const st = prev[i];
        el.scrollTop = (!st || st.pinned) ? el.scrollHeight : st.top;
    });
    _scrollTranscriptIfPinned(sa);
}

function onSubagentToolDone(sa, turnGroupEl, runningBoxEl, info) {
    ensureSubagentRoot(sa);
    const container = turnGroupEl || sa._uiTranscript;
    const { toolName, args, output, displayHtml, summary, isError, images } = info || {};

    let box = null;
    if (typeof window.safeRenderToolCallBox === 'function') {
        box = window.safeRenderToolCallBox(
            toolName,
            args,
            output,
            false,
            !!isError,
            container,
            runningBoxEl,
            sa.parentSessionId,
            displayHtml || null,
            summary || null,
            { forceContainer: true }
        );
    }

    if (isError && turnGroupEl && turnGroupEl.classList?.contains('tool-group')) {
        window.markToolGroupFailed?.(turnGroupEl, toolName, output);
    }
    // Settle the group header's result icon: the runner only finalizes its own
    // groups, so subagent groups (which carry the same icon) settle here. Any
    // error already added the 'failed' class via markToolGroupFailed above;
    // this also paints the green check once the last call succeeds.
    if (turnGroupEl && turnGroupEl.classList?.contains('tool-group')) {
        const iconEl = turnGroupEl.querySelector('.tool-group-result-icon');
        if (iconEl && iconEl.isConnected) {
            const anyFailure = turnGroupEl.classList.contains('failed');
            iconEl.classList.remove('running');
            iconEl.classList.add(anyFailure ? 'failed' : 'success');
            iconEl.textContent = anyFailure ? 'error' : 'check';
            iconEl.title = anyFailure ? 'One or more tool calls failed' : 'All tool calls succeeded';
        }
    }

    if (box && Array.isArray(images) && images.length > 0) {
        const body = box.querySelector('.tool-box-body');
        if (body) {
            const strip = document.createElement('div');
            strip.className = 'subagent-image-strip';
            for (const im of images) {
                if (!im || typeof im.url !== 'string') continue;
                const item = document.createElement('div');
                item.className = 'subagent-image-thumb';
                item.title = im.label ? `${im.label} (click to zoom)` : 'Click to toggle zoom';
                item.innerHTML = `<img src="${_esc(im.url)}" alt="${_esc(im.label || toolName)}">` +
                    (im.label ? `<div class="subagent-image-caption">${_esc(im.label)}</div>` : '');
                strip.appendChild(item);
            }
            if (strip.children.length) body.appendChild(strip);
        }
    }

    _refreshHeader(sa);
    _scrollTranscriptIfPinned(sa);
    return box;
}

// Read-only rendering of a persisted run (Phase 2). The tab is a `subagent:<id>` pseudo-tab,
// which persistTabState() already excludes — so opening a saved report never resurrects a
// stale tab after reload; only the file survives. Report view renders the .md with the same
// markdown fallback chain as the parent card; trace view ("View thread" after reload, the
// one place the unadvertised .json becomes user-visible) shows the stored trace as
// pretty-printed JSON. Both are display-only: no Monaco model, no editing.
function _renderPersistedHeader(run, kindLabel) {
    const trace = run.trace;
    const meta = trace
        ? `Status: ${trace.status}${trace.incomplete ? ' (incomplete)' : ''} · Turns: ${trace.turn}/${trace.maxTurns} · ${trace.toolCallCount} tool calls`
        : '';
    const profile = trace?.profile || '';
    const icon = _profileIcon(profile);
    return `
        <div class="subagent-header-bar">
            <div class="subagent-header-left">
                <span class="subagent-badge profile-${_esc(profile)}">
                    <span class="icon" style="font-size:13px;">${icon}</span>
                    <span>${_esc(profile)} ${run.id}</span>
                </span>
                <span class="subagent-status-pill status-${_esc(trace?.status || 'done')}">${_esc(trace?.status || 'saved')}</span>
            </div>
            <div class="subagent-header-right">
                <span class="subagent-meta-stats">${_esc(meta)} · ${kindLabel}</span>
            </div>
        </div>
        <div class="subagent-persisted-path" title="${_esc(run.reportPath)}">${_esc(run.reportPath)}</div>
    `;
}

function _renderPersistedReport(run) {
    const container = document.getElementById('subagent-view-container');
    if (!container) return;
    const read = async () => {
        if (window.registry?.files?.[run.reportPath] !== undefined) return window.registry.files[run.reportPath];
        return typeof window.readFileContent === 'function' ? window.readFileContent(run.reportPath) : null;
    };
    read().then((text) => {
        if (!container.isConnected) return;
        if (typeof text !== 'string') {
            container.innerHTML = `<div class="subagent-empty-state"><span class="icon" style="font-size:28px; opacity:0.6;">history</span><div>Saved report not found: ${_esc(run.reportPath)}</div></div>`;
            container.style.display = 'flex';
            return;
        }
        let body;
        if (typeof window.formatMarkdownSnippet === 'function' && typeof window.normalizeBlockHTML === 'function') {
            try { body = window.normalizeBlockHTML(window.formatMarkdownSnippet(text)); } catch (_) { body = null; }
        }
        container.innerHTML = _renderPersistedHeader(run, 'Saved report') +
            `<div class="subagent-persisted-body md-content">${body || _esc(text)}</div>`;
        container.style.display = 'flex';
    }).catch(() => {
        if (container.isConnected) {
            container.innerHTML = `<div class="subagent-empty-state"><span class="icon" style="font-size:28px; opacity:0.6;">history</span><div>Could not load saved report: ${_esc(run.reportPath)}</div></div>`;
            container.style.display = 'flex';
        }
    });
}

function _renderPersistedTrace(run) {
    const container = document.getElementById('subagent-view-container');
    if (!container) return;
    if (!run.trace) {
        // No trace saved (traces disabled) — the report is the best available record.
        _renderPersistedReport(run);
        return;
    }
    container.innerHTML = _renderPersistedHeader(run, 'Saved trace') +
        `<pre class="subagent-persisted-json">${_esc(JSON.stringify(run.trace, null, 2))}</pre>`;
    container.style.display = 'flex';
}

async function _mountPersistedSubagentView(id, mode) {
    const container = document.getElementById('subagent-view-container');
    if (!container) return;
    container.innerHTML = `<div class="subagent-empty-state"><span class="icon" style="font-size:28px; opacity:0.6;">history</span><div>Loading saved run…</div></div>`;
    container.style.display = 'flex';
    let run = null;
    try { run = await window.subagentsPersist?.findPersistedSubagentRun?.(id); } catch (_) { run = null; }
    if (!container.isConnected) return;
    if (!run) {
        container.innerHTML = `
            <div class="subagent-empty-state">
                <span class="icon" style="font-size:28px; opacity:0.6;">history</span>
                <div>Subagent transcript is only kept in memory for the current session, and no saved run was found for ${_esc(id)}.</div>
            </div>
        `;
        return;
    }
    // 'thread' is the post-reload "View thread": prefer the transcript (trace) when one
    // was saved, else the report is the best durable record available.
    if (mode === 'trace' || (mode === 'thread' && run.trace)) _renderPersistedTrace(run);
    else _renderPersistedReport(run);
}

// mode: 'live' (default), 'thread' (live transcript if in memory, else saved trace/report),
// 'report' (always the saved .md), 'trace' (always the saved .json). 'report'/'trace' force
// the persisted rendering even when an in-memory record exists, so the "Saved report"
// button shows the file itself, not the live view.
function mountSubagentView(id, mode = 'live') {
    const container = document.getElementById('subagent-view-container');
    if (!container) return;
    container.innerHTML = '';

    const sa = window.subagentsCore?.getSubagent?.(id);
    if (sa && (mode === 'live' || mode === 'thread')) {
        const root = ensureSubagentRoot(sa);
        container.appendChild(root);
        container.style.display = 'flex';
        _refreshHeader(sa);
        requestAnimationFrame(() => _scrollTranscriptIfPinned(sa));
        return;
    }
    if (mode === 'report') { _mountPersistedSubagentView(id, 'report'); return; }
    if (mode === 'trace') { _mountPersistedSubagentView(id, 'trace'); return; }
    // No in-memory record: a saved run on disk is the durable fallback (thread semantics).
    _mountPersistedSubagentView(id, 'thread');
}

function hideSubagentView() {
    const container = document.getElementById('subagent-view-container');
    if (!container) return;
    container.style.display = 'none';
}

function disposeSubagentView(id) {
    _stopElapsedTicker(id);
    const sa = window.subagentsCore?.getSubagent?.(id);
    if (sa && sa.uiRoot) {
        try { sa.uiRoot.remove(); } catch (_) {}
        sa.uiRoot = null;
        sa._uiTranscript = null;
    }
    const tabId = `subagent:${id}`;
    if (window.state?.openTabs?.includes(tabId) && typeof window.closeTabNoConfirm === 'function') {
        window.closeTabNoConfirm(tabId);
    }
}

async function openSubagentTab(id, mode = 'live') {
    const sa = window.subagentsCore?.getSubagent?.(id);
    if (!sa && mode !== 'report' && mode !== 'trace') {
        // No live record: a persisted run may still exist on disk. Open the tab and let
        // mountSubagentView fall back to the saved trace/report instead of toasting.
        // Only toast when there is genuinely nothing to show.
        let hasPersisted = false;
        try { hasPersisted = !!(await window.subagentsPersist?.findPersistedSubagentRun?.(id)); } catch (_) {}
        if (!hasPersisted) {
            window.showToast?.('Subagent transcript is only kept in memory for the current session', 'info', 3000);
            return false;
        }
    }
    const tabId = `subagent:${id}`;
    if (!window.state.openTabs.includes(tabId)) {
        window.state.openTabs.push(tabId);
    }
    window.switchTab?.(tabId, { subagentViewMode: mode });
    return true;
}

function buildParentCardHtml(sa) {
    if (!sa) return '';
    const profileIcon = _profileIcon(sa);
    const modelLabel = _modelLabel(sa);
    const elapsed = _fmtElapsed((sa.endedAt || Date.now()) - (sa.startedAt || sa.createdAt || Date.now()));
    const u = _usageSummary(sa);
    const headline = sa.rationale || sa.task || '';
    const shortHeadline = headline.length > 160 ? headline.slice(0, 157) + '…' : headline;
    const summaryText = sa.summary || sa.error || '';
    // The report IS the deliverable; clipping it at 1200 chars meant everything past that
    // never reached the human eye. Cap is settings-driven and shared with the fallback card
    // in subagents_core.js. The `|| 6000` fallback keeps the raised cap even if module load
    // order means subagentsCore is not assigned yet.
    const previewCap = window.subagentsCore?.getReportPreviewChars?.() || 6000;
    const previewText = summaryText.length > previewCap
        ? summaryText.slice(0, previewCap - 1) + '…'
        : summaryText;
    const isActive = _isActiveStatus(sa.status);
    // Render as markdown like the thread tab does (:351). The markdown helpers resolve late
    // and reach globals that may not be loaded yet (formatMarkdownSnippet calls a bare
    // escapeHTML, which ui_dialogs.js publishes to window), so any throw must fall back to
    // escaped text rather than blank the card: showing the report unreadable beats not
    // showing it at all.
    let reportBody = null;
    let hasMarkdown = false;
    if (typeof window.formatMarkdownSnippet === 'function'
        && typeof window.normalizeBlockHTML === 'function') {
        try {
            reportBody = window.normalizeBlockHTML(window.formatMarkdownSnippet(previewText));
            hasMarkdown = typeof reportBody === 'string' && reportBody.length > 0;
        } catch (_) {
            reportBody = null;
        }
    }
    if (!hasMarkdown) reportBody = _esc(previewText);

    return `
        <div class="tool-ui-wrap subagent-parent-card" data-subagent-id="${_esc(sa.id)}">
            <div class="tool-ui-bar">
                <div class="tool-ui-header-info">
                    <span class="subagent-badge profile-${_esc(sa.profile)}">
                        <span class="icon" style="font-size:12px;">${profileIcon}</span>
                        <span>${_esc(sa.profile)} #${sa.seq}</span>
                    </span>
                    <span class="subagent-status-pill status-${_esc(sa.status)}">${_esc(sa.status)}</span>
                    ${modelLabel ? `<span style="font-size:11px; color:var(--dim);">${_esc(modelLabel)}</span>` : ''}
                </div>
                <div class="tool-ui-header-stats" style="display:flex; align-items:center; gap:8px;">
                    <span style="font-size:11px; color:var(--dim); font-variant-numeric:tabular-nums;" title="${_esc(u.title)}">Turn ${sa.turn}/${sa.maxTurns} · ${u.tools} · ${u.label} · ${elapsed}</span>
                    <button type="button" class="pill-btn subagent-open-thread-btn" data-open-subagent-id="${_esc(sa.id)}" title="Open live read-only subagent thread tab">
                        <span class="icon" style="font-size:12px;">open_in_new</span>
                        <span>View thread</span>
                    </button>
                    ${sa._logReportPersisted && sa._logReportPath ? `
                    <button type="button" class="pill-btn subagent-open-report-btn" data-open-subagent-report-id="${_esc(sa.id)}" title="Open the saved report file: ${_esc(sa._logReportPath)}">
                        <span class="icon" style="font-size:12px;">description</span>
                        <span>Saved report</span>
                    </button>` : ''}
                </div>
            </div>
            <div class="tool-ui-box" style="padding:8px 10px;">
                <div class="subagent-card-headline">${_esc(shortHeadline)}</div>
                ${_criticMemberLinks(sa)}
                ${isActive && sa.lastActivity ? `<div class="dim" style="font-size:11px; margin-top:4px;">${_esc(sa.lastActivity)}</div>` : ''}
                ${!isActive && previewText ? `
                    <details class="subagent-card-preview" open>
                        <summary>Report (${summaryText.length.toLocaleString()} chars${previewText.length < summaryText.length ? ', preview truncated' : ''})</summary>
                        <div class="subagent-card-preview-body${hasMarkdown ? ' md-content' : ''}">${reportBody}</div>
                    </details>
                ` : ''}
            </div>
        </div>
    `;
}

function updateStatusBarPill() {
    const pill = document.getElementById('statusbar-subagents-pill');
    if (!pill) return;

    // Priority 1: Cross-session pending permission alert (prevents invisible background prompts).
    const bgPerms = typeof window.getPendingBackgroundPermissions === 'function'
        ? window.getPendingBackgroundPermissions()
        : [];
    if (bgPerms.length > 0) {
        hideSubagentPopover();
        const first = bgPerms[0];
        pill.className = 'statusbar-subagents-pill is-alert';
        pill.innerHTML = `<span class="icon">notifications_active</span><span>Approval needed (${bgPerms.length}) · Switch session</span>`;
        pill.title = `${first.subagentLabel ? `[${first.subagentLabel}] ` : ''}${first.actionDesc || first.toolName} — click to switch to that session`;
        pill.dataset.pillAction = 'switch-session';
        pill.dataset.targetSessionId = first.sessionId;
        delete pill.dataset.targetSubagentId;
        pill.setAttribute('aria-expanded', 'false');
        pill.removeAttribute('aria-haspopup');
        pill.style.display = 'inline-flex';
        return;
    }

    // Priority 2: Active subagents for the current session.
    const activeSid = window.state?.activeSessionId;
    const sessionSubs = window.subagentsCore?.getAllSubagents?.(activeSid) || [];
    const activeSubs = _getActiveSessionSubagents(activeSid);
    const pendingUndelivered = sessionSubs.filter(sa => !sa.deliveredToParent && !_isActiveStatus(sa.status));

    if (activeSubs.length > 0) {
        if (_isSubagentPopoverOpen() && _subagentPopoverSessionId !== activeSid) {
            hideSubagentPopover();
        }
        // Compact count only (screenshot 2): a pulsing status dot, the icon,
        // and the running count — detail lives in the popover.
        pill.className = 'statusbar-subagents-pill is-active';
        pill.innerHTML = `<span class="subagent-pill-dot"></span><span class="icon">account_tree</span><span class="subagent-pill-count">${activeSubs.length}</span><span class="icon subagent-pill-caret">expand_less</span>`;
        pill.title = `View ${activeSubs.length} active chat agent${activeSubs.length === 1 ? '' : 's'}`;
        pill.dataset.pillAction = 'show-subagents';
        delete pill.dataset.targetSubagentId;
        delete pill.dataset.targetSessionId;
        pill.setAttribute('aria-haspopup', 'dialog');
        pill.style.display = 'inline-flex';
        if (_isSubagentPopoverOpen()) renderSubagentPopover();
        return;
    }

    hideSubagentPopover();
    pill.style.display = 'none';
    delete pill.dataset.pillAction;
    delete pill.dataset.targetSessionId;
    delete pill.dataset.targetSubagentId;
}

function _getActiveSessionSubagents(sessionId) {
    if (!sessionId) return [];
    const records = window.subagentsCore?.getAllSubagents?.(sessionId) || [];
    return records.filter(sa => _isActiveStatus(sa.status));
}

function _isSubagentPopoverOpen() {
    const overlay = document.getElementById('subagents-popover-overlay');
    return !!overlay && overlay.style.display === 'block';
}

function hideSubagentPopover(options = {}) {
    const overlay = document.getElementById('subagents-popover-overlay');
    const popover = document.getElementById('subagents-popover');
    const pill = document.getElementById('statusbar-subagents-pill');
    if (overlay) overlay.style.display = 'none';
    if (popover) popover.style.display = 'none';
    if (pill) pill.setAttribute('aria-expanded', 'false');
    if (popover?.contains(document.activeElement)) {
        if (options.restoreFocus && pill) pill.focus();
        else document.activeElement?.blur?.();
    }
    _subagentPopoverSessionId = null;
}

function _positionSubagentPopover() {
    const pill = document.getElementById('statusbar-subagents-pill');
    const popover = document.getElementById('subagents-popover');
    if (!pill || !popover) return;

    const margin = 8;
    const gap = 6;
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 800;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 600;
    const rect = pill.getBoundingClientRect();
    const width = popover.offsetWidth || Math.min(380, viewportWidth - margin * 2);
    const height = popover.offsetHeight || Math.min(240, viewportHeight - margin * 2);
    const left = Math.max(margin, Math.min(rect.left, viewportWidth - width - margin));
    const above = rect.top - height - gap;
    const top = above >= margin
        ? above
        : Math.max(margin, Math.min(rect.bottom + gap, viewportHeight - height - margin));

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
}

function renderSubagentPopover() {
    const overlay = document.getElementById('subagents-popover-overlay');
    const popover = document.getElementById('subagents-popover');
    const list = document.getElementById('subagents-popover-list');
    const count = document.getElementById('subagents-popover-count');
    if (!overlay || !popover || !list) return;

    const sessionId = _subagentPopoverSessionId || window.state?.activeSessionId;
    if (!sessionId) {
        hideSubagentPopover();
        return;
    }

    const focusedRow = popover.contains(document.activeElement)
        ? document.activeElement.closest('[data-subagent-id]')
        : null;
    const focusedId = focusedRow?.dataset.subagentId || null;
    const allSubs = (window.subagentsCore?.getAllSubagents?.(sessionId) || []).slice().reverse();
    const activeSubs = _getActiveSessionSubagents(sessionId).slice().reverse();
    const doneCount = allSubs.filter(sa => sa.status === 'done').length;
    if (count) count.textContent = `${activeSubs.length} running · ${doneCount} done`;
    if (!allSubs.length) {
        list.innerHTML = '<div class="subagent-popover-empty">No chat agents yet</div>';
        hideSubagentPopover();
        return;
    }
    const elapsedText = sa => {
        const ms = (sa.endedAt || Date.now()) - (sa.startedAt || sa.createdAt || Date.now());
        const secs = Math.max(0, Math.round(ms / 1000));
        return secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`;
    };
    list.innerHTML = allSubs.map(sa => {
        const preview = String(sa.rationale || sa.task || 'No task description').slice(0, 180);
        const title = `${sa.profile || 'agent'} #${sa.seq}: ${preview}`;
        return `
            <button type="button" class="subagent-popover-row" data-subagent-id="${_esc(sa.id)}" title="${_esc(title)}">
                <span class="subagent-row-dot status-${_esc(sa.status)}"></span>
                <span class="subagent-popover-row-main">
                    <span class="subagent-popover-row-title">${_esc(sa.profile || 'agent')} #${_esc(sa.seq)} <span class="subagent-status-pill status-${_esc(sa.status)}">${_esc(sa.status)}</span> <span class="subagent-row-elapsed">${elapsedText(sa)}</span></span>
                    <span class="subagent-popover-row-preview">${_esc(preview)}</span>
                </span>
                <span class="icon subagent-popover-row-open" aria-hidden="true">open_in_new</span>
            </button>
        `;
    }).join('');

    if (focusedId) {
        const rows = Array.from(list.querySelectorAll('[data-subagent-id]'));
        const nextRow = rows.find(row => row.dataset.subagentId === focusedId) || rows[0];
        nextRow?.focus();
    }

    overlay.style.display = 'block';
    popover.style.display = 'flex';
    document.getElementById('statusbar-subagents-pill')?.setAttribute('aria-expanded', 'true');
    _positionSubagentPopover();
}

function showSubagentPopover() {
    const pill = document.getElementById('statusbar-subagents-pill');
    if (!pill || pill.style.display === 'none') return;
    if (_isSubagentPopoverOpen()) {
        hideSubagentPopover({ restoreFocus: true });
        return;
    }

    const sessionId = window.state?.activeSessionId;
    const allSubs = sessionId ? (window.subagentsCore?.getAllSubagents?.(sessionId) || []) : [];
    if (!allSubs.length) return;

    _ensureSubagentPopoverBound();
    if (typeof window.hideSessionPopover === 'function') window.hideSessionPopover();
    if (typeof window.hideWorkspacePopover === 'function') window.hideWorkspacePopover();
    _subagentPopoverSessionId = sessionId;
    renderSubagentPopover();
    document.getElementById('subagents-popover-list')?.querySelector('.subagent-popover-row')?.focus();
}

function _ensureSubagentPopoverBound() {
    if (_subagentPopoverBound) return;

    const overlay = document.getElementById('subagents-popover-overlay');
    const popover = document.getElementById('subagents-popover');
    const pill = document.getElementById('statusbar-subagents-pill');
    if (!overlay || !popover || !pill) return;
    _subagentPopoverBound = true;

    document.addEventListener('click', (e) => {
        if (!_isSubagentPopoverOpen()) return;
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
        const inside = path.includes(popover) || (pill && path.includes(pill)) ||
            popover.contains(e.target) || (pill && pill.contains(e.target));
        if (!inside) hideSubagentPopover({ restoreFocus: true });
    }, true);

    popover.addEventListener('click', (e) => {
        const row = e.target.closest('[data-subagent-id]');
        if (!row || !popover.contains(row)) return;
        e.preventDefault();
        e.stopPropagation();
        const id = row.dataset.subagentId;
        hideSubagentPopover();
        openSubagentTab(id);
    });

    document.addEventListener('keydown', (e) => {
        if (!_isSubagentPopoverOpen()) return;
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopImmediatePropagation();
            hideSubagentPopover({ restoreFocus: true });
            return;
        }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const rows = Array.from(popover.querySelectorAll('.subagent-popover-row'));
        if (!rows.length) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const current = rows.indexOf(document.activeElement);
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        const next = current < 0 ? 0 : (current + delta + rows.length) % rows.length;
        rows[next].focus();
    }, true);

    window.addEventListener('resize', () => {
        if (!_isSubagentPopoverOpen()) return;
        if (_subagentPopoverSessionId !== window.state?.activeSessionId) {
            updateStatusBarPill();
            return;
        }
        _positionSubagentPopover();
    });
}

function _bindStatusBarPill() {
    const pill = document.getElementById('statusbar-subagents-pill');
    if (!pill || pill._subagentPillBound) return;
    _ensureSubagentPopoverBound();
    pill._subagentPillBound = true;
    pill.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const action = pill.dataset.pillAction;
        if (action === 'switch-session' && pill.dataset.targetSessionId) {
            window.switchSession?.(pill.dataset.targetSessionId);
        } else if (action === 'show-subagents') {
            showSubagentPopover();
        }
    });
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading' && !document.getElementById('statusbar-subagents-pill')) {
        document.addEventListener('DOMContentLoaded', _bindStatusBarPill);
    } else {
        _bindStatusBarPill();
    }
}

const subagentsUI = {
    ensureSubagentRoot,
    onSubagentStatus,
    onSubagentTurnStart,
    onSubagentReasoning,
    onSubagentContent,
    onSubagentTurnStreamEnd,
    onSubagentToolGroupStart,
    onSubagentToolStart,
    onSubagentToolHeader,
    onSubagentToolLiveHtml,
    onSubagentToolDone,
    mountSubagentView,
    hideSubagentView,
    disposeSubagentView,
    openSubagentTab,
    buildParentCardHtml,
    updateStatusBarPill,
    renderSubagentPopover,
    showSubagentPopover,
    hideSubagentPopover
};

// --- AST_EXPORTS_START ---
window.subagentsUI = subagentsUI;
// --- AST_EXPORTS_END ---

export { subagentsUI };