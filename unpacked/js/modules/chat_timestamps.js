// Subtle per-message metadata: when a user message was submitted, and when an
// assistant turn finished + which model answered.
//
// Visibility is deliberately subtle (collapsed to zero height by default) and
// driven entirely by CSS: hover / keyboard focus on hover-capable devices, the
// newest few messages, a tap on the message body, or the
// `msg-timestamps-always` setting which reveals every stamp at once.
//
// HARD RULE: nothing in this file may touch the DOM, `state`, or `term` at
// module-evaluation time. It is registered both through the js/ui_chat.js
// import graph and as a <script type="module"> tag, so evaluation order is not
// guaranteed; all DOM access happens inside functions that run later.

// --- shortModelName.js ---
// Compact a provider model id for the tiny stamp line: keep the last path
// segment ("gpt-4o" out of "openai/gpt-4o-2024-08-06" is too long, so the tail
// is elided) and cap the width so one model name can never wrap the row.
function shortModelName(model) {
    if (!model) return '';
    const s = String(model);
    const parts = s.split(/[/:]/);
    let name = parts[parts.length - 1] || s;
    if (name.length > 28) name = name.slice(0, 27) + '\u2026';
    return name;
}

// --- buildMsgStampHTML.js ---
// Single source of truth for the stamp markup, used by the live render paths
// and the session-restore back-fill alike.
//
// The assistant stamp LEADS with the finish time (whole turn), because "when
// did this land, and which model wrote it" is the useful at-a-glance answer;
// the submitted time goes in the tooltip. The user stamp shows the submit time.
//
// Returns '' whenever the anchor timestamp is missing, so sessions persisted
// before this feature existed render nothing rather than "Invalid Date".
function buildMsgStampHTML(opts = {}) {
    const esc = (v) => (typeof window.escapeHTML === 'function' ? window.escapeHTML(String(v)) : String(v));
    const fmt = (typeof window.formatSessionStamp === 'function') ? window.formatSessionStamp : null;
    const fmtDur = (typeof window.formatDurationShort === 'function') ? window.formatDurationShort : null;
    const parts = [];

    if (opts.role === 'assistant') {
        if (!opts.tdone) return '';
        const doneLabel = fmt ? fmt(opts.tdone) : '';
        const startLabel = (fmt && opts.tstart) ? fmt(opts.tstart) : '';
        const secs = (opts.tstart && opts.tdone >= opts.tstart) ? (opts.tdone - opts.tstart) / 1000 : null;
        if (!doneLabel) return '';
        const tip = `Submitted ${startLabel || '?'} \u2192 finished ${doneLabel}` +
            (secs != null ? ` (${secs.toFixed(1)}s)` : '');
        parts.push(`<span class="msg-stamp-done" title="${esc(tip)}">${esc(doneLabel)}</span>`);
        if (secs != null) {
            parts.push(`<span class="msg-stamp-dur" title="Whole-turn duration">${esc(fmtDur ? fmtDur(secs) : secs.toFixed(1) + 's')}</span>`);
        }
        if (opts.model) {
            parts.push(`<span class="msg-stamp-model" title="${esc(opts.model)}${opts.provider ? ' @ ' + esc(opts.provider) : ''}">${esc(shortModelName(opts.model))}</span>`);
        }
        if (opts.reason && typeof window.reasonIconFor === 'function') {
            // Tooltip spells the reason out in human terms ("EOS stop") while
            // still naming the raw finish_reason, so the icon stays decodable.
            const label = (typeof window.reasonLabelFor === 'function') ? window.reasonLabelFor(opts.reason) : String(opts.reason);
            parts.push(`<span class="msg-stamp-reason" title="${esc(label)} (finish_reason: ${esc(opts.reason)})"><span class="icon" style="font-size:10px;">${window.reasonIconFor(opts.reason)}</span></span>`);
        }
    } else {
        if (!opts.tstart) return '';
        const label = fmt ? fmt(opts.tstart) : '';
        if (!label) return '';
        parts.push(`<span class="msg-stamp-ts" title="Submitted ${esc(label)}">${esc(label)}</span>`);
    }

    if (parts.length) {
        // The epoch values ride on the wrapper so the RELATIVE day label can be
        // re-derived later: "Today"/"Yesterday" are computed against the current
        // clock, but chatHTML persists the rendered label verbatim. Without these,
        // a session reopened next week would still claim its messages are from
        // "Today". See refreshStampLabels().
        const data = ` data-ts-start="${Number(opts.tstart) || 0}"` +
            (opts.role === 'assistant' && opts.tdone ? ` data-ts-end="${Number(opts.tdone) || 0}"` : '');
        return `<div class="msg-stamp" data-role="${opts.role}"${data} aria-hidden="true">${parts.join('<span class="msg-stamp-sep">\u00b7</span>')}</div>`;
    }
    return '';
}

