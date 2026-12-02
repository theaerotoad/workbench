const VIEWER_META = {
    id: "workflow_viewer",
    name: "Workflow",
    description: "Clean-room multi-step LLM workflow runner for *.wf.json files with inputs, live streaming, human-in-the-loop editing, and run sidecars.",
    icon: "account_tree",
    color: "var(--magenta)",
    extensions: [".wf.json"],
    mode: "text",
    defaultView: "viewer",
    capabilities: ["read", "write", "relatedFiles", "writeRelated", "listFiles", "model"],
    settings: [
        {
            key: "defaultRunStorage",
            label: "Default Run Storage",
            type: "select",
            options: ["per-run", "latest", "ephemeral"],
            default: "per-run",
            description: "Where to persist workflow run sidecars by default (can be changed per session in the UI)."
        },
        {
            key: "autoLoadLatestRun",
            label: "Load latest run on open",
            type: "boolean",
            default: true,
            description: "Hydrate inputs and outputs from the most recent sidecar in runs/ when opening a workflow."
        },
        {
            key: "saveFullFileContentsInRuns",
            label: "Save full inlined files in runs",
            type: "boolean",
            default: false,
            description: "Store verbatim {{file:...}} contents in .wf.run.json sidecars instead of compact path/size references."
        }
    ]
};

const STARTER_WORKFLOW = {
    version: 1,
    title: "Spec Reviewer",
    description: "Reviews a workspace document against constraints and turns the critique into an actionable checklist.",
    defaults: {
        model: "active",
        params: {
            temperature: 0.4,
            max_completion_tokens: 4096
        }
    },
    inputs: [
        {
            id: "doc",
            label: "Document",
            type: "file",
            accept: [".md", ".txt"],
            required: true,
            description: "Workspace file to review"
        },
        {
            id: "focus",
            label: "Review Focus",
            type: "select",
            options: ["Architecture", "Security", "UX", "Performance"],
            default: "Architecture"
        },
        {
            id: "strict",
            label: "Strict Mode",
            type: "boolean",
            default: false
        },
        {
            id: "notes",
            label: "Extra Constraints",
            type: "textarea",
            placeholder: "Optional context or constraints..."
        }
    ],
    steps: [
        {
            id: "critique",
            name: "1. Identify Gaps",
            model: "active",
            system: "You are a candid, concise software architect. Do not pad responses.",
            prompt: "Focus: {{inputs.focus}} (strict={{inputs.strict}})\n\n--- Document ({{inputs.doc}}) ---\n{{file:inputs.doc}}\n\n--- Extra Constraints ---\n{{inputs.notes}}",
            params: {
                temperature: 0.3
            },
            pauseAfter: true
        },
        {
            id: "plan",
            name: "2. Action Checklist",
            model: "active",
            prompt: "Convert this critique into a prioritized markdown checklist:\n\n{{steps.critique.output}}",
            output: {
                format: "markdown",
                saveTo: "docs/{{inputs.focus}}-review.md",
                autoSave: false
            }
        }
    ]
};

const VALID_INPUT_TYPES = new Set(["text", "textarea", "number", "boolean", "select", "file"]);

function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[c]));
}

function formatDurationMs(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "";
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const sec = ms / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const m = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    return `${m}m ${rem}s`;
}

function formatBytes(n) {
    if (!Number.isFinite(n) || n < 0) return "0 B";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTokens(usage) {
    if (!usage || typeof usage !== "object") return "";
    const total = usage.total_tokens || ((usage.prompt_tokens || 0) + (usage.completion_tokens || 0));
    if (!total) return "";
    const p = usage.prompt_tokens || 0;
    const c = usage.completion_tokens || 0;
    return `${total.toLocaleString()} tok (${p.toLocaleString()} in / ${c.toLocaleString()} out)`;
}

function makeRunId() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const rand = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
    return `${stamp}-${rand}`;
}

function workflowPathParts(wfPath) {
    const norm = String(wfPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const idx = norm.lastIndexOf("/");
    const dir = idx === -1 ? "" : norm.slice(0, idx);
    const fileName = idx === -1 ? norm : norm.slice(idx + 1);
    const stem = fileName.replace(/\.wf\.json$/i, "") || fileName.replace(/\.json$/i, "") || "workflow";
    const runsDir = dir ? `${dir}/runs/${stem}` : `runs/${stem}`;
    return { dir, fileName, stem, runsDir };
}

function sanitizePathSegmentValue(val) {
    return String(val == null ? "" : val)
        .replace(/\\/g, "/")
        .replace(/\.\./g, "")
        .replace(/[/<>:"|?*\x00-\x1f]/g, "-")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-+|-+$/g, "");
}

function validateWorkflowSchema(raw) {
    const errors = [];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, errors: ["Root value must be a JSON object."] };
    }
    if (raw.version !== 1) {
        errors.push(`"version" must be 1 (found ${JSON.stringify(raw.version)}).`);
    }
    if (raw.title !== undefined && typeof raw.title !== "string") {
        errors.push('"title" must be a string.');
    }
    if (raw.description !== undefined && typeof raw.description !== "string") {
        errors.push('"description" must be a string.');
    }
    if (raw.defaults !== undefined && (!raw.defaults || typeof raw.defaults !== "object" || Array.isArray(raw.defaults))) {
        errors.push('"defaults" must be an object.');
    }

    const inputIds = new Set();
    if (raw.inputs !== undefined) {
        if (!Array.isArray(raw.inputs)) {
            errors.push('"inputs" must be an array.');
        } else {
            raw.inputs.forEach((inp, idx) => {
                if (!inp || typeof inp !== "object" || Array.isArray(inp)) {
                    errors.push(`inputs[${idx}] must be an object.`);
                    return;
                }
                if (typeof inp.id !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(inp.id)) {
                    errors.push(`inputs[${idx}].id must be a valid identifier (letters, digits, _, -).`);
                } else if (inputIds.has(inp.id)) {
                    errors.push(`Duplicate input id "${inp.id}".`);
                } else {
                    inputIds.add(inp.id);
                }
                const type = inp.type || "text";
                if (!VALID_INPUT_TYPES.has(type)) {
                    errors.push(`inputs[${idx}].type "${type}" is unsupported. Use: ${Array.from(VALID_INPUT_TYPES).join(", ")}.`);
                }
                if (type === "select" && (!Array.isArray(inp.options) || inp.options.length === 0)) {
                    errors.push(`inputs[${idx}] ("${inp.id || idx}") has type "select" but no "options" array.`);
                }
            });
        }
    }

    const stepIds = new Set();
    if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
        errors.push('"steps" must be a non-empty array.');
    } else {
        raw.steps.forEach((st, idx) => {
            if (!st || typeof st !== "object" || Array.isArray(st)) {
                errors.push(`steps[${idx}] must be an object.`);
                return;
            }
            if (typeof st.id !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(st.id)) {
                errors.push(`steps[${idx}].id must be a valid identifier (letters, digits, _, -).`);
            } else if (stepIds.has(st.id)) {
                errors.push(`Duplicate step id "${st.id}".`);
            } else {
                stepIds.add(st.id);
            }
            const hasPrompt = typeof st.prompt === "string" && st.prompt.length > 0;
            const hasMessages = Array.isArray(st.messages) && st.messages.length > 0;
            if (!hasPrompt && !hasMessages) {
                errors.push(`steps[${idx}] ("${st.id || idx}") must define either "prompt" or a non-empty "messages" array.`);
            }
            if (st.messages !== undefined) {
                if (!Array.isArray(st.messages)) {
                    errors.push(`steps[${idx}].messages must be an array.`);
                } else {
                    st.messages.forEach((m, mi) => {
                        if (!m || typeof m !== "object" || !["system", "user", "assistant"].includes(m.role)) {
                            errors.push(`steps[${idx}].messages[${mi}] must have role "system", "user", or "assistant".`);
                        }
                    });
                }
            }
        });
    }

    if (errors.length) return { ok: false, errors };
    return { ok: true, workflow: raw };
}

function renderInlineMarkdown(text) {
    const stashed = [];
    const stash = (html) => {
        const key = `\u0000MD${stashed.length}\u0000`;
        stashed.push(html);
        return key;
    };

    let s = esc(text);

    // Inline code
    s = s.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code class="wf-inline-code">${code}</code>`));

    // Links [label](url) - allow only http/https/mailto
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
        const cleanUrl = url.replace(/&/g, "&");
        if (/^(https?:|mailto:)/i.test(cleanUrl)) {
            return stash(`<a href="${esc(cleanUrl)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
        }
        return label;
    });

    // Bold & italic
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");

    // Restore stashed fragments
    s = s.replace(/\u0000MD(\d+)\u0000/g, (_, idx) => stashed[Number(idx)] || "");
    return s;
}

function renderMarkdown(mdText) {
    const src = String(mdText || "").replace(/\r\n/g, "\n");
    if (!src.trim()) return "";

    const lines = src.split("\n");
    const out = [];
    let i = 0;

    const isTableSep = (line) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
    const splitRow = (line) => {
        let trimmed = line.trim();
        if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
        if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
        return trimmed.split("|").map((c) => c.trim());
    };

    while (i < lines.length) {
        const line = lines[i];

        // Blank line
        if (!line.trim()) {
            i++;
            continue;
        }

        // Fenced code block
        const fenceMatch = line.match(/^\s*```([^\s`]*)\s*$/);
        if (fenceMatch) {
            const lang = fenceMatch[1] || "";
            const codeLines = [];
            i++;
            while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
                codeLines.push(lines[i]);
                i++;
            }
            if (i < lines.length) i++;
            out.push(`<pre class="wf-code-block">${lang ? `<div class="wf-code-lang">${esc(lang)}</div>` : ""}<code>${esc(codeLines.join("\n"))}</code></pre>`);
            continue;
        }

        // Heading
        const hMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
        if (hMatch) {
            const lvl = hMatch[1].length;
            out.push(`<h${lvl}>${renderInlineMarkdown(hMatch[2])}</h${lvl}>`);
            i++;
            continue;
        }

        // Horizontal rule
        if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
            out.push("<hr />");
            i++;
            continue;
        }

        // Blockquote
        if (/^\s*>\s?/.test(line)) {
            const bqLines = [];
            while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
                bqLines.push(lines[i].replace(/^\s*>\s?/, ""));
                i++;
            }
            out.push(`<blockquote>${renderMarkdown(bqLines.join("\n"))}</blockquote>`);
            continue;
        }

        // Table
        if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
            const headers = splitRow(line);
            i += 2;
            const rows = [];
            while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
                rows.push(splitRow(lines[i]));
                i++;
            }
            const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join("")}</tr></thead>`;
            const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, ci) => `<td>${renderInlineMarkdown(r[ci] || "")}</td>`).join("")}</tr>`).join("")}</tbody>`;
            out.push(`<div class="wf-table-scroll"><table>${thead}${tbody}</table></div>`);
            continue;
        }

        // Unordered list
        if (/^\s*[-*+]\s+/.test(line)) {
            const items = [];
            while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
                const body = lines[i].replace(/^\s*[-*+]\s+/, "");
                const taskMatch = body.match(/^\[( |x|X)\]\s+(.*)$/);
                if (taskMatch) {
                    const checked = taskMatch[1].toLowerCase() === "x";
                    items.push(`<li class="wf-task-item"><input type="checkbox" disabled ${checked ? "checked" : ""} /> <span>${renderInlineMarkdown(taskMatch[2])}</span></li>`);
                } else {
                    items.push(`<li>${renderInlineMarkdown(body)}</li>`);
                }
                i++;
            }
            out.push(`<ul>${items.join("")}</ul>`);
            continue;
        }

        // Ordered list
        if (/^\s*\d+\.\s+/.test(line)) {
            const items = [];
            while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
                const body = lines[i].replace(/^\s*\d+\.\s+/, "");
                items.push(`<li>${renderInlineMarkdown(body)}</li>`);
                i++;
            }
            out.push(`<ol>${items.join("")}</ol>`);
            continue;
        }

        // Paragraph
        const paraLines = [];
        while (
            i < lines.length &&
            lines[i].trim() &&
            !/^\s*```/.test(lines[i]) &&
            !/^#{1,6}\s+/.test(lines[i]) &&
            !/^\s*>\s?/.test(lines[i]) &&
            !/^\s*[-*+]\s+/.test(lines[i]) &&
            !/^\s*\d+\.\s+/.test(lines[i]) &&
            !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i])
        ) {
            paraLines.push(lines[i]);
            i++;
        }
        out.push(`<p>${paraLines.map((l) => renderInlineMarkdown(l)).join("<br />")}</p>`);
    }

    return out.join("\n");
}

