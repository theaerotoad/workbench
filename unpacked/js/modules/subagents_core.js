// Subagents core engine: registry, concurrency semaphore, wall-clock timeout,
// tool filtering, read-only execution loop, and host tool interception.
// Side-effect import: registers window.subagentsPersist. Persist call sites use optional
// chaining so the browser harnesses that import this module directly keep working.
import './subagents_persist.js';

const SUBAGENT_PROFILES = new Set(['explore', 'research', 'critic']);

// Hard floor for subagents, from constants.js. Everything here mutates the workspace,
// executes code, or spawns nested subagents, and cannot be granted from any layer
// (workspace grants or a per-run `tools` argument).
const SUBAGENT_TOOL_DENYLIST = window.SUBAGENT_TOOL_DENYLIST || new Set([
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

// Core read-only tools every subagent keeps; not revocable in the UI, because without
// them a subagent cannot explore a workspace at all.
const SUBAGENT_BASELINE_TOOLS = window.SUBAGENT_BASELINE_TOOLS || new Set([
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

const SUBAGENT_NETWORK_TOOLS = window.SUBAGENT_NETWORK_TOOLS || new Set(['duckduckgo_search', 'fetch_url']);
const SUBAGENT_WEB_TOOL_NAMES = SUBAGENT_NETWORK_TOOLS;
// Bundle capability listings are bounded so a server exposing 100 capabilities cannot
// dominate every subagent's context. Names are listed in full up to the cap; the tool
// schema still carries the complete enum.
const SUBAGENT_MAX_BUNDLES_LISTED = 6;
const SUBAGENT_MAX_BUNDLE_CAPS_LISTED = 24;
const SUBAGENT_MAX_BUNDLE_CAP_DESC = 200;

function _clipCapDesc(s) {
    const text = String(s || '').replace(/\s+/g, ' ').trim();
    return text.length > SUBAGENT_MAX_BUNDLE_CAP_DESC
        ? text.slice(0, SUBAGENT_MAX_BUNDLE_CAP_DESC - 1) + '…'
        : text;
}

const SUBAGENT_MAX_IMAGES_PER_CALL_DEFAULT = 4;
const SUBAGENT_MAX_IMAGES_IN_CONTEXT_DEFAULT = 6;
const SUBAGENT_PERM_TIMEOUT_MS = 90000;

// A 'length' finish is a cut-off sentence, not a report. Two continuations is enough for
// one stitched-on tail; beyond that the provider is truncating every reply and more calls
// only burn the run.
const SUBAGENT_LENGTH_CONTINUES_MAX = 2;
// A model that calls a tool on the tool-less final turn is stalling, not synthesizing.
// Grant exactly one extra synthesis-only turn, then report honestly as incomplete.
const SUBAGENT_WRAPUP_GRACE = 1;

// Context-pressure guard. Deletion would orphan a tool_calls/tool_call_id pair, so the
// guard only ever replaces the CONTENT of a stale tool result with a short stub.
const SUBAGENT_CONTEXT_GUARD_TRIGGER = 0.85;   // act above 85% projected pressure
const SUBAGENT_CONTEXT_GUARD_TARGET = 0.70;    // elide down to 70%
// The reactive path has stronger evidence than a projection — the provider actually rejected
// the body — and the next turn re-sends the transcript plus a new tool round. Stopping at the
// proactive 0.70 target can clear the projection and still re-trigger one turn later, burning
// the run's two retries on a trim that was never deep enough.
const SUBAGENT_CONTEXT_GUARD_RETRY_TARGET = 0.45;
const SUBAGENT_CONTEXT_KEEP_RECENT_TOOLS = 6;  // newest tool results always intact
const SUBAGENT_CONTEXT_MIN_ELIDE_CHARS = 1200; // stubbing a small result would cost more than it saves
const SUBAGENT_CONTEXT_HEAD_PREVIEW = 240;     // enough of the original start to stay oriented
const SUBAGENT_CONTEXT_PRESSURE_RETRIES = 2;   // trim-and-retry attempts per run, on an overflow 400
const SUBAGENT_CONTEXT_OVERFLOW_RE = /request too large|context[_ ]length|maximum context|too many tokens|prompt is too long|413|input length/i;

const _subagents = new Map();                  // id -> SubagentRecord
const _pendingCompletionsBySession = new Map(); // sessionId -> string[] (sa.id)
const _wakeInFlightBySession = new Set();       // sessionId
let _subagentSeq = 0;
let _activeSlots = 0;
const _slotWaiters = [];                        // [{ sa, resolve, reject, cleanup }]
// Critic members use a separate scheduler. A critic may synchronously wait for an
// ordinary explore/research child, so sharing the ordinary semaphore could deadlock
// when ordinary concurrency is one. The panel coordinator itself never holds a slot.
let _activeCriticSlots = 0;
const _criticSlotWaiters = [];
const _missingModelToasted = new Set();

function _escHtml(s) {
    return typeof window.escapeHTML === 'function'
        ? window.escapeHTML(String(s ?? ''))
        : String(s ?? '').replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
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

// Characters are NOT tokens. Anything measured in characters gets an explicit `c`
// suffix so a char count can never be mistaken for a token count in the UI.
function _fmtChars(n) {
    const num = Number(n) || 0;
    if (num >= 1000000) return `${(num / 1000000).toFixed(1)}Mc`;
    if (num >= 1000) return `${(num / 1000).toFixed(1)}kc`;
    return `${num}c`;
}

// Single source of truth for subagent stats. The headline is the BILLED token total
// (cost); peak context and character totals live in the tooltip. Estimates are always
// marked with `~`/`(est.)`, never presented as measured numbers.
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
        if (est) parts.push(`~${_formatCompactTok(est)} tok estimated for ${estimatedTurns} unreported call(s)`);
    } else {
        parts.unshift('provider reported no usage — chars/4 estimate');
    }
    if (sa.peakPromptTokens) {
        parts.push(`peak context ${_formatCompactTok(sa.peakPromptTokens)} tok`);
    } else if (sa.peakRequestChars) {
        // No provider figures at all: derive context from the largest request body.
        parts.push(`peak context ~${_formatCompactTok(Math.round(sa.peakRequestChars / 4))} tok (est.)`);
    }
    if (sa.readChars) parts.push(`${_fmtChars(sa.readChars)} read from tools`);
    if (sa.modelChars) parts.push(`${_fmtChars(sa.modelChars)} produced`);

    const rejected = Number(sa.rejectedCallCount) || 0;
    const rejectedChars = Number(sa.rejectedChars) || 0;
    const errored = Number(sa.errorResultCount) || 0;
    const tools = `${sa.toolCallCount || 0} tools` +
        (rejected ? ` · ${rejected} rejected` : '') +
        (errored ? ` · ${errored} errored` : '');
    // Rejected calls never ran, so their error text is reported apart from real reads
    // rather than inflating 'read from tools'.
    if (rejected) parts.push(`${_fmtChars(rejectedChars)} from ${rejected} rejected call(s)`);

    // No model call has happened yet (queued): nothing was billed and nothing was estimated,
    // so claim neither — an em-dash beats a misleading "0"/"~0 est.".
    const label = calls === 0
        ? '— tok'
        : (reportedTurns > 0
            ? `${_formatCompactTok(billed)} tok`
            : `~${_formatCompactTok(est || Math.round(((sa.readChars || 0) + (sa.modelChars || 0)) / 4))} tok (est.)`);

    return { label, tools, title: parts.join(' · ') };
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

function getCriticConcurrency() {
    if (window.AppConfig?.get('subagent-critic-allow-parallel', 'false') !== 'true') return 1;
    const raw = parseInt(window.AppConfig?.get('subagent-critic-max-concurrent', '2') || '2', 10);
    if (!Number.isFinite(raw)) return 2;
    return Math.min(Math.max(raw, 2), 8);
}

function getConfiguredMaxTurns() {
    const raw = parseInt(window.AppConfig?.get('subagent-max-turns', '15') || '15', 10);
    if (!Number.isFinite(raw)) return 15;
    return Math.min(Math.max(raw, 3), 50);
}

// Image caps are settings-backed (Settings → Subagents), clamped the same
// way as the other subagent numeric settings. Read per use so a settings
// change applies to the next subagent without a reload. 0 means unlimited:
// the getters return Infinity, which slice(0, Infinity) and
// limitImagesInMessages both treat as "keep everything".
function getMaxImagesPerCall() {
    const raw = parseInt(window.AppConfig?.get('subagent-max-images-per-call', '4') || '4', 10);
    if (!Number.isFinite(raw) || raw < 0) return SUBAGENT_MAX_IMAGES_PER_CALL_DEFAULT;
    if (raw === 0) return Infinity;
    return Math.min(Math.max(raw, 1), 8);
}
function getMaxImagesInContext() {
    const raw = parseInt(window.AppConfig?.get('subagent-max-images-in-context', '6') || '6', 10);
    if (!Number.isFinite(raw) || raw < 0) return SUBAGENT_MAX_IMAGES_IN_CONTEXT_DEFAULT;
    if (raw === 0) return Infinity;
    return Math.min(Math.max(raw, 1), 128);
}

function getConfiguredTimeoutMs() {
    const raw = parseInt(window.AppConfig?.get('subagent-timeout-sec', '600') || '600', 10);
    const sec = Number.isFinite(raw) ? Math.min(Math.max(raw, 60), 1800) : 600;
    return sec * 1000;
}

function getPermissionMode() {
    return window.AppConfig?.get('subagent-perm-mode', 'ask') === 'auto' ? 'auto' : 'ask';
}

// How much of a finished report the parent chat card renders. Applies to the real card and
// the fallback card alike, so the two can never disagree about how much is visible.
function getReportPreviewChars() {
    const raw = parseInt(window.AppConfig?.get('subagent-report-preview-chars', '6000') || '6000', 10);
    if (!Number.isFinite(raw)) return 6000;
    return Math.min(Math.max(raw, 600), 20000);
}

// 'off' | 'turns' | 'full' — 'full' adds context buckets, which risk premature wrap-up
// on models that read pressure as an instruction to stop early.
function getBudgetNudgeMode() {
    const v = window.AppConfig?.get('subagent-budget-nudge', 'turns');
    return (v === 'off' || v === 'full') ? v : 'turns';
}

function getSubagentContextGuard() {
    return window.AppConfig?.get('subagent-context-guard', 'on') === 'off' ? 'off' : 'on';
}

// Workspace-level curated grants for a profile, from .agent/tools.json. Missing or
// malformed config yields null so callers can distinguish "never configured" (use the
// shipped defaults) from "configured empty" (the user deliberately granted nothing).
function getProfileGrantsRaw(profile) {
    try {
        const p = window.getWorkspaceToolsConfig?.()?.subagents?.profiles?.[profile];
        if (!p || !Array.isArray(p.grantTools)) return null;
        return p.grantTools.filter(n => typeof n === 'string');
    } catch (_) {
        return null;
    }
}

function getProfileGrants(profile) {
    const raw = getProfileGrantsRaw(profile);
    if (raw) return raw;
    const defs = window.SUBAGENT_DEFAULT_GRANTS;
    return Array.isArray(defs?.[profile]) ? defs[profile].slice() : [];
}

function persistProfileGrants(profile, names) {
    if (typeof window.getWorkspaceToolsConfig !== 'function' ||
        typeof window.saveWorkspaceToolsState !== 'function') {
        return false;
    }
    try {
        const cfg = window.getWorkspaceToolsConfig() || {};
        cfg.subagents = (cfg.subagents && typeof cfg.subagents === 'object') ? cfg.subagents : {};
        cfg.subagents.profiles = (cfg.subagents.profiles && typeof cfg.subagents.profiles === 'object')
            ? cfg.subagents.profiles
            : {};
        cfg.subagents.profiles[profile] = { grantTools: Array.from(new Set(names)) };
        window.setWorkspaceToolsConfig?.(cfg);
        const wsKey = typeof window.getWorkspaceToolsKey === 'function' ? window.getWorkspaceToolsKey() : null;
        window.saveWorkspaceToolsState?.(wsKey, cfg);
        return true;
    } catch (_) {
        return false;
    }
}

function setProfileGrant(profile, toolName, on) {
    if (!SUBAGENT_PROFILES.has(profile)) return false;
    const current = new Set(getProfileGrants(profile));
    if (on) current.add(toolName); else current.delete(toolName);
    return persistProfileGrants(profile, Array.from(current));
}

function resetProfileGrants(profile) {
    if (!SUBAGENT_PROFILES.has(profile)) return false;
    const defs = window.SUBAGENT_DEFAULT_GRANTS?.[profile];
    // Refuse rather than wipe every grant when the defaults are unavailable — an empty
    // list is a meaningful configuration here, not a safe fallback.
    if (!Array.isArray(defs)) return false;
    return persistProfileGrants(profile, defs.slice());
}

// Stronger than getToolIOKind, which misses these: anything that can touch the
// workspace git store, spend a model call, or write through the plan file is out, even
// if the tool's name and IO class look innocuous. Kept local on purpose — the shared
// getToolIOKind() feeds parallel-batching and tool-box icons, and changing its return
// domain would ripple into code paths unrelated to subagents.
const SUBAGENT_FORBIDDEN_API_RE = /api\.(writeFile|renameFile|deleteFile|mkdir|gitStore|callModel|planFile)\s*\(/;

function isEligibleForSubagent(name) {
    const t = window.toolRegistry?.[name];
    if (!t || t.error) return false;
    if (SUBAGENT_TOOL_DENYLIST.has(name)) return false;
    // A globally disabled tool cannot be granted either: checkPermission would deny every
    // call, so offering it would only produce a dead checkbox.
    if (t.permission === 'never') return false;
    if (t.interactive === true) return false;
    if (typeof t.code === 'string' && SUBAGENT_FORBIDDEN_API_RE.test(t.code)) return false;
    return typeof window.getToolIOKind !== 'function' || window.getToolIOKind(name) === 'read';
}

// Every installed tool a subagent could be handed: registered, not broken, not a UI
// round-trip, classifiably read-only, and outside the hard denylist. Deliberately NOT
// derived from getToolsForMode('ask') — tools whose permission is 'ask' never appear in
// the parent's tool list, which is exactly where most grantable extras live.
function getSubagentGrantableTools() {
    const registry = window.toolRegistry || {};
    const catalog = window.SUBAGENT_TOOL_CATALOG || [];
    const out = [];
    for (const name of Object.keys(registry)) {
        const t = registry[name];
        if (!t || t.error) continue;
        if (SUBAGENT_BASELINE_TOOLS.has(name)) continue;
        if (!isEligibleForSubagent(name)) continue;
        // A bundle grants its whole inner capability set under one name; the UI says so
        // rather than implying "1 tool".
        const bundle = typeof window.getToolBundleCapabilities === 'function'
            ? window.getToolBundleCapabilities({
                name,
                description: t.description || '',
                parameters: t.parameters
            })
            : null;
        out.push({
            name,
            description: t.description || '',
            isNetwork: SUBAGENT_NETWORK_TOOLS.has(name),
            // rebuildToolRegistryFromFiles copies require_vision out of TOOL_META, but no
            // built-in declares it, so also sniff the handler source.
            isVision: t.require_vision === true || /require_vision/.test(t.code || ''),
            inCatalog: catalog.includes(name),
            capabilities: bundle ? bundle.names : null
        });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
}

// Validate a per-run `tools` argument against the same safety gates the curated list
// uses, so the model can widen a single subagent without widening every future one.
// Already-granted names (including the always-on core) come back as `already`, so
// asking for `read` on an explore subagent is a no-op rather than an error.
function resolveRequestedExtraTools(raw, profile, hasVision) {
    const accepted = [];
    const already = [];
    const rejected = [];
    if (raw === undefined || raw === null) return { accepted, already, rejected };
    const list = Array.isArray(raw) ? raw : [raw];
    const grantable = new Set(getSubagentGrantableTools().map(t => t.name));
    // Compare against what the subagent would *actually* have, not just the configured
    // grants: a baseline or granted tool disabled globally (`never`) or hidden by vision
    // is not available, so reporting it as 'already granted' would be a lie.
    const active = new Set(
        getToolsForSubagent(profile || 'explore', !!hasVision)
            .map(e => e?.function?.name)
            .filter(Boolean)
    );
    const seen = new Set();
    for (const entry of list) {
        // Junk must be reported, not skipped: a silently dropped name would otherwise
        // look like a successful grant to the caller.
        const name = typeof entry === 'string' ? entry.trim() : '';
        if (!name) { rejected.push(String(entry)); continue; }
        if (name === 'subagent') { rejected.push(name); continue; }
        if (seen.has(name)) continue;
        seen.add(name);
        if (active.has(name)) already.push(name);
        else if (grantable.has(name)) accepted.push(name);
        else rejected.push(name);
    }
    return { accepted, already, rejected };
}

// What a profile actually gets, computed by the same code path the engine uses so the
// Settings matrix cannot drift from runtime behaviour.
function resolveSubagentToolset(profile, hasVision) {
    const grants = new Set(getProfileGrants(profile));
    const grantable = getSubagentGrantableTools();
    const active = new Set(
        getToolsForSubagent(profile, hasVision).map(e => e?.function?.name).filter(Boolean)
    );
    return {
        profile,
        grants: Array.from(grants),
        grantable,
        active,
        baseline: Array.from(SUBAGENT_BASELINE_TOOLS),
        permissionMode: getPermissionMode(),
        hasVision: profile === 'critic' ? null : !!hasVision,
        visionVariesByMember: profile === 'critic'
    };
}

function resolveSubagentModel(parentSessionId) {
    const roleEntry = (typeof window.getDefaultModel === 'function') ? window.getDefaultModel('subagent') : null;
    if (roleEntry) {
        return {
            id: roleEntry.uuid || roleEntry.id,
            provider: roleEntry.providerName || '',
            providerName: roleEntry.providerName || '',
            name: roleEntry.name || '',
            displayName: roleEntry.displayName || roleEntry.name || '',
            url: roleEntry.url || '',
            key: roleEntry.key || '',
            hasVision: !!roleEntry.vision,
            vision: !!roleEntry.vision,
            useProxy: !!roleEntry.useProxy,
            type: roleEntry.type || 'llm',
            params: roleEntry.params || {},
            resolvedParams: roleEntry.resolvedParams || null,
            contextWindow: (roleEntry.resolvedParams && roleEntry.resolvedParams.context_window) || roleEntry.contextWindow || window.DEFAULT_CONTEXT_WINDOW || 32768
        };
    }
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
        id: cur.uuid || `${cur.providerName || ''}::${cur.model}`,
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

function _criticModelEntry(entry) {
    const params = entry.params && typeof entry.params === 'object' ? entry.params : {};
    const resolved = entry.resolvedParams || null;
    return {
        ...entry,
        id: entry.uuid || entry.id,
        provider: entry.providerName || '',
        providerName: entry.providerName || '',
        name: entry.name || '',
        displayName: entry.displayName || entry.name || '',
        hasVision: !!(entry.vision ?? entry.hasVision ?? params.vision),
        vision: !!(entry.vision ?? entry.hasVision ?? params.vision),
        type: entry.type || 'llm',
        contextWindow: entry.contextWindow || resolved?.context_window || params.context_window || window.DEFAULT_CONTEXT_WINDOW || 32768
    };
}

function resolveCriticModels(sessionId) {
    const configured = window.AppConfig?.get('subagent-critic-models', []);
    if (configured !== undefined && configured !== null && !Array.isArray(configured)) {
        throw new Error('Critic model settings error: "subagent-critic-models" must be an ordered array of model UUIDs.');
    }
    const configuredIds = (configured || [])
        .map(id => String(id || '').trim())
        .filter(Boolean);
    // Empty configuration is a supported one-critic panel using the ordinary default.
    if (!configuredIds.length) {
        const fallback = resolveSubagentModel(sessionId);
        if (!fallback) throw new Error('No model endpoint is configured for the default critic.');
        return [fallback];
    }

    const models = [];
    const errors = [];
    const seen = new Set();
    for (const id of configuredIds) {
        const entry = typeof window.findModelEntryById === 'function'
            ? window.findModelEntryById(id)
            : null;
        if (!entry) {
            errors.push(`unknown model ID "${id}"`);
            continue;
        }
        if ((entry.type || 'llm') !== 'llm') {
            errors.push(`model "${id}" is type "${entry.type}", not "llm"`);
            continue;
        }
        const key = String(entry.uuid || entry.id || id).toLowerCase();
        // The configured list is an ordered panel; duplicate UUIDs represent the same
        // independent reviewer and are deduplicated without changing the remaining order.
        if (seen.has(key)) continue;
        seen.add(key);
        models.push(_criticModelEntry(entry));
    }
    if (errors.length) {
        throw new Error(`Critic model settings error: ${errors.join('; ')}. Update Settings -> Subagents -> Critic review; no assessments were silently omitted.`);
    }
    return models;
}

// Tools a subagent actually gets: the always-on core, plus the profile's curated
// workspace grants, plus `extraTools` granted for this run only. Starting from
// getToolsForMode('ask') is what keeps a globally `never`-disabled, broken, or
// vision-gated tool from slipping through a grant.
function getToolsForSubagent(profile, hasVision, extraTools) {
    if (typeof window.getToolsForMode !== 'function') return [];
    const grants = new Set(getProfileGrants(profile));
    const extra = new Set(Array.isArray(extraTools) ? extraTools : (extraTools ? [extraTools] : []));
    const askTools = window.getToolsForMode('ask', !!hasVision);
    const filtered = [];
    for (const schemaEntry of askTools) {
        const name = schemaEntry?.function?.name;
        if (!name) continue;
        // Baseline tools are always on; everything else needs a curated or per-run grant.
        // The eligibility checks are identical for both tiers — a grant can only widen
        // within the read-only pool, never past a write, exec, or interactive tool.
        if (!isEligibleForSubagent(name)) continue;
        if (!SUBAGENT_BASELINE_TOOLS.has(name) && !grants.has(name) && !extra.has(name)) continue;
        filtered.push(schemaEntry);
    }
    // The hard denylist still excludes nested subagents from every ordinary profile.
    // Only a critic member receives a deliberately narrowed synchronous investigator schema.
    if (profile === 'critic' && typeof window.toolRegistry?.subagent?.parameters === 'object') {
        const source = window.toolRegistry.subagent.parameters;
        const allProps = source.properties || {};
        const props = {};
        for (const name of ['profile', 'task', 'rationale', 'scope', 'tools']) {
            if (allProps[name]) props[name] = { ...allProps[name] };
        }
        if (props.profile) {
            props.profile = {
                ...props.profile,
                enum: ['explore', 'research'],
                description: 'Synchronous investigator child only. Critic-to-critic nesting, async children, and third-level nesting are not allowed.'
            };
        }
        filtered.push({
            type: 'function',
            function: {
                name: 'subagent',
                description: 'Run one synchronous read-only explore/research investigation for this critic. Other critics run independently; do not wait for or compare with them.',
                parameters: {
                    ...source,
                    properties: props,
                    required: ['profile', 'task']
                }
            }
        });
    }
    return filtered;
}

// Bundles inside a subagent's toolset, with the capabilities each one hides behind its
// single name. Relies on tools_registry.getToolBundleCapabilities, which reads the
// `tool_name.enum` the generators emit; returns [] when it is unavailable, so the prompt
// degrades to today's plain name list rather than inventing capability names.
function collectSubagentToolBundles(toolSchemas) {
    if (typeof window.getToolBundleCapabilities !== 'function') return [];
    const out = [];
    for (const entry of (toolSchemas || [])) {
        const b = window.getToolBundleCapabilities(entry);
        if (b && b.names.length >= 2) out.push(b);
    }
    return out;
}

function buildSubagentSystemPrompt(profile, scope, tools, maxTurns = null) {
    const toolNames = tools.map(t => t?.function?.name).filter(Boolean);
    const hasWebTools = toolNames.some(n => SUBAGENT_WEB_TOOL_NAMES.has(n));
    const hasLoadSkill = toolNames.includes('load_skill');

    const lines = [];
    if (profile === 'critic') {
        lines.push(
            'You are one independent member of a critic review panel working on behalf of a parent co-work assistant.',
            'You have NO access to the parent conversation history; rely strictly on the brief provided to you and the workspace tools.',
            '',
            'Independent assessment guidelines:',
            '- Review the supplied document, plan, or task independently. Verify claims against workspace evidence and cite exact path:line references.',
            '- Separate verified facts from uncertainties and open questions. Identify concrete strengths, defects, risks, and questions, with severity where useful.',
            '- Other critics are running independently on other models. Never wait for, compare with, or claim to represent their assessments.',
            '- If the subagent tool is listed under Available tools, you may delegate one bounded investigation at a time to a synchronous explore or research child when needed. Your final assessment must incorporate relevant child findings with citations. If it is not listed, complete the review without delegation and note that limitation.',
            '- You are strictly read-only: never modify files, execute arbitrary code, or spawn another critic.',
            '- Conclude with a concise, self-contained assessment that the planning model can reconcile without another synthesis model.'
        );
    } else if (profile === 'research') {
        lines.push(
            'You are an isolated, read-only research subagent working on behalf of a parent co-work assistant.',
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
                '- NOTE: Web search and URL fetching tools (duckduckgo_search, fetch_url) are not granted to this subagent. Only the tools listed under Available tools exist here — never fabricate a web search or a URL fetch.'
            );
        }
    } else {
        lines.push(
            'You are an isolated, read-only repository exploration subagent working on behalf of a parent co-work assistant.',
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

    // Stated once, statically: the budget is frozen per record, so this costs nothing after
    // turn 1 and replaces the old single nudge at maxTurns-1 as the only budget signal a
    // subagent ever sees.
    if (Number.isFinite(maxTurns) && maxTurns > 0) {
        lines.push(
            '',
            'BUDGET:',
            `- You have ${maxTurns} turns for this task. Tool results may carry a trailing [budget: …] line — it is harness telemetry, not tool output.`,
            '- Your final message must be the complete report: confirmed findings with path:line citations, dead ends ruled out, and what remains unknown. A partial answer is only acceptable if you run out of turns.'
        );
    }

    // Path convention, stated once per subagent (not per brief). A brief written by a parent that
    // just ran bash or py_run tends to quote "/workspace/pkg/file.py", which is that sandbox's
    // root, not this tool's: file tools are keyed workspace-relative with no leading slash.
    lines.push(
        '',
        'PATHS:',
        '- Every path argument (read, grep, find, map, changes, view_pdf, preview_image, contact_sheet) is WORKSPACE-RELATIVE with no leading slash, e.g. "src/app.js".',
        '- If the brief or a parent report gives you "/workspace/foo/bar.py" or another absolute path, drop the leading "/workspace/" (or the absolute root) and use "foo/bar.py". Tools also auto-correct that prefix, so if a read still fails the file genuinely is not there — use find or map instead of retrying the same path.'
    );

    if (toolNames.length) {
        lines.push('', `Available tools: ${toolNames.join(', ')}`);
        lines.push(
            '- These tools are granted by the user and are the complete set you have. If a tool you would like is missing, work with what you have and note the gap in your report rather than guessing or fabricating its output.'
        );

        // Bundles hide several capabilities behind one name (`zim` really offers
        // zim_search, zim_wiki_article, ...). Name-collapsing them in the prompt is why a
        // model reaches for `read`/`grep` instead of the purpose-built capability, so
        // spell the inner set out and say explicitly that it is callable.
        const bundles = collectSubagentToolBundles(tools);
        if (bundles.length) {
            lines.push('', 'Tool bundles — each of these tools multiplexes several capabilities:');
            for (const b of bundles.slice(0, SUBAGENT_MAX_BUNDLES_LISTED)) {
                lines.push(`- ${b.bundleName}(tool_name="<one of the following>", tool_args={...})`);
                const names = b.names.slice(0, SUBAGENT_MAX_BUNDLE_CAPS_LISTED);
                lines.push(`    capabilities: ${names.join(', ')}` +
                    (b.names.length > names.length ? ` (+${b.names.length - names.length} more)` : ''));
                for (const n of names) {
                    const d = b.descriptions[n];
                    if (d) lines.push(`      - ${n}: ${_clipCapDesc(d)}`);
                }
            }
            if (bundles.length > SUBAGENT_MAX_BUNDLES_LISTED) {
                lines.push(`- (+${bundles.length - SUBAGENT_MAX_BUNDLES_LISTED} more bundle(s); see their tool schemas)`);
            }
            lines.push(
                '  Select the bundle by passing its capability name in tool_name; the capability names above are NOT standalone tools. Prefer a bundle capability over a generic tool whenever it fits the task.'
            );
        }
    }

    if (hasLoadSkill && typeof window.formatSkillsSystemPromptSection === 'function') {
        const skillsSec = window.formatSkillsSystemPromptSection();
        if (skillsSec && skillsSec.trim()) {
            lines.push('', skillsSec.trim());
        }
    }

    return lines.join('\n');
}

function _drainCriticSlotQueue() {
    const cap = getCriticConcurrency();
    while (_activeCriticSlots < cap && _criticSlotWaiters.length > 0) {
        const waiter = _criticSlotWaiters.shift();
        if (!waiter) continue;
        if (waiter.cleanup) waiter.cleanup();
        if (waiter.sa.abortCtrl.signal.aborted) {
            waiter.resolve(false);
            continue;
        }
        _activeCriticSlots++;
        waiter.sa._holdsSlot = true;
        waiter.resolve(true);
    }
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
    const isCritic = sa.isCriticMember === true;
    const active = isCritic ? _activeCriticSlots : _activeSlots;
    const waiters = isCritic ? _criticSlotWaiters : _slotWaiters;
    const cap = isCritic ? getCriticConcurrency() : getEffectiveConcurrency();
    if (active < cap && waiters.length === 0) {
        if (isCritic) _activeCriticSlots++;
        else _activeSlots++;
        sa._holdsSlot = true;
        return Promise.resolve(true);
    }
    return new Promise((resolve) => {
        const waiter = { sa, resolve, cleanup: null };
        const onAbort = () => {
            const idx = waiters.indexOf(waiter);
            if (idx >= 0) waiters.splice(idx, 1);
            resolve(false);
        };
        waiter.cleanup = () => {
            try { sa.abortCtrl.signal.removeEventListener('abort', onAbort); } catch (_) {}
        };
        sa.abortCtrl.signal.addEventListener('abort', onAbort, { once: true });
        waiters.push(waiter);
    });
}

function _releaseSlot(sa) {
    if (!sa || !sa._holdsSlot) return;
    sa._holdsSlot = false;
    if (sa.isCriticMember) {
        _activeCriticSlots = Math.max(0, _activeCriticSlots - 1);
        _drainCriticSlotQueue();
    } else {
        _activeSlots = Math.max(0, _activeSlots - 1);
        _drainSlotQueue();
    }
}

function isSubagentActiveStatus(status) {
    return status === 'queued' || status === 'running';
}

function getSubagent(id, { includingMembers = true } = {}) {
    const direct = _subagents.get(id);
    // Direct ID lookup remains the member/investigator transcript/report path. Pass
    // includingMembers:false only for top-level operational listings.
    if (direct && (includingMembers || _isTopLevelSubagent(direct))) return direct;
    return null;
}

function _isTopLevelSubagent(sa) {
    return !!sa && !sa.isCriticMember && !sa.isNestedInvestigator;
}

function getAllSubagents(sessionId = null, { includingMembers = false } = {}) {
    const list = Array.from(_subagents.values())
        .filter(sa => includingMembers || _isTopLevelSubagent(sa));
    if (!sessionId) return list;
    return list.filter(sa => sa.parentSessionId === sessionId);
}

function isSubagentRunning(id) {
    const sa = _subagents.get(id);
    return !!(sa && isSubagentActiveStatus(sa.status));
}

function hasActiveSubagents(sessionId = null) {
    for (const sa of _subagents.values()) {
        if (!_isTopLevelSubagent(sa)) continue;
        if (sessionId && sa.parentSessionId !== sessionId) continue;
        if (isSubagentActiveStatus(sa.status)) return true;
    }
    return false;
}

function _recordSubagentUsageOnParentGen(sa) {
    // Panel usage already includes every member; direct member status/wait and nested
    // investigator completion must not bill those model calls to the parent a second time.
    if (!sa || sa.isCriticMember || sa.isNestedInvestigator || sa._usageAttributed) return;
    // Attribute an estimate too: when the provider reports nothing, bailing out here made
    // the parent's subagent pill disappear entirely while the main-agent rate pill kept
    // showing a chars/4-derived number — two incompatible bases side by side.
    const billed = Number(sa.usage?.total_tokens) || 0;
    const est = Number(sa.estimatedTokens) || 0;
    const total = billed || est;
    if (total <= 0) return;
    sa._usageAttributed = true;
    if (typeof window.getGenState === 'function') {
        const gen = window.getGenState(sa.parentSessionId);
        if (gen) {
            gen.subagentTokens = (gen.subagentTokens || 0) + total;
            if (!billed) {
                gen.subagentTokensEstimated = (gen.subagentTokensEstimated || 0) + total;
            }
            gen.subagentReadChars = (gen.subagentReadChars || 0) + (Number(sa.readChars) || 0);
        }
    }
}

function formatSubagentReport(sa) {
    const elapsedMs = (sa.endedAt || Date.now()) - (sa.startedAt || sa.createdAt || Date.now());
    const modelLabel = sa.isCriticPanel
        ? `${sa.criticMembers?.length || 0} critic models`
        : (sa.modelEntry ? (sa.modelEntry.displayName || sa.modelEntry.name) : 'unknown');
    const u = _usageSummary(sa);
    let meta = `Model: ${modelLabel} | Status: ${sa.status} | Turns: ${sa.turn}/${sa.maxTurns} | ${u.tools} | Tokens: ${u.label} | Read: ${_fmtChars(sa.readChars || 0)} | Duration: ${_formatElapsed(elapsedMs)}`;
    // Provenance for the parent: per-run grants are not obvious from the report body,
    // and refused names must not be silently swallowed.
    if (sa.extraTools?.length) meta += ` | Run-granted: ${sa.extraTools.join(', ')}`;
    if (sa.rejectedExtraTools?.length) meta += ` | Requested but not grantable: ${sa.rejectedExtraTools.join(', ')}`;
    // Who stopped it matters as much as that it stopped: a bare 'cancelled' leaves the
    // parent guessing whether the user, the parent itself, or a bulk abort ended the
    // run. cancelReason is set by every cancelSubagent caller; only surface it for
    // cancelled runs, where it is the distinguishing fact.
    if (sa.status === 'cancelled' && sa.cancelReason) meta += ` | Cancelled: ${sa.cancelReason}`;
    // Loud by design: the parent quotes the meta line verbatim, and a partial answer must
    // never read like a finished one.
    if (sa.incomplete) meta += ' | INCOMPLETE: budget exhausted without final synthesis — treat as partial notes';
    if (sa._lengthContinues) meta += ` | reassembled after ${sa._lengthContinues} token-limit truncation${sa._lengthContinues === 1 ? '' : 's'}`;
    // Deliberately not folded into `incomplete`: that word means budget exhaustion, and this
    // run may have finished with turns to spare. It still needs the same imperative — a
    // truncated report quoted verbatim reads as complete unless told otherwise.
    if (sa._finalTruncated) meta += ' | TRUNCATED: report ends mid-way — the model hit its output limit; treat as partial notes';
    if (sa._pressureElided) meta += ` | ${sa._pressureElided} stale tool result${sa._pressureElided === 1 ? '' : 's'} elided to fit context`;
    // The parent model quotes this line verbatim, so it must say when a figure is a guess.
    // Skipped when nothing was billed AND when no model call ever ran (label says "— tok").
    const _src = sa.usageSrc || {};
    const _reported = _src.reportedTurns || 0;
    const _estimated = _src.estimatedTurns || 0;
    const caveat = (_reported === 0 && _estimated > 0)
        ? '\n(note: token figures are chars/4 estimates — the provider reported no usage for this run)'
        : '';
    const body = buildSubagentReportBody(sa);
    // Pointer into the meta block (right under the header, inside the head clip that
    // compression preserves), gated on a positive persisted flag: a status/wait call
    // during persist-in-flight must never promise a file that is not written yet.
    const pointer = (sa._logReportPersisted && sa._logReportPath)
        ? `\nFull report saved to ${sa._logReportPath} — not listed by list_files; read it directly by path if this report is no longer in your context.`
        : '';
    return `[SUBAGENT REPORT: ${sa.id} (${sa.profile})]\n${meta}${caveat}${pointer}\n\n${body}`;
}

// Single source of the report body, shared by formatSubagentReport and (mirrored in
// subagents_persist.js) renderSubagentReportFile. The fallback path matters: a file
// written from sa.summary verbatim would lose the 'Error:' / '(No summary produced)'
// text that the parent actually received.
function _buildCriticMemberLinksHtml(sa) {
    if (!sa?.isCriticPanel || !Array.isArray(sa.criticMembers)) return '';
    return `<div class="subagent-critic-members">${sa.criticMembers.map((member, index) => {
        const label = member.modelEntry?.displayName || member.modelEntry?.name || `Critic ${index + 1}`;
        const report = member._logReportPersisted && member._logReportPath
            ? `<button type="button" class="pill-btn" data-open-subagent-report-id="${_escHtml(member.id)}" title="${_escHtml(member._logReportPath)}">Report</button>` : '';
        return `<button type="button" class="pill-btn subagent-open-thread-btn" data-open-subagent-id="${_escHtml(member.id)}" title="Open ${_escHtml(label)} transcript">${_escHtml(label)} · ${_escHtml(member.status)}</button>${report}`;
    }).join('')}</div>`;
}

function buildSubagentReportBody(sa) {
    if (sa.isCriticPanel && Array.isArray(sa.criticMembers)) {
        return sa.criticMembers.map((member, index) => {
            const label = member.modelEntry?.displayName || member.modelEntry?.name || `critic ${index + 1}`;
            const pointer = member._logReportPersisted && member._logReportPath
                ? `\nSaved member report: ${member._logReportPath}`
                : '';
            const details = member.status === 'done' && !member.incomplete
                ? ''
                : `\nStatus note: ${member.status}${member.incomplete ? ' (incomplete)' : ''}${member.error ? ` — ${member.error}` : ''}${member.cancelReason ? ` — ${member.cancelReason}` : ''}`;
            return `## Critic ${index + 1}: ${label}\nStatus: ${member.status}${details}${pointer}\n\n${buildSubagentReportBody(member)}`;
        }).join('\n\n---\n\n');
    }
    return sa.summary || (sa.error ? `Error: ${sa.error}` : '(No summary produced)');
}

function _removePendingCompletion(sessionId, id) {
    if (!sessionId || !id) return;
    const arr = _pendingCompletionsBySession.get(sessionId);
    if (!arr) return;
    const next = arr.filter(x => x !== id);
    if (next.length) _pendingCompletionsBySession.set(sessionId, next);
    else _pendingCompletionsBySession.delete(sessionId);
}

function _enqueuePendingCompletion(sa) {
    if (!sa || sa.deliveredToParent) return;
    // A cancel normally means "I don't want this" — stay silent. An explicit cancel from the
    // parent agent opts in (deliverPartial) precisely because it wants the findings.
    if (!_isDeliverableStatus(sa)) return;
    const sid = sa.parentSessionId;
    if (!sid) return;
    let arr = _pendingCompletionsBySession.get(sid);
    if (!arr) {
        arr = [];
        _pendingCompletionsBySession.set(sid, arr);
    }
    if (!arr.includes(sa.id)) arr.push(sa.id);
}

function peekPendingCompletions(sessionId) {
    const sid = sessionId || window.state?.activeSessionId;
    if (!sid) return [];
    const arr = _pendingCompletionsBySession.get(sid);
    if (!arr || !arr.length) return [];
    const items = [];
    const keptIds = [];
    for (const id of arr) {
        const sa = _subagents.get(id);
        if (sa && !sa.deliveredToParent && !isSubagentActiveStatus(sa.status)) {
            items.push(sa);
            keptIds.push(id);
        }
    }
    if (keptIds.length !== arr.length) {
        if (keptIds.length) _pendingCompletionsBySession.set(sid, keptIds);
        else _pendingCompletionsBySession.delete(sid);
    }
    return items;
}

function commitPendingCompletions(sessionId, ids = null) {
    const sid = sessionId || window.state?.activeSessionId;
    if (!sid) return 0;
    const idSet = Array.isArray(ids) ? new Set(ids) : null;
    const arr = _pendingCompletionsBySession.get(sid) || [];
    const remaining = [];
    let committed = 0;

    for (const id of arr) {
        if (idSet && !idSet.has(id)) {
            remaining.push(id);
            continue;
        }
        const sa = _subagents.get(id);
        if (sa) {
            sa.deliveredToParent = true;
            _recordSubagentUsageOnParentGen(sa);
        }
        committed++;
    }

    if (idSet) {
        for (const id of idSet) {
            const sa = _subagents.get(id);
            if (sa && !sa.deliveredToParent) {
                sa.deliveredToParent = true;
                _recordSubagentUsageOnParentGen(sa);
            }
        }
    }

    if (remaining.length) _pendingCompletionsBySession.set(sid, remaining);
    else _pendingCompletionsBySession.delete(sid);

    window.subagentsUI?.updateStatusBarPill?.();
    return committed;
}

function formatSubagentCompletions(items, { forUserPrompt = false } = {}) {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return '';
    const reports = list.map(sa => formatSubagentReport(sa)).join('\n\n---\n\n');
    if (forUserPrompt) {
        return `[Completed Background Subagents]\nThe following background subagent${list.length === 1 ? '' : 's'} finished since your last turn:\n\n${reports}`;
    }
    return `[Completed Background Subagents]\n${list.length} background subagent${list.length === 1 ? ' has' : 's have'} finished. Review the findings below and respond to the user or continue the task.\n\n${reports}`;
}

function buildWakeNoticeHtml(items) {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return '';
    const labels = list.map(sa => `${sa.profile} #${sa.seq} (${sa.status})`).join(', ');
    const links = list.map(sa =>
        `<button type="button" class="pill-btn subagent-open-thread-btn" data-open-subagent-id="${_escHtml(sa.id)}" title="Inspect ${_escHtml(sa.profile)} #${sa.seq} transcript">` +
        `<span class="icon" style="font-size:12px;">open_in_new</span><span>${_escHtml(sa.profile)} #${sa.seq}</span></button>`
    ).join('');
    return `<div class="subagent-wake-notice">` +
        `<span class="icon">notifications_active</span>` +
        `<span>Background subagent${list.length === 1 ? '' : 's'} finished: ${_escHtml(labels)}</span>` +
        `<span class="subagent-wake-notice-links">${links}</span>` +
        `</div>`;
}

async function _maybeTriggerAutoWake(sessionId) {
    const sid = sessionId;
    if (!sid) return;
    const pending = peekPendingCompletions(sid);
    if (!pending.length) return;

    // Parent session is busy (runTask or compression): runTask drains before exiting,
    // and compression calls onSessionIdleChanged when it clears.
    if (typeof window.isSessionRunning === 'function' && window.isSessionRunning(sid)) {
        window.subagentsUI?.updateStatusBarPill?.();
        return;
    }

    if (_wakeInFlightBySession.has(sid)) return;

    // Wait for active async siblings in the same session to settle to avoid N redundant wake turns.
    const activeSiblings = getAllSubagents(sid).filter(sa => sa.isAsync && isSubagentActiveStatus(sa.status));
    if (activeSiblings.length > 0) {
        window.subagentsUI?.updateStatusBarPill?.();
        return;
    }

    // Lifecycle guards: bail leaving items uncommitted in the queue.
    if (window.isWorkspaceReadOnly?.() || window.state?.workspaceReloading) return;
    if (!window.state?.sessions?.[sid]) return;
    if (typeof window.runTask !== 'function') return;

    const items = peekPendingCompletions(sid);
    if (!items.length) return;

    _wakeInFlightBySession.add(sid);
    try {
        await window.runTask(
            formatSubagentCompletions(items),
            null,
            [],
            sid,
            {
                isSyntheticWake: true,
                wakeItems: items,
                onSyntheticCommitted: () => commitPendingCompletions(sid, items.map(i => i.id))
            }
        );
    } catch (e) {
        console.warn('[subagents] auto-wake failed:', e);
    } finally {
        _wakeInFlightBySession.delete(sid);
        window.subagentsUI?.updateStatusBarPill?.();
        const more = peekPendingCompletions(sid);
        if (more.length > 0 && !(typeof window.isSessionRunning === 'function' && window.isSessionRunning(sid))) {
            setTimeout(() => _maybeTriggerAutoWake(sid), 50);
        }
    }
}

function onSessionIdleChanged(sessionId) {
    const sid = sessionId || window.state?.activeSessionId;
    if (!sid) return;
    if (typeof window.isSessionRunning === 'function' && window.isSessionRunning(sid)) return;
    _maybeTriggerAutoWake(sid);
}

function _buildFallbackParentCardHtml(sa) {
    const statusLabel = sa.status.toUpperCase();
    const statusColor = sa.status === 'done' ? 'var(--green)'
        : (sa.status === 'error' || sa.status === 'timeout' ? 'var(--red)'
        : (sa.status === 'cancelled' ? 'var(--dim)' : 'var(--primary)'));
    const modelLabel = sa.isCriticPanel
        ? `${sa.criticMembers?.length || 0} critic models`
        : (sa.modelEntry ? (sa.modelEntry.displayName || sa.modelEntry.name) : '');
    const elapsed = _formatElapsed((sa.endedAt || Date.now()) - (sa.startedAt || sa.createdAt || Date.now()));
    const u = _usageSummary(sa);
    const headline = sa.rationale || sa.task || '';
    const shortHeadline = headline.length > 140 ? headline.slice(0, 137) + '…' : headline;
    const summaryText = sa.summary || sa.error || '';
    // Same accessor as subagents_ui.buildParentCardHtml, so the degraded card and the real
    // card cannot disagree about how much of the report is visible.
    const previewCap = typeof getReportPreviewChars === 'function' ? getReportPreviewChars() : 6000;
    const preview = summaryText.length > previewCap ? summaryText.slice(0, previewCap - 1) + '…' : summaryText;
    return `
        <div class="tool-ui-wrap subagent-parent-card" data-subagent-id="${_escHtml(sa.id)}">
            <div class="tool-ui-bar">
                <div class="tool-ui-header-info">
                    <span class="icon" style="font-size:13px; color:var(--primary); flex-shrink:0;">${sa.profile === 'critic' ? 'rate_review' : (sa.profile === 'research' ? 'travel_explore' : 'account_tree')}</span>
                    <span class="tool-ui-badge" style="color:var(--primary); background:color-mix(in srgb, var(--primary) 15%, transparent);">${_escHtml(sa.profile)} #${sa.seq}</span>
                    <span class="tool-ui-badge" style="color:${statusColor}; background:color-mix(in srgb, ${statusColor} 15%, transparent);">${_escHtml(statusLabel)}</span>
                    ${modelLabel ? `<span style="font-size:11px; color:var(--dim);">${_escHtml(modelLabel)}</span>` : ''}
                </div>
                <div class="tool-ui-header-stats" style="display:flex; align-items:center; gap:8px;">
                    <span style="font-size:11px; color:var(--dim);" title="${_escHtml(u.title)}">Turn ${sa.turn}/${sa.maxTurns} · ${u.tools} · ${u.label} · ${elapsed}</span>
                    <button type="button" class="pill-btn subagent-open-thread-btn" data-open-subagent-id="${_escHtml(sa.id)}" style="padding:2px 8px; font-size:11px;">View thread</button>
                    ${sa._logReportPersisted && sa._logReportPath ? `<button type="button" class="pill-btn subagent-open-report-btn" data-open-subagent-report-id="${_escHtml(sa.id)}" style="padding:2px 8px; font-size:11px;" title="Open the saved report file: ${_escHtml(sa._logReportPath)}">Saved report</button>` : ''}
                </div>
            </div>
            <div class="tool-ui-box" style="padding:8px 10px;">
                <div style="font-size:12px; color:var(--fg); margin-bottom:${preview ? '6px' : '0'};">${_escHtml(shortHeadline)}</div>
                ${_buildCriticMemberLinksHtml(sa)}
                ${preview ? `<div style="font-size:11.5px; color:var(--dim); white-space:pre-wrap; max-height:420px; overflow:auto; border-top:1px solid var(--border); padding-top:6px;">${_escHtml(preview)}</div>` : ''}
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
        return;
    }
    // Async launches finalize their box immediately (the launch returns at once), so
    // there is no live frame to update. Refresh the static parent card in place instead,
    // so expanding the group later shows current status, not the launch-time snapshot.
    const cardEl = runningBox.querySelector('.subagent-parent-card');
    if (cardEl) {
        const tmp = document.createElement('div');
        const html = buildParentCardHtml(sa);
        tmp.innerHTML = typeof window.normalizeBlockHTML === 'function'
            ? window.normalizeBlockHTML(html)
            : html;
        const fresh = tmp.firstElementChild;
        if (fresh) cardEl.replaceWith(fresh);
    }
}

function _notifySubagentState(sa) {
    window.subagentsUI?.onSubagentStatus?.(sa);
    if (sa.isCriticMember && sa.criticPanelId) {
        const panel = _subagents.get(sa.criticPanelId);
        if (panel) window.subagentsUI?.onSubagentStatus?.(panel);
    }
    window.subagentsUI?.updateStatusBarPill?.();
    if (typeof window.updateTabBusyStates === 'function') window.updateTabBusyStates();
    if (typeof window.remoteLeaseBusyMaybeChanged === 'function') window.remoteLeaseBusyMaybeChanged();
}

// The sa_N counter is page-lifetime only, so a hard refresh would restart it at
// sa_1 and collide with runs already persisted on disk (findPersistedSubagentRun
// would then resolve a stale earlier run). Seed it from disk once, best-effort and
// never-throws; createSubagentRecord's collision bump below covers a launch that
// races ahead of this scan. Re-seeding only ever raises the counter.
let _seqSeeded = false;
async function _seedSubagentSeq() {
    if (_seqSeeded) return;
    _seqSeeded = true;
    try {
        const max = await window.subagentsPersist?.maxPersistedSubagentSeq?.();
        if (Number.isInteger(max) && max > _subagentSeq) _subagentSeq = max;
    } catch (_) { /* no registry yet / read failed — keep the in-memory counter */ }
}

function createSubagentRecord({ parentSessionId, profile, task, rationale, scope, isAsync, modelEntry, extraTools, rejectedExtraTools, isCriticPanel = false, isCriticMember = false, criticPanelId = null, criticIndex = null, parentSubagentId = null, isNestedInvestigator = false }) {
    _seedSubagentSeq();
    let seq = ++_subagentSeq;
    // Never reuse an id held by a live record — a launch that raced the seed scan
    // (or any other path that consumed a seq) must not overwrite it in _subagents.
    while (_subagents.has(`sa_${seq}`)) seq = ++_subagentSeq;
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
        // Critic panels are logical top-level records; members stay addressable by ID for
        // transcript/report tabs but are hidden from ordinary session listings.
        isCriticPanel: !!isCriticPanel,
        isCriticMember: !!isCriticMember,
        criticPanelId,
        criticIndex: Number.isInteger(criticIndex) ? criticIndex : null,
        parentSubagentId: parentSubagentId || null,
        isNestedInvestigator: !!isNestedInvestigator,
        // Read-only tools granted for this run only, on top of the profile's curated
        // grants, plus the ones the safety gates refused. Never persisted.
        extraTools: Array.isArray(extraTools) ? extraTools.filter(n => typeof n === 'string') : [],
        rejectedExtraTools: Array.isArray(rejectedExtraTools) ? rejectedExtraTools.filter(n => typeof n === 'string') : [],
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
        // Provenance: how many model calls the provider actually billed vs. how many we
        // had to estimate. Without this, an estimate is indistinguishable from a measurement.
        usageSrc: { reportedTurns: 0, estimatedTurns: 0 },
        peakPromptTokens: 0,       // largest single-turn prompt = the real context footprint
        peakRequestChars: 0,       // largest request body, for providers that report nothing
        readChars: 0,              // characters read back from tools
        readCharsByTool: null,     // lazy { [toolName]: chars }, only allocated when non-zero
        modelChars: 0,             // assistant + reasoning characters produced
        estimatedTokens: 0,        // chars/4 fallback for turns with no provider usage
        rejectedCallCount: 0,      // invalid args / denylisted / unavailable / permission denied
        rejectedChars: 0,          // text those rejected calls sent back (NOT a 'read')
        errorResultCount: 0,       // ran, but returned an ERROR: result or threw
        _turnUsageSnapshot: null,  // last usage seen this turn, so an abort still bills it
        _lengthContinues: 0,      // bounded continuations after a finish_reason='length' cut
        _reportParts: [],         // prose segments kept across those cuts, joined into the report
        _finalTruncated: false,   // ended on a 'length' cut that could not be continued
        _pressureElided: 0,       // stale tool results stubbed out by the context guard
        _pressureRetries: 0,      // trim-and-retry attempts after a provider overflow
        _turnDispatched: false,   // anything appended this turn? replay is no longer safe
        cancelReason: null,       // set by cancelSubagent so the loop can report WHY
        deliverPartial: false,    // an explicit cancel wants salvaged findings delivered upstream
        // A cancel sets a provisional one-line summary; the loop may overwrite it with the
        // partial findings it finds in the transcript.
        _isDefaultSummary: false,
        // Set when the run ended without the normal final-report exit; surfaces as
        // 'INCOMPLETE:' in the report meta rather than a clean Status: done.
        incomplete: false,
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
        // Run-log persistence (subagents_persist.js); set only at finalization.
        _logReportPath: null,
        _logTracePath: null,
        _logReportPersisted: false,
        _logPersistError: null,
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

    // One place that knows a call was attempted but never ran, so 'failed' is counted
    // rather than silently missing from the stats the parent reads back.
    const _rejectCall = (errMsg) => {
        sa.rejectedCallCount = (sa.rejectedCallCount || 0) + 1;
        sa.rejectedChars = (sa.rejectedChars || 0) + errMsg.length;
        sa.toolLog.push({ tool: toolName, desc: actionDesc, error: true, rejected: true, outChars: errMsg.length });
    };

    const validation = typeof window.validateToolArgs === 'function'
        ? window.validateToolArgs(toolName, args, rawArgs, parseError)
        : { valid: !parseError, errors: parseError ? [parseError.message] : [] };

    if (!validation.valid) {
        const errMsg = `ERROR: Invalid arguments for tool "${toolName}":\n- ${validation.errors.join('\n- ')}`;
        _rejectCall(errMsg);
        window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, null, {
            toolName, args, output: errMsg, displayHtml: null, summary: window.summarizeToolError?.(errMsg) || 'invalid args', isError: true, images: null
        });
        return { call, output: errMsg, images: null };
    }

    if (!allowedToolMap.has(toolName)) {
        const errMsg = `ERROR: Tool "${toolName}" is not in this ${sa.profile} subagent's granted toolset. It is either not granted (Settings -> Subagents -> Subagent tool access) or not eligible for subagents (writes, code execution, or a UI round-trip).`;
        _rejectCall(errMsg);
        window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, null, {
            toolName, args, output: errMsg, displayHtml: null, summary: 'tool not allowed', isError: true, images: null
        });
        return { call, output: errMsg, images: null };
    }

    const toolMeta = window.toolRegistry?.[toolName];
    if (!toolMeta || toolMeta.error) {
        const errMsg = `ERROR: Tool "${toolName}" is unavailable${toolMeta?.error ? `: ${toolMeta.error}` : ''}.`;
        _rejectCall(errMsg);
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
        _rejectCall(errMsg);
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

    if (toolName === 'subagent' && sa.isCriticMember) {
        // Host-side interception is required: the nested worker stub intentionally throws.
        // Only a synchronous explore/research investigation is permitted here.
        let childOutput;
        try {
            const childProfile = typeof args.profile === 'string' ? args.profile.trim().toLowerCase() : '';
            const childAction = typeof args.action === 'string' && args.action.trim()
                ? args.action.trim().toLowerCase() : 'run';
            if (childProfile === 'critic') {
                throw new Error('Critic-to-critic nesting is not allowed.');
            }
            if (!['explore', 'research'].includes(childProfile)) {
                throw new Error('A critic child must use profile "explore" or "research".');
            }
            if (childAction !== 'run' || args.async === true || args.subagent_id || args.subagent_ids || args.wait_for) {
                throw new Error('Critic children must be synchronous run calls; lifecycle actions and async requests are not allowed.');
            }
            sa.lastActivity = 'Running synchronous investigate child…';
            const child = await executeSubagentTool({
                action: 'run',
                profile: childProfile,
                task: args.task,
                rationale: args.rationale,
                scope: args.scope,
                tools: args.tools,
                async: false
            }, sa.parentSessionId, runningBoxEl, {
                parentSubagentId: sa.id,
                parentAbortSignal: sa.abortCtrl.signal
            });
            childOutput = child.output || 'ERROR: Critic child returned no output.';
            const childRecord = child.subagentId ? getSubagent(child.subagentId) : null;
            if (childRecord) {
                // Roll the investigator's telemetry into its owning critic member once;
                // the panel aggregate then includes it without separate parent billing.
                sa.toolCallCount += childRecord.toolCallCount || 0;
                sa.readChars += childRecord.readChars || 0;
                sa.modelChars += childRecord.modelChars || 0;
                sa.estimatedTokens += childRecord.estimatedTokens || 0;
                sa.errorResultCount += childRecord.errorResultCount || 0;
                sa.rejectedCallCount += childRecord.rejectedCallCount || 0;
                sa.rejectedChars += childRecord.rejectedChars || 0;
                for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
                    sa.usage[key] = (Number(sa.usage[key]) || 0) + (Number(childRecord.usage?.[key]) || 0);
                }
                sa.usageSrc.reportedTurns += Number(childRecord.usageSrc?.reportedTurns) || 0;
                sa.usageSrc.estimatedTurns += Number(childRecord.usageSrc?.estimatedTurns) || 0;
                sa.peakPromptTokens = Math.max(sa.peakPromptTokens || 0, Number(childRecord.peakPromptTokens) || 0);
                sa.peakRequestChars = Math.max(sa.peakRequestChars || 0, Number(childRecord.peakRequestChars) || 0);
            }
            const childIsError = child.subagentStatus
                ? child.subagentStatus !== 'done' || childOutput.startsWith('ERROR:')
                : (childOutput.startsWith('ERROR:') || /\| Status: (error|timeout|cancelled)(?:\s|\|)/.test(childOutput));
            sa.toolCallCount++;
            if (childIsError) sa.errorResultCount = (sa.errorResultCount || 0) + 1;
            sa.readChars += childOutput.length;
            if (!sa.readCharsByTool) sa.readCharsByTool = {};
            sa.readCharsByTool[toolName] = (sa.readCharsByTool[toolName] || 0) + childOutput.length;
            sa.toolLog.push({ tool: toolName, desc: actionDesc, error: childIsError, outChars: childOutput.length });
            window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, runningBoxEl, {
                toolName, args, output: childOutput, displayHtml: null,
                summary: child.summary || (childIsError ? 'investigation failed' : 'investigation complete'),
                isError: childIsError, images: null
            });
            return { call, output: childOutput, images: null };
        } catch (err) {
            const errMsg = `ERROR: Critic investigation failed: ${err?.message || String(err)}`;
            _rejectCall(errMsg);
            sa.toolCallCount++;
            sa.errorResultCount = (sa.errorResultCount || 0) + 1;
            sa.readChars += errMsg.length;
            if (!sa.readCharsByTool) sa.readCharsByTool = {};
            sa.readCharsByTool[toolName] = (sa.readCharsByTool[toolName] || 0) + errMsg.length;
            sa.toolLog.push({ tool: toolName, desc: actionDesc, error: true, outChars: errMsg.length });
            window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, runningBoxEl, {
                toolName, args, output: errMsg, displayHtml: null,
                summary: window.summarizeToolError?.(errMsg) || 'critic child failed',
                isError: true, images: null
            });
            return { call, output: errMsg, images: null };
        }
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
        if (isError) sa.errorResultCount = (sa.errorResultCount || 0) + 1;
        // Characters actually pulled back into the subagent's context — tracked separately
        // from tokens so "how much did it read" is never inferred from a token figure.
        sa.readChars += output.length;
        if (!sa.readCharsByTool) sa.readCharsByTool = {};
        sa.readCharsByTool[toolName] = (sa.readCharsByTool[toolName] || 0) + output.length;
        sa.toolLog.push({ tool: toolName, desc: actionDesc, error: isError, outChars: output.length });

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
        const cap = getMaxImagesPerCall();
        const cappedImages = images.length ? images.slice(0, cap) : null;
        // Surface a per-call cap drop in the model-readable output: previously
        // this was silent, so the subagent saw "Full image … shown below" for
        // the first N and had no indication the rest were dropped by the cap.
        let modelOutput = output;
        if (cappedImages && images.length > cappedImages.length) {
            const dropped = images.slice(cappedImages.length);
            const names = dropped.slice(0, 8).map(it => it.label || '(unnamed image)').join(', ');
            const more = dropped.length > 8 ? ` (+${dropped.length - 8} more)` : '';
            modelOutput += `\n[note: subagent per-call image cap of ${cap} reached; only the first ${cappedImages.length} of ${images.length} image(s) were sent. Not shown: ${names}${more}. Re-run the tool with fewer images to see the rest.]`;
        }

        window.subagentsUI?.onSubagentToolDone?.(sa, turnGroupEl, runningBoxEl, {
            toolName,
            args,
            output: modelOutput,
            displayHtml: result.displayHtml || null,
            summary: result.summary || (isError ? window.summarizeToolError?.(output) : null),
            isError,
            images: cappedImages
        });

        return { call, output: modelOutput, images: cappedImages };
    } catch (err) {
        const errMsg = `ERROR: Tool "${toolName}" failed: ${err?.message || String(err)}`;
        sa.toolCallCount++;
        sa.errorResultCount = (sa.errorResultCount || 0) + 1;
        sa.toolLog.push({ tool: toolName, desc: actionDesc, error: true, outChars: errMsg.length });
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

// Absorb one model turn's usage into the subagent record. Billed tokens come from the
// provider; when a provider reports nothing we fall back to the repo's chars/4 ratio
// (prompt_compression.js estimateStringTokens / estimateMessagesTokens) and MARK it, so a
// character count is never rendered as if it were a measured token count.
function _absorbTurnUsage(sa, streamRes, estPromptTokens) {
    const produced = streamRes
        ? String(streamRes.content || '').length + String(streamRes.reasoning || '').length
        : 0;
    sa.modelChars += produced;

    const u = streamRes?.usage || {};
    const p = Number(u.prompt_tokens) || 0;
    const c = Number(u.completion_tokens) || 0;
    const t = Number(u.total_tokens) || (p + c);

    if (streamRes?.usageReported && t > 0) {
        sa.usage.prompt_tokens += p;
        sa.usage.completion_tokens += c;
        sa.usage.total_tokens += t;
        // The per-turn prompt — not the cross-turn sum — is the real context footprint.
        sa.peakPromptTokens = Math.max(sa.peakPromptTokens, p);
        if (streamRes.requestChars) {
            sa.peakRequestChars = Math.max(sa.peakRequestChars, Number(streamRes.requestChars) || 0);
        }
        sa.usageSrc.reportedTurns++;
    } else {
        const estIn = Number(estPromptTokens) || 0;
        const estOut = typeof window.estimateStringTokens === 'function'
            ? window.estimateStringTokens(produced)
            : Math.round(produced / 4);
        sa.estimatedTokens += estIn + estOut;
        sa.usageSrc.estimatedTurns++;
        sa.peakRequestChars = Math.max(sa.peakRequestChars, estIn * 4);
    }

    sa._turnUsageSnapshot = null;
    sa._liveTurnUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
}

// --- context-pressure guard -------------------------------------------------------------
// Two pressure axes, combined exactly the way the parent's own meter does
// (prompt_compression.js updateTokenStatus: meterPct = max(pct, charPct)) — for this
// harness the real ceiling is often llm_client.js's character cap, not the token window.

function _charLimitFor(sa) {
    return typeof window.getRequestCharLimit === 'function'
        ? (Number(window.getRequestCharLimit(sa.modelEntry?.providerName, sa.modelEntry?.model)) || 0)
        : 0;
}

// Current serialized footprint of the transcript that is about to be sent. Unlike
// peakRequestChars (a historical max), this shrinks as results are elided, which is what
// lets the guard stop trimming once it has hit its target.
function _liveRequestChars(sa) {
    let total = 0;
    for (const m of (sa.messages || [])) {
        if (!m) continue;
        if (typeof m.content === 'string') total += m.content.length;
        else if (Array.isArray(m.content)) {
            for (const p of m.content) {
                if (p && typeof p.text === 'string') total += p.text.length;
                else if (p && p.image_url?.url) total += String(p.image_url.url).length;
            }
        }
        if (Array.isArray(m.tool_calls)) {
            for (const tc of m.tool_calls) total += String(tc?.function?.arguments || '').length;
        }
    }
    return total;
}

function _pressureFromChars(sa, chars) {
    const cw = Number(sa.modelEntry?.contextWindow) || 0;
    const tokPct = cw > 0 ? (Math.round(chars / 4) / cw) : 0;
    const charLimit = _charLimitFor(sa);
    const charPct = charLimit > 0 ? (chars / charLimit) : 0;
    return Math.max(tokPct, charPct);
}

// Pressure RIGHT NOW, measured off the transcript that would be sent next. Deliberately not
// the peak: a peak never comes down, so a run that had just elided its way back under the
// window would keep being told 'critical' and wrap up early for no reason. Peak figures stay
// where they belong — the billed/tooltip summary in _usageSummary.
function _contextPressure(sa) {
    return _pressureFromChars(sa, _liveRequestChars(sa));
}

// Shrink stale tool payloads IN PLACE. Nothing is ever removed from sa.messages, so a
// tool_calls entry can never lose its matching tool result and repairToolBlocks /
// sanitizeMessages never have to synthesize one mid-run. The initial brief, every
// assistant message, and the newest N tool results are never touched; a short head
// preview plus a re-run hint survives so the model knows what it dropped and how to
// get it back.
function _applyContextGuard(sa, keepRecent = SUBAGENT_CONTEXT_KEEP_RECENT_TOOLS,
                           projectedChars = 0, target = SUBAGENT_CONTEXT_GUARD_TARGET) {
    const toolIdxs = [];
    (sa.messages || []).forEach((m, i) => { if (m && m.role === 'tool') toolIdxs.push(i); });
    if (toolIdxs.length <= keepRecent) return 0;
    const eligible = toolIdxs.slice(0, toolIdxs.length - keepRecent);

    // The proactive caller passes its own token estimate (×4) so the trigger and the stop
    // target are judged on the same scale — the estimator carries per-message overhead that a
    // raw character walk does not. Taking the max keeps the basis monotone as we elide.
    let live = Math.max(_liveRequestChars(sa), Number(projectedChars) || 0);
    let elided = 0;
    for (const i of eligible) {
        // Tested BEFORE eliding, and against the live transcript rather than a peak: peaks
        // never come down, so a post-hoc test on a peak would trim every eligible result,
        // and a post-hoc test on the live size costs one needless stub on every later call.
        if (_pressureFromChars(sa, Math.max(0, live)) < target) break;
        const m = sa.messages[i];
        const text = typeof m.content === 'string' ? m.content : '';
        if (text.length < SUBAGENT_CONTEXT_MIN_ELIDE_CHARS || text.startsWith('[elided')) continue;
        const head = text.slice(0, SUBAGENT_CONTEXT_HEAD_PREVIEW).replace(/\s+/g, ' ').trim();
        const stub = `[elided ~${_fmtChars(text.length)} from ${m.name || 'tool'}: results trimmed to fit context. ` +
                     `Start was: "${head}…" — re-run the tool if you still need this.]`;
        live -= (text.length - stub.length);
        m.content = stub;
        elided++;
    }
    if (elided) sa._pressureElided = (sa._pressureElided || 0) + elided;
    return elided;
}

// --- budget telemetry -------------------------------------------------------------------
// Coarse buckets, not percentages: the repo's own provenance discipline (_usageSummary,
// and the report caveat) refuses to present a chars/4 guess as a measurement.
function _contextBucket(sa) {
    const p = _contextPressure(sa);
    return p >= 0.85 ? 'critical' : p >= 0.65 ? 'high' : p >= 0.40 ? 'moderate' : 'low';
}

// Deliberately excludes usage.total_tokens: that figure is cumulative BILLED tokens summed
// across every turn (each of which re-sends most of the same content), so it says nothing
// about headroom and regularly exceeds the model's context window.
function _budgetLine(sa, turn, mode) {
    if (mode === 'off') return '';
    if (turn < Math.ceil(sa.maxTurns * 0.5) && mode === 'turns') return '';
    const parts = [`turn ${turn}/${sa.maxTurns}`];
    if (mode === 'full') {
        const b = _contextBucket(sa);
        parts.push(`context ${b}`);
        if (b === 'high' || b === 'critical') parts.push('converge: confirm your main findings and start writing');
    } else if (turn >= sa.maxTurns - 3) {
        parts.push('start converging');
    }
    return `\n\n[budget: ${parts.join(' · ')}]`;
}

// The timeout fallback asserts a timeout happened, so error/cancel paths cannot quote it
// verbatim. This is the same salvage with neutral wording: real prose first, then whatever
// tool activity was recorded, then nothing — in that order, never inventing more.
function _salvageNotes(sa) {
    const prose = (sa.lastAssistantText || '').trim();
    if (prose) return prose;
    if (sa.toolLog && sa.toolLog.length) {
        const recent = sa.toolLog.slice(-12)
            .map(it => `- ${it.tool}: ${it.desc}${it.error ? ' (error)' : ''}`).join('\n');
        return `No synthesis was produced. Recent tool activity:\n${recent}`;
    }
    return '';
}

// A cancelled run's provisional one-line reason is never the interesting part; upgrade it
// with whatever the transcript actually holds.
function _salvageCancelSummary(sa) {
    const reason = sa.cancelReason || 'Cancelled';
    if (sa.summary && !sa._isDefaultSummary) return sa.summary;
    const notes = _salvageNotes(sa);
    if (!notes) return `[${reason}] No findings were collected before the run ended.`;
    return `[${reason}] Salvaged partial findings below.\n\n${notes}`;
}

// A deliverable terminal state. 'cancelled' only counts when the caller opted in, so bulk
// aborts (parent stop, workspace close) stay as silent as they always were.
function _isDeliverableStatus(sa) {
    return sa.status === 'done' || sa.status === 'error' || sa.status === 'timeout'
        || (sa.status === 'cancelled' && sa.deliverPartial === true);
}

// True when a provider rejection reads as a context/character overflow rather than a real
// fault. These arrive as non-retryable 400s (see llm_client.js LLM_RETRYABLE_STATUSES), so
// without them the whole run is lost to a message that a trim would have cured.
function _contextOverflowish(err) {
    if (Number(err?.status) === 413) return true;
    return SUBAGENT_CONTEXT_OVERFLOW_RE.test(String(err?.message || err || ''));
}

// Trim and give the same turn one more chance. Previously an overflow was terminal: the
// request never entered llm_client.js's retry set, so a long exploration ended as
// 'Subagent request too large' with fourteen turns of findings thrown away.
function _recoverContextOverflow(sa, err) {
    if (getSubagentContextGuard() === 'off') return false;
    if (sa.abortCtrl.signal.aborted || sa._timedOut) return false;
    // Only a failed REQUEST is recoverable. Once the assistant message (or any tool result)
    // has landed, replaying the turn would duplicate it and orphan a tool_call_id.
    if (sa._turnDispatched) return false;
    if ((sa._pressureRetries || 0) >= SUBAGENT_CONTEXT_PRESSURE_RETRIES) return false;
    if (!_contextOverflowish(err)) return false;
    sa._pressureRetries = (sa._pressureRetries || 0) + 1;
    const keep = Math.max(2, SUBAGENT_CONTEXT_KEEP_RECENT_TOOLS - sa._pressureRetries * 2);
    const n = _applyContextGuard(sa, keep, 0, SUBAGENT_CONTEXT_GUARD_RETRY_TARGET);
    if (n <= 0) return false;
    sa.lastActivity = `Context overflow — elided ${n} result(s), retrying turn (${sa._pressureRetries}/${SUBAGENT_CONTEXT_PRESSURE_RETRIES})`;
    sa.messages.push({
        role: 'user',
        content: 'Context was trimmed to fit the model window: older tool results were replaced with short stubs. Re-derive anything you still need, then continue. Prioritize finishing your report.'
    });
    return true;
}

// One model turn: project the outgoing transcript, stream, bill it, record the assistant
// message, then dispatch tools. Returns an instruction for the driver loop:
//   'done'     — final report captured on sa.summary; nothing further to run
//   'continue' — go on to the next turn
//   'grace'    — the wrap-up turn stalled; driver grants one synthesis-only turn
//   'break'    — leave the loop and fall through to the terminal-state block
// Throws propagate to the loop's catch, which owns terminal states (and overflow retries).
async function _runSubagentTurn(sa, turn, ctx) {
    const { availableTools, allowedToolMap, systemPrompt, emitProgress, graceTurns } = ctx;

    sa.turn = turn;
    // The wrap-up turn is the last turn the model sees, which with grace is maxTurns+graceTurns.
    const isWrapUpTurn = (turn === sa.maxTurns + graceTurns);
    sa.lastActivity = isWrapUpTurn
        ? `Turn ${turn}/${sa.maxTurns + graceTurns}: synthesizing final report…`
        : `Turn ${turn}/${sa.maxTurns + graceTurns}: thinking…`;
    sa._liveTurnUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    sa._turnUsageSnapshot = null;
    // Set the moment anything is appended for this turn. The overflow retry in the driver
    // replays the turn number, which is only sound while nothing has been appended.
    sa._turnDispatched = false;

    const turnUi = window.subagentsUI?.onSubagentTurnStart?.(sa, turn) || null;
    _notifySubagentState(sa);
    emitProgress(`${sa.profile} #${sa.seq}: turn ${turn}/${sa.maxTurns + graceTurns} (${sa.toolCallCount} tools)`);

    const projectOutgoing = () => {
        if (sa.modelEntry.hasVision && typeof window.limitImagesInMessages === 'function') {
            return window.limitImagesInMessages(sa.messages, getMaxImagesInContext(), { exact: true });
        }
        if (!sa.modelEntry.hasVision && typeof window.stripImagesFromMessages === 'function') {
            return window.stripImagesFromMessages(sa.messages);
        }
        return sa.messages;
    };
    const estimatePrompt = (msgs) => {
        if (typeof window.estimateMessagesTokens !== 'function') return 0;
        return window.estimateMessagesTokens(msgs) + (typeof window.estimateStringTokens === 'function'
            ? window.estimateStringTokens(systemPrompt)
            : Math.round(String(systemPrompt).length / 4));
    };

    let outgoing = projectOutgoing();
    // Fallback prompt estimate, computed from the exact array about to be sent.
    // Only used if the provider reports no usage for this turn; it also leads
    // peakPromptTokens by one turn, which is what makes the guard below proactive.
    let estPromptTokens = estimatePrompt(outgoing);

    if (getSubagentContextGuard() !== 'off' && estPromptTokens > 0) {
        const cw = Number(sa.modelEntry?.contextWindow) || 0;
        const charLimit = _charLimitFor(sa);
        const projected = Math.max(
            cw > 0 ? estPromptTokens / cw : 0,
            charLimit > 0 ? ((estPromptTokens * 4) / charLimit) : 0
        );
        if (projected >= SUBAGENT_CONTEXT_GUARD_TRIGGER) {
            const n = _applyContextGuard(sa, SUBAGENT_CONTEXT_KEEP_RECENT_TOOLS, estPromptTokens * 4);
            if (n > 0) {
                sa.lastActivity = `Context pressure high — elided ${n} stale tool result${n === 1 ? '' : 's'}`;
                outgoing = projectOutgoing();
                estPromptTokens = estimatePrompt(outgoing);
            }
        }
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
            // Keep a snapshot too: if the stream dies mid-turn the provider's
            // figures would otherwise be lost and the run would under-report.
            sa._turnUsageSnapshot = u;
            window.subagentsUI?.onSubagentStatus?.(sa);
        },
        onRetry: ({ attempt, maxRetries, reason }) => {
            sa.lastActivity = `Retrying (${attempt}/${maxRetries}): ${reason}`;
            window.subagentsUI?.onSubagentStatus?.(sa);
            emitProgress(`${sa.profile} #${sa.seq}: retrying (${attempt}/${maxRetries})…`);
        }
    });

    _absorbTurnUsage(sa, streamRes, estPromptTokens);

    window.subagentsUI?.onSubagentTurnStreamEnd?.(sa, turnUi, streamRes);

    const assistantText = (streamRes.content || '').trim();
    if (assistantText) sa.lastAssistantText = assistantText;
    const toolCalls = Array.isArray(streamRes.toolCalls) ? streamRes.toolCalls : [];

    sa._turnDispatched = true;
    sa.messages.push({
        role: 'assistant',
        content: streamRes.content || null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {})
    });

    // A 'length' cut is not a finished report. The parent loop recovers this the same way
    // (task_runner.js); without it a mid-sentence fragment is delivered as a complete report.
    // Bounded by SUBAGENT_LENGTH_CONTINUES_MAX so a provider that always truncates cannot
    // consume the whole run on continuations.
    if (streamRes.finishReason === 'length' && !toolCalls.length
        && sa._lengthContinues < SUBAGENT_LENGTH_CONTINUES_MAX && turn < sa.maxTurns) {
        sa._lengthContinues++;
        // Keep the fragment. `assistantText` on the next turn holds ONLY that turn's output,
        // so without this the finished report would be the continuation alone — the second
        // half of a document, with the first half silently dropped.
        if (assistantText) (sa._reportParts = sa._reportParts || []).push(assistantText);
        sa.lastActivity = `Report truncated at token limit — continuing (${sa._lengthContinues}/${SUBAGENT_LENGTH_CONTINUES_MAX})`;
        sa.messages.push({
            role: 'user',
            content: 'Your previous response was cut off at the token limit. Continue your report exactly from where it stopped. Do not repeat what you already wrote; do not call any more tools.'
        });
        return { action: 'continue' };
    }

    if (toolCalls.length === 0) {
        sa.status = 'done';
        // Join with nothing: the continuation prompt asks the model to resume mid-sentence, so
        // the segments are one document, not paragraphs to be spaced.
        const parts = (sa._reportParts || []).concat([assistantText]).filter(Boolean);
        const body = parts.join('') || '(Subagent completed without a text report.)';
        let tail = '';
        if (sa._lengthContinues) {
            tail += `\n\n(note: report was reassembled after ${sa._lengthContinues} token-limit truncation${sa._lengthContinues === 1 ? '' : 's'})`;
        }
        // Cut off on a turn where no continuation is available (out of turns, or the bound
        // already spent). Say so — a half sentence must not read as a finished report.
        if (streamRes.finishReason === 'length') {
            sa._finalTruncated = true;
            tail += '\n\n(warning: this report is cut off mid-way — the model hit its output limit and could not continue.)';
        }
        sa.summary = body + tail;
        sa.lastActivity = 'Completed';
        return { action: 'done' };
    }

    // The final turn ships no tools, so any tool call here is the model stalling. Executing
    // it (old behaviour) spent the turn on a "not in your granted toolset" error and then
    // fell through to a fragment of earlier chatter. Answer every call (pairing preserved),
    // grant one synthesis-only turn, and demand prose.
    if (isWrapUpTurn && toolCalls.length) {
        for (const call of toolCalls) {
            sa.messages.push({
                role: 'tool',
                tool_call_id: call.id,
                name: call.function?.name,
                content: 'ERROR: Tools are unavailable on the final turn. Your exploration budget is exhausted. Write your complete report now as plain text.'
            });
        }
        if (graceTurns < SUBAGENT_WRAPUP_GRACE) {
            sa.lastActivity = `Turn ${turn}: tools withheld — granting one synthesis-only turn`;
            return { action: 'grace' };
        }
        sa.incomplete = true;
        return { action: 'break' };
    }

    const turnGroupEl = window.subagentsUI?.onSubagentToolGroupStart?.(sa, turnUi, toolCalls.length) || null;
    emitProgress(`${sa.profile} #${sa.seq}: turn ${turn}/${sa.maxTurns + graceTurns} — running ${toolCalls.length} tool${toolCalls.length === 1 ? '' : 's'}…`);

    const outcomes = await Promise.all(
        toolCalls.map(call => _executeSubagentToolCall(sa, call, allowedToolMap, turnGroupEl))
    );

    // One budget line per turn, on the LAST result only: the model reads it as harness
    // telemetry rather than as part of the tool's output, and one line costs ~8 tokens.
    const nudgeMode = getBudgetNudgeMode();
    const pendingImageParts = [];
    for (let i = 0; i < outcomes.length; i++) {
        const outcome = outcomes[i];
        let content = outcome.output;
        if (nudgeMode !== 'off' && i === outcomes.length - 1) content += _budgetLine(sa, turn, nudgeMode);
        sa.messages.push({
            role: 'tool',
            tool_call_id: outcome.call.id,
            name: outcome.call.function.name,
            content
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

    if (sa.abortCtrl.signal.aborted) return { action: 'break' };

    // Keyed to the ORIGINAL budget's penultimate turn, so it fires exactly once whether or
    // not a grace turn was granted.
    if (turn === sa.maxTurns - 1) {
        sa.messages.push({
            role: 'user',
            content: 'You have reached your turn budget. Do not call any more tools; synthesize everything you have learned so far into your final report.'
        });
    }

    return { action: 'continue' };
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

        const availableTools = getToolsForSubagent(sa.profile, !!sa.modelEntry.hasVision, sa.extraTools);
        const allowedToolMap = new Map();
        for (const t of availableTools) {
            if (t?.function?.name) allowedToolMap.set(t.function.name, t);
        }

        // maxTurns is frozen per record (createSubagentRecord), so stating it once here is
        // stable for the whole run and costs nothing after turn 1.
        const systemPrompt = buildSubagentSystemPrompt(sa.profile, sa.scope, availableTools, sa.maxTurns);
        const userParts = [`Task:\n${sa.task}`];
        if (sa.scope) userParts.push(`Scope:\n${sa.scope}`);
        if (sa.rationale) userParts.push(`Context / Rationale:\n${sa.rationale}`);
        sa.messages.push({ role: 'user', content: userParts.join('\n\n') });

        // The turn budget is not a hard stop. A run that reaches maxTurns still owes the
        // parent a report, so a withheld-tools turn buys one grace turn of pure prose
        // (SUBAGENT_WRAPUP_GRACE) before the fall-through below labels the result incomplete.
        let turn = 0;
        let graceTurns = 0;
        while (turn < sa.maxTurns + graceTurns) {
            if (sa.abortCtrl.signal.aborted) break;
            turn++;
            try {
                const r = await _runSubagentTurn(sa, turn, {
                    availableTools, allowedToolMap, systemPrompt, emitProgress, graceTurns
                });
                if (r.action === 'done') return sa;
                if (r.action === 'grace') { graceTurns++; continue; }
                if (r.action === 'break') break;
            } catch (err) {
                // An overflow is the one provider error a trim can cure mid-run; everything
                // else (and every repeat overflow) goes to the terminal handling below.
                // Nothing was appended to sa.messages before the request went out, so the
                // transcript is exactly as it was at the top of this turn: decrementing reuses
                // the turn number and sa.turn stays truthful in the report meta.
                if (_recoverContextOverflow(sa, err)) {
                    turn--;
                    continue;
                }
                throw err;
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
            // Timeout salvages; cancel used to throw the same transcript away.
            sa.summary = _salvageCancelSummary(sa);
        } else if (sa.status !== 'done') {
            sa.status = 'done';
            sa.lastActivity = 'Completed';
            // lastAssistantText may be mid-exploration prose, not a report. Keep status
            // 'done' (the queue and delivery gates branch on it) but say so out loud.
            sa.incomplete = true;
            sa.summary = sa.lastAssistantText || _salvageNotes(sa)
                || '(No report was produced — the turn budget ran out before any synthesis.)';
        }
        return sa;
    } catch (err) {
        // Bill whatever the provider reported before the abort/timeout/error. Pass 0 for the
        // prompt estimate: it is already inside the reported figure, and if nothing was
        // reported there is nothing to absorb.
        if (sa._turnUsageSnapshot) {
            _absorbTurnUsage(sa, { usage: sa._turnUsageSnapshot, usageReported: true }, 0);
        }
        if (sa._timedOut) {
            const elapsedSec = Math.round((Date.now() - (sa.startedAt || sa.createdAt)) / 1000);
            sa.status = 'timeout';
            sa.lastActivity = `Timed out after ${elapsedSec}s`;
            sa.summary = `[Timed out after ${elapsedSec}s — partial findings]\n\n${_buildTimeoutFallbackSummary(sa)}`;
        } else if ((err && err.name === 'AbortError') || sa.abortCtrl.signal.aborted) {
            sa.status = 'cancelled';
            sa.lastActivity = 'Cancelled';
            sa.summary = _salvageCancelSummary(sa);
        } else {
            sa.status = 'error';
            sa.error = err?.message || String(err);
            sa.lastActivity = `Error: ${sa.error}`;
            // A bare error string destroyed whatever the run had learned. Lead with the
            // failure, then hand over the partial findings.
            const notes = _salvageNotes(sa);
            sa.summary = `[Subagent failed: ${sa.error}]` +
                (notes ? `\n\nSalvaged partial findings:\n${notes}` : '\n\nNo findings were collected before the failure.');
        }
        return sa;
    } finally {
        // `return await` (not a fire-and-forget call): wait/auto-wake and the sync caller
        // must see the run only after persistence has settled, so a delivered report
        // never points at a not-yet-written file. _finalizeSubagent never throws.
        return await _finalizeSubagent(sa);
    }
}

// Single terminal chokepoint for every exit path (done, error, timeout, cancel, and the
// cancelled-before-starting early return, which flows through the finally above).
// Order matters: the slot is released before persisting so a slow disk write does not
// throttle the concurrency queue, and completion is resolved only after persist settles.
async function _finalizeSubagent(sa) {
    if (sa.wallClockTimerId !== null) {
        clearTimeout(sa.wallClockTimerId);
        sa.wallClockTimerId = null;
    }
    sa.endedAt = Date.now();
    _releaseSlot(sa);
    try {
        window.terminateWorkerPool?.(`subagent:${sa.id}`, { reason: 'Subagent finished', failPending: true });
    } catch (_) {}
    try {
        window.cancelPendingPermissionsForSubagent?.(sa.id, 'Subagent ended');
    } catch (_) {}
    // Persist against the captured record object, never a _subagents re-lookup:
    // clearSubagentsForSession/clearAllSubagents delete records synchronously before the
    // loop unwinds. turn === 0 means the run never got a slot — no signal, no file.
    // The write is raced against a timeout so a hung handle write cannot wedge wait or
    // auto-wake; the writer itself never throws and sets the positive flag only after
    // the report write succeeds.
    if (sa.isCriticPanel) {
        sa.summary = buildSubagentReportBody(sa);
        sa.incomplete = sa.criticMembers?.some(m => m.incomplete || m.status !== 'done') || false;
    }
    if ((sa.isCriticPanel || (sa.turn || 0) > 0) && window.subagentsPersist?.persistSubagentRun) {
        try {
            let timer;
            await Promise.race([
                Promise.resolve(window.subagentsPersist.persistSubagentRun(sa)).catch((e) => {
                    sa._logPersistError = e?.message || String(e);
                }),
                new Promise((resolve) => { timer = setTimeout(resolve, 1500); })
            ]);
            clearTimeout(timer);
        } catch (_) { /* persistence must never fail the run */ }
    }
    sa.resolveCompletion(sa);
    _notifySubagentState(sa);
    if (sa.isCriticPanel) {
        for (const member of (sa.criticMembers || [])) _notifySubagentState(member);
    }
    return sa;
}

function _cancelCriticPanel(panel, reason, opts = {}) {
    if (!panel || !isSubagentActiveStatus(panel.status)) return false;
    panel.cancelReason = reason;
    panel.summary = reason;
    panel._isDefaultSummary = true;
    if (opts.deliverPartial) panel.deliverPartial = true;
    else {
        panel.deliveredToParent = true;
        _removePendingCompletion(panel.parentSessionId, panel.id);
    }
    try { panel.abortCtrl.abort(); } catch (_) {}
    // Abort every member, including queued members that have not acquired a critic slot.
    // Their loop/finalizer path then records an explicit cancelled section.
    for (const member of (panel.criticMembers || [])) {
        if (isSubagentActiveStatus(member.status)) {
            cancelSubagent(member.id, reason, { deliverPartial: true, checkWake: false, fromCriticPanel: true });
        }
    }
    window.cancelPendingPermissionsForSubagent?.(panel.id, reason);
    window.terminateWorkerPool?.(`subagent:${panel.id}`, { reason, aborted: true });
    if (opts.checkWake !== false && panel.isAsync) {
        setTimeout(() => _maybeTriggerAutoWake(panel.parentSessionId), 0);
    }
    return true;
}

function cancelSubagent(id, reason = 'Cancelled by user', opts = {}) {
    const sa = _subagents.get(id);
    if (!sa) return false;
    if (sa.isCriticPanel) return _cancelCriticPanel(sa, reason, opts);
    if (sa.isCriticMember && !opts.fromCriticPanel) {
        const panel = sa.criticPanelId ? _subagents.get(sa.criticPanelId) : null;
        if (panel && isSubagentActiveStatus(panel.status)) {
            // Cancelling the panel is the only supported operation for a member: it also
            // stops queued siblings and active nested investigators.
            return _cancelCriticPanel(panel, reason, opts);
        }
    }
    if (!isSubagentActiveStatus(sa.status)) return false;
    sa.cancelReason = reason;
    // Provisional: the loop's cancel branch upgrades this with whatever the transcript holds.
    sa.summary = reason;
    sa._isDefaultSummary = true;
    if (opts.deliverPartial) {
        // The parent cancelled deliberately and wants the findings, so let the cancelled
        // record through the completion gate instead of discarding it.
        sa.deliverPartial = true;
    } else {
        sa.deliveredToParent = true;
        _removePendingCompletion(sa.parentSessionId, sa.id);
    }
    try { sa.abortCtrl.abort(); } catch (_) {}
    window.cancelPendingPermissionsForSubagent?.(sa.id, reason);
    window.terminateWorkerPool?.(`subagent:${sa.id}`, { reason, aborted: true });
    if (opts.checkWake !== false && sa.isAsync) {
        setTimeout(() => _maybeTriggerAutoWake(sa.parentSessionId), 0);
    }
    return true;
}

function abortSubagentsForSession(sessionId, reason = 'Generation stopped') {
    let count = 0;
    _pendingCompletionsBySession.delete(sessionId);
    for (const sa of _subagents.values()) {
        if (sa.parentSessionId !== sessionId) continue;
        if (!_isTopLevelSubagent(sa)) continue;
        if (isSubagentActiveStatus(sa.status)) {
            cancelSubagent(sa.id, reason, { checkWake: false });
            count++;
        }
    }
    window.subagentsUI?.updateStatusBarPill?.();
    return count;
}

function abortAllSubagents(reason = 'Workspace closed') {
    let count = 0;
    _pendingCompletionsBySession.clear();
    for (const sa of _subagents.values()) {
        if (!_isTopLevelSubagent(sa)) continue;
        if (isSubagentActiveStatus(sa.status)) {
            cancelSubagent(sa.id, reason, { checkWake: false });
            count++;
        }
    }
    window.subagentsUI?.updateStatusBarPill?.();
    return count;
}

function clearSubagentsForSession(sessionId, reason = 'Session cleared') {
    abortSubagentsForSession(sessionId, reason);
    _pendingCompletionsBySession.delete(sessionId);
    _wakeInFlightBySession.delete(sessionId);
    for (const [id, sa] of [..._subagents.entries()]) {
        if (sa.parentSessionId !== sessionId) continue;
        window.subagentsUI?.disposeSubagentView?.(id);
        _subagents.delete(id);
    }
    window.subagentsUI?.updateStatusBarPill?.();
}

function clearAllSubagents(reason = 'Workspace closed') {
    abortAllSubagents(reason);
    _pendingCompletionsBySession.clear();
    _wakeInFlightBySession.clear();
    for (const id of [..._subagents.keys()]) {
        window.subagentsUI?.disposeSubagentView?.(id);
        _subagents.delete(id);
    }
    window.subagentsUI?.updateStatusBarPill?.();
}

function _formatStatusLine(sa) {
    const elapsedMs = (sa.endedAt || Date.now()) - (sa.startedAt || sa.createdAt || Date.now());
    const u = _usageSummary(sa);
    // This string is read by the parent model: `~`/`(est.)` must survive into tool output.
    return `- ${sa.id} (${sa.profile} #${sa.seq}): status=${sa.status}, turn=${sa.turn}/${sa.maxTurns}, ${u.tools}, tokens=${u.label}, read=${_fmtChars(sa.readChars || 0)}, elapsed=${_formatElapsed(elapsedMs)}${sa.lastActivity ? `, activity="${sa.lastActivity}"` : ''}`;
}

function _handleStatusAction(args, sid) {
    const targetId = typeof args.subagent_id === 'string' ? args.subagent_id.trim() : '';
    let targets;
    if (targetId) {
        const sa = _subagents.get(targetId);
        if (!sa || sa.parentSessionId !== sid) {
            const msg = `ERROR: Subagent "${targetId}" was not found in this session.`;
            return { output: msg, summary: window.summarizeToolError?.(msg) || 'not found' };
        }
        targets = [sa];
    } else {
        targets = getAllSubagents(sid);
    }

    if (!targets.length) {
        return { output: 'No subagents have been launched in this session.', summary: '0 subagents' };
    }

    const lines = [`Subagent status (${targets.length}):`, ...targets.map(_formatStatusLine)];
    const completedReports = [];
    for (const sa of targets) {
        if (!isSubagentActiveStatus(sa.status)) {
            if (!sa.deliveredToParent && !sa.isCriticMember && !sa.isNestedInvestigator) {
                sa.deliveredToParent = true;
                _removePendingCompletion(sid, sa.id);
                _recordSubagentUsageOnParentGen(sa);
            }
            if (targetId || sa.status === 'done' || sa.status === 'timeout' || sa.status === 'error') {
                completedReports.push(formatSubagentReport(sa));
            }
        }
    }
    window.subagentsUI?.updateStatusBarPill?.();

    if (completedReports.length) {
        lines.push('', ...completedReports);
    }

    const runningCount = targets.filter(s => isSubagentActiveStatus(s.status)).length;
    const summaryLabel = targetId
        ? `${targets[0].id} · ${targets[0].status}`
        : `${targets.length} subagent${targets.length === 1 ? '' : 's'} (${runningCount} active)`;
    const displayHtml = targets.length === 1 ? buildParentCardHtml(targets[0]) : null;
    return { output: lines.join('\n'), displayHtml, summary: summaryLabel };
}

async function _handleWaitAction(args, sid, runningBox) {
    const rawIds = Array.isArray(args.subagent_ids)
        ? args.subagent_ids.map(x => String(x || '').trim()).filter(Boolean)
        : (typeof args.subagent_id === 'string' && args.subagent_id.trim() ? [args.subagent_id.trim()] : []);

    let targets = [];
    if (rawIds.length > 0) {
        const missing = [];
        for (const id of rawIds) {
            const sa = _subagents.get(id);
            if (!sa || sa.parentSessionId !== sid) missing.push(id);
            else targets.push(sa);
        }
        if (missing.length) {
            const msg = `ERROR: Unknown subagent ID(s) for this session: ${missing.join(', ')}.`;
            return { output: msg, summary: window.summarizeToolError?.(msg) || 'unknown id' };
        }
    } else {
        const all = getAllSubagents(sid).filter(sa => sa.isAsync);
        const active = all.filter(sa => isSubagentActiveStatus(sa.status));
        const undeliveredDone = all.filter(sa => !isSubagentActiveStatus(sa.status) && !sa.deliveredToParent);
        targets = [...undeliveredDone, ...active];
    }

    if (!targets.length) {
        return { output: 'No running or undelivered background subagents to wait for.', summary: 'nothing to wait for' };
    }

    const waitFor = (typeof args.wait_for === 'string' && args.wait_for.trim().toLowerCase() === 'any') ? 'any' : 'all';
    const rawTimeout = Number(args.timeout_sec);
    const timeoutSec = (Number.isFinite(rawTimeout) && rawTimeout > 0)
        ? Math.min(Math.max(Math.round(rawTimeout), 5), 600)
        : 180;

    const alreadyDone = targets.filter(sa => !isSubagentActiveStatus(sa.status));
    const stillActive = targets.filter(sa => isSubagentActiveStatus(sa.status));

    let timedOut = false;
    let aborted = false;

    const needsWait = stillActive.length > 0 && !(waitFor === 'any' && alreadyDone.length > 0);
    if (needsWait) {
        if (runningBox && runningBox.isConnected) {
            const sumEl = runningBox.querySelector('.tool-summary');
            if (sumEl) {
                sumEl.textContent = `Waiting (${waitFor}) for ${stillActive.map(s => s.id).join(', ')}…`;
            }
        }

        const parentGen = typeof window.getGenState === 'function' ? window.getGenState(sid) : null;
        const parentSignal = parentGen?.activeController?.signal || null;

        let timerId = null;
        let onParentAbort = null;
        const waitPromise = waitFor === 'any'
            ? Promise.race(stillActive.map(sa => sa.completionPromise))
            : Promise.all(stillActive.map(sa => sa.completionPromise));

        const raceList = [waitPromise];
        raceList.push(new Promise(res => {
            timerId = setTimeout(() => { timedOut = true; res('timeout'); }, timeoutSec * 1000);
        }));
        if (parentSignal) {
            if (parentSignal.aborted) {
                aborted = true;
            } else {
                raceList.push(new Promise(res => {
                    onParentAbort = () => { aborted = true; res('abort'); };
                    parentSignal.addEventListener('abort', onParentAbort, { once: true });
                }));
            }
        }

        try {
            if (!aborted) await Promise.race(raceList);
        } finally {
            if (timerId !== null) clearTimeout(timerId);
            if (parentSignal && onParentAbort) {
                try { parentSignal.removeEventListener('abort', onParentAbort); } catch (_) {}
            }
        }
    }

    if (aborted) {
        return { output: 'ERROR: Wait aborted because parent generation stopped.', summary: 'wait aborted' };
    }

    const finishedNow = targets.filter(sa => !isSubagentActiveStatus(sa.status));
    const pendingNow = targets.filter(sa => isSubagentActiveStatus(sa.status));

    for (const sa of finishedNow) {
        if (!sa.isCriticMember && !sa.isNestedInvestigator) {
            sa.deliveredToParent = true;
            _removePendingCompletion(sid, sa.id);
            _recordSubagentUsageOnParentGen(sa);
        }
    }
    window.subagentsUI?.updateStatusBarPill?.();

    const sections = [];
    if (timedOut) {
        sections.push(`Wait timed out after ${timeoutSec}s (${finishedNow.length}/${targets.length} finished; ${pendingNow.length} still running).`);
    }
    if (finishedNow.length) {
        sections.push(finishedNow.map(sa => formatSubagentReport(sa)).join('\n\n---\n\n'));
    }
    if (pendingNow.length) {
        sections.push('Still running:\n' + pendingNow.map(_formatStatusLine).join('\n'));
    }

    const summaryLabel = timedOut
        ? `wait timeout (${finishedNow.length}/${targets.length} done)`
        : `${finishedNow.length} subagent${finishedNow.length === 1 ? '' : 's'} completed`;
    const displayHtml = finishedNow.length === 1 && pendingNow.length === 0
        ? buildParentCardHtml(finishedNow[0])
        : null;

    return {
        output: sections.join('\n\n') || 'No subagent updates.',
        displayHtml,
        summary: summaryLabel
    };
}

function _handleCancelAction(args, sid) {
    const targetId = typeof args.subagent_id === 'string' ? args.subagent_id.trim() : '';
    if (!targetId) {
        const msg = 'ERROR: Parameter "subagent_id" is required for action="cancel".';
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'missing subagent_id' };
    }
    const sa = _subagents.get(targetId);
    if (!sa || sa.parentSessionId !== sid) {
        const msg = `ERROR: Subagent "${targetId}" was not found in this session.`;
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'not found' };
    }
    if (!isSubagentActiveStatus(sa.status)) {
        return {
            output: `Subagent ${sa.id} (${sa.profile} #${sa.seq}) is already in terminal state "${sa.status}".`,
            displayHtml: buildParentCardHtml(sa),
            summary: `${sa.id} already ${sa.status}`
        };
    }
    // The only caller that opts into partial delivery: an explicit cancel by the parent
    // agent means "stop, but tell me what you found". Bulk aborts stay silent.
    cancelSubagent(sa.id, 'Cancelled by parent agent', { deliverPartial: true });
    return {
        output: `Cancelled subagent ${sa.id} (${sa.profile} #${sa.seq}).`,
        displayHtml: buildParentCardHtml(sa),
        summary: `cancelled ${sa.id}`
    };
}

async function _runCriticPanel(panel, onProgress = null) {
    panel.status = 'running';
    panel.startedAt = Date.now();
    panel.lastActivity = 'Starting independent critic assessments…';
    _notifySubagentState(panel);

    const runMember = async (member) => {
        if (panel.abortCtrl.signal.aborted && isSubagentActiveStatus(member.status)) {
            cancelSubagent(member.id, panel.cancelReason || 'Critic panel cancelled', {
                deliverPartial: true, checkWake: false, fromCriticPanel: true
            });
        }
        await _runSubagentLoop(member, (rec, hdr) => {
            panel.lastActivity = `${rec.id}: ${hdr}`;
            if (typeof onProgress === 'function') {
                try { onProgress(panel, hdr); } catch (_) {}
            }
        });
    };

    try {
        if (getCriticConcurrency() === 1) {
            // Await in configuration order. The critic semaphore still serializes members
            // across panels, while ordinary investigator children use the other scheduler.
            for (const member of panel.criticMembers) await runMember(member);
        } else {
            // Start all members; _acquireSlot bounds active model streams. Promise.all
            // preserves the configured member array for deterministic aggregation.
            await Promise.all(panel.criticMembers.map(runMember));
        }
    } catch (err) {
        // _runSubagentLoop handles member failures itself. This is a coordinator safeguard;
        // retain independent assessments rather than discarding the whole panel.
        panel.error = err?.message || String(err);
    }

    const members = panel.criticMembers || [];
    const sum = (key) => members.reduce((total, member) => total + (Number(member[key]) || 0), 0);
    panel.toolCallCount = sum('toolCallCount');
    panel.readChars = sum('readChars');
    panel.modelChars = sum('modelChars');
    panel.estimatedTokens = sum('estimatedTokens');
    panel.rejectedCallCount = sum('rejectedCallCount');
    panel.rejectedChars = sum('rejectedChars');
    panel.errorResultCount = sum('errorResultCount');
    panel.peakPromptTokens = members.reduce((max, member) => Math.max(max, Number(member.peakPromptTokens) || 0), 0);
    panel.peakRequestChars = members.reduce((max, member) => Math.max(max, Number(member.peakRequestChars) || 0), 0);
    panel.turn = members.reduce((sum, member) => sum + (Number(member.turn) || 0), 0);
    panel.maxTurns = members.reduce((sum, member) => sum + (Number(member.maxTurns) || 0), 0);
    for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
        panel.usage[key] = members.reduce((total, member) => total + (Number(member.usage?.[key]) || 0), 0);
    }
    panel.usageSrc.reportedTurns = members.reduce((total, member) => total + (Number(member.usageSrc?.reportedTurns) || 0), 0);
    panel.usageSrc.estimatedTurns = members.reduce((total, member) => total + (Number(member.usageSrc?.estimatedTurns) || 0), 0);

    if (panel.abortCtrl.signal.aborted) {
        panel.status = 'cancelled';
        panel.lastActivity = 'Critic panel cancelled';
    } else if (members.length && members.every(member => member.status === 'error')) {
        panel.status = 'error';
        panel.error = panel.error || 'All critic assessments failed.';
        panel.lastActivity = 'All critic assessments failed';
    } else {
        panel.status = 'done';
        panel.lastActivity = 'Critic panel complete';
    }
    panel.incomplete = members.some(member => member.incomplete || member.status !== 'done');
    panel.summary = buildSubagentReportBody(panel);
    panel.endedAt = Date.now();
    return await _finalizeSubagent(panel);
}

async function _executeCriticPanel({ args, sid, runningBox, criticModels, requested, isAsync, asyncAllowed }) {
    if (isAsync && !asyncAllowed) {
        const msg = 'ERROR: Async background subagents are disabled in Settings. Run the critic panel synchronously.';
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'async disabled' };
    }

    const panel = createSubagentRecord({
        parentSessionId: sid,
        profile: 'critic',
        task: typeof args.task === 'string' ? args.task.trim() : '',
        rationale: typeof args.rationale === 'string' ? args.rationale.trim() : '',
        scope: typeof args.scope === 'string' ? args.scope.trim() : '',
        isAsync,
        modelEntry: null,
        extraTools: requested.accepted,
        isCriticPanel: true
    });
    panel.criticMembers = criticModels.map((entry, index) => createSubagentRecord({
        parentSessionId: sid,
        profile: 'critic',
        task: panel.task,
        rationale: panel.rationale,
        scope: panel.scope,
        isAsync,
        modelEntry: entry,
        extraTools: requested.accepted,
        isCriticMember: true,
        criticPanelId: panel.id,
        criticIndex: index
    }));

    const parentGen = typeof window.getGenState === 'function' ? window.getGenState(sid) : null;
    const parentSignal = parentGen?.activeController?.signal || null;
    const onParentAbort = () => {
        if (isSubagentActiveStatus(panel.status)) {
            cancelSubagent(panel.id, 'Parent generation stopped', { deliverPartial: true });
        }
    };
    if (parentSignal) {
        if (parentSignal.aborted) onParentAbort();
        else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    let lastUiTick = 0;
    const onProgress = (rec, hdr) => {
        if (!runningBox || !runningBox.isConnected) return;
        const now = performance.now();
        if (now - lastUiTick < 120 && rec.status === 'running') return;
        lastUiTick = now;
        _updateParentRunningBox(rec, runningBox, hdr);
    };

    if (isAsync) {
        _runCriticPanel(panel, onProgress).then(() => {
            if (parentSignal) {
                try { parentSignal.removeEventListener('abort', onParentAbort); } catch (_) {}
            }
            if (runningBox && runningBox.isConnected) _updateParentRunningBox(panel, runningBox);
            // Only the panel enters pending completion/wake. Members never generate a
            // separate planner message for the same logical tool call.
            if (!panel.deliveredToParent && _isDeliverableStatus(panel)) {
                _enqueuePendingCompletion(panel);
                _maybeTriggerAutoWake(panel.parentSessionId);
            }
            window.subagentsUI?.updateStatusBarPill?.();
        }).catch(() => {});
        const out = `Launched critic panel ${panel.id} with ${panel.criticMembers.length} independent model assessment${panel.criticMembers.length === 1 ? '' : 's'}.${getCriticConcurrency() === 1 ? ' Sequential critic scheduling is enabled.' : ` Parallel critic scheduling is capped at ${getCriticConcurrency()}.`} Check with subagent(action="status", subagent_id="${panel.id}"), wait, or cancel. Member transcripts and reports remain available by member ID.`;
        return {
            output: out,
            displayHtml: buildParentCardHtml(panel),
            summary: `launched critic panel ${panel.id} in background`
        };
    }

    try {
        await _runCriticPanel(panel, onProgress);
    } finally {
        if (parentSignal) {
            try { parentSignal.removeEventListener('abort', onParentAbort); } catch (_) {}
        }
    }
    panel.deliveredToParent = true;
    _recordSubagentUsageOnParentGen(panel);
    const u = _usageSummary(panel);
    const elapsed = _formatElapsed((panel.endedAt || Date.now()) - (panel.startedAt || panel.createdAt || Date.now()));
    return {
        output: formatSubagentReport(panel),
        displayHtml: buildParentCardHtml(panel),
        summary: `critic panel #${panel.seq} · ${panel.status} · ${u.label} · ${elapsed}`
    };
}

async function executeSubagentTool(args = {}, sessionId, runningBox, internal = {}) {
    const sid = sessionId || window.state?.activeSessionId;
    const asyncAllowed = isAsyncSubagentsEnabled();
    const rawAction = typeof args.action === 'string' && args.action.trim()
        ? args.action.trim().toLowerCase()
        : 'run';

    if (!asyncAllowed && (rawAction !== 'run' || args.async === true)) {
        const msg = 'ERROR: Async background subagents are disabled in Settings. Run subagents synchronously with profile and task (without async/status/wait/cancel).';
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'async disabled' };
    }

    if (rawAction === 'status') {
        return _handleStatusAction(args, sid);
    }
    if (rawAction === 'wait') {
        return await _handleWaitAction(args, sid, runningBox);
    }
    if (rawAction === 'cancel') {
        return _handleCancelAction(args, sid);
    }
    if (rawAction !== 'run') {
        const msg = `ERROR: Unknown subagent action "${rawAction}". Expected "run", "status", "wait", or "cancel".`;
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'unknown action' };
    }

    const profile = typeof args.profile === 'string' ? args.profile.trim().toLowerCase() : '';
    if (!SUBAGENT_PROFILES.has(profile)) {
        const msg = `ERROR: Parameter "profile" is required and must be "explore", "research", or "critic".`;
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'invalid profile' };
    }

    const task = typeof args.task === 'string' ? args.task.trim() : '';
    if (!task) {
        const msg = 'ERROR: Parameter "task" must be a non-empty brief for the subagent.';
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'missing task' };
    }

    let criticModels = null;
    let modelEntry = null;
    if (profile === 'critic') {
        if (internal.parentSubagentId) {
            const msg = 'ERROR: Critic-to-critic nesting and third-level nesting are not allowed.';
            return { output: msg, summary: window.summarizeToolError?.(msg) || 'nested critic denied' };
        }
        try {
            criticModels = resolveCriticModels(sid);
        } catch (err) {
            const msg = `ERROR: ${err?.message || String(err)}`;
            return { output: msg, summary: window.summarizeToolError?.(msg) || 'critic settings error' };
        }
        // Validate the union of member capabilities. Actual per-member availability is
        // resolved again inside each run from that member's own modelEntry.
        const visionUnion = criticModels.some(entry => !!entry.hasVision);
        const requestedForCritic = resolveRequestedExtraTools(args.tools, profile, visionUnion);
        const visionOnlyExtras = requestedForCritic.accepted.filter(name => {
            const tool = window.toolRegistry?.[name];
            return tool?.require_vision === true || /require_vision/.test(tool?.code || '');
        });
        if (visionOnlyExtras.length && !criticModels.every(entry => !!entry.hasVision)) {
            const msg = `ERROR: ${visionOnlyExtras.join(', ')} require vision, but not every critic member model supports vision. Remove that per-run grant or configure only vision-capable critic models.`;
            return { output: msg, summary: window.summarizeToolError?.(msg) || 'critic vision mismatch' };
        }
        if (requestedForCritic.rejected.length) {
            const msg = `ERROR: Cannot grant ${requestedForCritic.rejected.map(n => `"${n}"`).join(', ')} to critic members. Only installed, non-interactive, read-only tools can be granted.`;
            return { output: msg, summary: window.summarizeToolError?.(msg) || 'tools not grantable' };
        }
        return _executeCriticPanel({
            args, sid, runningBox, criticModels, requested: requestedForCritic,
            isAsync: args.async === true, asyncAllowed
        });
    }

    // Nested investigators always use the ordinary subagent role/default model, never a
    // critic member's model. The parent abort signal only links cancellation.
    modelEntry = resolveSubagentModel(sid);
    if (!modelEntry) {
        const msg = 'ERROR: No model endpoint is configured. Configure a model in Settings -> Model Providers.';
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'no model configured' };
    }

    // Optional per-run widening, validated against the same read-only gates the curated
    // list uses. Anything unsafe or unknown is reported back rather than silently dropped.
    const requested = resolveRequestedExtraTools(args.tools, profile, modelEntry?.hasVision || false);
    if (requested.rejected.length) {
        const msg = `ERROR: Cannot grant ${requested.rejected.map(n => `"${n}"`).join(', ')} to a subagent. Only installed, non-interactive, read-only tools can be granted; mutating tools, code execution, and nested subagents are never eligible. Drop them or ask the user to grant them in Settings -> Subagents.`;
        return { output: msg, summary: window.summarizeToolError?.(msg) || 'tools not grantable' };
    }

    if (args.async === true) {
        const parallelAllowed = window.AppConfig?.get('subagent-allow-parallel', 'false') === 'true';
        const cap = getEffectiveConcurrency();
        // Reserve-then-recheck, not check-then-insert: task_runner batches read-only
        // calls via Promise.all, and executeTool's `await checkPermission` lets two
        // async launches interleave, so a pre-check alone can pass twice before either
        // record exists. createSubagentRecord is synchronous (the _subagents.set is
        // atomic in JS), so reserving first and re-checking against the registry makes
        // exactly one launch win; the loser deletes its reservation and gets the same
        // error a solo call would. (The slot queue in _acquireSlot is the backstop for
        // sync runs, which have no gate here.)
        const sa = createSubagentRecord({
            parentSessionId: sid,
            profile,
            task,
            rationale: typeof args.rationale === 'string' ? args.rationale.trim() : '',
            scope: typeof args.scope === 'string' ? args.scope.trim() : '',
            isAsync: true,
            modelEntry,
            extraTools: requested.accepted,
            parentSubagentId: internal.parentSubagentId || null,
            isNestedInvestigator: !!internal.parentSubagentId
        });
        const activeInSession = getAllSubagents(sid)
            .filter(s => s !== sa && isSubagentActiveStatus(s.status) && !s.isCriticPanel);
        if (!parallelAllowed && activeInSession.length > 0) {
            _subagents.delete(sa.id);
            const msg = `ERROR: Multiple concurrent subagents are disabled in Settings. Wait for ${activeInSession[0].id} to finish or cancel it first.`;
            return { output: msg, summary: window.summarizeToolError?.(msg) || 'concurrency disabled' };
        }
        if (parallelAllowed && activeInSession.length >= cap) {
            _subagents.delete(sa.id);
            const idsStr = activeInSession.map(s => s.id).join(', ');
            const msg = `ERROR: Maximum concurrent subagents (${cap}) reached (${idsStr}). Wait for a running subagent to finish or cancel one first.`;
            return { output: msg, summary: window.summarizeToolError?.(msg) || 'concurrency limit' };
        }

        // Fire-and-forget execution; completion enters pending queue and triggers wake when ready.
        // Pass onProgress like the sync path: without it the launch card stays a frozen
        // launch-time snapshot ("Queued", Turn 0) for the whole run, because the only
        // thing that re-renders the running box's live frame is _updateParentRunningBox.
        // The box can be removed when the parent turn ends, so guard on isConnected and
        // drop the callback once detached (the loop keeps running regardless).
        let lastAsyncUiTick = 0;
        const onAsyncProgress = (rec, hdr) => {
            if (!runningBox || !runningBox.isConnected) return;
            const now = performance.now();
            if (now - lastAsyncUiTick < 120 && rec.status === 'running') return;
            lastAsyncUiTick = now;
            _updateParentRunningBox(rec, runningBox, hdr);
        };
        _runSubagentLoop(sa, onAsyncProgress).then(() => {
            // One final refresh so the card shows the terminal status, not the last
            // turn's progress tick (no emitProgress fires between the final turn and
            // finalization).
            if (runningBox && runningBox.isConnected) _updateParentRunningBox(sa, runningBox);
            if (!sa.deliveredToParent && _isDeliverableStatus(sa)) {
                _enqueuePendingCompletion(sa);
                _maybeTriggerAutoWake(sa.parentSessionId);
            }
            window.subagentsUI?.updateStatusBarPill?.();
        }).catch(() => {});

        const grantedNote = requested.accepted.length
            ? ` Run-granted tools: ${requested.accepted.join(', ')}.`
            : '';
        const out = `Launched background subagent ${sa.id} (${sa.profile} #${sa.seq}) on model "${modelEntry.displayName || modelEntry.name}".${grantedNote}\n` +
            `You may continue working, check progress with subagent(action="status", subagent_id="${sa.id}"), block with subagent(action="wait"), cancel with subagent(action="cancel", subagent_id="${sa.id}"), or finish your turn to be woken automatically when background subagents complete. When it finishes, its full report is saved under .agent/subagent/runs/ and the wake report includes the file path.`;
        return {
            output: out,
            displayHtml: buildParentCardHtml(sa),
            summary: `launched ${sa.id} (${sa.profile} #${sa.seq}) in background`
        };
    }

    const sa = createSubagentRecord({
        parentSessionId: sid,
        profile,
        task,
        rationale: typeof args.rationale === 'string' ? args.rationale.trim() : '',
        scope: typeof args.scope === 'string' ? args.scope.trim() : '',
        isAsync: false,
        modelEntry,
        extraTools: requested.accepted,
        parentSubagentId: internal.parentSubagentId || null,
        isNestedInvestigator: !!internal.parentSubagentId
    });

    // Link synchronous subagent cancellation to parent session's activeController.
    const parentGen = typeof window.getGenState === 'function' ? window.getGenState(sid) : null;
    const parentSignal = internal.parentAbortSignal || parentGen?.activeController?.signal || null;
    // A critic member holds its critic slot while synchronously waiting for an ordinary
    // investigator. Make that cross-scheduler wait visible instead of leaving a silent stall.
    if (internal.parentSubagentId && parentSignal) {
        sa.lastActivity = 'Waiting for synchronous investigate child…';
    }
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

    // Nested investigators are implementation details of the critic transcript. Their
    // usage is already represented in the member/panel aggregate, never billed again here.
    if (!internal.parentSubagentId) {
        sa.deliveredToParent = true;
        _recordSubagentUsageOnParentGen(sa);
    }

    const cardHtml = buildParentCardHtml(sa);
    const u = _usageSummary(sa);
    const elapsed = _formatElapsed((sa.endedAt || Date.now()) - (sa.startedAt || sa.createdAt || Date.now()));
    const summaryLabel = `${sa.profile} #${sa.seq} · ${sa.status} · ${sa.turn}t · ${u.label} · ${elapsed}`;

    // Errors and cancels get the same full report as a clean finish. formatSubagentReport
    // already prints 'Status: error|cancelled' in its meta line, so nothing is hidden — the
    // old bare 'ERROR:' string was strictly less informative and was the single biggest
    // source of "the subagent died silently", discarding any salvaged findings.
    if (sa.status === 'error' || sa.status === 'cancelled') {
        return { output: formatSubagentReport(sa), displayHtml: cardHtml, summary: summaryLabel, subagentStatus: sa.status, subagentId: sa.id };
    }

    return {
        output: formatSubagentReport(sa),
        displayHtml: cardHtml,
        summary: summaryLabel,
        subagentStatus: sa.status,
        subagentId: sa.id
    };
}

