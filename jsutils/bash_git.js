// bash_git - Structured local Git companion tool powered by just-git (shared sandbox with bash_run)
const TOOL_META = {
    name: "bash_git",
    description: "Structured local Git tool running inside the shared just-bash + just-git sandbox over /workspace. Local-only (no network push/pull/fetch/clone). Respects Ion's gitStorage mode ('auto' binds to an existing workspace .git/ directory or persists in IndexedDB if absent), read-only enforcement in ask/plan modes, and preCommit secret & phantom-deletion guards.\n\nACTIONS:\n- 'status': Show current branch/HEAD, backing storage (REAL .git vs VIRTUAL .git), and staged/unstaged/untracked files.\n- 'commit': Safely stage specified 'paths' (or, if omitted, only visible non-secret modified/untracked files in /workspace — never blind 'git add -A' over hidden paths), commit with 'message', and flush .git state to host.\n- 'log': Show recent commit history (up to 'limit', default 15; optionally scoped by 'ref' and/or 'paths').\n- 'diff': Show unified diff (working tree by default, or 'staged: true' for staged changes; optionally pass 'ref'/'target' and 'paths').\n- 'show': Inspect a commit's metadata and unified diff (defaults to 'HEAD'; pass 'ref' or 'target').\n- 'branch': List branches, create a branch ('create: true', 'target': name), or switch branches ('checkout: true', 'target': name; combine 'create' + 'checkout' for checkout -b).\n- 'restore': Restore files in working tree or unstage from index ('staged: true', optional 'ref' source, 'paths').\n- 'revert': Create a new commit reverting an existing commit ('ref' or 'target').\n- 'init': Initialize a new repository in /workspace (in 'auto' mode without an existing disk .git/, initializes in isolated IndexedDB storage).",
    parameters: {
        type: "object",
        properties: {
            action: {
                type: "string",
                enum: ["status", "commit", "log", "diff", "show", "branch", "restore", "revert", "init"],
                description: "Git operation to perform."
            },
            message: {
                type: "string",
                description: "Commit message (required for action 'commit')."
            },
            paths: {
                type: "array",
                items: { type: "string" },
                description: "Optional list of repo-relative file paths (for 'commit', 'diff', 'restore', or 'log')."
            },
            ref: {
                type: "string",
                description: "Commit hash, branch name, tag, or revision expression (for 'show', 'diff', 'log', 'revert', 'restore', or 'branch')."
            },
            target: {
                type: "string",
                description: "Target branch name or second revision for range/comparison (for 'branch', 'diff', 'show', 'revert', or 'restore')."
            },
            limit: {
                type: "number",
                description: "Maximum number of commits to return for action 'log' (default 15, max 100)."
            },
            staged: {
                type: "boolean",
                description: "For 'diff': inspect staged changes (--staged). For 'restore': unstage files from the index (--staged)."
            },
            create: {
                type: "boolean",
                description: "For 'branch': create the branch named by 'target' (or 'ref')."
            },
            checkout: {
                type: "boolean",
                description: "For 'branch': switch to the branch named by 'target' (or 'ref'). Combine with 'create: true' to create and switch."
            }
        },
        required: ["action"]
    },
    modes: ["plan", "ask", "code"],
    permission: "ask",
    toolBox: 1,
    expanded: false,
    interactive: false,
    settings: [
        {
            key: "autoExpand",
            label: "Auto-expand tool card",
            type: "boolean",
            default: false,
            description: "Open the tool box automatically when the Git operation finishes."
        }
    ]
};

const BASH_GIT_MAX_OUTPUT_CHARS = 16000;

function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[c]));
}

function clip(text, limit = BASH_GIT_MAX_OUTPUT_CHARS) {
    const s = String(text || '');
    if (s.length <= limit) return s;
    const head = Math.floor(limit / 4);
    const tail = limit - head;
    return `${s.slice(0, head)}\n...[${s.length - limit} chars omitted]...\n${s.slice(-tail)}`;
}

function backingBadgeFor(backing) {
    if (backing === 'workspace') {
        return ['REAL .git', '#98c379', 'rgba(152,195,121,0.16)'];
    }
    if (backing === 'virtual') {
        return ['VIRTUAL .git', '#56b6c2', 'rgba(86,182,194,0.16)'];
    }
    if (backing === 'memory') {
        return ['MEMORY .git', '#e5c07b', 'rgba(229,192,123,0.16)'];
    }
    if (backing === 'blocked') {
        return ['BLOCKED', '#e06c75', 'rgba(224,108,117,0.18)'];
    }
    return ['GIT', '#61afef', 'rgba(97,175,239,0.16)'];
}