// --- refreshStampLabels.js ---
// Re-derive the relative day labels ("Today 14:05" / "Yesterday 09:12" / "Mon …")
// from the stored epochs. Needed because the labels are baked into persisted
// chatHTML at render time while their meaning depends on the current date:
// a session saved yesterday must not still read "Today" when reopened.
// Duration text is a difference of two fixed instants, so it never goes stale
// and is deliberately left untouched. Stamps written before the data-ts-*
// attributes existed are healed from the card's own data-msg-ts (always the
// START) and the paired record's _meta.tdone; when neither yields an end, the
// existing label is left as-is rather than guessing.
function refreshStampLabels(root, msgs) {
    if (typeof window.formatSessionStamp !== 'function') return;
    const fmt = window.formatSessionStamp;
    const scope = (root && root.querySelectorAll) ? root : document;
    const list = Array.isArray(msgs) ? msgs : [];

    scope.querySelectorAll('.msg-stamp').forEach(el => {
        const card = el.closest('.msg-stamped');
        const start = Number(el.dataset.tsStart) || Number(card && card.dataset.msgTs) || 0;
        if (!start) return;
        const startLabel = fmt(start);
        if (!startLabel) return;

        if (el.dataset.role === 'assistant') {
            const doneEl = el.querySelector('.msg-stamp-done');
            if (!doneEl) return;
            // The rendered assistant label is the turn END. Recover it from the
            // stamp, else the paired message record, else leave the text alone.
            const idx = Number(card && card.dataset ? card.dataset.msgIdx : NaN);
            const rec = Number.isFinite(idx) ? list[idx] : null;
            const end = Number(el.dataset.tsEnd)
                || Number(rec && rec._meta && rec._meta.tdone) || 0;
            if (!end) return;
            const endLabel = fmt(end);
            if (!endLabel) return;
            const secs = (end >= start) ? (end - start) / 1000 : null;
            doneEl.textContent = endLabel;
            doneEl.setAttribute('title',
                `Submitted ${startLabel || '?'} \u2192 finished ${endLabel}` +
                (secs != null ? ` (${secs.toFixed(1)}s)` : ''));
        } else {
            const tsEl = el.querySelector('.msg-stamp-ts');
            if (!tsEl) return;
            tsEl.textContent = startLabel;
            tsEl.setAttribute('title', `Submitted ${startLabel}`);
        }
    });
}

// --- applyMsgStamp.js ---
// Attach (or refresh) the stamp on a message card. Idempotent by design:
// reconcileLiveGenUI can re-attach live generation UI and the restore back-fill
// may run more than once, so any existing stamp is replaced rather than added.
//
// The stamp is placed INSIDE the card's existing bottom action row (the one
// holding the edit/copy/delete or extract/copy buttons) rather than as a new
// sibling block. That row is always laid out — its buttons hide via opacity,
// never display:none — so revealing the stamp changes opacity only and the card
// never resizes on hover. Falls back to a sibling when no row exists yet.
function stampTargetRow(el) {
    return el.querySelector(':scope > .gen-stats-row')
        || el.querySelector(':scope > .assistant-msg-actions')
        || el.querySelector(':scope > .prompt-actions');
}

function applyMsgStamp(el, opts) {
    if (!el || !opts || !opts.tstart) return;
    const html = buildMsgStampHTML(opts);
    if (!html) return;
    el.querySelectorAll('.msg-stamp').forEach(n => n.remove());
    const row = stampTargetRow(el);
    const holder = document.createElement('div');
    holder.innerHTML = html;
    const stamp = holder.firstElementChild;
    if (!stamp) return;
    if (row) {
        // First child, so the stamp sits at the start of the row and the buttons
        // stay right-aligned (see .msg-stamp { margin-right: auto }).
        row.insertBefore(stamp, row.firstChild);
    } else {
        el.appendChild(stamp);
    }
    // Persisted into chatHTML verbatim, so a reload keeps the original time.
    if (!el.dataset.msgTs) el.dataset.msgTs = String(opts.tstart);
    el.classList.add('msg-stamped');
}

// --- stampTurnFinish.js ---
// Record the wall-clock end of a WHOLE TURN on every assistant message that
// turn produced.
//
// Called from runTask's finish points with the turn's `mySeq` tag. Deliberately
// uses Date.now() rather than diffing genStartTime/genEndTime (which are
// performance.now() values re-stamped on every LLM iteration by startSpinner)
// so multi-iteration tool-calling turns all report one consistent turn finish,
// and so the value stays meaningful after a page reload.
function stampTurnFinish(runCtx, mySeq, runGen) {
    const list = runCtx && runCtx.messages;
    if (!Array.isArray(list)) return;
    const tdone = Date.now();
    for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (!m || m.role !== 'assistant') continue;
        if (!m._meta || m._meta.runSeq !== mySeq) continue;
        if (m._meta.tdone) continue;              // never overwrite an earlier finish
        m._meta.tdone = tdone;
        m._meta.reason = (runGen && runGen.genFinishReason) || m._meta.reason || null;
        if (runGen && runGen.actualGenTokenCount != null) m._meta.tok = runGen.actualGenTokenCount;
    }
}

