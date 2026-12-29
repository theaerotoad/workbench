// --- buildCompressionBoxHTML.js ---
function buildCompressionBoxHTML(entry) {
    const when = new Date(entry.ts).toLocaleString();

    const before = entry.approxTokensBefore || 0;
    const after = entry.approxTokensAfter || 0;
    let remainingPct = 100;
    if (before > 0) {
        remainingPct = Math.round((after / before) * 100);
    }
    remainingPct = Math.max(1, Math.min(99, remainingPct));

    const triggerLabel = entry.manual ? 'manual' : 'auto';
    const triggerIcon = entry.manual ? 'touch_app' : 'bolt';

    return `<div class="tool-box done-box compression-box collapsed">
        <div class="tool-box-header">
            <span class="icon icon-chevron">expand_more</span>
            <span class="tool-io-indicator io-mixed"><span class="icon">compress</span></span>
            <span class="tool-badge compress">compact</span>
            <span class="tool-summary">${entry.messagesCompressed} msgs → ~${remainingPct}% of original size</span>
            <span class="icon" style="font-size:14px; color:var(--dim); margin-left:auto;">check</span>
        </div>
        <div class="tool-box-body">
            <div class="compression-metrics">
                <span class="compression-metric"><span class="icon" style="font-size:12px;">history</span>${entry.messagesCompressed} compressed</span>
                <span class="compression-metric"><span class="icon" style="font-size:12px;">bookmark</span>${entry.messagesKept} kept</span>
                <span class="compression-metric"><span class="icon" style="font-size:12px;">trending_down</span>reduced to ~${remainingPct}%</span>
                <span class="compression-metric"><span class="icon" style="font-size:12px;">${triggerIcon}</span>${triggerLabel}</span>
                <span class="compression-metric dim"><span class="icon" style="font-size:12px;">schedule</span>${escapeHTML(when)}</span>
            </div>
            <div class="compression-summary-label">Summary</div>
            <div class="compression-summary md-content">${normalizeBlockHTML(formatMarkdownSnippet(entry.summary))}</div>
        </div>
    </div>`;
}

// --- AST_EXPORTS_START ---
window.buildCompressionBoxHTML = buildCompressionBoxHTML;
// --- AST_EXPORTS_END ---

// --- buildCompressionRunningHTML.js ---
function buildCompressionRunningHTML(meta) {
    const triggerLabel = meta.manual ? 'manual' : 'auto';
    const triggerIcon = meta.manual ? 'touch_app' : 'bolt';
    return `<div class="tool-box done-box compression-box running collapsed">
        <div class="tool-box-header" style="cursor:default;">
            <span class="icon icon-chevron">expand_more</span>
            <span class="tool-io-indicator io-mixed"><span class="icon">compress</span></span>
            <span class="tool-badge compress">compact</span>
            <span class="tool-summary">compressing ${meta.messagesCompressed} message${meta.messagesCompressed === 1 ? '' : 's'}…</span>
            <span class="icon" style="font-size:14px; color:var(--primary); margin-left:auto;">${triggerIcon}</span>
        </div>
        <div class="tool-box-body">
            <div class="compression-progress">
                <span class="spinner-icon">${frames[0]}</span>
                <span class="compression-progress-label">Summarizing earlier messages…</span>
                <span class="compression-progress-elapsed" style="margin-left:auto; color:var(--dim); font-family:var(--font-mono);">0.0s</span>
            </div>
            <div class="compression-metrics">
                <span class="compression-metric"><span class="icon" style="font-size:12px;">history</span>${meta.messagesCompressed} to compress</span>
                <span class="compression-metric"><span class="icon" style="font-size:12px;">bookmark</span>${meta.messagesKept} kept</span>
                <span class="compression-metric"><span class="icon" style="font-size:12px;">hourglass_top</span>estimating savings…</span>
                <span class="compression-metric"><span class="icon" style="font-size:12px;">${triggerIcon}</span>${triggerLabel}</span>
            </div>
        </div>
    </div>`;
}

// --- AST_EXPORTS_START ---
window.buildCompressionRunningHTML = buildCompressionRunningHTML;
// --- AST_EXPORTS_END ---

// --- buildContextFillIcon.js ---
function buildContextFillIcon(pct) {
    const clamped = Math.max(0, Math.min(1, pct));
    const r = 7;
    const c = 8;
    const circumference = 2 * Math.PI * r;
    const dashOffset = circumference * (1 - clamped);
    let ringColor = 'var(--dim)';
    if (clamped >= 0.9) ringColor = 'var(--red)';
    else if (clamped >= 0.7) ringColor = 'var(--yellow)';
    return `
        <svg width="16" height="16" viewBox="0 0 16 16" style="flex-shrink:0; transform:rotate(-90deg);">
            <circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="var(--border-highlight)" stroke-width="2.5"></circle>
            <circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="${ringColor}" stroke-width="2.5"
                stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}"
                stroke-linecap="round" style="transition: stroke-dashoffset 0.2s ease, stroke 0.2s ease;"></circle>
        </svg>
    `;
}