function renderGitCard(title, badge, backing, metaText, bodyHtml, note = '') {
    const bb = backing ? backingBadgeFor(backing) : null;
    const backingPill = bb
        ? `<span style="font-size:9.5px; background:${bb[2]}; color:${bb[1]}; padding:1px 6px; border-radius:3px; font-weight:700; flex-shrink:0;">${esc(bb[0])}</span>`
        : '';
    const metaSpan = metaText
        ? `<span style="font-size:10px; color:var(--dim,#85858f); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(metaText)}</span>`
        : '';
    const noteHtml = note
        ? `<div style="margin-top:6px; font-size:10.5px; color:var(--dim,#85858f);">${esc(note)}</div>`
        : '';

    return `<div style="width:100%; border:1px solid var(--border,#2e2e2e); border-radius:8px; overflow:hidden; background:var(--bg-panel,#181818); margin:2px 0; font-family:var(--font-mono, monospace);">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:6px 10px; background:var(--bg-input,rgba(0,0,0,0.25)); border-bottom:1px solid var(--border,#2e2e2e); font-size:11.5px; color:var(--fg,#dcdfe7);">
            <div style="display:flex; align-items:center; gap:7px; min-width:0;">
                <span class="icon" style="font-size:14px; color:var(--primary,#56b6c2); flex-shrink:0;">commit</span>
                <span style="font-weight:600; flex-shrink:0;">${esc(title)}</span>
                <span style="font-size:10px; background:${badge[2]}; color:${badge[1]}; padding:1px 6px; border-radius:3px; font-weight:700; flex-shrink:0;">${esc(badge[0])}</span>
                ${metaSpan}
            </div>
            <div style="display:flex; align-items:center; gap:5px; flex-shrink:0;">${backingPill}</div>
        </div>
        <div style="padding:8px; font-size:11px; color:var(--fg,#dcdfe7);">${bodyHtml}${noteHtml}</div>
    </div>`;
}

function renderDiffHtml(diffText) {
    const allLines = String(diffText || '').split('\n');
    const truncated = allLines.length > 500;
    const lines = allLines.slice(0, 500);
    const htmlLines = lines.map((line) => {
        if (line.startsWith('diff --git ') || line.startsWith('commit ')) {
            return `<div style="color:var(--yellow,#e5c07b); font-weight:700; margin-top:4px;">${esc(line)}</div>`;
        }
        if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('index ')) {
            return `<div style="color:var(--primary,#56b6c2); font-weight:600;">${esc(line)}</div>`;
        }
        if (line.startsWith('@@')) {
            return `<div style="color:var(--dim,#85858f);">${esc(line)}</div>`;
        }
        if (line.startsWith('+')) {
            return `<div style="color:var(--green,#98c379); background:rgba(152,195,121,0.10);">${esc(line)}</div>`;
        }
        if (line.startsWith('-')) {
            return `<div style="color:var(--red,#e06c75); background:rgba(224,108,117,0.10);">${esc(line)}</div>`;
        }
        if (line.startsWith('Author:') || line.startsWith('Date:')) {
            return `<div style="color:var(--dim,#85858f);">${esc(line)}</div>`;
        }
        return `<div style="color:var(--fg,#dcdfe7);">${esc(line)}</div>`;
    });
    if (truncated) {
        htmlLines.push(`<div style="color:var(--dim,#85858f); margin-top:4px;">...[${allLines.length - 500} more lines omitted from preview]...</div>`);
    }
    return `<div style="background:var(--bg-input,#1a1a1d); border:1px solid var(--border); border-radius:6px; padding:8px; white-space:pre; overflow:auto; max-height:420px; line-height:1.45;">${htmlLines.join('')}</div>`;
}

function parsePorcelainStatus(porcelain) {
    let branchLine = '';
    const staged = [];
    const unstaged = [];
    const untracked = [];

    for (const rawLine of String(porcelain || '').split(/\r?\n/)) {
        if (!rawLine) continue;
        if (rawLine.startsWith('## ')) {
            branchLine = rawLine.slice(3).trim();
            continue;
        }
        if (rawLine.length < 4) continue;
        const x = rawLine[0];
        const y = rawLine[1];
        const path = rawLine.slice(3);
        if (x === '?' && y === '?') {
            untracked.push(path);
            continue;
        }
        if (x !== ' ') staged.push({ code: x, path });
        if (y !== ' ') unstaged.push({ code: y, path });
    }
    return { branchLine, staged, unstaged, untracked };
}