// --- applyMessageTimestamps.js ---
// Restore-time back-fill. Persisted chatHTML already carries its own
// .msg-stamp for anything written after this feature shipped, so this only
// fills in cards that are MISSING one (older sessions) and never overwrites an
// existing data-msg-ts.
function applyMessageTimestamps() {
    const chatEl = document.getElementById('chat');
    if (!chatEl || typeof window.applyMsgStamp !== 'function') return;
    const msgs = (typeof state !== 'undefined' && state && state.messages) || [];

    // 1. User cards join exactly, by data-msg-id.
    chatEl.querySelectorAll('.chat-prompt-wrap[data-msg-id]').forEach(wrap => {
        if (wrap.querySelector('.msg-stamp')) return;
        const id = wrap.getAttribute('data-msg-id');
        const rec = (typeof window.findMessageById === 'function')
            ? window.findMessageById(state.activeSessionId, id) : null;
        const ts = Number(wrap.dataset.msgTs) || (rec && rec.message && rec.message.ts) || 0;
        if (ts) window.applyMsgStamp(wrap, { role: 'user', tstart: ts });
    });

    // 2. Assistant cards carry no id in the DOM. Prefer the exact array index
    //    stamped at push time (data-msg-idx); fall back to a positional join
    //    against the assistant subsequence for sessions saved before this
    //    feature existed. The cursor advances for EVERY assistant card so the
    //    mapping cannot drift across already-stamped ones.
    let cursor = 0;
    chatEl.querySelectorAll(':scope > .log-entry.md-content').forEach(div => {
        while (cursor < msgs.length && msgs[cursor].role !== 'assistant') cursor++;
        const m = msgs[cursor];
        if (m) cursor++;
        if (div.querySelector('.msg-stamp')) return;
        const meta = (exactRecordFor(div, msgs) || m || {})._meta || null;
        const tstart = Number(div.dataset.msgTs) || (meta && meta.tstart) || 0;
        if (!tstart) return;
        window.applyMsgStamp(div, {
            role: 'assistant',
            tstart,
            tdone: (meta && meta.tdone) || null,
            model: meta && meta.model,
            provider: meta && meta.provider,
            reason: meta && meta.reason
        });
    });

    // 3. Drop the labelled finish_reason pill from restored stats rows. It was
    //    removed from newly rendered rows (the stamp's icon + tooltip now covers
    //    it), but .gen-stats-row is persisted verbatim in chatHTML, so sessions
    //    saved before that change would keep showing "EOS stop". Only <span>
    //    pills are removed — the Continue control is a <button> and must live.
    chatEl.querySelectorAll('span.gen-stat-pill[class*="reason-"]').forEach(el => el.remove());
    // Likewise drop the trailing "· 2.7s" elapsed readout from restored rows: it
    // duplicated the stamp's own duration and was removed from new rows. Scoped
    // to .gen-stats-row so no other .dim text in the chat is touched.
    chatEl.querySelectorAll('.gen-stats-row > span.dim').forEach(el => el.remove());

    // Re-derive every relative day label against today's clock. Persisted
    // chatHTML carries labels rendered whenever that turn finished, so a session
    // saved yesterday would otherwise still read "Today" after reopening.
    refreshStampLabels(chatEl, msgs);
}

// --- exactRecordFor.js ---
// Resolve the message record a card was written from, using the array index
// stamped at push time. Returns null when the index is stale (context
// compression or a truncate-and-regenerate re-indexed the array), in which case
// the caller falls back to the positional join.
function exactRecordFor(div, msgs) {
    const raw = div && div.dataset ? div.dataset.msgIdx : null;
    if (raw === null || raw === undefined || raw === '') return null;
    const i = Number(raw);
    const m = msgs[i];
    return (m && m.role === 'assistant') ? m : null;
}

// --- stampTurnCardsInDom.js ---
// A multi-iteration (tool-calling) turn produces one assistant card per
// iteration, but renderGenStats() only ever stamps gen.currentAssistantDiv —
// the LAST one. This updates every card of the finished turn from its own
// record, so all of them report the same whole-turn finish.
function stampTurnCardsInDom(runCtx, mySeq) {
    const chatEl = document.getElementById('chat');
    if (!chatEl || typeof window.applyMsgStamp !== 'function') return;
    const list = (runCtx && runCtx.messages) || [];
    chatEl.querySelectorAll(':scope > .log-entry.md-content[data-msg-idx]').forEach(div => {
        const m = list[Number(div.dataset.msgIdx)];
        if (!m || m.role !== 'assistant' || !m._meta || m._meta.runSeq !== mySeq) return;
        if (!m._meta.tdone) return;
        window.applyMsgStamp(div, {
            role: 'assistant',
            tstart: m._meta.tstart,
            tdone: m._meta.tdone,
            model: m._meta.model,
            provider: m._meta.provider,
            reason: m._meta.reason
        });
    });
}

