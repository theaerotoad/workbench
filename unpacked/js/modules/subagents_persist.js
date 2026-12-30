// Subagent run persistence: writes a finished run's report (.md) and, optionally, its
// stored trace (.json) as workspace files under .agent/subagent/runs/.
//
// Deliberate shape:
//   * Final-only, one write per file at terminal state — no per-turn churn, and the file
//     is never partial. A hard page close mid-run leaves no log (named gap).
//   * Best-effort and never throws: a failed write must not fail the run, alter its status
//     or summary, or delay finalization (the caller races this against a timeout).
//   * Written via window.rawWrite + ensureParentDirs({ track: false }), NOT fs.write /
//     writeDisk: fs.write would record a checkpoint entry (logs are not user edits), and
//     writeDisk refuses anything under .agent. Do not "fix" this back to a normal write.
//   * Names are computed at finalization time from sa.endedAt plus a random suffix, so
//     parallel runs and cross-window writers cannot collide and no durable sequence/index
//     is needed. The in-memory sa_N label is untouched.
//   * The .json trace is deliberately unadvertised (nothing steers the agent to it) and
//     defaults off: it holds raw tool output. The .md is the deliverable.
//   * This module must not import subagents_core.js (no cycle): the report-body builder is
//     duplicated here as a thin local copy of buildSubagentReportBody so the two can be
//     kept identical by test; subagents_core imports this module, not the other way round.

const SUBAGENT_LOG_MAX_TRACE_BYTES = 512 * 1024;
const SUBAGENT_LOG_SLUG_MAX = 40;

// ---------------------------------------------------------------- helpers

function _cfgBool(key, fallback) {
    try {
        const v = window.AppConfig?.get?.(key, fallback);
        return v === 'true';
    } catch (_) {
        return fallback === 'true';
    }
}

function _logRunsDir() {
    return (typeof SUBAGENT_LOG_RUNS_DIR !== 'undefined' ? SUBAGENT_LOG_RUNS_DIR
        : (window.SUBAGENT_LOG_RUNS_DIR || '.agent/subagent/runs'));
}

function _randomHex8() {
    try {
        if (window.crypto && window.crypto.getRandomValues) {
            const bytes = new Uint8Array(4);
            window.crypto.getRandomValues(bytes);
            return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
        }
    } catch (_) { /* fall through */ }
    return Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
}

function _formatTimestampDash(ms) {
    // YYYY-MM-DDTHH-MM-SS-mmmZ — dash form is mandatory: the path validator rejects ':'.
    const d = new Date(Number(ms) || Date.now());
    const pad = (n, w) => String(n).padStart(w, '0');
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}T`
        + `${pad(d.getUTCHours(), 2)}-${pad(d.getUTCMinutes(), 2)}-${pad(d.getUTCSeconds(), 2)}-${pad(d.getUTCMilliseconds(), 3)}Z`;
}

function _formatElapsed(ms) {
    const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (total < 60) return `${total}s`;
    const m = Math.floor(total / 60);
    const s = total % 60;
    if (m < 60) return `${m}m ${String(s).padStart(2, '0')}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

function _fmtChars(n) {
    const v = Number(n) || 0;
    if (v >= 1000000) return `${(v / 1000000).toFixed(1)}M`;
    if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
    return `${v}`;
}

function _usageSummary(sa) {
    const u = sa.usage || {};
    const total = Number(u.total_tokens) || 0;
    if (total > 0) {
        return total >= 1000000 ? `${(total / 1000000).toFixed(2)}M tok` : `${(total / 1000).toFixed(1)}k tok`;
    }
    return '— tok';
}