function statusCodeColor(code) {
    if (code === 'A' || code === '?') return 'var(--green,#98c379)';
    if (code === 'D') return 'var(--red,#e06c75)';
    if (code === 'R' || code === 'C') return 'var(--primary,#56b6c2)';
    return 'var(--yellow,#e5c07b)';
}

function formatCommitDate(unixSec) {
    if (!unixSec || !Number.isFinite(unixSec)) return '';
    try {
        const d = new Date(unixSec * 1000);
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        const hh = String(d.getHours()).padStart(2, '0');
        const mi = String(d.getMinutes()).padStart(2, '0');
        return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
    } catch (_) {
        return '';
    }
}

function formatHeadLabel(head) {
    if (!head) return 'no HEAD';
    const shortHash = head.hash ? head.hash.slice(0, 7) : 'unborn';
    if (head.branch) return `${head.branch} @ ${shortHash}`;
    if (head.hash) return `detached @ ${shortHash}`;
    return 'unborn';
}

function collectSyncNotes(res) {
    const notes = [];
    const syncErrors = [];

    if (res.gitSyncReport) {
        if (res.gitSyncReport.flushed) {
            const target = res.gitSyncReport.backing === 'virtual' ? 'IndexedDB' : '.git/';
            notes.push(`flushed git state to ${target}`);
        }
        if (Array.isArray(res.gitSyncReport.errors) && res.gitSyncReport.errors.length) {
            syncErrors.push(...res.gitSyncReport.errors.map(e => `git-sync: ${e}`));
        }
    }
    if (res.wsSyncReport) {
        const w = (res.wsSyncReport.written || []).length;
        const d = (res.wsSyncReport.deleted || []).length;
        if (w || d) notes.push(`synced workspace (${w}w/${d}d)`);
        if (Array.isArray(res.wsSyncReport.errors) && res.wsSyncReport.errors.length) {
            syncErrors.push(...res.wsSyncReport.errors.map(e => `workspace-sync: ${e}`));
        }
    }
    if (Array.isArray(res.skippedHidden) && res.skippedHidden.length) {
        notes.push(`skipped ${res.skippedHidden.length} hidden/protected path(s)`);
    }
    return { notes, syncErrors };
}