// --- closeStamps.js ---
// Mirrors the `isInteractive` list in the existing delegated #chat click
// handler (js/ui_chat.js:348-350) plus every collapsible header that handler
// claims earlier. A tap on any of these does its normal job and reveals nothing.
// The action rows themselves are NOT excluded: the stamp now lives inside them,
// so tapping the row should toggle it — and their real controls are `<button>`
// elements, already excluded individually.
const _STAMP_EXCLUDE = 'button, a, input, textarea, select, summary, details, ' +
    '.thought-header, .tool-box-header, .tool-group-header, ' +
    '.plan-action-card, .code-box, .mermaid-box, .svg-box, ' +
    '.chat-attachment-image, [data-open-subagent-id], [contenteditable]';

function closeStamps(except) {
    document.querySelectorAll('#chat .is-stamped-open').forEach(el => {
        if (el !== except) el.classList.remove('is-stamped-open');
    });
}

// --- initStampTap.js ---
// Tap anywhere on a message body to reveal that card's stamp; tap again to
// collapse; tap another card to move the reveal. Works on touch and desktop.
//
// Deliberately does NOT stopPropagation(): the pre-existing delegated handler on
// #chat must keep running so a tap still focuses the prompt as before.
function initStampTap() {
    const chatEl = document.getElementById('chat');
    if (!chatEl) { setTimeout(initStampTap, 50); return; }

    chatEl.addEventListener('click', (e) => {
        if (!e.target || !e.target.closest) return;
        if (e.target.closest(_STAMP_EXCLUDE)) return;
        // Already permanently visible: nothing to reveal.
        if (document.body.classList.contains('msg-timestamps-always')) return;
        // Drag-selecting text is not a tap.
        if (window.getSelection && String(window.getSelection()).length > 0) return;
        const card = e.target.closest('.msg-stamped');
        if (!card) return;

        const willOpen = !card.classList.contains('is-stamped-open');
        card.classList.toggle('is-stamped-open', willOpen);
        if (willOpen) {
            closeStamps(card);
            clearTimeout(Number(card.dataset.stampTimer || 0));
            card.dataset.stampTimer = String(setTimeout(() => {
                card.classList.remove('is-stamped-open');
            }, 4000));
        }
    });

    // Tapping anywhere outside the chat dismisses the reveal.
    document.addEventListener('pointerdown', (e) => {
        if (e.target && e.target.closest && !e.target.closest('#chat')) closeStamps(null);
    }, true);

    // A new message arriving dismisses the previous reveal, so the "latest
    // messages" window stays the only thing showing.
    if (typeof MutationObserver !== 'undefined' && !window._stampAutoClose) {
        window._stampAutoClose = new MutationObserver((muts) => {
            for (const m of muts) {
                for (const n of m.addedNodes) {
                    if (n.nodeType === 1 && n.classList &&
                        (n.classList.contains('log-entry') || n.classList.contains('chat-prompt-wrap'))) {
                        closeStamps(null);
                        return;
                    }
                }
            }
        });
        window._stampAutoClose.observe(chatEl, { childList: true });
    }
}

// Bootstrap exactly like setupModeDividerObserver (chat_render.js).
if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initStampTap);
    } else {
        initStampTap();
    }
}

// --- wireStampRollover.js ---
// A tab left open past midnight would otherwise keep labelling yesterday's
// messages "Today" until a reload. Re-derive whenever the tab becomes visible
// again — cheaper and more reliable than a polling timer, and it also covers
// returning to the window from another app.
function wireStampRollover() {
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        const chatEl = document.getElementById('chat');
        if (!chatEl) return;
        const msgs = (typeof state !== 'undefined' && state && state.messages) || [];
        refreshStampLabels(chatEl, msgs);
    });
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', wireStampRollover);
    } else {
        wireStampRollover();
    }
}

// --- AST_EXPORTS_START ---
window.shortModelName = shortModelName;
window.buildMsgStampHTML = buildMsgStampHTML;
window.applyMsgStamp = applyMsgStamp;
window.stampTurnFinish = stampTurnFinish;
window.applyMessageTimestamps = applyMessageTimestamps;
window.refreshStampLabels = refreshStampLabels;
window.wireStampRollover = wireStampRollover;
window.stampTurnCardsInDom = stampTurnCardsInDom;
window.closeStamps = closeStamps;
window.initStampTap = initStampTap;
// --- AST_EXPORTS_END ---