// Mirror of buildSubagentReportBody in subagents_core.js — keep the fallback identical.
function _reportBody(sa) {
    if (sa.isCriticPanel && Array.isArray(sa.criticMembers)) {
        return sa.criticMembers.map((member, index) => {
            const label = member.modelEntry?.displayName || member.modelEntry?.name || `critic ${index + 1}`;
            const pointer = member._logReportPersisted && member._logReportPath
                ? `\nSaved member report: ${member._logReportPath}`
                : '';
            const details = member.status === 'done' && !member.incomplete
                ? ''
                : `\nStatus note: ${member.status}${member.incomplete ? ' (incomplete)' : ''}${member.error ? ` — ${member.error}` : ''}${member.cancelReason ? ` — ${member.cancelReason}` : ''}`;
            return `## Critic ${index + 1}: ${label}\nStatus: ${member.status}${details}${pointer}\n\n${_reportBody(member)}`;
        }).join('\n\n---\n\n');
    }
    return sa.summary || (sa.error ? `Error: ${sa.error}` : '(No summary produced)');
}

// ---------------------------------------------------------------- paths

function slugifySubagentTask(text) {
    const raw = String(text || '').toLowerCase();
    const slug = raw
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+/, '')
        .replace(/-+$/, '')
        .slice(0, SUBAGENT_LOG_SLUG_MAX)
        .replace(/-+$/, '');
    return slug;
}

function subagentLogPaths(sa) {
    const ts = _formatTimestampDash(sa.endedAt || sa.createdAt || Date.now());
    const profile = String(sa.profile || 'subagent').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'subagent';
    let base = `${ts}__${_randomHex8()}__${profile}`;
    if (_cfgBool('subagent-log-slug', 'true')) {
        const slug = slugifySubagentTask(sa.task) || slugifySubagentTask(sa.rationale);
        if (slug) base += `__${slug}`;
    }
    const dir = _logRunsDir();
    return { reportPath: `${dir}/${base}.md`, tracePath: `${dir}/${base}.json`, base };
}

// ---------------------------------------------------------------- report

function renderSubagentReportFile(sa) {
    const elapsedMs = (sa.endedAt || Date.now()) - (sa.startedAt || sa.createdAt || Date.now());
    const modelLabel = sa.isCriticPanel
        ? `${sa.criticMembers?.length || 0} critic models`
        : (sa.modelEntry ? (sa.modelEntry.displayName || sa.modelEntry.name) : 'unknown');
    const lines = [
        `# Subagent report — ${sa.id} (${sa.profile})`,
        '',
        `- Status: ${sa.status}${sa.incomplete ? ' (incomplete)' : ''}`,
        `- Model: ${modelLabel}`,
        `- Turns: ${sa.turn}/${sa.maxTurns} · Tool calls: ${sa.toolCallCount}`,
        `- Tokens: ${_usageSummary(sa)} · Read: ${_fmtChars(sa.readChars || 0)}`,
        `- Duration: ${_formatElapsed(elapsedMs)}`,
        `- Created: ${new Date(sa.createdAt || Date.now()).toISOString()}`,
        `- Ended: ${new Date(sa.endedAt || Date.now()).toISOString()}`
    ];
    if (sa.parentSessionId) lines.push(`- Parent session: ${sa.parentSessionId}`);
    if (sa.isCriticPanel) lines.push(`- Critic panel: ${sa.criticMembers?.length || 0} independent model assessments`);
    if (sa.criticPanelId) lines.push(`- Critic panel ID: ${sa.criticPanelId}`);
    if (sa.criticIndex !== null && sa.criticIndex !== undefined) lines.push(`- Critic index: ${sa.criticIndex + 1}`);
    if (sa.parentSubagentId) lines.push(`- Parent subagent: ${sa.parentSubagentId}`);
    if (sa.isNestedInvestigator) lines.push('- Nested investigator: synchronous explore/research child');
    if (sa.task) lines.push(`- Task: ${sa.task}`);
    if (sa.scope) lines.push(`- Scope: ${sa.scope}`);
    if (sa.extraTools?.length) lines.push(`- Run-granted tools: ${sa.extraTools.join(', ')}`);
    if (sa.rejectedExtraTools?.length) lines.push(`- Requested but not grantable: ${sa.rejectedExtraTools.join(', ')}`);
    // Parity with formatSubagentReport's meta line: the saved file is the durable
    // record of the same event, so it must say who stopped the run, too.
    if (sa.status === 'cancelled' && sa.cancelReason) lines.push(`- Cancelled: ${sa.cancelReason}`);
    if (sa.error) lines.push(`- Error: ${sa.error}`);
    lines.push('', '---', '', _reportBody(sa));
    return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------- trace

function _mapModel(modelEntry) {
    if (!modelEntry || typeof modelEntry !== 'object') return null;
    return {
        name: modelEntry.name ?? null,
        displayName: modelEntry.displayName ?? null,
        hasVision: !!modelEntry.hasVision,
        contextWindow: Number(modelEntry.contextWindow) || 0
    };
}

function _sanitizeContentPart(part) {
    if (!part || typeof part !== 'object') return part;
    if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string'
        && part.image_url.url.startsWith('data:')) {
        return {
            type: 'image_url',
            image_url: { url: `[image omitted: ${part.image_url.url.length} chars]` }
        };
    }
    return part;
}