async function handler(args, api) {
    const bridge = self.__ionBashBridge;
    if (!bridge || typeof bridge.gitOp !== 'function') {
        return {
            output: "ERROR: The just-bash/just-git bridge is not loaded in this worker yet. Run 'bash_run' once (for example with command: 'ion-info') to initialize the sandbox, then retry 'bash_git'."
        };
    }

    const action = String(args.action || '').trim().toLowerCase();
    const validActions = new Set(['status', 'commit', 'log', 'diff', 'show', 'branch', 'restore', 'revert', 'init']);
    if (!validActions.has(action)) {
        return { output: `ERROR: Unsupported bash_git action '${action}'.` };
    }

    if (action === 'commit' && (!args.message || !String(args.message).trim())) {
        return { output: "ERROR: 'message' is required for action 'commit'." };
    }
    if (action === 'revert' && !String(args.ref || args.target || '').trim()) {
        return { output: "ERROR: 'ref' (or 'target') is required for action 'revert'." };
    }
    if (action === 'restore' && !args.staged && (!Array.isArray(args.paths) || args.paths.length === 0)) {
        return { output: "ERROR: Explicit 'paths' are required for working-tree restore (or pass staged: true to unstage)." };
    }

    const okBadge = ['OK', '#98c379', 'rgba(152,195,121,0.18)'];
    const errBadge = ['ERROR', '#e06c75', 'rgba(224,108,117,0.18)'];
    const infoBadge = (label) => [label, '#61afef', 'rgba(97,175,239,0.18)'];

    const onEvent = (d) => {
        if (d && d.type === 'status' && typeof api?.setHeaderMsg === 'function') {
            Promise.resolve(api.setHeaderMsg(d.text)).catch(() => { });
        }
    };

    let res;
    try {
        res = await bridge.gitOp({
            action,
            message: typeof args.message === 'string' ? args.message : undefined,
            paths: Array.isArray(args.paths) ? args.paths : undefined,
            ref: typeof args.ref === 'string' ? args.ref : undefined,
            target: typeof args.target === 'string' ? args.target : undefined,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
            staged: !!args.staged,
            create: !!args.create,
            checkout: !!args.checkout
        }, api, onEvent);
    } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        try {
            await api.showUI(renderGitCard(`bash_git ${action}`, errBadge, null, '', `<div style="color:var(--red,#e06c75); white-space:pre-wrap;">${esc(msg)}</div>`));
        } catch (_) { /* best-effort UI */ }
        return { output: `ERROR: ${msg}`, summary: `bash_git ${action} failed` };
    }

    const backing = (res.gitMeta && res.gitMeta.gitBacking) || (res.gitStatus && res.gitStatus.backing) || '';
    const headLabel = formatHeadLabel(res.head);
    const { notes, syncErrors } = collectSyncNotes(res);

    // Handle command failure or sync failure
    if (!res.ok || syncErrors.length > 0) {
        const errText = [
            res.stderr ? res.stderr.trimEnd() : '',
            res.stdout ? res.stdout.trimEnd() : '',
            ...syncErrors
        ].filter(Boolean).join('\n') || `git ${action} exited with code ${res.exitCode ?? 1}`;

        const badge = res.ok ? ['SYNC ERROR', '#e5c07b', 'rgba(229,192,123,0.18)'] : errBadge;
        try {
            await api.showUI(renderGitCard(
                `bash_git ${action}`,
                badge,
                backing,
                res.hasRepo ? headLabel : '',
                `<div style="background:rgba(224,108,117,0.08); border:1px solid rgba(224,108,117,0.35); border-radius:6px; padding:8px; white-space:pre-wrap; word-break:break-word; color:var(--red,#e06c75);">${esc(clip(errText))}</div>`,
                notes.join(' · ')
            ));
        } catch (_) { /* best-effort UI */ }

        const out = `ERROR: ${clip(errText)}`;
        return {
            output: typeof api?.cleanupText === 'function' ? api.cleanupText(out) : out,
            summary: `bash_git ${action} failed`
        };
    }

    // --- Action-specific formatting & UI cards -------------------------------
    if (action === 'status') {
        const parsed = parsePorcelainStatus(res.porcelain);
        const totalChanged = parsed.staged.length + parsed.unstaged.length + parsed.untracked.length;
        const badge = totalChanged === 0
            ? ['CLEAN', '#98c379', 'rgba(152,195,121,0.18)']
            : [`${totalChanged} CHANGED`, '#e5c07b', 'rgba(229,192,123,0.18)'];

        const sectionsHtml = [];
        const renderGroup = (heading, items, isUntracked = false) => {
            if (!items.length) return;
            const rows = items.map(it => {
                const code = isUntracked ? '??' : it.code;
                const fp = isUntracked ? it : it.path;
                const col = statusCodeColor(isUntracked ? '?' : it.code);
                return `<div style="display:flex; gap:8px; padding:1px 0;"><span style="color:${col}; font-weight:700; width:18px; flex-shrink:0;">${esc(code)}</span><span style="word-break:break-all;">${esc(fp)}</span></div>`;
            }).join('');
            sectionsHtml.push(`<div style="margin-bottom:6px;"><div style="font-size:10px; color:var(--dim,#85858f); text-transform:uppercase; letter-spacing:0.4px; margin-bottom:2px;">${esc(heading)} (${items.length})</div>${rows}</div>`);
        };

        renderGroup('Staged', parsed.staged);
        renderGroup('Modified (unstaged)', parsed.unstaged);
        renderGroup('Untracked', parsed.untracked, true);

        const bodyHtml = sectionsHtml.length
            ? `<div style="background:var(--bg-input,#1a1a1d); border:1px solid var(--border); border-radius:6px; padding:8px; max-height:320px; overflow:auto;">${sectionsHtml.join('')}</div>`
            : `<div style="color:var(--green,#98c379); padding:2px 0;">Working tree clean on <b>${esc(headLabel)}</b>.</div>`;

        await api.showUI(renderGitCard('bash_git status', badge, backing, headLabel, bodyHtml, notes.join(' · ')));

        const textLines = [
            `Branch/HEAD: ${headLabel} (backing: ${backing || 'unknown'})`
        ];
        if (parsed.staged.length) {
            textLines.push(`Staged (${parsed.staged.length}):`, ...parsed.staged.map(i => `  ${i.code}  ${i.path}`));
        }
        if (parsed.unstaged.length) {
            textLines.push(`Unstaged (${parsed.unstaged.length}):`, ...parsed.unstaged.map(i => `  ${i.code}  ${i.path}`));
        }
        if (parsed.untracked.length) {
            textLines.push(`Untracked (${parsed.untracked.length}):`, ...parsed.untracked.map(p => `  ?? ${p}`));
        }
        if (totalChanged === 0) {
            textLines.push('Working tree clean.');
        }
        const out = textLines.join('\n');
        return {
            output: typeof api?.cleanupText === 'function' ? api.cleanupText(out) : out,
            summary: totalChanged === 0 ? `bash_git status (${headLabel}, clean)` : `bash_git status (${totalChanged} changed)`
        };
    }

    if (action === 'log') {
        const commits = Array.isArray(res.commits) ? res.commits : [];
        const count = commits.length || String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean).length;
        let bodyHtml;
        let outText;

        if (commits.length > 0) {
            const rows = commits.map(c => `<tr>
                <td style="padding:4px 8px 4px 4px; color:var(--yellow,#e5c07b); font-weight:700; white-space:nowrap; vertical-align:top;">${esc(c.shortHash)}</td>
                <td style="padding:4px 8px 4px 0; color:var(--fg,#dcdfe7); word-break:break-word; vertical-align:top;">${esc(c.subject)}</td>
                <td style="padding:4px 8px 4px 0; color:var(--dim,#85858f); white-space:nowrap; vertical-align:top;">${esc(c.authorName)}</td>
                <td style="padding:4px 4px 4px 0; color:var(--dim,#85858f); white-space:nowrap; text-align:right; vertical-align:top;">${esc(formatCommitDate(c.timestamp))}</td>
            </tr>`).join('');
            bodyHtml = `<div style="background:var(--bg-input,#1a1a1d); border:1px solid var(--border); border-radius:6px; padding:4px 6px; max-height:360px; overflow:auto;">
                <table style="width:100%; border-collapse:collapse; font-size:11px;">${rows}</table>
            </div>`;
            outText = commits.map(c => `${c.shortHash} ${formatCommitDate(c.timestamp)} ${c.authorName}: ${c.subject}`).join('\n');
        } else {
            const raw = clip(String(res.stdout || '').trimEnd() || '(no commits yet)');
            bodyHtml = `<div style="background:var(--bg-input,#1a1a1d); border:1px solid var(--border); border-radius:6px; padding:8px; white-space:pre-wrap; max-height:360px; overflow:auto;">${esc(raw)}</div>`;
            outText = raw;
        }

        await api.showUI(renderGitCard('bash_git log', infoBadge(`${count} COMMIT${count === 1 ? '' : 'S'}`), backing, headLabel, bodyHtml));
        return {
            output: typeof api?.cleanupText === 'function' ? api.cleanupText(outText) : outText,
            summary: `bash_git log (${count} commit${count === 1 ? '' : 's'})`
        };
    }

    if (action === 'diff' || action === 'show') {
        const raw = clip(String(res.stdout || '').trimEnd());
        const title = action === 'diff'
            ? (args.staged ? 'bash_git diff --staged' : 'bash_git diff')
            : `bash_git show ${args.ref || args.target || 'HEAD'}`;
        if (!raw) {
            await api.showUI(renderGitCard(title, okBadge, backing, headLabel, '<div style="color:var(--dim,#85858f);">No differences.</div>'));
            return { output: 'No differences.', summary: `${title} (empty)` };
        }
        const diffLines = raw.split('\n');
        let added = 0;
        let removed = 0;
        for (const l of diffLines) {
            if (l.startsWith('+') && !l.startsWith('+++')) added++;
            else if (l.startsWith('-') && !l.startsWith('---')) removed++;
        }
        const badge = (added || removed)
            ? [`+${added} / -${removed}`, '#61afef', 'rgba(97,175,239,0.18)']
            : okBadge;
        await api.showUI(renderGitCard(title, badge, backing, headLabel, renderDiffHtml(raw)));
        return {
            output: typeof api?.cleanupText === 'function' ? api.cleanupText(raw) : raw,
            summary: `${title} (+${added}/-${removed})`
        };
    }

    if (action === 'branch') {
        const branches = Array.isArray(res.branches) ? res.branches : [];
        let bodyHtml;
        if (branches.length > 0) {
            const rows = branches.map(b => {
                const marker = b.current ? '*' : ' ';
                const nameStyle = b.current ? 'color:var(--green,#98c379); font-weight:700;' : 'color:var(--fg,#dcdfe7);';
                return `<div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:2px 0;">
                    <span style="${nameStyle}">${esc(marker)} ${esc(b.name)}</span>
                    <span style="color:var(--dim,#85858f); font-size:10.5px;">${esc((b.hash || '').slice(0, 7))}</span>
                </div>`;
            }).join('');
            bodyHtml = `<div style="background:var(--bg-input,#1a1a1d); border:1px solid var(--border); border-radius:6px; padding:8px; max-height:280px; overflow:auto;">${rows}</div>`;
        } else {
            const raw = clip(String(res.stdout || '').trimEnd() || '(no branches yet)');
            bodyHtml = `<div style="background:var(--bg-input,#1a1a1d); border:1px solid var(--border); border-radius:6px; padding:8px; white-space:pre-wrap;">${esc(raw)}</div>`;
        }

        const outLines = [];
        if (res.stdout && res.stdout.trim()) outLines.push(res.stdout.trimEnd());
        if (branches.length) {
            outLines.push(...branches.map(b => `${b.current ? '*' : ' '} ${b.name} ${(b.hash || '').slice(0, 7)}`));
        }
        const out = outLines.join('\n') || `Current HEAD: ${headLabel}`;
        await api.showUI(renderGitCard('bash_git branch', infoBadge(`${branches.length || 1} BRANCH${branches.length === 1 ? '' : 'ES'}`), backing, headLabel, bodyHtml, notes.join(' · ')));
        return {
            output: typeof api?.cleanupText === 'function' ? api.cleanupText(out) : out,
            summary: `bash_git branch (${headLabel})`
        };
    }

    if (action === 'commit') {
        const shortHash = res.head && res.head.hash ? res.head.hash.slice(0, 7) : '';
        const stagedList = Array.isArray(res.stagedPaths) ? res.stagedPaths : [];
        const rawOut = clip(String(res.stdout || '').trimEnd());
        const bodyParts = [];
        if (rawOut) {
            bodyParts.push(`<div style="background:var(--bg-input,#1a1a1d); border:1px solid var(--border); border-radius:6px; padding:8px; white-space:pre-wrap;">${esc(rawOut)}</div>`);
        }
        if (stagedList.length) {
            bodyParts.push(`<div style="margin-top:6px; font-size:10.5px; color:var(--dim,#85858f);">Staged (${stagedList.length}): ${esc(stagedList.join(', '))}</div>`);
        }
        await api.showUI(renderGitCard(
            'bash_git commit',
            [shortHash || 'COMMITTED', '#98c379', 'rgba(152,195,121,0.18)'],
            backing,
            headLabel,
            bodyParts.join('') || `Committed on ${esc(headLabel)}.`,
            notes.join(' · ')
        ));

        const lines = [rawOut || `Committed ${shortHash} on ${headLabel}.`];
        if (stagedList.length) lines.push(`Staged files (${stagedList.length}): ${stagedList.join(', ')}`);
        if (notes.length) lines.push(`[${notes.join(' | ')}]`);
        const out = lines.join('\n');
        return {
            output: typeof api?.cleanupText === 'function' ? api.cleanupText(out) : out,
            summary: `bash_git commit ${shortHash ? shortHash + ' ' : ''}(${stagedList.length} file${stagedList.length === 1 ? '' : 's'})`
        };
    }

    // init, restore, revert
    const rawOut = clip(String(res.stdout || '').trimEnd() || `git ${action} completed.`);
    await api.showUI(renderGitCard(
        `bash_git ${action}`,
        okBadge,
        backing,
        headLabel,
        `<div style="background:var(--bg-input,#1a1a1d); border:1px solid var(--border); border-radius:6px; padding:8px; white-space:pre-wrap;">${esc(rawOut)}</div>`,
        notes.join(' · ')
    ));

    const out = notes.length ? `${rawOut}\n[${notes.join(' | ')}]` : rawOut;
    return {
        output: typeof api?.cleanupText === 'function' ? api.cleanupText(out) : out,
        summary: `bash_git ${action} (${headLabel})`
    };
}