function mergeParams(defaultParams, stepParams) {
    const out = {};
    const apply = (src) => {
        if (!src || typeof src !== "object" || Array.isArray(src)) return;
        for (const [k, v] of Object.entries(src)) {
            if (v === undefined) continue;
            if (k === "extra" && v && typeof v === "object" && !Array.isArray(v)) {
                out.extra = Object.assign({}, out.extra || {}, v);
            } else {
                out[k] = v;
            }
        }
    };
    apply(defaultParams);
    apply(stepParams);
    return out;
}

function findModelMatch(modelsList, spec, fallbackModel) {
    if (!spec || String(spec).trim().toLowerCase() === "active") {
        return { model: fallbackModel || modelsList[0] || null, matched: true, fallback: false };
    }
    const raw = String(spec).trim();
    const lower = raw.toLowerCase();
    let found = modelsList.find((m) => m.id === raw || (m.uuid && m.uuid.toLowerCase() === lower));
    if (!found && raw.includes("::")) {
        const idx = raw.indexOf("::");
        const p = raw.slice(0, idx).trim().toLowerCase();
        const n = raw.slice(idx + 2).trim().toLowerCase();
        found = modelsList.find((m) => m.provider.toLowerCase() === p && (m.name.toLowerCase() === n || (m.displayName || "").toLowerCase() === n));
    }
    if (!found && raw.includes("/")) {
        const idx = raw.indexOf("/");
        const p = raw.slice(0, idx).trim().toLowerCase();
        const n = raw.slice(idx + 1).trim().toLowerCase();
        found = modelsList.find((m) => m.provider.toLowerCase() === p && (m.name.toLowerCase() === n || (m.displayName || "").toLowerCase() === n));
    }
    if (!found) {
        found = modelsList.find((m) => m.name.toLowerCase() === lower || (m.displayName || "").toLowerCase() === lower);
    }
    if (found) return { model: found, matched: true, fallback: false };
    return { model: fallbackModel || modelsList[0] || null, matched: false, fallback: true };
}

function formatModelLabel(m) {
    if (!m) return "No model configured";
    const name = m.displayName || m.name || m.id;
    return m.provider ? `${name} (${m.provider})` : name;
}