const subagentsCore = {
    isAsyncSubagentsEnabled,
    getEffectiveConcurrency,
    getCriticConcurrency,
    getConfiguredMaxTurns,
    getConfiguredTimeoutMs,
    getMaxImagesPerCall,
    getMaxImagesInContext,
    resolveSubagentModel,
    resolveCriticModels,
    getToolsForSubagent,
    getSubagentGrantableTools,
    isEligibleForSubagent,
    collectSubagentToolBundles,
    resolveSubagentToolset,
    getProfileGrants,
    setProfileGrant,
    resetProfileGrants,
    resolveRequestedExtraTools,
    getPermissionMode,
    getReportPreviewChars,
    getBudgetNudgeMode,
    getSubagentContextGuard,
    buildSubagentSystemPrompt,
    _runCriticPanel,
    _executeCriticPanel,
    getSubagent,
    getAllSubagents,
    isSubagentRunning,
    hasActiveSubagents,
    formatSubagentReport,
    buildSubagentReportBody,
    formatSubagentCompletions,
    buildWakeNoticeHtml,
    peekPendingCompletions,
    commitPendingCompletions,
    onSessionIdleChanged,
    buildParentCardHtml,
    cancelSubagent,
    abortSubagentsForSession,
    abortAllSubagents,
    clearSubagentsForSession,
    clearAllSubagents,
    executeSubagentTool,
    // Context guard + telemetry internals, exposed for tests
    // (tests/test_subagent_report_harness.html) and the thread tab.
    _applyContextGuard,
    _contextPressure,
    _contextBucket,
    _budgetLine,
    _salvageNotes,
    _salvageCancelSummary,
    _isDeliverableStatus,
    _contextOverflowish,
    // Exposed for tests (tests/test_subagent_persist.py / harness): the seq seed
    // and the collision-bump allocation.
    _seedSubagentSeq,
    createSubagentRecord
};

// --- AST_EXPORTS_START ---
window.subagentsCore = subagentsCore;
// --- AST_EXPORTS_END ---

export { subagentsCore };