function _sanitizeMessage(msg) {
    if (!msg || typeof msg !== 'object') return msg;
    const out = { ...msg };
    if (typeof out.content === 'string') {
        // string contents are handled by the cap pass; keep them here
    } else if (Array.isArray(out.content)) {
        out.content = out.content.map(_sanitizeContentPart);
    }
    return out;
}

function serializeSubagentTrace(sa) {
    const messages = Array.isArray(sa.messages) ? sa.messages.map(_sanitizeMessage) : [];
    const trace = {
        schemaVersion: 1,
        id: sa.id,
        file: (sa._logReportPath ? sa._logReportPath.split('/').pop() : null),
        profile: sa.profile,
        status: sa.status,
        incomplete: !!sa.incomplete,
        parentSessionId: sa.parentSessionId ?? null,
        panelId: sa.isCriticPanel ? sa.id : (sa.criticPanelId ?? null),
        criticIndex: sa.criticIndex ?? null,
        parentSubagentId: sa.parentSubagentId ?? null,
        isCriticPanel: !!sa.isCriticPanel,
        isCriticMember: !!sa.isCriticMember,
        isNestedInvestigator: !!sa.isNestedInvestigator,
        task: sa.task ?? '',
        scope: sa.scope ?? '',
        rationale: sa.rationale ?? '',
        model: _mapModel(sa.modelEntry),
        extraTools: Array.isArray(sa.extraTools) ? [...sa.extraTools] : [],
        rejectedExtraTools: Array.isArray(sa.rejectedExtraTools) ? [...sa.rejectedExtraTools] : [],
        createdAt: sa.createdAt ?? null,
        startedAt: sa.startedAt ?? null,
        endedAt: sa.endedAt ?? null,
        deadlineAt: sa.deadlineAt ?? null,
        turn: sa.turn ?? 0,
        maxTurns: sa.maxTurns ?? 0,
        toolCallCount: sa.toolCallCount ?? 0,
        usage: {
            prompt_tokens: Number(sa.usage?.prompt_tokens) || 0,
            completion_tokens: Number(sa.usage?.completion_tokens) || 0,
            total_tokens: Number(sa.usage?.total_tokens) || 0
        },
        usageSrc: {
            reportedTurns: Number(sa.usageSrc?.reportedTurns) || 0,
            estimatedTurns: Number(sa.usageSrc?.estimatedTurns) || 0
        },
        readChars: Number(sa.readChars) || 0,
        readCharsByTool: sa.readCharsByTool && typeof sa.readCharsByTool === 'object' ? { ...sa.readCharsByTool } : {},
        peakPromptTokens: Number(sa.peakPromptTokens) || 0,
        report: {
            chars: typeof sa.summary === 'string' ? sa.summary.length : 0,
            truncated: !!sa._finalTruncated,
            lengthContinues: Number(sa._lengthContinues) || 0
        },
        contextElided: Number(sa._pressureElided) || 0,
        traceTruncated: false,
        toolLog: Array.isArray(sa.toolLog)
            ? sa.toolLog.map(t => ({ tool: t?.tool ?? null, desc: t?.desc ?? '', error: !!t?.error, outChars: Number(t?.outChars) || 0 }))
            : [],
        messages,
        error: sa.error ?? null
    };

    let json = JSON.stringify(trace, null, 2);
    if (json.length > SUBAGENT_LOG_MAX_TRACE_BYTES) {
        // Truncate string contents only, from the front of the transcript, and say so.
        // toolLog outChars and readChars stay accurate — they describe what the run saw.
        for (const m of messages) {
            if (typeof m.content === 'string' && m.content.length > 0) {
                m.content = `[trace truncated: ${m.content.length} chars omitted]`;
                json = JSON.stringify(trace, null, 2);
                if (json.length <= SUBAGENT_LOG_MAX_TRACE_BYTES) break;
            }
        }
        if (json.length > SUBAGENT_LOG_MAX_TRACE_BYTES) {
            // Still over (huge toolLog / many messages): drop messages from the front,
            // keeping the most recent turns, which carry the report's provenance.
            while (messages.length > 1 && json.length > SUBAGENT_LOG_MAX_TRACE_BYTES) {
                messages.shift();
                json = JSON.stringify(trace, null, 2);
            }
        }
        trace.traceTruncated = true;
        json = JSON.stringify(trace, null, 2);
    }
    return json;
}