// --- AST_EXPORTS_START ---
window.buildContextFillIcon = buildContextFillIcon;
// --- AST_EXPORTS_END ---

// --- compressContext.js ---
async function compressContext(sessionId, { silent = false, manual = false } = {}) {
    const sid = sessionId || state.activeSessionId;
    const ctx = sessionCtx(sid);
    if (ctx.deleted) return { ok: false, error: 'Session was deleted' };
    const isLive = sid === state.activeSessionId;

    const preserveCount = Math.max(1, parseInt(AppConfig.get('compress-preserve', '6'), 10) || 6);
    const msgs = ctx.messages;

    let splitIdx = Math.max(0, msgs.length - preserveCount);
    while (splitIdx < msgs.length) {
        const m = msgs[splitIdx];
        if (m.role === 'tool') { splitIdx++; continue; }
        break;
    }
    while (splitIdx > 0) {
        const prev = msgs[splitIdx - 1];
        if (prev.role === 'assistant' && Array.isArray(prev.tool_calls) && prev.tool_calls.length) {
            splitIdx--;
        } else {
            break;
        }
    }
    // Accepted steering is part of the live turn, not disposable old context.
    // Keep it and everything after it so compression cannot reorder or erase it.
    const firstSteeringIndex = msgs.findIndex(message => message && message.deliveryMode === 'steer');
    if (firstSteeringIndex >= 0 && firstSteeringIndex < splitIdx) splitIdx = firstSteeringIndex;

    if (splitIdx <= 0) {
        if (!silent) return;
        return { ok: false, error: 'Nothing to compress' };
    }

    const older = msgs.slice(0, splitIdx);
    const recent = msgs.slice(splitIdx);

    const approxTokensBefore = estimateMessagesTokens(older);
    const startedAt = Date.now();

    const liveBox = renderCompressionRunningBox({
        manual: !!manual,
        messagesCompressed: older.length,
        messagesKept: recent.length,
        approxTokensBefore,
        startedAt
    }, sid);
    const liveTick = liveBox ? startCompressionRunningTick(liveBox, startedAt) : null;

    const transcript = serializeMessagesForCompression(older);

    const compEntry = (typeof getDefaultModel === 'function') ? getDefaultModel('compression') : null;
    const { url: apiUrl, model, key: apiKey, useProxy, resolvedParams: compParams } = compEntry
        ? { url: compEntry.url, model: compEntry.name, key: compEntry.key, useProxy: !!compEntry.useProxy, resolvedParams: compEntry.resolvedParams || resolveModelParams(compEntry) }
        : getCurrentModelInfo(sid);
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    const body = renderPromptTemplate(COMPRESS_PROMPT, { conversation: transcript });

    const gen = getGenState(sid);
    const compressController = new AbortController();
    let resolveCompressionSettled;
    const compressionSettledPromise = new Promise(resolve => { resolveCompressionSettled = resolve; });
    gen.compressionSettledPromise = compressionSettledPromise;
    gen.activeController = compressController;
    gen.compressionInFlight = true;
    gen.compressionController = compressController;
    if (sid === state.activeSessionId) { updatePromptSendButton(); updateGenGlow(); }

    let summaryText = '';
    let compressionSettled = false;
    const settleCompression = () => {
        if (compressionSettled) return;
        compressionSettled = true;
        if (gen.compressionSettledPromise === compressionSettledPromise) delete gen.compressionSettledPromise;
        resolveCompressionSettled();
    };
    try {
      try {
        const targetUrl = `${apiUrl}/chat/completions`;
        const reqUrl = useProxy ? '/proxy' : targetUrl;
        if (useProxy) headers['x-proxy-target'] = targetUrl;

        let compBody = { model, messages: [{ role: 'system', content: 'You compress coding-agent conversations into dense, factual summaries.' }, { role: 'user', content: body }], stream: false };
        if (typeof applyResolvedParamsToBody === 'function' && compParams) compBody = applyResolvedParamsToBody(compBody, compParams);
        const resp = await fetch(reqUrl, { method: 'POST', headers, signal: compressController.signal, body: JSON.stringify(compBody) });
        if (!resp.ok) {
            const errJson = await resp.json().catch(() => ({}));
            throw new Error(errJson.error?.message || `HTTP ${resp.status}`);
        }
        const data = await resp.json();
        summaryText = (data.choices?.[0]?.message?.content || '').trim();
        if (!summaryText) throw new Error('Empty summary returned');
    } catch (e) {
        const wasAborted = e.name === 'AbortError' || gen.retryCancelled;
        if (liveTick) clearInterval(liveTick);
        if (liveBox) {
            finalizeCompressionBoxError(liveBox, wasAborted ? 'Cancelled' : (e.message || String(e)), wasAborted);
        } else if (!silent) {
            showToast(wasAborted ? 'Compression cancelled' : `Compression failed: ${e.message}`, wasAborted ? 'info' : 'error');
        }
        setTimeout(() => {
            if (!isSessionRunning(sid)) {
                window.subagentsCore?.onSessionIdleChanged?.(sid);
                if (typeof window.drainQueuedPrompt === 'function') window.drainQueuedPrompt(sid);
            }
        }, 0);
        return { ok: false, error: wasAborted ? 'Cancelled' : e.message, aborted: wasAborted };
    } finally {
        if (gen.compressionController === compressController) {
            gen.compressionController = null;
            gen.compressionInFlight = false;
            if (gen.activeController === compressController) gen.activeController = null;
        }
        if (sid === state.activeSessionId) { updatePromptSendButton(); updateGenGlow(); }
    }

    const summaryMsg = {
        role: 'user',
        content: `[COMPRESSED CONTEXT — summary of ${older.length} earlier messages]\n\n${summaryText}`
    };

    ctx.messages.length = 0;
    ctx.messages.push(summaryMsg, ...recent);

    if (!ctx.baseline.compressionHistory) ctx.baseline.compressionHistory = [];
    const entry = {
        ts: Date.now(),
        summary: summaryText,
        messagesCompressed: older.length,
        messagesKept: recent.length,
        manual: !!manual,
        approxTokensBefore: estimateMessagesTokens(older),
        approxTokensAfter: estimateStringTokens(summaryText)
    };
    ctx.baseline.compressionHistory.push(entry);
    if (ctx.baseline.compressionHistory.length > 25) ctx.baseline.compressionHistory.shift();

    if (liveTick) clearInterval(liveTick);
    if (liveBox) {
        finalizeCompressionBox(liveBox, entry);
    } else if (!isLive) {
        const s = state.sessions[sid];
        if (s) s.chatHTML = (s.chatHTML || '') + buildCompressionBoxHTML(entry);
    }

    if (state.sessions[sid]) {
        state.sessions[sid].messages = ctx.messages;
        if (isLive) state.messages = ctx.messages;
        state.sessions[sid]._compressionHistory = ctx.baseline.compressionHistory;
    }
    gen.hasNewContent = true;
    await saveSession(sid);

    gen.postCompressTokenOverride = estimateMessagesTokens(ctx.messages);

    setTimeout(() => {
        if (!isSessionRunning(sid)) {
            window.subagentsCore?.onSessionIdleChanged?.(sid);
            if (typeof window.drainQueuedPrompt === 'function') window.drainQueuedPrompt(sid);
        }
    }, 0);

    settleCompression();
    return { ok: true, entry };
      } finally {
        settleCompression();
    }
}