async function mount(root, api) {
    const style = document.createElement("style");
    style.textContent = `
        .wf-shell { display: flex; flex-direction: column; width: 100%; height: 100%; background: var(--bg-main); color: var(--fg); overflow: hidden; }
        .wf-header { display: flex; flex-direction: column; gap: 8px; padding: 10px 14px; background: var(--bg-panel); border-bottom: 1px solid var(--border); flex-shrink: 0; }
        .wf-header-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
        .wf-title-block { min-width: 180px; flex: 1; }
        .wf-title { font-size: 15px; font-weight: 600; color: var(--fg); margin: 0; line-height: 1.25; }
        .wf-desc { font-size: 12px; color: var(--dim); margin: 2px 0 0; line-height: 1.35; }
        .wf-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .wf-header-controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 12px; }
        .wf-ctrl-group { display: flex; align-items: center; gap: 5px; }
        .wf-ctrl-label { font-size: 11px; color: var(--dim); white-space: nowrap; }
        .wf-select, .wf-input, .wf-textarea {
            background: var(--bg-input); color: var(--fg); border: 1px solid var(--border);
            border-radius: 5px; font-size: 12px; font-family: inherit; outline: none;
        }
        .wf-select { padding: 4px 8px; max-width: 240px; }
        .wf-input { padding: 5px 8px; width: 100%; }
        .wf-textarea { padding: 6px 8px; width: 100%; resize: vertical; min-height: 64px; font-family: var(--font-sans); line-height: 1.4; }
        .wf-select:focus, .wf-input:focus, .wf-textarea:focus { border-color: var(--primary); }
        .wf-btn {
            display: inline-flex; align-items: center; gap: 5px; padding: 5px 10px; border-radius: 5px;
            border: 1px solid var(--border); background: var(--bg-input); color: var(--fg);
            font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap; transition: border-color 0.12s, background 0.12s;
        }
        .wf-btn:hover:not(:disabled) { border-color: var(--primary); color: var(--primary); }
        .wf-btn:disabled { opacity: 0.45; cursor: default; }
        .wf-btn-sm { padding: 3px 7px; font-size: 11px; }
        .wf-btn-primary { background: var(--primary); border-color: var(--primary); color: #fff; }
        .wf-btn-primary:hover:not(:disabled) { filter: brightness(1.08); color: #fff; border-color: var(--primary); }
        .wf-btn-danger { background: rgba(248, 81, 73, 0.14); border-color: var(--red, #f85149); color: var(--red, #f85149); }
        .wf-btn-danger:hover:not(:disabled) { background: rgba(248, 81, 73, 0.24); color: var(--red, #f85149); border-color: var(--red, #f85149); }
        .wf-btn-success { background: rgba(63, 185, 80, 0.14); border-color: var(--green, #3fb950); color: var(--green, #3fb950); }
        .wf-btn-success:hover:not(:disabled) { background: rgba(63, 185, 80, 0.24); color: var(--green, #3fb950); border-color: var(--green, #3fb950); }
        .wf-check-label { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--dim); cursor: pointer; user-select: none; }
        .wf-ro-pill { font-size: 11px; padding: 2px 7px; border-radius: 999px; background: rgba(245, 158, 11, 0.16); color: var(--yellow, #f59e0b); border: 1px solid rgba(245, 158, 11, 0.35); }

        .wf-body { flex: 1; display: flex; min-height: 0; overflow: hidden; }
        .wf-inputs-pane {
            width: 300px; flex-shrink: 0; border-right: 1px solid var(--border); background: var(--bg-panel);
            display: flex; flex-direction: column; min-height: 0; overflow: hidden;
        }
        .wf-pane-head {
            display: flex; align-items: center; justify-content: space-between; padding: 8px 12px;
            border-bottom: 1px solid var(--border); font-size: 11px; font-weight: 600;
            text-transform: uppercase; letter-spacing: 0.04em; color: var(--dim); flex-shrink: 0;
        }
        .wf-inputs-scroll { flex: 1; overflow: auto; padding: 12px; display: flex; flex-direction: column; gap: 12px; }
        .wf-field { display: flex; flex-direction: column; gap: 4px; position: relative; }
        .wf-field.missing .wf-input, .wf-field.missing .wf-textarea, .wf-field.missing .wf-select { border-color: var(--red, #f85149); }
        .wf-field-label { font-size: 12px; font-weight: 500; color: var(--fg); display: flex; align-items: center; gap: 4px; }
        .wf-req { color: var(--red, #f85149); }
        .wf-field-desc { font-size: 11px; color: var(--dim); line-height: 1.3; }
        .wf-bool-row { display: flex; align-items: center; gap: 8px; padding: 4px 0; cursor: pointer; font-size: 12px; }
        .wf-file-row { display: flex; align-items: center; gap: 4px; }
        .wf-file-wrap { position: relative; flex: 1; }
        .wf-file-dropdown {
            position: absolute; left: 0; right: 0; top: calc(100% + 2px); z-index: 25;
            max-height: 220px; overflow: auto; background: var(--bg-panel); border: 1px solid var(--border-highlight, var(--border));
            border-radius: 6px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35); display: none;
        }
        .wf-file-dropdown.open { display: block; }
        .wf-file-opt {
            padding: 6px 8px; font-size: 11px; font-family: var(--font-mono); color: var(--fg);
            cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .wf-file-opt:hover { background: var(--bg-hover, rgba(255,255,255,0.08)); color: var(--primary); }
        .wf-file-empty { padding: 8px; font-size: 11px; color: var(--dim); text-align: center; }

        .wf-steps-pane { flex: 1; overflow: auto; padding: 14px 16px; display: flex; flex-direction: column; gap: 14px; min-width: 0; }
        .wf-step-card {
            flex-shrink: 0; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-panel);
            display: flex; flex-direction: column; overflow: hidden; transition: border-color 0.15s;
        }
        .wf-step-card.status-running { border-color: var(--primary); }
        .wf-step-card.status-paused { border-color: var(--yellow, #f59e0b); }
        .wf-step-card.status-error { border-color: var(--red, #f85149); }

        .wf-step-head {
            display: flex; align-items: center; justify-content: space-between; gap: 8px;
            padding: 9px 12px; border-bottom: 1px solid var(--border); flex-wrap: wrap;
            background: rgba(128, 128, 128, 0.04);
        }
        .wf-step-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
        .wf-step-name { font-size: 13px; font-weight: 600; color: var(--fg); }
        .wf-step-id { font-size: 11px; font-family: var(--font-mono); color: var(--dim); }
        .wf-pill {
            display: inline-flex; align-items: center; gap: 4px; font-size: 10px; font-weight: 600;
            text-transform: uppercase; letter-spacing: 0.03em; padding: 2px 7px; border-radius: 999px;
            border: 1px solid var(--border); color: var(--dim);
        }
        .wf-pill.running { border-color: var(--primary); color: var(--primary); background: rgba(var(--primary-rgb, 255, 122, 80), 0.12); }
        .wf-pill.done { border-color: var(--green, #3fb950); color: var(--green, #3fb950); background: rgba(63, 185, 80, 0.12); }
        .wf-pill.paused { border-color: var(--yellow, #f59e0b); color: var(--yellow, #f59e0b); background: rgba(245, 158, 11, 0.14); }
        .wf-pill.error { border-color: var(--red, #f85149); color: var(--red, #f85149); background: rgba(248, 81, 73, 0.12); }
        .wf-pill.aborted { border-color: var(--dim); color: var(--dim); }
        .wf-pill.edited { border-color: var(--blue, #3b82f6); color: var(--blue, #3b82f6); background: rgba(59, 130, 246, 0.12); }
        .wf-pill.warn { border-color: var(--yellow, #f59e0b); color: var(--yellow, #f59e0b); }

        .wf-step-subbar {
            display: flex; align-items: center; justify-content: space-between; gap: 8px;
            padding: 6px 12px; border-bottom: 1px solid var(--border); flex-wrap: wrap; font-size: 11px; color: var(--dim);
        }
        .wf-step-meta-left, .wf-step-meta-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .wf-step-actions { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
        .wf-stat-text { font-family: var(--font-mono); font-size: 11px; color: var(--dim); }
        .wf-save-link {
            font-family: var(--font-mono); font-size: 11px; color: var(--blue, #60a5fa);
            cursor: pointer; background: none; border: none; padding: 0; text-decoration: underline;
        }
        .wf-save-link:hover { color: var(--primary); }

        .wf-pause-banner {
            display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
            padding: 8px 12px; background: rgba(245, 158, 11, 0.12); border-bottom: 1px solid rgba(245, 158, 11, 0.3);
            font-size: 12px; color: var(--fg);
        }
        .wf-error-banner {
            padding: 8px 12px; background: rgba(248, 81, 73, 0.1); border-bottom: 1px solid rgba(248, 81, 73, 0.3);
            color: var(--red, #f85149); font-family: var(--font-mono); font-size: 12px; white-space: pre-wrap;
        }
        .wf-save-inline {
            display: flex; align-items: center; gap: 6px; padding: 7px 12px;
            border-bottom: 1px solid var(--border); background: var(--bg-main);
        }
        .wf-save-inline .wf-input { max-width: 360px; font-family: var(--font-mono); font-size: 11px; }

        .wf-inspect-panel {
            padding: 10px 12px; border-bottom: 1px solid var(--border); background: var(--bg-main);
            display: flex; flex-direction: column; gap: 8px; max-height: 320px; overflow: auto;
        }
        .wf-inspect-msg { border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
        .wf-inspect-role {
            padding: 3px 8px; font-size: 10px; font-weight: 600; text-transform: uppercase;
            background: var(--bg-panel); border-bottom: 1px solid var(--border); color: var(--dim);
        }
        .wf-inspect-body {
            margin: 0; padding: 8px; font-family: var(--font-mono); font-size: 11px;
            white-space: pre-wrap; word-break: break-word; color: var(--fg); max-height: 180px; overflow: auto;
        }

        .wf-reasoning { border-bottom: 1px solid var(--border); background: rgba(128, 128, 128, 0.03); }
        .wf-reasoning summary {
            padding: 6px 12px; font-size: 11px; color: var(--dim); cursor: pointer; user-select: none;
            font-weight: 500;
        }
        .wf-reasoning-body {
            margin: 0; padding: 0 12px 10px; font-family: var(--font-mono); font-size: 11px;
            color: var(--dim); white-space: pre-wrap; word-break: break-word; max-height: 240px; overflow: auto;
        }

        .wf-output-wrap { padding: 12px; min-height: 44px; max-height: 420px; overflow: auto; background: var(--bg-main); }
        .wf-step-card.status-running .wf-output-wrap { height: 340px; max-height: 340px; }
        .wf-step-card.output-expanded .wf-output-wrap { height: auto; max-height: none; }
        .wf-output-empty { font-size: 12px; color: var(--dim); font-style: italic; }
        .wf-output-edit {
            width: 100%; min-height: 200px; padding: 10px; font-family: var(--font-mono); font-size: 12px;
            line-height: 1.5; background: var(--bg-input); color: var(--fg); border: 1px solid var(--primary);
            border-radius: 6px; resize: vertical; outline: none;
        }
        .wf-output-text {
            margin: 0; font-family: var(--font-mono); font-size: 12px; line-height: 1.5;
            white-space: pre-wrap; word-break: break-word; color: var(--fg);
        }
        .wf-json-meta { font-size: 11px; margin-bottom: 6px; display: flex; align-items: center; gap: 6px; }

        .wf-md { font-size: 13px; line-height: 1.55; color: var(--fg); word-break: break-word; }
        .wf-md > :first-child { margin-top: 0; }
        .wf-md > :last-child { margin-bottom: 0; }
        .wf-md h1, .wf-md h2, .wf-md h3, .wf-md h4 { margin: 14px 0 6px; font-weight: 600; line-height: 1.3; }
        .wf-md h1 { font-size: 1.35em; border-bottom: 1px solid var(--border); padding-bottom: 4px; }
        .wf-md h2 { font-size: 1.2em; }
        .wf-md h3 { font-size: 1.08em; }
        .wf-md p { margin: 8px 0; }
        .wf-md ul, .wf-md ol { margin: 6px 0; padding-left: 22px; }
        .wf-md li { margin: 3px 0; }
        .wf-md li.wf-task-item { list-style: none; margin-left: -18px; display: flex; align-items: flex-start; gap: 6px; }
        .wf-md blockquote { margin: 8px 0; padding: 4px 12px; border-left: 3px solid var(--primary); color: var(--dim); background: rgba(128,128,128,0.05); }
        .wf-md hr { border: none; border-top: 1px solid var(--border); margin: 12px 0; }
        .wf-md a { color: var(--primary); text-decoration: underline; }
        .wf-inline-code { padding: 1px 5px; border-radius: 4px; background: rgba(128, 128, 128, 0.16); font-family: var(--font-mono); font-size: 0.9em; }
        .wf-code-block {
            margin: 8px 0; padding: 10px; border-radius: 6px; background: var(--bg-panel);
            border: 1px solid var(--border); overflow: auto; font-family: var(--font-mono); font-size: 12px; line-height: 1.45;
        }
        .wf-code-lang { font-size: 10px; text-transform: uppercase; color: var(--dim); margin-bottom: 6px; }
        .wf-table-scroll { overflow: auto; margin: 8px 0; }
        .wf-md table { border-collapse: collapse; width: 100%; font-size: 12px; }
        .wf-md th, .wf-md td { border: 1px solid var(--border); padding: 5px 8px; text-align: left; }
        .wf-md th { background: var(--bg-panel); font-weight: 600; }

        .wf-empty-state, .wf-invalid-state {
            max-width: 560px; margin: 48px auto; padding: 24px; border-radius: 10px;
            border: 1px solid var(--border); background: var(--bg-panel); text-align: center;
        }
        .wf-empty-state h2, .wf-invalid-state h2 { margin: 0 0 8px; font-size: 16px; }
        .wf-empty-state p, .wf-invalid-state p { margin: 0 0 16px; font-size: 13px; color: var(--dim); line-height: 1.45; }
        .wf-invalid-list { text-align: left; margin: 0 0 14px; padding-left: 18px; color: var(--red, #f85149); font-family: var(--font-mono); font-size: 12px; }
        .wf-invalid-list li { margin: 4px 0; }

        .wf-inputs-toggle { display: none; }
        @media (max-width: 860px) {
            .wf-body { flex-direction: column; overflow: auto; }
            .wf-inputs-pane { width: 100%; border-right: none; border-bottom: 1px solid var(--border); flex-shrink: 0; max-height: 45vh; }
            .wf-inputs-pane.collapsed .wf-inputs-scroll { display: none; }
            .wf-inputs-toggle { display: inline-flex; }
            .wf-steps-pane { overflow: visible; }
        }
    `;
    document.head.appendChild(style);

    let settings = (await api.getAllSettings()) || {};
    let modelsList = [];
    let modelsLoaded = false;
    let historyLoaded = false;
    let initialActiveModel = null;
    let selectedDefaultModelId = "";
    let userSelectedDefaultModel = false;
    let runStorageMode = ["per-run", "latest", "ephemeral"].includes(settings.defaultRunStorage)
        ? settings.defaultRunStorage
        : "per-run";
    let saveFullFilesInRun = !!settings.saveFullFileContentsInRuns;

    let workflow = null;
    let parseState = { kind: "loading", errors: [] }; // 'loading' | 'empty' | 'error' | 'ready'
    let inputValues = {};
    let missingInputIds = new Set();
    let stepStates = {}; // stepId -> state object
    let stepModelOverrides = {}; // stepId -> '' (default) | model.id
    let stepAutoSaveOverrides = {}; // stepId -> boolean
    let inputsCollapsedMobile = false;

    let runId = null;
    let runStartedAt = null;
    let runFinishedAt = null;
    let currentSidecarPath = null;
    let runHistoryFiles = []; // sorted paths
    let selectedRunHistoryPath = ""; // "" = current run

    let isRunning = false;
    let pausedAtIndex = -1; // step index paused after (next step to run is pausedAtIndex + 1)
    let activeStreamHandle = null;
    let runAbortRequested = false;

    let cachedWorkspaceFiles = null;
    let openFileDropdownId = null;

    const wfParts = workflowPathParts(api.file.path);

    function createEmptyStepState() {
        return {
            status: "idle", // idle | running | paused | done | aborted | error
            model: null,
            params: {},
            messages: null,
            redactedMessages: null,
            reasoning: "",
            output: "",
            edited: false,
            usage: null,
            elapsedMs: 0,
            savedTo: null,
            error: null,
            inspectOpen: false,
            inspectLoading: false,
            inspectError: null,
            inspectPreview: null,
            editMode: false,
            expanded: false,
            savePromptOpen: false,
            saveDraftPath: ""
        };
    }

    function ensureStepState(stepId) {
        if (!stepStates[stepId]) stepStates[stepId] = createEmptyStepState();
        return stepStates[stepId];
    }

    function isStepAutoSaveEnabled(step) {
        if (!step) return false;
        if (Object.prototype.hasOwnProperty.call(stepAutoSaveOverrides, step.id)) {
            return !!stepAutoSaveOverrides[step.id];
        }
        return !!(step.output && step.output.autoSave);
    }

    function effectiveRunStorageMode() {
        return api.file.readOnly ? "ephemeral" : runStorageMode;
    }

    function getDefaultModelForWorkflow() {
        const chosen = modelsList.find((m) => m.id === selectedDefaultModelId);
        if (chosen) return chosen;
        if (initialActiveModel) return initialActiveModel;
        return modelsList[0] || null;
    }

    function resolveStepModel(step) {
        const overrideId = stepModelOverrides[step.id];
        if (overrideId) {
            const ov = modelsList.find((m) => m.id === overrideId);
            if (ov) return { model: ov, matched: true, fallback: false, source: "override" };
        }
        const wfDefault = getDefaultModelForWorkflow();
        const spec = step.model;
        if (!spec || String(spec).trim().toLowerCase() === "active") {
            return { model: wfDefault, matched: true, fallback: false, source: "default" };
        }
        const res = findModelMatch(modelsList, spec, wfDefault);
        return { ...res, source: "step" };
    }

    function updateDocBarActions() {
        const actions = [];
        if (parseState.kind === "ready") {
            if (isRunning) {
                actions.push({ id: "stop", label: "Stop", icon: "stop", title: "Abort active generation", active: true });
            } else if (pausedAtIndex >= 0) {
                actions.push({ id: "continue", label: "Continue", icon: "play_arrow", title: "Continue workflow from paused step", active: true });
            } else {
                actions.push({ id: "run_all", label: "Run", icon: "play_arrow", title: "Run all workflow steps" });
            }
            actions.push({ id: "reload_runs", label: "Reload Runs", icon: "history", title: "Refresh run history from runs/" });
        }
        api.setActions(actions);
    }

    function applyDefaultModelSelection() {
        const stillExists = selectedDefaultModelId && modelsList.some((m) => m.id === selectedDefaultModelId);
        if (stillExists && userSelectedDefaultModel) return;

        const wfModelSpec = workflow?.defaults?.model;
        if (wfModelSpec && String(wfModelSpec).trim().toLowerCase() !== "active") {
            const res = findModelMatch(modelsList, wfModelSpec, initialActiveModel);
            selectedDefaultModelId = res.model ? res.model.id : "";
            return;
        }
        if (stillExists) return;
        if (initialActiveModel && modelsList.some((m) => m.id === initialActiveModel.id)) {
            selectedDefaultModelId = initialActiveModel.id;
        } else if (modelsList.length > 0) {
            selectedDefaultModelId = modelsList[0].id;
        } else {
            selectedDefaultModelId = "";
        }
    }

    async function loadModelsSnapshot({ notifyOnError = false } = {}) {
        try {
            const [list, active] = await Promise.all([api.listModels(), api.getActiveModel()]);
            modelsList = Array.isArray(list) ? list : [];
            modelsLoaded = true;
            if (!initialActiveModel && active) {
                initialActiveModel = active;
            } else if (!initialActiveModel && modelsList.length > 0) {
                initialActiveModel = modelsList[0];
            }
            applyDefaultModelSelection();
        } catch (err) {
            console.error("[workflow_viewer] Failed to load models:", err);
            modelsList = [];
            modelsLoaded = false;
            if (notifyOnError) {
                api.showToast("Could not load models: " + (err?.message || String(err)), "error");
            }
        }
    }

    async function loadRunHistoryList() {
        try {
            const files = await api.listFiles({ prefix: wfParts.runsDir, extensions: [".wf.run.json"] });
            const list = Array.isArray(files) ? files : [];
            // Put latest.wf.run.json first if present, then newest timestamps descending
            list.sort((a, b) => {
                const aLatest = /\/latest\.wf\.run\.json$/i.test(a) || a.toLowerCase() === "latest.wf.run.json";
                const bLatest = /\/latest\.wf\.run\.json$/i.test(b) || b.toLowerCase() === "latest.wf.run.json";
                if (aLatest && !bLatest) return -1;
                if (bLatest && !aLatest) return 1;
                return b.localeCompare(a);
            });
            runHistoryFiles = list;
        } catch (_) {
            runHistoryFiles = [];
        }
    }

    function initInputsFromWorkflow(prevValues) {
        const next = {};
        const defs = Array.isArray(workflow?.inputs) ? workflow.inputs : [];
        for (const inp of defs) {
            if (prevValues && Object.prototype.hasOwnProperty.call(prevValues, inp.id)) {
                next[inp.id] = prevValues[inp.id];
            } else if (inp.default !== undefined) {
                next[inp.id] = inp.default;
            } else if (inp.type === "boolean") {
                next[inp.id] = false;
            } else if (inp.type === "select" && Array.isArray(inp.options) && inp.options.length > 0) {
                next[inp.id] = inp.options[0];
            } else {
                next[inp.id] = "";
            }
        }
        inputValues = next;
    }

    function initStepsFromWorkflow(preserveExisting) {
        const next = {};
        const steps = Array.isArray(workflow?.steps) ? workflow.steps : [];
        for (const st of steps) {
            if (preserveExisting && stepStates[st.id]) {
                next[st.id] = stepStates[st.id];
            } else {
                next[st.id] = createEmptyStepState();
            }
        }
        stepStates = next;
    }

    async function loadSidecarRun(path) {
        if (!path) return;
        try {
            const raw = await api.readRelatedText(path, { rootRelative: true });
            const rec = JSON.parse(raw);
            if (!rec || typeof rec !== "object") throw new Error("Invalid run record.");
            runId = rec.runId || null;
            runStartedAt = rec.startedAt || null;
            runFinishedAt = rec.finishedAt || null;
            currentSidecarPath = path;
            selectedRunHistoryPath = path;
            pausedAtIndex = -1;

            if (rec.inputs && typeof rec.inputs === "object") {
                initInputsFromWorkflow(rec.inputs);
            }
            const nextSteps = {};
            const steps = Array.isArray(workflow?.steps) ? workflow.steps : [];
            for (const st of steps) {
                const saved = rec.steps && rec.steps[st.id];
                const base = createEmptyStepState();
                if (saved && typeof saved === "object") {
                    base.status = saved.status || (saved.output ? "done" : "idle");
                    base.model = saved.model || null;
                    base.params = saved.params || {};
                    base.messages = Array.isArray(saved.messages) ? saved.messages : null;
                    base.reasoning = typeof saved.reasoning === "string" ? saved.reasoning : "";
                    base.output = typeof saved.output === "string" ? saved.output : "";
                    base.edited = !!saved.edited;
                    base.usage = saved.usage || null;
                    base.elapsedMs = Number(saved.elapsedMs) || 0;
                    base.savedTo = saved.savedTo || null;
                    base.error = saved.error || null;
                }
                nextSteps[st.id] = base;
            }
            stepStates = nextSteps;
            render();
        } catch (err) {
            api.showToast("Failed to load run: " + (err?.message || String(err)), "error");
        }
    }

    function computeOverallRunStatus() {
        const steps = Array.isArray(workflow?.steps) ? workflow.steps : [];
        const states = steps.map((s) => ensureStepState(s.id).status);
        if (states.includes("running")) return "running";
        if (states.includes("error")) return "error";
        if (pausedAtIndex >= 0 || states.includes("paused")) return "paused";
        if (states.includes("aborted")) return "aborted";
        if (states.length > 0 && states.every((st) => st === "done")) return "completed";
        if (states.some((st) => st === "done")) return "partial";
        return "idle";
    }

    async function persistRunSidecar() {
        const mode = effectiveRunStorageMode();
        if (mode === "ephemeral" || !workflow) return;
        if (!runId) runId = makeRunId();
        if (!runStartedAt) runStartedAt = Date.now();

        const targetPath = mode === "latest"
            ? `${wfParts.runsDir}/latest.wf.run.json`
            : (currentSidecarPath && currentSidecarPath.startsWith(wfParts.runsDir + "/") && !currentSidecarPath.endsWith("/latest.wf.run.json")
                ? currentSidecarPath
                : `${wfParts.runsDir}/${runId}.wf.run.json`);

        const serializedSteps = {};
        for (const step of workflow.steps || []) {
            const st = ensureStepState(step.id);
            const messagesToSave = saveFullFilesInRun
                ? st.messages
                : (st.redactedMessages || st.messages);
            serializedSteps[step.id] = {
                status: st.status,
                model: st.model,
                params: st.params,
                messages: messagesToSave,
                filesInlined: saveFullFilesInRun,
                reasoning: st.reasoning,
                output: st.output,
                edited: !!st.edited,
                usage: st.usage,
                elapsedMs: st.elapsedMs,
                savedTo: st.savedTo,
                error: st.error
            };
        }

        const record = {
            format: "ion-workflow-run",
            version: 1,
            runId,
            workflowPath: api.file.path,
            startedAt: runStartedAt,
            finishedAt: runFinishedAt || Date.now(),
            status: computeOverallRunStatus(),
            inputs: { ...inputValues },
            steps: serializedSteps
        };

        try {
            await api.writeRelatedFile(targetPath, JSON.stringify(record, null, 2) + "\n", {
                rootRelative: true,
                sidecar: true
            });
            currentSidecarPath = targetPath;
            selectedRunHistoryPath = targetPath;
            if (!runHistoryFiles.includes(targetPath)) {
                await loadRunHistoryList();
            }
        } catch (err) {
            api.showToast("Could not save run sidecar: " + (err?.message || String(err)), "error");
        }
    }

    async function interpolateTemplate(templateText, fileCache) {
        const src = String(templateText ?? "");
        const re = /\{\{\s*([^}]+?)\s*\}\}/g;
        let wireOut = "";
        let redactedOut = "";
        let lastIdx = 0;
        let match;

        const readReferencedFile = async (rawPath) => {
            const trimmed = String(rawPath || "").trim();
            if (!trimmed) throw new Error("Empty file path in template reference.");
            const rootRelative = !(trimmed.startsWith("./") || trimmed.startsWith("../"));
            const cacheKey = `${rootRelative ? "R" : "L"}:${trimmed}`;
            if (!fileCache.has(cacheKey)) {
                const text = await api.readRelatedText(trimmed, { rootRelative });
                const byteLen = new TextEncoder().encode(text).byteLength;
                fileCache.set(cacheKey, { path: trimmed, text, byteLen });
            }
            return fileCache.get(cacheKey);
        };

        while ((match = re.exec(src)) !== null) {
            const literal = src.slice(lastIdx, match.index);
            wireOut += literal;
            redactedOut += literal;
            lastIdx = re.lastIndex;

            const expr = match[1].trim();

            if (expr.startsWith("file:inputs.")) {
                const inputId = expr.slice("file:inputs.".length).trim();
                const filePath = String(inputValues[inputId] ?? "").trim();
                if (!filePath) {
                    throw new Error(`Input "${inputId}" has no file selected (required by {{${expr}}}).`);
                }
                const loaded = await readReferencedFile(filePath);
                wireOut += loaded.text;
                redactedOut += `[file: ${loaded.path} · ${formatBytes(loaded.byteLen)}]`;
            } else if (expr.startsWith("file:")) {
                const fixedPath = expr.slice("file:".length).trim();
                const loaded = await readReferencedFile(fixedPath);
                wireOut += loaded.text;
                redactedOut += `[file: ${loaded.path} · ${formatBytes(loaded.byteLen)}]`;
            } else if (expr.startsWith("inputs.")) {
                const inputId = expr.slice("inputs.".length).trim();
                const val = inputValues[inputId];
                const str = val == null ? "" : String(val);
                wireOut += str;
                redactedOut += str;
            } else if (expr.startsWith("steps.") && expr.endsWith(".output")) {
                const stepId = expr.slice("steps.".length, -".output".length).trim();
                const prior = stepStates[stepId];
                const str = prior && typeof prior.output === "string" ? prior.output : "";
                wireOut += str;
                redactedOut += str;
            } else {
                // Unknown placeholder: leave verbatim
                wireOut += match[0];
                redactedOut += match[0];
            }
        }

        const tail = src.slice(lastIdx);
        wireOut += tail;
        redactedOut += tail;
        return { wire: wireOut, redacted: redactedOut };
    }

    function resolveSaveToPath(rawPattern) {
        if (typeof rawPattern !== "string" || !rawPattern.trim()) return "";
        const interpolated = rawPattern.replace(/\{\{\s*inputs\.([a-zA-Z_][a-zA-Z0-9_-]*)\s*\}\}/g, (_, inputId) => {
            return sanitizePathSegmentValue(inputValues[inputId] ?? "");
        });
        const clean = interpolated.trim().replace(/\\/g, "/").replace(/^\/+/, "");
        if (!clean) return "";
        const segs = clean.split("/");
        if (segs.some((s) => !s || s === "." || s === "..")) {
            throw new Error(`Unsafe saveTo path: "${clean}"`);
        }
        return segs.join("/");
    }

    async function resolveStepPayload(step) {
        const fileCache = new Map();
        const wireMessages = [];
        const redactedMessages = [];

        if (Array.isArray(step.messages) && step.messages.length > 0) {
            if (typeof step.system === "string" && step.system.trim() && step.messages[0].role !== "system") {
                const sys = await interpolateTemplate(step.system, fileCache);
                if (sys.wire.trim()) {
                    wireMessages.push({ role: "system", content: sys.wire });
                    redactedMessages.push({ role: "system", content: sys.redacted });
                }
            }
            for (const m of step.messages) {
                const interp = await interpolateTemplate(m.content || "", fileCache);
                wireMessages.push({ role: m.role, content: interp.wire });
                redactedMessages.push({ role: m.role, content: interp.redacted });
            }
        } else {
            if (typeof step.system === "string" && step.system.trim()) {
                const sys = await interpolateTemplate(step.system, fileCache);
                if (sys.wire.trim()) {
                    wireMessages.push({ role: "system", content: sys.wire });
                    redactedMessages.push({ role: "system", content: sys.redacted });
                }
            }
            const usr = await interpolateTemplate(step.prompt || "", fileCache);
            wireMessages.push({ role: "user", content: usr.wire });
            redactedMessages.push({ role: "user", content: usr.redacted });
        }

        const params = mergeParams(workflow?.defaults?.params, step.params);
        const modelRes = resolveStepModel(step);
        return { wireMessages, redactedMessages, params, modelRes };
    }

    function validateRequiredInputs() {
        missingInputIds = new Set();
        const defs = Array.isArray(workflow?.inputs) ? workflow.inputs : [];
        const missingLabels = [];
        for (const inp of defs) {
            if (!inp.required) continue;
            const val = inputValues[inp.id];
            const empty = val === undefined || val === null || (typeof val === "string" && !val.trim());
            if (empty) {
                missingInputIds.add(inp.id);
                missingLabels.push(inp.label || inp.id);
            }
        }
        if (missingLabels.length > 0) {
            render();
            api.showToast(`Missing required input(s): ${missingLabels.join(", ")}`, "error");
            return false;
        }
        return true;
    }

    async function saveStepOutputToPath(step, pathStr, { silent = false } = {}) {
        if (api.file.readOnly) {
            if (!silent) api.showToast("Workspace is read-only.", "error");
            return false;
        }
        const st = ensureStepState(step.id);
        const trimmed = String(pathStr || "").trim();
        if (!trimmed) {
            if (!silent) api.showToast("Enter a workspace file path to save.", "error");
            return false;
        }
        try {
            const rootRelative = !(trimmed.startsWith("./") || trimmed.startsWith("../"));
            const res = await api.writeRelatedFile(trimmed, st.output || "", { rootRelative, sidecar: false });
            st.savedTo = (res && res.path) ? res.path : trimmed;
            st.savePromptOpen = false;
            if (!silent) api.showToast(`Saved output to ${st.savedTo}`, "success");
            await persistRunSidecar();
            render();
            return true;
        } catch (err) {
            if (!silent) api.showToast("Save failed: " + (err?.message || String(err)), "error");
            else st.error = `Auto-save failed: ${err?.message || String(err)}`;
            return false;
        }
    }

    function updateStreamingCardDom(stepId) {
        const card = root.querySelector(`[data-step-card="${CSS.escape(stepId)}"]`);
        if (!card) return;
        const st = ensureStepState(stepId);
        const step = (workflow?.steps || []).find((s) => s.id === stepId);

        const reasoningWrap = card.querySelector("[data-live-reasoning]");
        if (reasoningWrap) {
            if (st.reasoning) {
                reasoningWrap.style.display = "";
                const sum = reasoningWrap.querySelector("summary");
                const pre = reasoningWrap.querySelector(".wf-reasoning-body");
                if (sum) sum.textContent = `Thinking (${st.reasoning.length.toLocaleString()} chars)`;
                if (pre) {
                    pre.textContent = st.reasoning;
                    pre.scrollTop = pre.scrollHeight;
                }
            } else {
                reasoningWrap.style.display = "none";
            }
        }

        const outWrap = card.querySelector("[data-live-output]");
        if (outWrap && !st.editMode) {
            const wasNearBottom = (outWrap.scrollHeight - outWrap.scrollTop - outWrap.clientHeight) < 48;
            const prevScrollTop = outWrap.scrollTop;
            const fmt = (step?.output?.format || "markdown").toLowerCase();
            if (!st.output) {
                outWrap.innerHTML = `<div class="wf-output-empty">Streaming…</div>`;
            } else if (fmt === "markdown") {
                outWrap.innerHTML = `<div class="wf-md">${renderMarkdown(st.output)}</div>`;
            } else {
                outWrap.innerHTML = `<pre class="wf-output-text">${esc(st.output)}</pre>`;
            }
            outWrap.scrollTop = wasNearBottom ? outWrap.scrollHeight : prevScrollTop;
        }
    }

    async function executeSingleStep(step) {
        const st = ensureStepState(step.id);
        st.status = "running";
        st.error = null;
        st.reasoning = "";
        st.output = "";
        st.edited = false;
        st.usage = null;
        st.elapsedMs = 0;
        st.savedTo = null;
        st.editMode = false;

        let payload;
        try {
            payload = await resolveStepPayload(step);
        } catch (err) {
            st.status = "error";
            st.error = err?.message || String(err);
            render();
            await persistRunSidecar();
            return { ok: false, aborted: false };
        }

        if (!payload.modelRes.model) {
            st.status = "error";
            st.error = "No LLM model is configured. Add a model in Settings → Models.";
            render();
            await persistRunSidecar();
            return { ok: false, aborted: false };
        }

        st.model = {
            id: payload.modelRes.model.id,
            provider: payload.modelRes.model.provider,
            name: payload.modelRes.model.name
        };
        st.params = payload.params;
        st.messages = payload.wireMessages;
        st.redactedMessages = payload.redactedMessages;

        render();

        let rafScheduled = false;
        const schedulePaint = () => {
            if (rafScheduled) return;
            rafScheduled = true;
            setTimeout(() => {
                rafScheduled = false;
                updateStreamingCardDom(step.id);
            }, 40);
        };

        try {
            const handle = api.chatStream(
                {
                    model: payload.modelRes.model.id,
                    messages: payload.wireMessages,
                    params: payload.params
                },
                {
                    onChunk: ({ delta, reasoningDelta }) => {
                        if (reasoningDelta) st.reasoning += reasoningDelta;
                        if (delta) st.output += delta;
                        schedulePaint();
                    }
                }
            );
            activeStreamHandle = handle;
            const done = await handle.promise;
            activeStreamHandle = null;

            st.output = typeof done.text === "string" ? done.text : st.output;
            st.reasoning = typeof done.reasoning === "string" ? done.reasoning : st.reasoning;
            st.usage = done.usage || null;
            st.elapsedMs = Number(done.elapsedMs) || 0;
            if (done.model) {
                st.model = { id: done.model.id, provider: done.model.provider, name: done.model.name };
            }

            if (done.aborted || runAbortRequested) {
                st.status = "aborted";
                runFinishedAt = Date.now();
                await persistRunSidecar();
                render();
                return { ok: false, aborted: true };
            }

            st.status = "done";

            // Tier 2 autoSave
            if (isStepAutoSaveEnabled(step) && step.output && step.output.saveTo && !api.file.readOnly) {
                try {
                    const savePath = resolveSaveToPath(step.output.saveTo);
                    if (savePath) {
                        const res = await api.writeRelatedFile(savePath, st.output, { rootRelative: true, sidecar: false });
                        st.savedTo = (res && res.path) ? res.path : savePath;
                        api.showToast(`Auto-saved output to ${st.savedTo}`, "success");
                    }
                } catch (saveErr) {
                    st.error = `Step completed, but autoSave failed: ${saveErr?.message || String(saveErr)}`;
                }
            }

            runFinishedAt = Date.now();
            await persistRunSidecar();
            render();
            return { ok: true, aborted: false };
        } catch (err) {
            activeStreamHandle = null;
            st.status = "error";
            st.error = err?.message || String(err);
            runFinishedAt = Date.now();
            await persistRunSidecar();
            render();
            return { ok: false, aborted: false };
        }
    }

    async function runSequence(startIndex, { singleStep = false, isContinue = false } = {}) {
        if (isRunning || parseState.kind !== "ready" || !workflow) return;
        if (!validateRequiredInputs()) return;

        isRunning = true;
        runAbortRequested = false;
        pausedAtIndex = -1;

        if (!isContinue && startIndex === 0 && !singleStep) {
            runId = makeRunId();
            runStartedAt = Date.now();
            runFinishedAt = null;
            currentSidecarPath = null;
            selectedRunHistoryPath = "";
            // Reset downstream step states for a fresh Run All
            for (const st of workflow.steps || []) {
                stepStates[st.id] = createEmptyStepState();
            }
        } else if (!runId) {
            runId = makeRunId();
            runStartedAt = Date.now();
        }

        updateDocBarActions();
        render();

        const steps = workflow.steps || [];
        const endIndex = singleStep ? Math.min(startIndex + 1, steps.length) : steps.length;

        try {
            for (let idx = startIndex; idx < endIndex; idx++) {
                if (runAbortRequested) break;
                const step = steps[idx];
                const outcome = await executeSingleStep(step);
                if (!outcome.ok || outcome.aborted) break;

                if (!singleStep && step.pauseAfter && idx < steps.length - 1) {
                    const st = ensureStepState(step.id);
                    st.status = "paused";
                    pausedAtIndex = idx;
                    await persistRunSidecar();
                    break;
                }
            }
        } finally {
            isRunning = false;
            activeStreamHandle = null;
            updateDocBarActions();
            render();
        }
    }

    async function stopActiveRun() {
        runAbortRequested = true;
        if (activeStreamHandle) {
            try { await activeStreamHandle.abort(); } catch (_) {}
        }
    }

    function resetAllOutputs() {
        if (isRunning) return;
        pausedAtIndex = -1;
        runId = null;
        runStartedAt = null;
        runFinishedAt = null;
        currentSidecarPath = null;
        selectedRunHistoryPath = "";
        initStepsFromWorkflow(false);
        updateDocBarActions();
        render();
    }

    async function toggleInspectPrompt(step) {
        const st = ensureStepState(step.id);
        st.inspectOpen = !st.inspectOpen;
        if (st.inspectOpen) {
            st.inspectLoading = true;
            st.inspectError = null;
            render();
            try {
                const payload = await resolveStepPayload(step);
                st.inspectPreview = {
                    model: payload.modelRes.model,
                    modelFallback: payload.modelRes.fallback,
                    params: payload.params,
                    messages: payload.wireMessages
                };
            } catch (err) {
                st.inspectError = err?.message || String(err);
                st.inspectPreview = null;
            } finally {
                st.inspectLoading = false;
            }
        }
        render();
    }

    async function refreshWorkspaceFilesCache() {
        try {
            const list = await api.listFiles({});
            cachedWorkspaceFiles = Array.isArray(list) ? list : [];
        } catch (_) {
            cachedWorkspaceFiles = [];
        }
    }

    function filterFilesForInput(inp, query) {
        const list = Array.isArray(cachedWorkspaceFiles) ? cachedWorkspaceFiles : [];
        const exts = Array.isArray(inp.accept) && inp.accept.length
            ? inp.accept.map((e) => (e.startsWith(".") ? e.toLowerCase() : "." + e.toLowerCase()))
            : null;
        const q = String(query || "").trim().toLowerCase();
        return list.filter((p) => {
            if (p.toLowerCase().endsWith(".wf.run.json")) return false;
            if (exts && !exts.some((ext) => p.toLowerCase().endsWith(ext))) return false;
            if (q && !p.toLowerCase().includes(q)) return false;
            return true;
        }).slice(0, 80);
    }

    function renderOutputBodyHtml(step, st) {
        if (st.editMode) {
            return `<textarea class="wf-output-edit" data-edit-output="${esc(step.id)}">${esc(st.output || "")}</textarea>`;
        }
        if (!st.output) {
            return `<div class="wf-output-empty">${st.status === "running" ? "Streaming…" : "No output yet."}</div>`;
        }
        const fmt = (step.output && step.output.format ? String(step.output.format) : "markdown").toLowerCase();
        if (fmt === "json") {
            let pretty = st.output;
            let validJson = false;
            try {
                pretty = JSON.stringify(JSON.parse(st.output), null, 2);
                validJson = true;
            } catch (_) {
                // Also try stripping markdown code fences around JSON
                const fenced = st.output.trim().match(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i);
                if (fenced) {
                    try {
                        pretty = JSON.stringify(JSON.parse(fenced[1]), null, 2);
                        validJson = true;
                    } catch (_) {}
                }
            }
            return `
                <div class="wf-json-meta">
                    <span class="wf-pill ${validJson ? "done" : "warn"}">${validJson ? "Valid JSON" : "Raw Text (JSON parse failed)"}</span>
                </div>
                <pre class="wf-output-text">${esc(pretty)}</pre>
            `;
        }
        if (fmt === "text") {
            return `<pre class="wf-output-text">${esc(st.output)}</pre>`;
        }
        return `<div class="wf-md">${renderMarkdown(st.output)}</div>`;
    }

    function renderInspectHtml(st) {
        if (!st.inspectOpen) return "";
        if (st.inspectLoading) {
            return `<div class="wf-inspect-panel"><div class="wf-output-empty">Resolving prompt templates and files…</div></div>`;
        }
        if (st.inspectError) {
            return `<div class="wf-inspect-panel"><div class="wf-error-banner">${esc(st.inspectError)}</div></div>`;
        }
        if (!st.inspectPreview) return "";
        const { model, params, messages } = st.inspectPreview;
        const paramKeys = Object.keys(params || {});
        const paramsLine = paramKeys.length ? JSON.stringify(params) : "{} (model defaults)";
        return `
            <div class="wf-inspect-panel">
                <div class="wf-stat-text">Model: ${esc(formatModelLabel(model))} · Params: ${esc(paramsLine)}</div>
                ${messages.map((m) => `
                    <div class="wf-inspect-msg">
                        <div class="wf-inspect-role">${esc(m.role)} (${m.content.length.toLocaleString()} chars)</div>
                        <pre class="wf-inspect-body">${esc(m.content)}</pre>
                    </div>
                `).join("")}
            </div>
        `;
    }

    function renderStepCardHtml(step, idx) {
        const st = ensureStepState(step.id);
        const modelRes = resolveStepModel(step);
        const wfDefault = getDefaultModelForWorkflow();
        const overrideVal = stepModelOverrides[step.id] || "";
        const statusLabel = st.status === "idle" ? "Idle"
            : st.status === "running" ? "Running"
            : st.status === "paused" ? "Paused"
            : st.status === "done" ? "Done"
            : st.status === "aborted" ? "Stopped"
            : "Error";

        let saveTargetPreview = "";
        if (step.output && step.output.saveTo) {
            try { saveTargetPreview = resolveSaveToPath(step.output.saveTo); } catch (_) { saveTargetPreview = step.output.saveTo; }
        }

        const statsParts = [];
        if (st.elapsedMs > 0) statsParts.push(formatDurationMs(st.elapsedMs));
        const tokStr = formatTokens(st.usage);
        if (tokStr) statsParts.push(tokStr);

        const defaultOptLabel = step.model && String(step.model).trim().toLowerCase() !== "active"
            ? (modelRes.matched ? `Step hint: ${formatModelLabel(modelRes.model)}` : `Fallback: ${formatModelLabel(wfDefault)}`)
            : `Default (${wfDefault ? (wfDefault.displayName || wfDefault.name) : "none"})`;

        const modelOptionsHtml = [
            `<option value="" ${!overrideVal ? "selected" : ""}>${esc(defaultOptLabel)}</option>`,
            ...modelsList.map((m) => `<option value="${esc(m.id)}" ${overrideVal === m.id ? "selected" : ""}>${esc(formatModelLabel(m))}</option>`)
        ].join("");

        const autoSaveOn = isStepAutoSaveEnabled(step);

        return `
            <div class="wf-step-card status-${esc(st.status)}${st.expanded ? " output-expanded" : ""}" data-step-card="${esc(step.id)}">
                <div class="wf-step-head">
                    <div class="wf-step-title-row">
                        <span class="wf-step-name">${esc(step.name || `Step ${idx + 1}`)}</span>
                        <span class="wf-step-id">${esc(step.id)}</span>
                        <span class="wf-pill ${esc(st.status)}">${esc(statusLabel)}</span>
                        ${st.edited ? `<span class="wf-pill edited">Edited</span>` : ""}
                        ${step.pauseAfter ? `<span class="wf-pill" title="Pauses after this step during Run All">Pause after</span>` : ""}
                        ${modelRes.fallback && !overrideVal ? `<span class="wf-pill warn" title="Step model hint "${esc(step.model)}" not found; using default">Model fallback</span>` : ""}
                    </div>
                    <div class="wf-step-actions">
                        <button type="button" class="wf-btn wf-btn-sm" data-run-step="${idx}" ${isRunning ? "disabled" : ""} title="Run only this step">Run Step</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-run-from="${idx}" ${isRunning ? "disabled" : ""} title="Run this step and all following steps">Run From Here</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-inspect-step="${esc(step.id)}" title="Inspect resolved messages & parameters">${st.inspectOpen ? "Hide Prompt" : "Inspect Prompt"}</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-toggle-expand="${esc(step.id)}" ${!st.output && st.status !== "running" ? "disabled" : ""} title="Toggle full height vs scrollable output">${st.expanded ? "Collapse" : "Expand"}</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-toggle-edit="${esc(step.id)}" ${isRunning ? "disabled" : ""} title="Edit step output manually">${st.editMode ? "Preview" : "Edit"}</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-copy-output="${esc(step.id)}" ${!st.output ? "disabled" : ""}>Copy</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-save-output="${esc(step.id)}" ${!st.output || api.file.readOnly ? "disabled" : ""}>Save</button>
                    </div>
                </div>
                <div class="wf-step-subbar">
                    <div class="wf-step-meta-left">
                        <select class="wf-select" data-step-model="${esc(step.id)}" ${isRunning ? "disabled" : ""} title="Model for this step">${modelOptionsHtml}</select>
                        ${saveTargetPreview ? `
                            <label class="wf-check-label" title="${autoSaveOn ? "Will automatically write output to this file on completion" : "Check to automatically write output on completion, or click Save manually"}">
                                <input type="checkbox" data-step-autosave="${esc(step.id)}" ${autoSaveOn ? "checked" : ""} ${api.file.readOnly || isRunning ? "disabled" : ""} />
                                <span class="wf-stat-text">${autoSaveOn ? "Auto-save → " : "Save target → "}${esc(saveTargetPreview)}</span>
                            </label>
                        ` : ""}
                        ${st.savedTo ? `<button type="button" class="wf-save-link" data-open-file="${esc(st.savedTo)}" title="Open saved file in tab">Saved: ${esc(st.savedTo)}</button>` : ""}
                    </div>
                    <div class="wf-step-meta-right">
                        ${statsParts.length ? `<span class="wf-stat-text">${esc(statsParts.join(" · "))}</span>` : ""}
                    </div>
                </div>
                ${st.savePromptOpen ? `
                    <div class="wf-save-inline">
                        <span class="wf-ctrl-label">Save path:</span>
                        <input type="text" class="wf-input" data-save-path-input="${esc(step.id)}" value="${esc(st.saveDraftPath || saveTargetPreview || `${step.id}.md`)}" placeholder="docs/output.md" />
                        <button type="button" class="wf-btn wf-btn-sm wf-btn-primary" data-confirm-save="${esc(step.id)}">Write File</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-cancel-save="${esc(step.id)}">Cancel</button>
                    </div>
                ` : ""}
                ${pausedAtIndex === idx ? `
                    <div class="wf-pause-banner">
                        <span>Paused after this step. Review or edit the output before continuing.</span>
                        <button type="button" class="wf-btn wf-btn-sm wf-btn-success" data-continue-run>Continue Workflow</button>
                    </div>
                ` : ""}
                ${st.error ? `<div class="wf-error-banner">${esc(st.error)}</div>` : ""}
                ${renderInspectHtml(st)}
                <details class="wf-reasoning" data-live-reasoning style="${st.reasoning ? "" : "display:none;"}">
                    <summary>Thinking (${st.reasoning ? st.reasoning.length.toLocaleString() : "0"} chars)</summary>
                    <pre class="wf-reasoning-body">${esc(st.reasoning)}</pre>
                </details>
                <div class="wf-output-wrap" data-live-output>
                    ${renderOutputBodyHtml(step, st)}
                </div>
            </div>
        `;
    }

    function renderInputFieldHtml(inp) {
        const val = inputValues[inp.id];
        const type = inp.type || "text";
        const isMissing = missingInputIds.has(inp.id);
        let controlHtml = "";

        if (type === "textarea") {
            controlHtml = `<textarea class="wf-textarea" data-input-id="${esc(inp.id)}" placeholder="${esc(inp.placeholder || "")}" ${isRunning ? "disabled" : ""}>${esc(val ?? "")}</textarea>`;
        } else if (type === "number") {
            const minA = inp.min !== undefined ? ` min="${esc(inp.min)}"` : "";
            const maxA = inp.max !== undefined ? ` max="${esc(inp.max)}"` : "";
            const stepA = inp.step !== undefined ? ` step="${esc(inp.step)}"` : "";
            controlHtml = `<input type="number" class="wf-input" data-input-id="${esc(inp.id)}" value="${esc(val ?? "")}" placeholder="${esc(inp.placeholder || "")}"${minA}${maxA}${stepA} ${isRunning ? "disabled" : ""} />`;
        } else if (type === "boolean") {
            controlHtml = `<label class="wf-bool-row"><input type="checkbox" data-input-bool="${esc(inp.id)}" ${val ? "checked" : ""} ${isRunning ? "disabled" : ""} /> <span>${esc(inp.label || inp.id)}</span></label>`;
        } else if (type === "select") {
            const opts = Array.isArray(inp.options) ? inp.options : [];
            controlHtml = `<select class="wf-select" style="max-width:100%; width:100%;" data-input-id="${esc(inp.id)}" ${isRunning ? "disabled" : ""}>${opts.map((o) => `<option value="${esc(o)}" ${String(val) === String(o) ? "selected" : ""}>${esc(o)}</option>`).join("")}</select>`;
        } else if (type === "file") {
            const isOpen = openFileDropdownId === inp.id;
            const matches = isOpen ? filterFilesForInput(inp, val) : [];
            const dropdownHtml = isOpen
                ? (matches.length
                    ? matches.map((fp) => `<div class="wf-file-opt" data-pick-file-for="${esc(inp.id)}" data-pick-path="${esc(fp)}" title="${esc(fp)}">${esc(fp)}</div>`).join("")
                    : `<div class="wf-file-empty">No matching workspace files</div>`)
                : "";
            controlHtml = `
                <div class="wf-file-row">
                    <div class="wf-file-wrap">
                        <input type="text" class="wf-input" data-input-file="${esc(inp.id)}" value="${esc(val ?? "")}" placeholder="${esc(inp.placeholder || "Select workspace file...")}" autocomplete="off" spellcheck="false" ${isRunning ? "disabled" : ""} />
                        <div class="wf-file-dropdown ${isOpen ? "open" : ""}" data-file-dd="${esc(inp.id)}">${dropdownHtml}</div>
                    </div>
                    <button type="button" class="wf-btn wf-btn-sm" data-browse-file="${esc(inp.id)}" ${isRunning ? "disabled" : ""} title="Pick workspace file">▼</button>
                    <button type="button" class="wf-btn wf-btn-sm" data-open-file="${esc(val || "")}" ${!val ? "disabled" : ""} title="Open file in tab">Open</button>
                </div>
            `;
        } else {
            controlHtml = `<input type="text" class="wf-input" data-input-id="${esc(inp.id)}" value="${esc(val ?? "")}" placeholder="${esc(inp.placeholder || "")}" ${isRunning ? "disabled" : ""} />`;
        }

        return `
            <div class="wf-field ${isMissing ? "missing" : ""}">
                ${type !== "boolean" ? `<label class="wf-field-label">${esc(inp.label || inp.id)}${inp.required ? `<span class="wf-req" title="Required">*</span>` : ""}</label>` : ""}
                ${controlHtml}
                ${inp.description ? `<div class="wf-field-desc">${esc(inp.description)}</div>` : ""}
            </div>
        `;
    }

    function render() {
        if (parseState.kind === "empty") {
            root.innerHTML = `
                <div class="wf-shell">
                    <div class="wf-empty-state">
                        <h2>Empty Workflow File</h2>
                        <p>This <code>.wf.json</code> file is empty. Generate a starter 2-step workflow template, or switch to <strong>Edit</strong> in the top bar to author JSON in Monaco.</p>
                        <button type="button" class="wf-btn wf-btn-primary" data-create-starter ${api.file.readOnly ? "disabled" : ""}>Create Starter Workflow</button>
                    </div>
                </div>
            `;
            const btn = root.querySelector("[data-create-starter]");
            if (btn) {
                btn.addEventListener("click", async () => {
                    try {
                        const starter = JSON.stringify(STARTER_WORKFLOW, null, 2) + "\n";
                        await api.updateContent(starter);
                        await loadWorkflowFromText(starter, { initialOpen: false });
                        api.showToast("Starter workflow created — press Ctrl+S to save.", "success");
                    } catch (err) {
                        api.showToast("Failed to create starter: " + (err?.message || String(err)), "error");
                    }
                });
            }
            return;
        }

        if (parseState.kind === "error") {
            root.innerHTML = `
                <div class="wf-shell">
                    <div class="wf-invalid-state">
                        <h2>Invalid Workflow Definition</h2>
                        <p>Fix the errors below in <strong>Edit</strong> mode (Monaco) and save to reload.</p>
                        <ul class="wf-invalid-list">${parseState.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>
                    </div>
                </div>
            `;
            return;
        }

        if (parseState.kind !== "ready" || !workflow) {
            root.innerHTML = `<div class="wf-shell"><div class="wf-empty-state"><p>Loading workflow…</p></div></div>`;
            return;
        }

        const hasInputs = Array.isArray(workflow.inputs) && workflow.inputs.length > 0;
        const effectiveStorage = effectiveRunStorageMode();
        const defaultModelsHtml = modelsList.length
            ? modelsList.map((m) => {
                const isInitActive = initialActiveModel && m.id === initialActiveModel.id;
                const label = formatModelLabel(m) + (isInitActive ? " ★" : "");
                return `<option value="${esc(m.id)}" ${m.id === selectedDefaultModelId ? "selected" : ""}>${esc(label)}</option>`;
            }).join("")
            : `<option value="">No models configured</option>`;

        const prevStepsScroll = root.querySelector(".wf-steps-pane")?.scrollTop ?? 0;
        const prevInputsScroll = root.querySelector(".wf-inputs-scroll")?.scrollTop ?? 0;
        const prevCardScrolls = new Map();
        root.querySelectorAll("[data-step-card]").forEach((card) => {
            const sid = card.getAttribute("data-step-card");
            if (!sid) return;
            const outEl = card.querySelector("[data-live-output]");
            const detEl = card.querySelector("[data-live-reasoning]");
            const preEl = detEl?.querySelector(".wf-reasoning-body");
            prevCardScrolls.set(sid, {
                outTop: outEl ? outEl.scrollTop : 0,
                reasoningOpen: detEl ? detEl.open : false,
                reasoningTop: preEl ? preEl.scrollTop : 0
            });
        });

        const runHistoryOptions = [
            `<option value="" ${!selectedRunHistoryPath ? "selected" : ""}>Current session${runId ? ` (${runId})` : ""}</option>`,
            ...runHistoryFiles.map((fp) => {
                const label = fp.split("/").pop().replace(/\.wf\.run\.json$/i, "");
                return `<option value="${esc(fp)}" ${selectedRunHistoryPath === fp ? "selected" : ""}>${esc(label)}</option>`;
            })
        ].join("");

        root.innerHTML = `
            <div class="wf-shell">
                <div class="wf-header">
                    <div class="wf-header-top">
                        <div class="wf-title-block">
                            <h1 class="wf-title">${esc(workflow.title || wfParts.stem)}</h1>
                            ${workflow.description ? `<div class="wf-desc">${esc(workflow.description)}</div>` : ""}
                        </div>
                        <div class="wf-actions">
                            ${api.file.readOnly ? `<span class="wf-ro-pill" title="Workspace is read-only; saving and sidecars are disabled">Read-only</span>` : ""}
                            ${isRunning
                                ? `<button type="button" class="wf-btn wf-btn-danger" data-stop-run>Stop</button>`
                                : (pausedAtIndex >= 0
                                    ? `<button type="button" class="wf-btn wf-btn-success" data-continue-run>Continue</button>`
                                    : `<button type="button" class="wf-btn wf-btn-primary" data-run-all>Run All</button>`)
                            }
                            <button type="button" class="wf-btn" data-reset-outputs ${isRunning ? "disabled" : ""}>Reset Outputs</button>
                        </div>
                    </div>
                    <div class="wf-header-controls">
                        <div class="wf-ctrl-group">
                            <span class="wf-ctrl-label">Model</span>
                            <select class="wf-select" data-default-model ${isRunning ? "disabled" : ""} title="Default model for steps set to 'active' (★ = active model when opened)">${defaultModelsHtml}</select>
                            <button type="button" class="wf-btn wf-btn-sm" data-refresh-models ${isRunning ? "disabled" : ""} title="Refresh models list from Settings → Models">↻</button>
                        </div>
                        <div class="wf-ctrl-group">
                            <span class="wf-ctrl-label">Run Storage</span>
                            <select class="wf-select" data-run-storage ${api.file.readOnly || isRunning ? "disabled" : ""}>
                                <option value="per-run" ${effectiveStorage === "per-run" ? "selected" : ""}>Sidecar (per run)</option>
                                <option value="latest" ${effectiveStorage === "latest" ? "selected" : ""}>Sidecar (latest)</option>
                                <option value="ephemeral" ${effectiveStorage === "ephemeral" ? "selected" : ""}>Ephemeral</option>
                            </select>
                        </div>
                        <label class="wf-check-label" title="When unchecked, run sidecars store [file: path · size] references instead of duplicating inlined file text">
                            <input type="checkbox" data-inline-files-toggle ${saveFullFilesInRun ? "checked" : ""} ${api.file.readOnly || effectiveStorage === "ephemeral" ? "disabled" : ""} />
                            <span>Save full files in run</span>
                        </label>
                        <div class="wf-ctrl-group">
                            <span class="wf-ctrl-label">History</span>
                            <select class="wf-select" data-run-history ${isRunning ? "disabled" : ""}>${runHistoryOptions}</select>
                            <button type="button" class="wf-btn wf-btn-sm" data-refresh-history ${isRunning ? "disabled" : ""} title="Refresh run history">↻</button>
                        </div>
                    </div>
                </div>
                <div class="wf-body">
                    ${hasInputs ? `
                        <aside class="wf-inputs-pane ${inputsCollapsedMobile ? "collapsed" : ""}">
                            <div class="wf-pane-head">
                                <span>Inputs (${workflow.inputs.length})</span>
                                <button type="button" class="wf-btn wf-btn-sm wf-inputs-toggle" data-toggle-inputs>${inputsCollapsedMobile ? "Show" : "Hide"}</button>
                            </div>
                            <div class="wf-inputs-scroll">
                                ${workflow.inputs.map((inp) => renderInputFieldHtml(inp)).join("")}
                            </div>
                        </aside>
                    ` : ""}
                    <main class="wf-steps-pane">
                        ${(workflow.steps || []).map((st, idx) => renderStepCardHtml(st, idx)).join("")}
                    </main>
                </div>
            </div>
        `;

        bindDomEvents();

        const nextStepsPane = root.querySelector(".wf-steps-pane");
        if (nextStepsPane) nextStepsPane.scrollTop = prevStepsScroll;
        const nextInputsScroll = root.querySelector(".wf-inputs-scroll");
        if (nextInputsScroll) nextInputsScroll.scrollTop = prevInputsScroll;
        root.querySelectorAll("[data-step-card]").forEach((card) => {
            const sid = card.getAttribute("data-step-card");
            const saved = sid && prevCardScrolls.get(sid);
            if (!saved) return;
            const outEl = card.querySelector("[data-live-output]");
            if (outEl) outEl.scrollTop = saved.outTop;
            const detEl = card.querySelector("[data-live-reasoning]");
            if (detEl && saved.reasoningOpen) {
                detEl.open = true;
                const preEl = detEl.querySelector(".wf-reasoning-body");
                if (preEl) preEl.scrollTop = saved.reasoningTop;
            }
        });
    }

    function bindDomEvents() {
        root.querySelector("[data-run-all]")?.addEventListener("click", () => runSequence(0));
        root.querySelectorAll("[data-continue-run]").forEach((btn) => {
            btn.addEventListener("click", () => {
                if (pausedAtIndex >= 0) {
                    const pausedStep = workflow?.steps?.[pausedAtIndex];
                    if (pausedStep) ensureStepState(pausedStep.id).status = "done";
                    runSequence(pausedAtIndex + 1, { isContinue: true });
                }
            });
        });
        root.querySelector("[data-stop-run]")?.addEventListener("click", () => stopActiveRun());
        root.querySelector("[data-reset-outputs]")?.addEventListener("click", () => resetAllOutputs());

        root.querySelector("[data-default-model]")?.addEventListener("change", (e) => {
            selectedDefaultModelId = e.target.value;
            userSelectedDefaultModel = true;
            render();
        });

        root.querySelector("[data-refresh-models]")?.addEventListener("click", async () => {
            await loadModelsSnapshot({ notifyOnError: true });
            render();
            api.showToast(`Loaded ${modelsList.length} model(s)`, "info");
        });

        root.querySelector("[data-run-storage]")?.addEventListener("change", (e) => {
            runStorageMode = e.target.value;
            render();
        });

        root.querySelector("[data-inline-files-toggle]")?.addEventListener("change", (e) => {
            saveFullFilesInRun = !!e.target.checked;
        });

        root.querySelector("[data-run-history]")?.addEventListener("change", async (e) => {
            const val = e.target.value;
            if (!val) {
                selectedRunHistoryPath = "";
                return;
            }
            await loadSidecarRun(val);
        });

        root.querySelector("[data-refresh-history]")?.addEventListener("click", async () => {
            await loadRunHistoryList();
            render();
            api.showToast(`Found ${runHistoryFiles.length} saved run(s)`, "info");
        });

        root.querySelector("[data-toggle-inputs]")?.addEventListener("click", () => {
            inputsCollapsedMobile = !inputsCollapsedMobile;
            render();
        });

        // Standard inputs
        root.querySelectorAll("[data-input-id]").forEach((el) => {
            const id = el.getAttribute("data-input-id");
            const evt = el.tagName === "SELECT" ? "change" : "input";
            el.addEventListener(evt, () => {
                const inpDef = (workflow?.inputs || []).find((x) => x.id === id);
                inputValues[id] = (inpDef?.type === "number" && el.value !== "") ? Number(el.value) : el.value;
                if (missingInputIds.has(id) && String(el.value).trim()) {
                    missingInputIds.delete(id);
                    el.closest(".wf-field")?.classList.remove("missing");
                }
            });
        });

        root.querySelectorAll("[data-input-bool]").forEach((el) => {
            const id = el.getAttribute("data-input-bool");
            el.addEventListener("change", () => {
                inputValues[id] = !!el.checked;
            });
        });

        // File inputs & dropdowns
        root.querySelectorAll("[data-input-file]").forEach((el) => {
            const id = el.getAttribute("data-input-file");
            const inpDef = (workflow?.inputs || []).find((x) => x.id === id);
            el.addEventListener("focus", async () => {
                if (!cachedWorkspaceFiles) await refreshWorkspaceFilesCache();
                openFileDropdownId = id;
                const dd = root.querySelector(`[data-file-dd="${CSS.escape(id)}"]`);
                if (dd && inpDef) {
                    const matches = filterFilesForInput(inpDef, el.value);
                    dd.innerHTML = matches.length
                        ? matches.map((fp) => `<div class="wf-file-opt" data-pick-file-for="${esc(id)}" data-pick-path="${esc(fp)}" title="${esc(fp)}">${esc(fp)}</div>`).join("")
                        : `<div class="wf-file-empty">No matching workspace files</div>`;
                    dd.classList.add("open");
                    bindFileDropdownPickers(dd);
                }
            });
            el.addEventListener("input", () => {
                inputValues[id] = el.value;
                if (missingInputIds.has(id) && el.value.trim()) {
                    missingInputIds.delete(id);
                    el.closest(".wf-field")?.classList.remove("missing");
                }
                const dd = root.querySelector(`[data-file-dd="${CSS.escape(id)}"]`);
                if (dd && inpDef) {
                    const matches = filterFilesForInput(inpDef, el.value);
                    dd.innerHTML = matches.length
                        ? matches.map((fp) => `<div class="wf-file-opt" data-pick-file-for="${esc(id)}" data-pick-path="${esc(fp)}" title="${esc(fp)}">${esc(fp)}</div>`).join("")
                        : `<div class="wf-file-empty">No matching workspace files</div>`;
                    dd.classList.add("open");
                    bindFileDropdownPickers(dd);
                }
                const openBtn = el.closest(".wf-file-row")?.querySelector("[data-open-file]");
                if (openBtn) {
                    openBtn.setAttribute("data-open-file", el.value);
                    openBtn.disabled = !el.value.trim();
                }
            });
        });

        root.querySelectorAll("[data-browse-file]").forEach((btn) => {
            const id = btn.getAttribute("data-browse-file");
            btn.addEventListener("click", async (e) => {
                e.stopPropagation();
                await refreshWorkspaceFilesCache();
                openFileDropdownId = openFileDropdownId === id ? null : id;
                render();
            });
        });

        root.querySelectorAll("[data-file-dd]").forEach((dd) => bindFileDropdownPickers(dd));

        // Open workspace file links/buttons
        root.querySelectorAll("[data-open-file]").forEach((btn) => {
            btn.addEventListener("click", async () => {
                const fp = btn.getAttribute("data-open-file");
                if (!fp) return;
                try {
                    const rootRelative = !(fp.startsWith("./") || fp.startsWith("../"));
                    await api.openFile(fp, { rootRelative });
                } catch (err) {
                    api.showToast("Could not open file: " + (err?.message || String(err)), "error");
                }
            });
        });

        // Step controls
        root.querySelectorAll("[data-run-step]").forEach((btn) => {
            const idx = Number(btn.getAttribute("data-run-step"));
            btn.addEventListener("click", () => runSequence(idx, { singleStep: true }));
        });

        root.querySelectorAll("[data-run-from]").forEach((btn) => {
            const idx = Number(btn.getAttribute("data-run-from"));
            btn.addEventListener("click", () => runSequence(idx, { singleStep: false }));
        });

        root.querySelectorAll("[data-inspect-step]").forEach((btn) => {
            const stepId = btn.getAttribute("data-inspect-step");
            const step = (workflow?.steps || []).find((s) => s.id === stepId);
            if (step) btn.addEventListener("click", () => toggleInspectPrompt(step));
        });

        root.querySelectorAll("[data-step-model]").forEach((sel) => {
            const stepId = sel.getAttribute("data-step-model");
            sel.addEventListener("change", () => {
                stepModelOverrides[stepId] = sel.value;
                render();
            });
        });

        root.querySelectorAll("[data-step-autosave]").forEach((cb) => {
            const stepId = cb.getAttribute("data-step-autosave");
            cb.addEventListener("change", () => {
                stepAutoSaveOverrides[stepId] = !!cb.checked;
                render();
            });
        });

        root.querySelectorAll("[data-toggle-expand]").forEach((btn) => {
            const stepId = btn.getAttribute("data-toggle-expand");
            btn.addEventListener("click", () => {
                const st = ensureStepState(stepId);
                st.expanded = !st.expanded;
                render();
            });
        });

        root.querySelectorAll("[data-toggle-edit]").forEach((btn) => {
            const stepId = btn.getAttribute("data-toggle-edit");
            btn.addEventListener("click", async () => {
                const st = ensureStepState(stepId);
                st.editMode = !st.editMode;
                if (!st.editMode && st.edited) {
                    await persistRunSidecar();
                }
                render();
            });
        });

        root.querySelectorAll("[data-edit-output]").forEach((ta) => {
            const stepId = ta.getAttribute("data-edit-output");
            ta.addEventListener("input", () => {
                const st = ensureStepState(stepId);
                st.output = ta.value;
                st.edited = true;
            });
            ta.addEventListener("blur", async () => {
                const st = ensureStepState(stepId);
                if (st.edited) await persistRunSidecar();
            });
        });

        root.querySelectorAll("[data-copy-output]").forEach((btn) => {
            const stepId = btn.getAttribute("data-copy-output");
            btn.addEventListener("click", async () => {
                const st = ensureStepState(stepId);
                try {
                    await api.copyText(st.output || "");
                    api.showToast("Output copied to clipboard", "success");
                } catch (err) {
                    api.showToast("Copy failed: " + (err?.message || String(err)), "error");
                }
            });
        });

        root.querySelectorAll("[data-save-output]").forEach((btn) => {
            const stepId = btn.getAttribute("data-save-output");
            const step = (workflow?.steps || []).find((s) => s.id === stepId);
            if (!step) return;
            btn.addEventListener("click", () => {
                const st = ensureStepState(stepId);
                st.savePromptOpen = !st.savePromptOpen;
                if (st.savePromptOpen && !st.saveDraftPath) {
                    let suggested = `${step.id}.md`;
                    if (step.output && step.output.saveTo) {
                        try { suggested = resolveSaveToPath(step.output.saveTo) || suggested; } catch (_) {}
                    }
                    st.saveDraftPath = suggested;
                }
                render();
            });
        });

        root.querySelectorAll("[data-save-path-input]").forEach((inp) => {
            const stepId = inp.getAttribute("data-save-path-input");
            const step = (workflow?.steps || []).find((s) => s.id === stepId);
            inp.addEventListener("input", () => {
                ensureStepState(stepId).saveDraftPath = inp.value;
            });
            inp.addEventListener("keydown", (e) => {
                if (e.key === "Enter" && step) {
                    e.preventDefault();
                    saveStepOutputToPath(step, inp.value);
                } else if (e.key === "Escape") {
                    ensureStepState(stepId).savePromptOpen = false;
                    render();
                }
            });
        });

        root.querySelectorAll("[data-confirm-save]").forEach((btn) => {
            const stepId = btn.getAttribute("data-confirm-save");
            const step = (workflow?.steps || []).find((s) => s.id === stepId);
            if (!step) return;
            btn.addEventListener("click", () => {
                const inp = root.querySelector(`[data-save-path-input="${CSS.escape(stepId)}"]`);
                saveStepOutputToPath(step, inp ? inp.value : ensureStepState(stepId).saveDraftPath);
            });
        });

        root.querySelectorAll("[data-cancel-save]").forEach((btn) => {
            const stepId = btn.getAttribute("data-cancel-save");
            btn.addEventListener("click", () => {
                ensureStepState(stepId).savePromptOpen = false;
                render();
            });
        });
    }

    function bindFileDropdownPickers(dd) {
        dd.querySelectorAll("[data-pick-file-for]").forEach((opt) => {
            opt.addEventListener("mousedown", (e) => {
                e.preventDefault();
                const id = opt.getAttribute("data-pick-file-for");
                const fp = opt.getAttribute("data-pick-path");
                inputValues[id] = fp;
                missingInputIds.delete(id);
                openFileDropdownId = null;
                render();
            });
        });
    }

    const onDocumentClick = (e) => {
        if (!openFileDropdownId) return;
        if (e.target && e.target.closest && e.target.closest(".wf-file-row")) return;
        openFileDropdownId = null;
        root.querySelectorAll(".wf-file-dropdown.open").forEach((dd) => dd.classList.remove("open"));
    };
    document.addEventListener("click", onDocumentClick);

    async function loadWorkflowFromText(rawText, { initialOpen = false } = {}) {
        const text = String(rawText ?? "");
        if (!text.trim()) {
            workflow = null;
            parseState = { kind: "empty", errors: [] };
            updateDocBarActions();
            render();
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch (err) {
            workflow = null;
            parseState = { kind: "error", errors: [`JSON syntax error: ${err?.message || String(err)}`] };
            updateDocBarActions();
            render();
            return;
        }

        const validation = validateWorkflowSchema(parsed);
        if (!validation.ok) {
            workflow = null;
            parseState = { kind: "error", errors: validation.errors };
            updateDocBarActions();
            render();
            return;
        }

        workflow = validation.workflow;
        parseState = { kind: "ready", errors: [] };
        initInputsFromWorkflow(initialOpen ? null : inputValues);
        initStepsFromWorkflow(!initialOpen);

        if (!modelsLoaded || modelsList.length === 0) {
            await loadModelsSnapshot();
        } else {
            applyDefaultModelSelection();
        }

        if (initialOpen || !historyLoaded) {
            await loadRunHistoryList();
            historyLoaded = true;
            if (initialOpen && settings.autoLoadLatestRun !== false && runHistoryFiles.length > 0) {
                await loadSidecarRun(runHistoryFiles[0]);
                updateDocBarActions();
                return;
            }
        }

        updateDocBarActions();
        render();
    }

    api.onAction(async ({ id }) => {
        if (id === "run_all") {
            await runSequence(0);
        } else if (id === "continue" && pausedAtIndex >= 0) {
            const pausedStep = workflow?.steps?.[pausedAtIndex];
            if (pausedStep) ensureStepState(pausedStep.id).status = "done";
            await runSequence(pausedAtIndex + 1, { isContinue: true });
        } else if (id === "stop") {
            await stopActiveRun();
        } else if (id === "reload_runs") {
            await loadRunHistoryList();
            render();
            api.showToast(`Found ${runHistoryFiles.length} saved run(s)`, "info");
        }
    });

    api.onFileChanged(async () => {
        if (isRunning) return;
        cachedWorkspaceFiles = null;
        const text = await api.readText();
        await loadWorkflowFromText(text, { initialOpen: false });
    });

    api.onReadOnlyChanged(() => {
        updateDocBarActions();
        render();
    });

    api.onSettingsChanged(({ settings: nextSettings }) => {
        settings = nextSettings || {};
        if (["per-run", "latest", "ephemeral"].includes(settings.defaultRunStorage)) {
            runStorageMode = settings.defaultRunStorage;
        }
        saveFullFilesInRun = !!settings.saveFullFileContentsInRuns;
        render();
    });

    await loadModelsSnapshot();
    const initialText = await api.readText();
    await loadWorkflowFromText(initialText, { initialOpen: true });

    return () => {
        document.removeEventListener("click", onDocumentClick);
        runAbortRequested = true;
        if (activeStreamHandle) {
            try { activeStreamHandle.abort(); } catch (_) {}
            activeStreamHandle = null;
        }
    };
}