// ---------------------------------------------------------------- lookup
// Phase 2: find a finished run's saved files by in-memory id ("sa_N"). The trace JSON
// is authoritative — it carries `id` — so a trace hit is exact. When traces are disabled
// there is no trace, so fall back to the report header (`# Subagent report — sa_N (...)`),
// which renderSubagentReportFile writes. UI-only (not a tool path): reads via
// window.readFileContent, bypassing the tool read guards on purpose.
async function _readLogFile(path) {
    if (window.registry?.files?.[path] !== undefined) return window.registry.files[path];
    if (typeof window.readFileContent === 'function') return window.readFileContent(path);
    return null;
}

async function _logRunCandidatePaths() {
    const dir = _logRunsDir();
    const candidates = new Set([
        ...Object.keys(window.registry?.meta || {}),
        ...Object.keys(window.registry?.files || {})
    ]);
    return [...candidates].filter(p =>
        p.startsWith(dir + '/') && (p.endsWith('.json') || p.endsWith('.md')));
}

// The numeric suffix of a persisted id ("sa_12" -> 12), or 0 for anything else.
function _seqFromPersistedId(id) {
    const m = typeof id === 'string' ? /^sa_(\d+)$/.exec(id) : null;
    return m ? Number(m[1]) : 0;
}

// Highest sa_N ever written to disk, or 0 when there is nothing to learn from.
// Traces carry `id` in JSON; the .md header (`# Subagent report — sa_N (...)`) is
// the fallback, so this works with traces disabled — the default. Best-effort:
// unreadable files, missing registry and missing readFileContent all yield 0.
async function maxPersistedSubagentSeq() {
    let max = 0;
    try {
        const paths = await _logRunCandidatePaths();
        for (const p of paths.filter(p => p.endsWith('.json'))) {
            try {
                const text = await _readLogFile(p);
                if (typeof text !== 'string') continue;
                max = Math.max(max, _seqFromPersistedId(JSON.parse(text)?.id));
            } catch (_) { /* unreadable / not JSON — not our run */ }
        }
        for (const p of paths.filter(p => p.endsWith('.md'))) {
            try {
                const text = await _readLogFile(p);
                if (typeof text !== 'string') continue;
                const first = text.split('\n', 1)[0];
                if (/^# Subagent report — \S+ \(/.test(first)) {
                    max = Math.max(max, _seqFromPersistedId(first.slice('# Subagent report — '.length).split(' ')[0]));
                }
            } catch (_) { /* unreadable — not our run */ }
        }
    } catch (_) { /* registry not ready yet — counter stays at its in-memory value */ }
    return max;
}