// --- AST_EXPORTS_START ---
window.compressContext = compressContext;
// --- AST_EXPORTS_END ---

// --- estimateCurrentContextTokens.js ---
// Current-request estimate, used by both the meter and maybeAutoCompress so
// they can never disagree. The history estimate is the source of truth; the
// last call's prompt_tokens (prompt only — NOT total, which includes the
// completion and overstates the next request) acts as a floor.
function estimateCurrentContextTokens(sessionId) {
    const sid = sessionId || state.activeSessionId;
    const s = state.sessions[sid];
    if (!s) return 0;
    const gen = getGenState(sid);
    if (gen.postCompressTokenOverride != null) {
        return gen.postCompressTokenOverride;
    }
    const ctx = sessionCtx(sid);
    const estimate = estimateMessagesTokens(ctx.messages);
    const lastPrompt = s.lastTokenUsage?.prompt_tokens || s.lastTokenUsage?.prompt_n || 0;
    return Math.max(estimate, lastPrompt);
}

// --- AST_EXPORTS_START ---
window.estimateCurrentContextTokens = estimateCurrentContextTokens;
// --- AST_EXPORTS_END ---

// --- estimateImagePartTokens.js ---
// Decode pixel dimensions from a data URL's header for PNG, JPEG (SOF0/1/2)
// and WebP (VP8/VP8L/VP8X), then apply the 85 + 170·tiles formula (long side
// capped at 2048, short side at 768). Previously only PNG was parsed, so most
// (JPEG) tool images flat-counted at 765 regardless of actual size, which
// let image-heavy sessions under-report and skip auto-compression.
function _imageDataUrlDims(url) {
    const m = url.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]{8,})/i);
    if (!m) return null;
    let raw = '';
    try { raw = atob(m[2].slice(0, m[2].length - (m[2].length % 4))); } catch (_) { return null; }
    const b = i => raw.charCodeAt(i);
    const u16 = (i, le) => le ? b(i) | (b(i + 1) << 8) : (b(i) << 8) | b(i + 1);
    const u24 = i => b(i) | (b(i + 1) << 8) | (b(i + 2) << 16);
    if (/^png$/i.test(m[1]) && raw.length >= 24) {
        return { w: b(16) * 0x1000000 + b(17) * 0x10000 + b(18) * 0x100 + b(19), h: b(20) * 0x1000000 + b(21) * 0x10000 + b(22) * 0x100 + b(23) };
    }
    if (/^jpe?g$/i.test(m[1]) && raw.length > 4 && b(0) === 0xff && b(1) === 0xd8) {
        let i = 2;
        while (i + 9 < raw.length) {
            if (b(i) !== 0xff) { i++; continue; }
            const marker = b(i + 1);
            // SOF0 (0xC0), SOF1 (0xC1), SOF2 (0xC2) carry height then width.
            if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
                return { w: u16(i + 7, false), h: u16(i + 5, false) };
            }
            if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS: no more SOF
            const segLen = u16(i + 2, false);
            if (segLen < 2) break;
            i += 2 + segLen;
        }
        return null;
    }
    if (/^webp$/i.test(m[1]) && raw.length >= 30) {
        const fourcc = raw.slice(12, 16);
        if (fourcc === 'VP8X') return { w: u24(24) + 1, h: u24(27) + 1 };
        if (fourcc === 'VP8 ') return { w: u16(26, true) & 0x3fff, h: u16(28, true) & 0x3fff };
        if (fourcc === 'VP8L') {
            // 14-bit little-endian packed width-1 / height-1 in bytes 21-24.
            const v = (b(21) | (b(22) << 8) | (b(23) << 16) | (b(24) << 24)) >>> 0;
            return { w: (v & 0x3fff) + 1, h: ((v >>> 14) & 0x3fff) + 1 };
        }
    }
    return null;
}
function estimateImagePartTokens(part) {
    const url = part?.image_url?.url || '';
    const dims = _imageDataUrlDims(url);
    if (!dims || !dims.w || !dims.h) {
        // Conservative fallback, scaled by payload size so a huge unparseable
        // image cannot read as cheap. Previously a flat 765 for everything.
        return Math.min(4096, 765 + Math.floor(url.length / 16384) * 85);
    }
    let { w, h } = dims;
    const scale = Math.min(1, 2048 / Math.max(w, h), 768 / Math.min(w, h));
    w *= scale; h *= scale;
    return 85 + 170 * Math.ceil(w / 512) * Math.ceil(h / 512);
}

// --- AST_EXPORTS_START ---
window.estimateImagePartTokens = estimateImagePartTokens;
window._imageDataUrlDims = _imageDataUrlDims;
// --- AST_EXPORTS_END ---

// --- estimateMessagesTokens.js ---
function estimateMessagesTokens(msgs) {
    let total = 0;
    for (const m of msgs) {
        if (!m) continue;
        if (typeof m.content === 'string') total += estimateStringTokens(m.content);
        else if (Array.isArray(m.content)) {
            for (const c of m.content) {
                if (c.type === 'text') total += estimateStringTokens(c.text);
                else if (c.type === 'image_url') total += estimateImagePartTokens(c);
                else total += 256;
            }
        }
        if (Array.isArray(m.tool_calls)) {
            for (const tc of m.tool_calls) {
                total += estimateStringTokens(tc.function?.arguments || '');
                total += estimateStringTokens(tc.function?.name || '');
            }
        }
        total += 4;
    }
    return total;
}

// --- AST_EXPORTS_START ---
window.estimateMessagesTokens = estimateMessagesTokens;
window.estimateMessagesChars = function estimateMessagesChars(msgs) {
    let total = 0;
    const add = v => { if (typeof v === 'string') total += v.length; };
    for (const m of msgs || []) {
        if (!m) continue;
        if (typeof m.content === 'string') add(m.content);
        else if (Array.isArray(m.content)) for (const p of m.content) add(p?.text || p?.image_url?.url);
        if (Array.isArray(m.tool_calls)) for (const c of m.tool_calls) { add(c?.function?.name); add(c?.function?.arguments); }
        add(m.tool_call_id); add(m.name); total += 50;
    }
    return total;
};
// --- AST_EXPORTS_END ---

// --- estimateStringTokens.js ---
function estimateStringTokens(s) {
    if (!s) return 0;
    return Math.max(1, Math.round(String(s).length / 4));
}

// --- AST_EXPORTS_START ---
window.estimateStringTokens = estimateStringTokens;
// --- AST_EXPORTS_END ---

// --- finalizeCompressionBox.js ---
function finalizeCompressionBox(wrapper, entry) {
    if (!wrapper || !wrapper.isConnected) return;
    wrapper.innerHTML = buildCompressionBoxHTML(entry);
    smartScroll();
}

// --- AST_EXPORTS_START ---
window.finalizeCompressionBox = finalizeCompressionBox;
// --- AST_EXPORTS_END ---

// --- finalizeCompressionBoxError.js ---
function finalizeCompressionBoxError(wrapper, message, cancelled) {
    if (!wrapper || !wrapper.isConnected) return;
    wrapper.innerHTML = `<div class="tool-box done-box compression-box error-box${cancelled ? ' collapsed' : ''}">
        <div class="tool-box-header">
            <span class="icon icon-chevron">expand_more</span>
            <span class="tool-io-indicator io-mixed"><span class="icon">compress</span></span>
            <span class="tool-badge compress">compact</span>
            <span class="tool-summary">${cancelled ? 'Compression cancelled' : 'Compression failed'}</span>
            <span class="icon" style="font-size:14px; color:${cancelled ? 'var(--dim)' : 'var(--red)'}; margin-left:auto;">${cancelled ? 'cancel' : 'error'}</span>
        </div>
        <div class="tool-box-body">
            <div class="tool-output-text error-output-text">${escapeHTML(message)}</div>
        </div>
    </div>`;
    smartScroll();
}