async function findPersistedSubagentRun(id) {
    if (!id || typeof id !== 'string') return null;
    const paths = await _logRunCandidatePaths();
    // Newest first: file names lead with the end timestamp, so a reverse sort
    // prefers the most recent run. Legacy duplicates (one id per reload epoch,
    // before the counter was seeded from disk) must resolve to the newest, not
    // the earliest — the old first-match order opened a stale earlier run.
    // Traces first: an id match inside the JSON is unambiguous.
    for (const p of paths.filter(p => p.endsWith('.json')).sort().reverse()) {
        try {
            const text = await _readLogFile(p);
            if (typeof text !== 'string') continue;
            const trace = JSON.parse(text);
            if (trace && trace.id === id) {
                const base = p.slice(0, -'.json'.length);
                return { id, tracePath: p, reportPath: base + '.md', trace };
            }
        } catch (_) { /* unreadable / not JSON — not our run */ }
    }
    for (const p of paths.filter(p => p.endsWith('.md')).sort().reverse()) {
        try {
            const text = await _readLogFile(p);
            if (typeof text !== 'string') continue;
            const first = text.split('\n', 1)[0];
            if (/^# Subagent report — \S+ \(/.test(first) && first.includes(`— ${id} (`)) {
                return { id, tracePath: null, reportPath: p, trace: null };
            }
        } catch (_) { /* unreadable — not our run */ }
    }
    return null;
}

// ---------------------------------------------------------------- writer

async function _writeLogFile(path, content) {
    // See the module header: rawWrite + ensureParentDirs(track:false) is the only route
    // that bypasses both the checkpoint recorder and writeDisk's .agent block.
    if (typeof window.rawWrite !== 'function') throw new Error('rawWrite is not available');
    if (typeof window.fs?.ensureParentDirs === 'function') {
        await window.fs.ensureParentDirs(path, { track: false });
    }
    await window.rawWrite(path, content);
    // rawWrite caches every byte in registry.files and there is no eviction; log files are
    // re-read from disk on demand, so drop the cache (keep meta) after a successful write.
    if (window.registry && window.registry.files) delete window.registry.files[path];
}

async function persistSubagentRun(sa) {
    if (!sa) return;
    try {
        if (!_cfgBool('subagent-persist-logs', 'true')) return;
        const paths = subagentLogPaths(sa);
        const wantTrace = _cfgBool('subagent-persist-traces', 'false');
        const isWebDAV = !!window.rootHandle?.isWebDAV;
        const syncAgent = _cfgBool('webdav-sync-agent', 'false');
        // rawWrite PUTs straight through the WebDAV root handle and is not gated by
        // webdav-sync-agent (unlike writeAgentFileToDisk). Traces hold raw tool output,
        // so skip them on WebDAV roots unless the user opted into agent sync; the .md
        // report is still written.
        const writeTrace = wantTrace && !(isWebDAV && !syncAgent);

        if (writeTrace) {
            try {
                await _writeLogFile(paths.tracePath, serializeSubagentTrace({ ...sa, _logReportPath: paths.reportPath }));
                sa._logTracePath = paths.tracePath;
            } catch (e) {
                console.warn('Failed to persist subagent trace:', paths.tracePath, e);
            }
        }
        await _writeLogFile(paths.reportPath, renderSubagentReportFile(sa));
        sa._logReportPath = paths.reportPath;
        sa._logReportPersisted = true;
    } catch (e) {
        // Best-effort: never throw into the finalizer. The pointer is gated on the
        // positive flag, so a failure simply produces no pointer.
        sa._logPersistError = e?.message || String(e);
        console.warn('Failed to persist subagent report:', sa.id, e);
    }
}

const subagentsPersist = {
    SUBAGENT_LOG_MAX_TRACE_BYTES,
    slugifySubagentTask,
    subagentLogPaths,
    renderSubagentReportFile,
    serializeSubagentTrace,
    persistSubagentRun,
    findPersistedSubagentRun,
    maxPersistedSubagentSeq
};

// --- AST_EXPORTS_START ---
window.subagentsPersist = subagentsPersist;
// --- AST_EXPORTS_END ---

export { subagentsPersist };