// --- AST_EXPORTS_START ---
window.finalizeCompressionBoxError = finalizeCompressionBoxError;
// --- AST_EXPORTS_END ---

// --- formatCompactTokens.js ---
function formatCompactTokens(num) {
    if (!num || isNaN(num)) return '0';
    if (num >= 1000000) return (num / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (num >= 1000) return (num / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(num);
}

// --- AST_EXPORTS_START ---
window.formatCompactTokens = formatCompactTokens;
// --- AST_EXPORTS_END ---

// --- maybeAutoCompress.js ---
async function maybeAutoCompress(sessionId) {
    if (AppConfig.get('compress-enabled', 'true') === 'false') return;
    const sid = sessionId || state.activeSessionId;
    const ctx = sessionCtx(sid);
    if (ctx.deleted) return;
    if (ctx.messages.length < 4) return;

    const thresholdPct = Math.max(10, Math.min(99, parseInt(AppConfig.get('compress-threshold', '75'), 10) || 75));
    const { contextWindow } = getCurrentModelInfo();
    const windowSize = contextWindow || DEFAULT_CONTEXT_WINDOW;

    const used = estimateCurrentContextTokens(sid);
    const pct = windowSize > 0 ? (used / windowSize) * 100 : 0;
    // Char axis backstop: image base64 inflates request size far beyond the
    // token estimate, so compress on either axis crossing the threshold.
    const charLimit = typeof window.getRequestCharLimit === 'function'
        ? window.getRequestCharLimit(getCurrentModelInfo().providerName, getCurrentModelInfo().model)
        : (parseInt(AppConfig.get('max-request-chars', '10000000'), 10) || 0);
    const chars = window.estimateMessagesChars(ctx.messages);
    const charPct = charLimit > 0 ? (chars / charLimit) * 100 : 0;
    if (pct < thresholdPct && charPct < thresholdPct) return;

    let res;
    try {
        res = await compressContext(sid, { silent: false, manual: false });
    } catch (e) {
        console.warn('Auto-compress failed:', e);
        if (typeof window.showToast === 'function') window.showToast(`Auto-compress failed: ${e.message || e}`, 'error');
        return { ok: false, error: e.message || String(e) };
    }
    return res || { ok: true };
}

// --- AST_EXPORTS_START ---
window.maybeAutoCompress = maybeAutoCompress;
// --- AST_EXPORTS_END ---

// --- renderCompressionRunningBox.js ---
function renderCompressionRunningBox(meta, sessionId) {
    const sid = sessionId || state.activeSessionId;
    if (sid !== state.activeSessionId) return null;

    const wrapper = document.createElement('div');
    wrapper.className = 'log-entry';
    wrapper.innerHTML = buildCompressionRunningHTML(meta);

    const gen = getGenState(sid);
    if (gen.spinEl && gen.spinEl.parentNode === term) {
        term.insertBefore(wrapper, gen.spinEl);
    } else {
        term.appendChild(wrapper);
    }
    reorderSpinnerToBottom(sid);
    smartScroll();
    return wrapper;
}

// --- AST_EXPORTS_START ---
window.renderCompressionRunningBox = renderCompressionRunningBox;
// --- AST_EXPORTS_END ---

// --- serializeMessagesForCompression.js ---

// Subagent reports are the one tool result whose END carries the caveats the parent needs
// ("gaps", "dead ends ruled out", "what remains unknown"), so a head-only clip deletes
// exactly the decision-relevant half. Reports observed in practice run 5.5k-7k chars.
// The cap counts the serialized form, including the `TOOL RESULT (subagent):\n` prefix.
const SUBAGENT_REPORT_COMPRESSION_CAP = 12000;

function _clipHeadTail(text, cap) {
    if (text.length <= cap) return text;
    const marker = '\n\n…[middle of subagent report elided]…\n\n';
    const head = Math.floor((cap - marker.length) * 0.6);
    const tail = cap - marker.length - head;
    if (head <= 0 || tail <= 0) return text.slice(0, cap) + '…[truncated]';
    return text.slice(0, head) + marker + text.slice(text.length - tail);
}

function serializeMessagesForCompression(msgs) {
    const parts = [];
    for (const m of msgs) {
        if (!m) continue;
        let content = '';
        if (typeof m.content === 'string') {
            content = m.content;
        } else if (Array.isArray(m.content)) {
            content = m.content.map(c => c.type === 'text' ? c.text : `[${c.type}]`).join(' ');
        }
        if (m.role === 'user') {
            parts.push(`USER:\n${content}`);
        } else if (m.role === 'assistant') {
            let line = `ASSISTANT:\n${content || '(no text)'}`;
            if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
                const calls = m.tool_calls.map(tc => {
                    const fn = tc.function || {};
                    return `  -> ${fn.name}(${fn.arguments || ''})`;
                }).join('\n');
                line += `\n[TOOL CALLS]\n${calls}`;
            }
            parts.push(line);
        } else if (m.role === 'tool') {
            const isSubagentReport = m.name === 'subagent' || content.startsWith('[SUBAGENT REPORT:') || content.includes('[SUBAGENT REPORT:');
            const cap = isSubagentReport ? SUBAGENT_REPORT_COMPRESSION_CAP : 800;
            const trimmed = isSubagentReport
                ? _clipHeadTail(content, cap)
                : (content.length > cap ? content.slice(0, cap) + '…[truncated]' : content);
            parts.push(`TOOL RESULT (${m.name || '?'}):\n${trimmed}`);
        } else if (m.role === 'system') {
            parts.push(`SYSTEM:\n${content}`);
        }
    }
    return parts.join('\n\n');
}

// --- AST_EXPORTS_START ---
window.serializeMessagesForCompression = serializeMessagesForCompression;
// Exposed for tests/test_subagent_report_harness.html — the head/tail clip is the invariant.
window._clipHeadTail = _clipHeadTail;
window.SUBAGENT_REPORT_COMPRESSION_CAP = SUBAGENT_REPORT_COMPRESSION_CAP;
// --- AST_EXPORTS_END ---

// --- startCompressionRunningTick.js ---
function startCompressionRunningTick(wrapper, startedAt) {
    const glyph = wrapper.querySelector('.compression-progress .spinner-icon');
    const elapsedEl = wrapper.querySelector('.compression-progress-elapsed');
    let f = 0;
    return setInterval(() => {
        if (!wrapper.isConnected) return;
        f = (f + 1) % frames.length;
        if (glyph) glyph.innerText = frames[f];
        if (elapsedEl) elapsedEl.innerText = ((Date.now() - startedAt) / 1000).toFixed(1) + 's';
    }, 90);
}

// --- AST_EXPORTS_START ---
window.startCompressionRunningTick = startCompressionRunningTick;
// --- AST_EXPORTS_END ---

// --- updateTokenStatus.js ---
// Last computed meter data, shared by the tooltip and the click popover so
// they can never disagree. Recomputed on every updateTokenStatus call.
let _contextStatusData = null;
function _buildContextStatusData(usage) {
    const prompt = usage.prompt_tokens || usage.prompt_n || 0;
    const gen = usage.completion_tokens || usage.predicted_n || 0;
    // The badge/ring describe the CURRENT request, not the last call's
    // prompt+completion total. estimateCurrentContextTokens is the history
    // estimate floored by lastPrompt (see its definition); the char axis is
    // tooltip-only now — it previously drove the ring via Math.max, so the
    // ring went red on accumulated base64 while the badge read 76.4k.
    const sid = state.activeSessionId;
    const session = state.sessions[sid];
    const ctx = sessionCtx(sid);
    const historyEstimate = estimateMessagesTokens(ctx.messages);
    const total = estimateCurrentContextTokens(sid) || (usage.total_tokens || (prompt + gen));
    const { url: apiUrl, model, key: apiKey, contextWindow: cw, useProxy, providerName } = getCurrentModelInfo();
    const contextWindow = cw || DEFAULT_CONTEXT_WINDOW;
    const pct = contextWindow > 0 ? total / contextWindow : 0;
    const chars = session?.lastRequestChars || window.estimateMessagesChars(ctx.messages);
    const charLimit = typeof window.getRequestCharLimit === 'function'
        ? window.getRequestCharLimit(session?.providerName, model)
        : (parseInt(AppConfig.get('max-request-chars', '10000000'), 10) || 0);
    const messageCount = ctx.messages.length;
    const imageCount = ctx.messages.reduce((n, m) =>
        n + (Array.isArray(m?.content) ? m.content.filter(p => p?.type === 'image_url').length : 0), 0);
    // Compression history: ctx.baseline.compressionHistory is the live
    // source (appended by compressContext); fall back to the session mirror
    // set at line ~256, which survives session switches.
    const history = (ctx.baseline?.compressionHistory || session?._compressionHistory || []);
    return { sid, apiUrl, key: apiKey, useProxy, model, providerName, contextWindow, pct, total, historyEstimate,
        prompt, gen, chars, charLimit, messageCount, imageCount,
        learnedCharLimit: typeof window.getLearnedRequestCharLimit === 'function'
            ? window.getLearnedRequestCharLimit(session?.providerName, model) : 0,
        retentionEnabled: AppConfig.get('image-retention-enabled', 'true') === 'true',
        compressEnabled: AppConfig.get('compress-enabled', 'true') !== 'false',
        compressThreshold: Math.max(10, Math.min(99, parseInt(AppConfig.get('compress-threshold', '75'), 10) || 75)),
        compressPreserve: Math.max(1, parseInt(AppConfig.get('compress-preserve', '6'), 10) || 6),
        compressions: history.length,
        lastCompression: history.length ? history[history.length - 1] : null };
}
function _contextStatusTooltip(d) {
    const requestText = d.charLimit > 0 ? ` | Request: ${formatCompactTokens(d.chars)} / ${formatCompactTokens(d.charLimit)} chars` : '';
    return `Model: ${d.model || '?'} | Est. current context: ${d.total.toLocaleString()} / ${d.contextWindow.toLocaleString()} tokens (${Math.round(d.pct * 100)}% of context) | Last call: prompt ${d.prompt.toLocaleString()} + gen ${d.gen.toLocaleString()}${requestText}`;
}
function updateTokenStatus(usage) {
    const el = document.getElementById('status-tokens');
    const modelEl = document.getElementById('status-model');
    if (!usage) {
        el.style.display = 'none';
        modelEl.style.display = 'none';
        return;
    }
    _contextStatusData = _buildContextStatusData(usage);
    const d = _contextStatusData;
    el.style.display = 'inline-flex';
    el.innerHTML = `${buildContextFillIcon(d.pct)}<span>${formatCompactTokens(d.total)}</span>`;
    el.title = _contextStatusTooltip(d);
    modelEl.style.display = 'inline-block';
    modelEl.innerText = shortenModelName(d.model) || '?';
    modelEl.title = d.model || '';
    fetchActiveModelName(d.apiUrl, d.key, d.model, d.useProxy).then(resolvedName => {
        if (!resolvedName || resolvedName === d.model) return;
        if (el.style.display !== 'inline-flex') return;
        _contextStatusData = { ..._contextStatusData, model: resolvedName };
        el.title = _contextStatusTooltip(_contextStatusData);
        modelEl.innerText = shortenModelName(resolvedName);
        modelEl.title = resolvedName;
    });
}

// --- AST_EXPORTS_START ---
window.updateTokenStatus = updateTokenStatus;
// --- AST_EXPORTS_END ---

// --- context-status popover ---
// Clicking the ring badge opens a popover with the same numbers as the
// tooltip, as readable rows plus a plain-text report that can be selected or
// copied (e.g. to share a bug report). Data comes from the cached
// _contextStatusData so the popover, tooltip and badge always agree.
function _escHtml(v) {
    return typeof window.escapeHTML === 'function' ? window.escapeHTML(String(v)) : String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function _contextStatusReportText(d) {
    const lines = [
        'Workbench context usage',
        `Model: ${d.model || '?'} (${d.providerName || '?'})`,
        `Session: ${d.sid || '?'}`,
        `Estimated current context: ${d.total.toLocaleString()} / ${d.contextWindow.toLocaleString()} tokens (${Math.round(d.pct * 100)}% of context window)`,
        `History estimate: ${d.historyEstimate.toLocaleString()} tokens`,
        `Last call: prompt ${d.prompt.toLocaleString()} + generation ${d.gen.toLocaleString()} tokens`,
        `Request chars: ${d.chars.toLocaleString()} / ${d.charLimit ? d.charLimit.toLocaleString() : 'unlimited'}${d.learnedCharLimit ? ` (learned cap ${d.learnedCharLimit.toLocaleString()}, from a previous overflow)` : ''}`,
        `Messages: ${d.messageCount} | Image parts in history: ${d.imageCount}`,
        `Image retention: ${d.retentionEnabled ? 'on' : 'off'} | Auto-compress threshold: ${d.compressThreshold}%`,
        `Auto-compression: ${d.compressEnabled ? 'on' : 'off'} (keeps the last ${d.compressPreserve} messages)`,
    ];
    if (d.compressions) {
        lines.push(`Compressed ${d.compressions} time${d.compressions === 1 ? '' : 's'} in this session`);
        if (d.lastCompression) {
            const lc = d.lastCompression;
            lines.push(`Last compression: ${new Date(lc.ts).toLocaleString()} — ${lc.manual ? 'manual' : 'auto'}; ${lc.messagesCompressed} msgs compressed, ${lc.messagesKept} kept (~${lc.approxTokensBefore.toLocaleString()} → ~${lc.approxTokensAfter.toLocaleString()} tokens)`);
        }
    } else {
        lines.push('Compressed: never in this session');
    }
    return lines.join('\n');
}
function renderContextStatusPopover() {
    const pop = document.getElementById('context-status-popover');
    if (!pop) return;
    const d = _contextStatusData;
    if (!d) { hideContextStatusPopover(); return; }
    document.getElementById('context-status-ring').innerHTML = buildContextFillIcon(d.pct);
    const rows = [
        ['Estimated current context', `${d.total.toLocaleString()} / ${d.contextWindow.toLocaleString()} (${Math.round(d.pct * 100)}%)`],
        ['History estimate', `${d.historyEstimate.toLocaleString()} tokens`],
        ['Last call', `prompt ${d.prompt.toLocaleString()} + gen ${d.gen.toLocaleString()}`],
        ['Request chars', `${d.chars.toLocaleString()} / ${d.charLimit ? d.charLimit.toLocaleString() : 'unlimited'}`],
        ...(d.learnedCharLimit ? [['Learned char cap', d.learnedCharLimit.toLocaleString()]] : []),
        ['Messages', String(d.messageCount)],
        ['Image parts in history', String(d.imageCount)],
        ['Image retention', d.retentionEnabled ? 'on' : 'off'],
        ['Auto-compression', d.compressEnabled ? 'on' : 'off'],
        ['Auto-compress threshold', `${d.compressThreshold}%`],
        ['Messages kept on compress', String(d.compressPreserve)],
        ['Compressions this session', d.compressions ? `${d.compressions} (${d.compressions === 1 ? '1 time' : d.compressions + ' times'})` : 'never'],
        ...(d.lastCompression ? [['Last compression',
            `${d.lastCompression.manual ? 'manual' : 'auto'} · ${d.lastCompression.messagesCompressed} compressed, ${d.lastCompression.messagesKept} kept · ~${d.lastCompression.approxTokensBefore.toLocaleString()} → ~${d.lastCompression.approxTokensAfter.toLocaleString()} tokens · ${new Date(d.lastCompression.ts).toLocaleString()}`]] : []),
    ];
    document.getElementById('context-status-rows').innerHTML = rows
        .map(([label, value]) => `<div class="context-status-row"><span class="cs-label">${_escHtml(label)}</span><span class="cs-value">${_escHtml(value)}</span></div>`)
        .join('');
    const charPct = d.charLimit > 0 ? d.chars / d.charLimit : 0;
    document.getElementById('context-status-note').textContent =
        (charPct >= 0.9 && d.pct < 0.9
            ? `Request chars are ${charPct >= 1 ? 'over' : 'near'} the ${d.charLimit.toLocaleString()} char limit while tokens are only ${Math.round(d.pct * 100)}% of the window — this is a payload-size limit (image base64), not the model window. Eliding older images will fix it; compression is not needed. `
            : '') +
        'Estimated from the current history (chars/4 for text; image headers for pixels). ' +
        'The last-call figures are the provider\'s reported usage for the most recent request.';
    document.getElementById('context-status-text').value = _contextStatusReportText(d);
}
function openContextStatusPopover() {
    const pop = document.getElementById('context-status-popover');
    const overlay = document.getElementById('context-status-overlay');
    if (!pop || !overlay) return;
    if (!_contextStatusData) { updateTokenStatus(state?.sessions?.[state?.activeSessionId]?.lastTokenUsage || null); }
    if (!_contextStatusData) return;
    renderContextStatusPopover();
    pop.hidden = false;
    overlay.classList.add('open');
    document.getElementById('status-tokens')?.classList.add('open');
    document.getElementById('status-tokens')?.setAttribute('aria-expanded', 'true');
}
function hideContextStatusPopover() {
    const pop = document.getElementById('context-status-popover');
    const overlay = document.getElementById('context-status-overlay');
    if (pop) pop.hidden = true;
    overlay?.classList.remove('open');
    document.getElementById('status-tokens')?.classList.remove('open');
    document.getElementById('status-tokens')?.setAttribute('aria-expanded', 'false');
}
function toggleContextStatusPopover() {
    const pop = document.getElementById('context-status-popover');
    if (pop && !pop.hidden) hideContextStatusPopover();
    else openContextStatusPopover();
}
function initContextStatusPopover() {
    const badge = document.getElementById('status-tokens');
    if (!badge || badge.dataset.contextStatusInit === '1') return;
    badge.dataset.contextStatusInit = '1';
    badge.addEventListener('click', e => { e.stopPropagation(); toggleContextStatusPopover(); });
    document.getElementById('context-status-overlay')?.addEventListener('click', hideContextStatusPopover);
    document.getElementById('context-status-close')?.addEventListener('click', hideContextStatusPopover);
    document.getElementById('context-status-copy')?.addEventListener('click', async () => {
        const ta = document.getElementById('context-status-text');
        const text = ta?.value || '';
        try {
            await navigator.clipboard.writeText(text);
            if (typeof window.showToast === 'function') window.showToast('Context report copied', 'success');
        } catch (_) {
            ta?.select();
            document.execCommand?.('copy');
        }
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') hideContextStatusPopover(); });
}
// Wire once the DOM exists (module scripts run before DOMContentLoaded, so
// defer when the badge is not there yet).
if (document.getElementById('status-tokens')) initContextStatusPopover();
else document.addEventListener('DOMContentLoaded', initContextStatusPopover, { once: true });

// --- AST_EXPORTS_START ---
window.renderContextStatusPopover = renderContextStatusPopover;
window.openContextStatusPopover = openContextStatusPopover;
window.hideContextStatusPopover = hideContextStatusPopover;
window.toggleContextStatusPopover = toggleContextStatusPopover;
window.initContextStatusPopover = initContextStatusPopover;
window._contextStatusReportText = _contextStatusReportText;
window._getContextStatusData = () => _contextStatusData;
// --- AST_EXPORTS_END ---
