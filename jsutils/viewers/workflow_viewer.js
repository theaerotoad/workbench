const VIEWER_META = {
    id: "workflow_viewer",
    name: "Workflow",
    description: "Clean-room multi-step LLM & tool workflow runner for *.wf.json files with inputs, tool orchestration, image handoff, JSON field extraction, dynamic/forEach step spawning, auto-proceed, live streaming, and run sidecars.",
    icon: "account_tree",
    color: "var(--magenta)",
    extensions: [".wf.json"],
    mode: "text",
    defaultView: "viewer",
    capabilities: ["read", "write", "relatedFiles", "writeRelated", "listFiles", "model", "tools"],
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
        },
        {
            key: "defaultAutoProceed",
            label: "Auto-proceed by default",
            type: "boolean",
            default: false,
            description: "Skip pauseAfter checkpoints automatically unless overridden by the workflow or header toggle."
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
const DEFAULT_MAX_DYNAMIC_STEPS = 20;
const HARD_MAX_DYNAMIC_STEPS = 50;
const MAX_FOREACH_CONCURRENCY = 5;

function isPlainObject(v) {
    return !!v && typeof v === "object" && !Array.isArray(v);
}

function isToolStep(step) {
    return !!(step && typeof step.tool === "string" && step.tool.trim());
}

function dataUrlToImageBytes(dataUrl) {
    const m = String(dataUrl || "").match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
    if (!m) throw new Error("Invalid base64 image data URL.");
    const mime = m[1].toLowerCase();
    const b64 = m[2].replace(/\s+/g, "");
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const extMap = {
        "image/png": "png",
        "image/jpeg": "jpg",
        "image/jpg": "jpg",
        "image/webp": "webp",
        "image/gif": "gif",
        "image/bmp": "bmp",
        "image/svg+xml": "svg",
        "image/x-icon": "ico"
    };
    return { bytes, mime, ext: extMap[mime] || "png" };
}

function collectWorkflowTools(wf) {
    const out = [];
    const seen = new Set();
    const add = (name) => {
        const s = typeof name === "string" ? name.trim() : "";
        if (s && !seen.has(s)) {
            seen.add(s);
            out.push(s);
        }
    };
    for (const st of wf?.steps || []) {
        if (typeof st?.tool === "string") add(st.tool);
        if (Array.isArray(st?.dynamicSteps?.allowedTools)) {
            for (const t of st.dynamicSteps.allowedTools) add(t);
        }
    }
    return out;
}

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

function addUsage(a, b) {
    if (!a) return b ? { ...b } : null;
    if (!b) return { ...a };
    const p = (a.prompt_tokens || 0) + (b.prompt_tokens || 0);
    const c = (a.completion_tokens || 0) + (b.completion_tokens || 0);
    const t = (a.total_tokens || ((a.prompt_tokens || 0) + (a.completion_tokens || 0)))
        + (b.total_tokens || ((b.prompt_tokens || 0) + (b.completion_tokens || 0)));
    return { prompt_tokens: p, completion_tokens: c, total_tokens: t || (p + c) };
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

function sanitizeFilenameSegment(seg) {
    return String(seg == null ? "" : seg)
        .replace(/\.\.+/g, ".")
        .replace(/[^a-zA-Z0-9._-]/g, "-")
        .replace(/-+/g, "-")
        .replace(/^[.-]+|[.-]+$/g, "");
}

function sanitizeIdentifier(raw, fallback) {
    let s = String(raw || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_");
    if (!s || !/^[a-zA-Z_]/.test(s)) s = fallback;
    return s;
}

function extractJsonFromText(rawText) {
    const src = String(rawText || "").trim();
    if (!src) return { ok: false, error: "Output is empty." };

    try {
        return { ok: true, value: JSON.parse(src), rawJson: src };
    } catch (_) {}

    // Try fenced ```json ... ``` or ``` ... ``` block
    const fenceRe = /```(?:json)?\s*\n?([\s\S]*?)\n?```/gi;
    let fenceMatch;
    while ((fenceMatch = fenceRe.exec(src)) !== null) {
        const inner = fenceMatch[1].trim();
        if (!inner) continue;
        try {
            return { ok: true, value: JSON.parse(inner), rawJson: inner };
        } catch (_) {}
    }

    // Scan for outermost balanced JSON object or array
    const firstObj = src.indexOf("{");
    const firstArr = src.indexOf("[");
    const starts = [firstObj, firstArr].filter((i) => i >= 0).sort((a, b) => a - b);

    for (const start of starts) {
        const openCh = src[start];
        const closeCh = openCh === "{" ? "}" : "]";
        let depth = 0;
        let inStr = false;
        let escaped = false;
        for (let i = start; i < src.length; i++) {
            const ch = src[i];
            if (inStr) {
                if (escaped) {
                    escaped = false;
                } else if (ch === "\\") {
                    escaped = true;
                } else if (ch === '"') {
                    inStr = false;
                }
                continue;
            }
            if (ch === '"') {
                inStr = true;
            } else if (ch === openCh) {
                depth++;
            } else if (ch === closeCh) {
                depth--;
                if (depth === 0) {
                    const candidate = src.slice(start, i + 1);
                    try {
                        return { ok: true, value: JSON.parse(candidate), rawJson: candidate };
                    } catch (_) {
                        break;
                    }
                }
            }
        }
    }

    try {
        JSON.parse(src);
    } catch (err) {
        return { ok: false, error: err?.message || "Invalid JSON." };
    }
    return { ok: false, error: "Invalid JSON." };
}

function resolveJsonPath(obj, pathStr) {
    if (obj === undefined || obj === null) return { found: false, value: undefined };
    const raw = String(pathStr || "").trim();
    if (!raw) return { found: true, value: obj };

    const tokens = [];
    const re = /([^.[\]]+)|\[(\d+|"[^"]*"|'[^']*')\]/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
        if (m[1] !== undefined) {
            tokens.push(m[1]);
        } else if (m[2] !== undefined) {
            const inner = m[2];
            if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
                tokens.push(inner.slice(1, -1));
            } else {
                tokens.push(inner);
            }
        }
    }

    let cur = obj;
    for (const tok of tokens) {
        if (cur === null || cur === undefined) return { found: false, value: undefined };
        if (Array.isArray(cur)) {
            const idx = Number(tok);
            if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
                return { found: false, value: undefined };
            }
            cur = cur[idx];
        } else if (typeof cur === "object" && Object.prototype.hasOwnProperty.call(cur, tok)) {
            cur = cur[tok];
        } else {
            return { found: false, value: undefined };
        }
    }
    return { found: true, value: cur };
}

function stringifyTemplateValue(val) {
    if (val === undefined || val === null) return "";
    if (typeof val === "string") return val;
    if (typeof val === "number" || typeof val === "boolean") return String(val);
    return JSON.stringify(val, null, 2);
}

function isDynamicTemplateStep(step) {
    return !!(step && (step.forEach || step.dynamicSteps));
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
    if (raw.vars !== undefined && !isPlainObject(raw.vars)) {
        errors.push('"vars" must be a plain object.');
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
            const hasTool = typeof st.tool === "string" && st.tool.trim().length > 0;
            const hasForEach = st.forEach !== undefined;
            const hasDynamicSteps = st.dynamicSteps !== undefined;

            if (st.tool !== undefined && !hasTool) {
                errors.push(`steps[${idx}].tool must be a non-empty string.`);
            }
            if (hasTool && (hasPrompt || hasMessages)) {
                errors.push(`steps[${idx}] ("${st.id || idx}") cannot define both "tool" and "prompt"/"messages".`);
            }
            if (st.args !== undefined && !isPlainObject(st.args)) {
                errors.push(`steps[${idx}].args must be a plain object.`);
            }
            if (st.timeoutSec !== undefined && (typeof st.timeoutSec !== "number" || !Number.isFinite(st.timeoutSec) || st.timeoutSec <= 0)) {
                errors.push(`steps[${idx}].timeoutSec must be a positive number.`);
            }
            if (st.onError !== undefined && st.onError !== "fail" && st.onError !== "continue") {
                errors.push(`steps[${idx}].onError must be "fail" or "continue".`);
            }
            if (st.images !== undefined) {
                if (!Array.isArray(st.images) || st.images.some((x) => typeof x !== "string" || !x.trim())) {
                    errors.push(`steps[${idx}].images must be an array of non-empty strings.`);
                } else if (hasTool) {
                    errors.push(`steps[${idx}] ("${st.id || idx}") cannot use "images" on a tool step (only LLM steps accept "images").`);
                }
            }
            if (st.setVars !== undefined && !isPlainObject(st.setVars)) {
                errors.push(`steps[${idx}].setVars must be a plain object.`);
            }
            if (st.when !== undefined && (typeof st.when !== "string" || !st.when.trim())) {
                errors.push(`steps[${idx}].when must be a non-empty string expression.`);
            }

            if (hasForEach && hasDynamicSteps) {
                errors.push(`steps[${idx}] ("${st.id || idx}") cannot define both "forEach" and "dynamicSteps".`);
            }

            if (hasForEach) {
                if (!isPlainObject(st.forEach)) {
                    errors.push(`steps[${idx}].forEach must be an object.`);
                } else {
                    if (typeof st.forEach.from !== "string" || !st.forEach.from.trim()) {
                        errors.push(`steps[${idx}].forEach.from must be a non-empty reference string (e.g. "steps.outline.json.chapters").`);
                    }
                    if (st.forEach.concurrency !== undefined) {
                        const c = st.forEach.concurrency;
                        if (typeof c !== "number" || !Number.isInteger(c) || c < 1 || c > MAX_FOREACH_CONCURRENCY) {
                            errors.push(`steps[${idx}].forEach.concurrency must be an integer between 1 and ${MAX_FOREACH_CONCURRENCY}.`);
                        }
                    }
                }
                if (!hasPrompt && !hasMessages && !hasTool) {
                    errors.push(`steps[${idx}] ("${st.id || idx}") with "forEach" must also define "prompt", "messages", or "tool".`);
                }
            } else if (hasDynamicSteps) {
                if (!isPlainObject(st.dynamicSteps)) {
                    errors.push(`steps[${idx}].dynamicSteps must be an object.`);
                } else {
                    if (typeof st.dynamicSteps.from !== "string" || !st.dynamicSteps.from.trim()) {
                        errors.push(`steps[${idx}].dynamicSteps.from must be a non-empty reference string (e.g. "steps.outline.json.tasks").`);
                    }
                    if (st.dynamicSteps.allowedTools !== undefined) {
                        if (!Array.isArray(st.dynamicSteps.allowedTools) || st.dynamicSteps.allowedTools.some((t) => typeof t !== "string" || !t.trim())) {
                            errors.push(`steps[${idx}].dynamicSteps.allowedTools must be an array of non-empty tool names.`);
                        }
                    }
                    if (st.dynamicSteps.onError !== undefined && st.dynamicSteps.onError !== "fail" && st.dynamicSteps.onError !== "continue") {
                        errors.push(`steps[${idx}].dynamicSteps.onError must be "fail" or "continue".`);
                    }
                }
            } else if (!hasPrompt && !hasMessages && !hasTool) {
                errors.push(`steps[${idx}] ("${st.id || idx}") must define "prompt", "messages", "tool", "forEach", or "dynamicSteps".`);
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
    s = s.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code class="wf-inline-code">${code}</code>`));
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
        const cleanUrl = url.replace(/&/g, "&");
        if (/^(https?:|mailto:)/i.test(cleanUrl)) {
            return stash(`<a href="${esc(cleanUrl)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
        }
        return label;
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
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
        if (!line.trim()) {
            i++;
            continue;
        }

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

        const hMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
        if (hMatch) {
            const lvl = hMatch[1].length;
            out.push(`<h${lvl}>${renderInlineMarkdown(hMatch[2])}</h${lvl}>`);
            i++;
            continue;
        }

        if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
            out.push("<hr />");
            i++;
            continue;
        }

        if (/^\s*>\s?/.test(line)) {
            const bqLines = [];
            while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
                bqLines.push(lines[i].replace(/^\s*>\s?/, ""));
                i++;
            }
            out.push(`<blockquote>${renderMarkdown(bqLines.join("\n"))}</blockquote>`);
            continue;
        }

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

function mergeParams(...sources) {
    const out = {};
    for (const src of sources) {
        if (!src || typeof src !== "object" || Array.isArray(src)) continue;
        for (const [k, v] of Object.entries(src)) {
            if (v === undefined) continue;
            if (k === "extra" && v && typeof v === "object" && !Array.isArray(v)) {
                out.extra = Object.assign({}, out.extra || {}, v);
            } else {
                out[k] = v;
            }
        }
    }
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
        .wf-check-label.active-accent { color: var(--fg); font-weight: 500; }
        .wf-ro-pill { font-size: 11px; padding: 2px 7px; border-radius: 999px; background: rgba(245, 158, 11, 0.16); color: var(--yellow, #f59e0b); border: 1px solid rgba(245, 158, 11, 0.35); }

        .wf-tools-bar {
            display: flex; flex-direction: column; gap: 5px; padding: 7px 10px; border-radius: 6px;
            background: var(--bg-main); border: 1px solid var(--border); font-size: 11px;
        }
        .wf-tools-bar.has-blocker { border-color: rgba(248, 81, 73, 0.5); background: rgba(248, 81, 73, 0.06); }
        .wf-tools-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .wf-tool-chip {
            display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 999px;
            background: var(--bg-panel); border: 1px solid var(--border); font-family: var(--font-mono); font-size: 11px; color: var(--fg);
        }
        .wf-tool-chip.status-ok { border-color: rgba(63, 185, 80, 0.35); }
        .wf-tool-chip.status-ask { border-color: rgba(245, 158, 11, 0.45); }
        .wf-tool-chip.status-blocked { border-color: rgba(248, 81, 73, 0.6); color: var(--red, #f85149); }
        .wf-tool-tag {
            font-size: 9px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em;
            padding: 0 4px; border-radius: 3px; background: rgba(128, 128, 128, 0.16); color: var(--dim);
        }
        .wf-tool-tag.perm-always { color: var(--green, #3fb950); background: rgba(63, 185, 80, 0.12); }
        .wf-tool-tag.perm-ask { color: var(--yellow, #f59e0b); background: rgba(245, 158, 11, 0.14); }
        .wf-tool-tag.perm-blocked { color: var(--red, #f85149); background: rgba(248, 81, 73, 0.14); }
        .wf-tools-note { font-size: 11px; color: var(--dim); line-height: 1.35; }
        .wf-tools-note.blocker { color: var(--red, #f85149); }

        .wf-pill.tool { border-color: var(--blue, #3b82f6); color: var(--blue, #3b82f6); background: rgba(59, 130, 246, 0.12); font-family: var(--font-mono); text-transform: none; }
        .wf-pill.io-read { border-color: rgba(63, 185, 80, 0.35); color: var(--green, #3fb950); }
        .wf-pill.io-write { border-color: rgba(245, 158, 11, 0.45); color: var(--yellow, #f59e0b); }
        .wf-pill.io-mixed { border-color: rgba(168, 85, 247, 0.45); color: var(--magenta, #c084fc); }

        .wf-img-strip {
            display: flex; align-items: flex-start; gap: 10px; overflow-x: auto; padding: 2px 0 10px;
            margin-bottom: 10px; border-bottom: 1px solid var(--border);
        }
        .wf-img-card {
            flex-shrink: 0; display: flex; flex-direction: column; gap: 4px; width: 148px;
            background: var(--bg-panel); border: 1px solid var(--border); border-radius: 6px;
            padding: 5px; cursor: pointer; transition: border-color 0.12s;
        }
        .wf-img-card:hover { border-color: var(--primary); }
        .wf-img-thumb {
            width: 100%; height: 96px; object-fit: contain; border-radius: 4px;
            background: rgba(0, 0, 0, 0.25); display: block;
        }
        .wf-img-label {
            font-size: 10px; font-family: var(--font-mono); color: var(--dim);
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .wf-lightbox {
            position: fixed; inset: 0; z-index: 90; background: rgba(0, 0, 0, 0.78);
            display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 24px;
        }
        .wf-lightbox img {
            max-width: 92vw; max-height: 80vh; object-fit: contain; border-radius: 8px;
            border: 1px solid var(--border); background: var(--bg-panel); box-shadow: 0 16px 48px rgba(0, 0, 0, 0.55);
        }
        .wf-lightbox-bar { display: flex; align-items: center; gap: 10px; color: #fff; font-size: 12px; font-family: var(--font-mono); }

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
        .wf-group-banner {
            flex-shrink: 0; border: 1px dashed var(--border-highlight, var(--border)); border-radius: 8px;
            background: rgba(168, 85, 247, 0.06); padding: 9px 12px; display: flex; flex-direction: column; gap: 6px;
        }
        .wf-group-banner.has-error { border-color: var(--red, #f85149); background: rgba(248, 81, 73, 0.08); }
        .wf-group-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
        .wf-group-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .wf-group-meta { font-size: 11px; color: var(--dim); font-family: var(--font-mono); }
        .wf-group-children { display: flex; flex-direction: column; gap: 12px; padding-left: 14px; border-left: 2px solid rgba(168, 85, 247, 0.35); }

        .wf-step-card {
            flex-shrink: 0; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-panel);
            display: flex; flex-direction: column; overflow: hidden; transition: border-color 0.15s;
        }
        .wf-step-card.status-running { border-color: var(--primary); }
        .wf-step-card.status-paused { border-color: var(--yellow, #f59e0b); }
        .wf-step-card.status-error { border-color: var(--red, #f85149); }
        .wf-step-card.status-skipped { opacity: 0.72; }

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
        .wf-pill.skipped { border-style: dashed; color: var(--dim); }
        .wf-pill.edited { border-color: var(--blue, #3b82f6); color: var(--blue, #3b82f6); background: rgba(59, 130, 246, 0.12); }
        .wf-pill.dynamic { border-color: var(--magenta, #c084fc); color: var(--magenta, #c084fc); background: rgba(168, 85, 247, 0.12); }
        .wf-pill.warn { border-color: var(--yellow, #f59e0b); color: var(--yellow, #f59e0b); }

        .wf-step-subbar {
            display: flex; align-items: center; justify-content: space-between; gap: 8px;
            padding: 6px 12px; border-bottom: 1px solid var(--border); flex-wrap: wrap; font-size: 11px; color: var(--dim);
        }
        .wf-step-meta-left, .wf-step-meta-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .wf-step-actions { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
        .wf-stat-text { font-family: var(--font-mono); font-size: 11px; color: var(--dim); }
        .wf-reuse-chips { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; padding: 5px 12px; border-bottom: 1px solid var(--border); background: rgba(128,128,128,0.025); font-size: 11px; }
        .wf-reuse-chip { font-family: var(--font-mono); font-size: 10px; padding: 1px 6px; border-radius: 4px; background: var(--bg-input); border: 1px solid var(--border); color: var(--dim); }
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
        .wf-warn-banner {
            padding: 6px 10px; border-radius: 5px; background: rgba(245, 158, 11, 0.12); border: 1px solid rgba(245, 158, 11, 0.3);
            color: var(--yellow, #f59e0b); font-size: 11px;
        }
        .wf-save-inline {
            display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 7px 12px;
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
        .wf-json-meta { font-size: 11px; margin-bottom: 6px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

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
    let toolsCatalog = [];
    let toolsByName = new Map();
    let historyLoaded = false;
    let initialActiveModel = null;
    let selectedDefaultModelId = "";
    let userSelectedDefaultModel = false;
    let runStorageMode = ["per-run", "latest", "ephemeral"].includes(settings.defaultRunStorage)
        ? settings.defaultRunStorage
        : "per-run";
    let saveFullFilesInRun = !!settings.saveFullFileContentsInRuns;
    let autoProceed = !!settings.defaultAutoProceed;
    let userToggledAutoProceed = false;

    let workflow = null;
    let parseState = { kind: "loading", errors: [] }; // 'loading' | 'empty' | 'error' | 'ready'
    let inputValues = {};
    let missingInputIds = new Set();
    let stepStates = {}; // stepId -> runtime state object
    let stepModelOverrides = {}; // stepId -> '' (default) | model.id
    let stepAutoSaveOverrides = {}; // stepId -> boolean
    let stepPauseOverrides = {}; // stepId -> boolean
    let dynamicExpansions = {}; // templateStepId -> Array<RuntimeStep>
    let dynamicGroupMeta = {}; // templateStepId -> { error, warning, sourceCount, expandedFromEditEpoch }
    let workflowVars = {};
    let inputsCollapsedMobile = false;
    let lightboxImage = null; // { url, label, savedPath? }

    let runId = null;
    let runStartedAt = null;
    let runFinishedAt = null;
    let currentSidecarPath = null;
    let runHistoryFiles = [];
    let selectedRunHistoryPath = "";

    let isRunning = false;
    let pausedCursor = null; // { templateIndex, childIndex, stepId } | null
    let activeStreamHandle = null;
    const activeToolHandles = new Set();
    let activeToolGrantId = null;
    let activeToolGrantTools = new Set();
    let runAbortRequested = false;

    let cachedWorkspaceFiles = null;
    let openFileDropdownId = null;

    const wfParts = workflowPathParts(api.file.path);

    function createEmptyStepState() {
        return {
            status: "idle", // idle | running | paused | done | warn | aborted | error
            model: null,
            params: {},
            messages: null,
            redactedMessages: null,
            reasoning: "",
            output: "",
            tool: null,
            resolvedArgs: null,
            toolStatus: "",
            toolSummary: "",
            images: [], // Array<{ url: string, label?: string }>
            savedImages: [], // Array<string>
            imageMeta: [], // Array<{ label?: string }>
            edited: false,
            editEpoch: 0,
            jsonRetried: 0,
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

    function isStepPauseEnabled(step) {
        if (!step) return false;
        if (Object.prototype.hasOwnProperty.call(stepPauseOverrides, step.id)) {
            return !!stepPauseOverrides[step.id];
        }
        return !!step.pauseAfter;
    }

    function getAllMaterializedSteps() {
        const list = [];
        for (const tStep of workflow?.steps || []) {
            if (isDynamicTemplateStep(tStep)) {
                const children = dynamicExpansions[tStep.id] || [];
                for (const child of children) list.push(child);
            } else {
                list.push(tStep);
            }
        }
        return list;
    }

    function findRuntimeStepById(stepId) {
        for (const tStep of workflow?.steps || []) {
            if (!isDynamicTemplateStep(tStep) && tStep.id === stepId) return tStep;
            if (isDynamicTemplateStep(tStep)) {
                const found = (dynamicExpansions[tStep.id] || []).find((c) => c.id === stepId);
                if (found) return found;
            }
        }
        return null;
    }

    function findStepLocation(stepId) {
        const steps = workflow?.steps || [];
        for (let tIdx = 0; tIdx < steps.length; tIdx++) {
            const tStep = steps[tIdx];
            if (!isDynamicTemplateStep(tStep)) {
                if (tStep.id === stepId) return { templateIndex: tIdx, childIndex: -1, step: tStep };
            } else {
                const children = dynamicExpansions[tStep.id] || [];
                for (let cIdx = 0; cIdx < children.length; cIdx++) {
                    if (children[cIdx].id === stepId) {
                        return { templateIndex: tIdx, childIndex: cIdx, step: children[cIdx] };
                    }
                }
            }
        }
        return null;
    }

    function hasStepsAfter(templateIndex, childIndex) {
        const steps = workflow?.steps || [];
        if (templateIndex < 0 || templateIndex >= steps.length) return false;
        const tStep = steps[templateIndex];
        if (isDynamicTemplateStep(tStep)) {
            const children = dynamicExpansions[tStep.id] || [];
            if (childIndex >= 0 && childIndex + 1 < children.length) return true;
        }
        return templateIndex + 1 < steps.length;
    }

    function getNextCursorAfter(templateIndex, childIndex) {
        const steps = workflow?.steps || [];
        const tStep = steps[templateIndex];
        if (tStep && isDynamicTemplateStep(tStep)) {
            const children = dynamicExpansions[tStep.id] || [];
            if (childIndex >= 0 && childIndex + 1 < children.length) {
                return { templateIndex, childIndex: childIndex + 1 };
            }
        }
        if (templateIndex + 1 < steps.length) {
            return { templateIndex: templateIndex + 1, childIndex: 0 };
        }
        return null;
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
            } else if (pausedCursor) {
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

    async function loadToolsCatalog({ notifyOnError = false } = {}) {
        if (typeof api.listTools !== "function") {
            toolsCatalog = [];
            toolsByName = new Map();
            return;
        }
        try {
            const list = await api.listTools();
            toolsCatalog = Array.isArray(list) ? list : [];
            toolsByName = new Map(toolsCatalog.map((t) => [t.name, t]));
        } catch (err) {
            console.error("[workflow_viewer] Failed to load tools:", err);
            toolsCatalog = [];
            toolsByName = new Map();
            if (notifyOnError) {
                api.showToast("Could not load tools: " + (err?.message || String(err)), "error");
            }
        }
    }

    async function revokeActiveToolGrant() {
        const gid = activeToolGrantId;
        activeToolGrantId = null;
        activeToolGrantTools = new Set();
        if (gid && typeof api.revokeToolApproval === "function") {
            try { await api.revokeToolApproval(gid); } catch (_) {}
        }
    }

    function collectToolsForSlice(startTemplateIndex, startChildIndex = 0, singleStep = false) {
        const needed = [];
        const seen = new Set();
        const add = (name) => {
            const s = typeof name === "string" ? name.trim() : "";
            if (s && !seen.has(s)) {
                seen.add(s);
                needed.push(s);
            }
        };
        const steps = workflow?.steps || [];
        if (singleStep) {
            const tStep = steps[startTemplateIndex];
            if (!tStep) return needed;
            if (!isDynamicTemplateStep(tStep)) {
                if (isToolStep(tStep)) add(tStep.tool);
            } else {
                const children = dynamicExpansions[tStep.id] || [];
                if (startChildIndex >= 0 && children[startChildIndex]) {
                    if (isToolStep(children[startChildIndex])) add(children[startChildIndex].tool);
                } else {
                    if (isToolStep(tStep)) add(tStep.tool);
                    if (Array.isArray(tStep.dynamicSteps?.allowedTools)) {
                        for (const t of tStep.dynamicSteps.allowedTools) add(t);
                    }
                }
            }
            return needed;
        }

        for (let tIdx = startTemplateIndex; tIdx < steps.length; tIdx++) {
            const tStep = steps[tIdx];
            if (!isDynamicTemplateStep(tStep)) {
                if (isToolStep(tStep)) add(tStep.tool);
            } else {
                if (tIdx === startTemplateIndex && startChildIndex > 0) {
                    const children = dynamicExpansions[tStep.id] || [];
                    for (let cIdx = startChildIndex; cIdx < children.length; cIdx++) {
                        if (isToolStep(children[cIdx])) add(children[cIdx].tool);
                    }
                } else {
                    if (isToolStep(tStep)) add(tStep.tool);
                    if (Array.isArray(tStep.dynamicSteps?.allowedTools)) {
                        for (const t of tStep.dynamicSteps.allowedTools) add(t);
                    }
                    const children = dynamicExpansions[tStep.id] || [];
                    for (const child of children) {
                        if (isToolStep(child)) add(child.tool);
                    }
                }
            }
        }
        return needed;
    }

    async function ensureToolApproval(neededTools, scopeLabel) {
        if (!Array.isArray(neededTools) || neededTools.length === 0) {
            return { ok: true };
        }
        if (activeToolGrantId && neededTools.every((t) => activeToolGrantTools.has(t))) {
            return { ok: true };
        }
        await revokeActiveToolGrant();
        try {
            const res = await api.requestToolApproval(neededTools, {
                title: workflow?.title || wfParts.stem,
                scopeLabel
            });
            if (!res || !res.approved) {
                await loadToolsCatalog();
                render();
                if (res && res.blocked && res.error) {
                    api.showToast("Cannot run workflow: " + res.error, "error");
                } else if (res && res.cancelled) {
                    api.showToast("Workflow run cancelled.", "info");
                } else {
                    api.showToast("Tool approval was not granted.", "error");
                }
                return { ok: false };
            }
            activeToolGrantId = res.grantId || null;
            activeToolGrantTools = new Set(Array.isArray(res.grantedTools) ? res.grantedTools : neededTools);
            return { ok: true };
        } catch (err) {
            api.showToast("Tool approval failed: " + (err?.message || String(err)), "error");
            return { ok: false };
        }
    }

    async function loadRunHistoryList() {
        try {
            const files = await api.listFiles({ prefix: wfParts.runsDir, extensions: [".wf.run.json"] });
            const list = Array.isArray(files) ? files : [];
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
        const nextStates = {};
        const nextExpansions = {};
        const nextGroupMeta = {};
        const steps = Array.isArray(workflow?.steps) ? workflow.steps : [];

        if (!preserveExisting) {
            const baseVars = isPlainObject(workflow?.vars) ? workflow.vars : {};
            workflowVars = JSON.parse(JSON.stringify(baseVars));
        }

        for (const tStep of steps) {
            if (isDynamicTemplateStep(tStep)) {
                const existingChildren = preserveExisting ? (dynamicExpansions[tStep.id] || []) : [];
                nextExpansions[tStep.id] = existingChildren;
                nextGroupMeta[tStep.id] = preserveExisting && dynamicGroupMeta[tStep.id]
                    ? dynamicGroupMeta[tStep.id]
                    : { error: null, warning: null, sourceCount: 0, sourceStepId: null, sourceEditEpoch: 0 };
                for (const child of existingChildren) {
                    nextStates[child.id] = (preserveExisting && stepStates[child.id])
                        ? stepStates[child.id]
                        : createEmptyStepState();
                }
            } else {
                nextStates[tStep.id] = (preserveExisting && stepStates[tStep.id])
                    ? stepStates[tStep.id]
                    : createEmptyStepState();
            }
        }
        stepStates = nextStates;
        dynamicExpansions = nextExpansions;
        dynamicGroupMeta = nextGroupMeta;
    }

    function resolveStepValueById(stepId, fieldSpec) {
        // Check if stepId is a dynamic template group
        const templateStep = (workflow?.steps || []).find((s) => s.id === stepId);
        if (templateStep && isDynamicTemplateStep(templateStep)) {
            const children = dynamicExpansions[stepId] || [];
            if (fieldSpec === "output") {
                return {
                    found: true,
                    value: children.map((c) => ensureStepState(c.id).output || "").filter(Boolean).join("\n\n---\n\n")
                };
            }
            if (fieldSpec === "outputs") {
                return { found: true, value: children.map((c) => ensureStepState(c.id).output || "") };
            }
            if (fieldSpec === "savedTo") {
                return { found: true, value: children.map((c) => ensureStepState(c.id).savedTo).filter(Boolean) };
            }
            if (fieldSpec === "savedImages" || fieldSpec.startsWith("savedImages[") || fieldSpec.startsWith("savedImages.")) {
                const allSaved = [];
                for (const c of children) {
                    const arr = ensureStepState(c.id).savedImages;
                    if (Array.isArray(arr)) allSaved.push(...arr);
                }
                const sub = fieldSpec === "savedImages" ? "" : fieldSpec.slice("savedImages".length).replace(/^\./, "");
                return resolveJsonPath(allSaved, sub);
            }
            if (fieldSpec === "images" || fieldSpec.startsWith("images[") || fieldSpec.startsWith("images.")) {
                const allImgs = [];
                for (const c of children) {
                    const arr = ensureStepState(c.id).images;
                    if (Array.isArray(arr)) allImgs.push(...arr);
                }
                const sub = fieldSpec === "images" ? "" : fieldSpec.slice("images".length).replace(/^\./, "");
                return resolveJsonPath(allImgs, sub);
            }
            if (fieldSpec === "json" || fieldSpec.startsWith("json.") || fieldSpec.startsWith("json[")) {
                const arr = children.map((c) => {
                    const parsed = extractJsonFromText(ensureStepState(c.id).output || "");
                    return parsed.ok ? parsed.value : null;
                });
                const subPath = fieldSpec === "json" ? "" : fieldSpec.slice("json".length).replace(/^\./, "");
                return resolveJsonPath(arr, subPath);
            }
        }

        const st = stepStates[stepId];
        if (!st) return { found: false, value: undefined };

        if (fieldSpec === "output") {
            return { found: true, value: typeof st.output === "string" ? st.output : "" };
        }
        if (fieldSpec === "savedTo") {
            return { found: true, value: st.savedTo || "" };
        }
        if (fieldSpec === "savedImages" || fieldSpec.startsWith("savedImages[") || fieldSpec.startsWith("savedImages.")) {
            const sub = fieldSpec === "savedImages" ? "" : fieldSpec.slice("savedImages".length).replace(/^\./, "");
            return resolveJsonPath(Array.isArray(st.savedImages) ? st.savedImages : [], sub);
        }
        if (fieldSpec === "images" || fieldSpec.startsWith("images[") || fieldSpec.startsWith("images.")) {
            const sub = fieldSpec === "images" ? "" : fieldSpec.slice("images".length).replace(/^\./, "");
            return resolveJsonPath(Array.isArray(st.images) ? st.images : [], sub);
        }
        if (fieldSpec === "json" || fieldSpec.startsWith("json.") || fieldSpec.startsWith("json[")) {
            const parsed = extractJsonFromText(st.output || "");
            if (!parsed.ok) {
                return { found: false, value: undefined, error: `Step "${stepId}" output is not valid JSON: ${parsed.error}` };
            }
            const subPath = fieldSpec === "json" ? "" : fieldSpec.slice("json".length).replace(/^\./, "");
            const res = resolveJsonPath(parsed.value, subPath);
            if (!res.found) {
                return { found: false, value: undefined, error: `JSON path "${subPath}" not found in step "${stepId}" output.` };
            }
            return { found: true, value: res.value };
        }
        return { found: false, value: undefined };
    }

    function parseLiteralAtom(raw) {
        const s = String(raw || "").trim();
        if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
            return { isLiteral: true, value: s.slice(1, -1) };
        }
        if (s === "true") return { isLiteral: true, value: true };
        if (s === "false") return { isLiteral: true, value: false };
        if (s === "null") return { isLiteral: true, value: null };
        if (/^-?\d+(?:\.\d+)?$/.test(s)) return { isLiteral: true, value: Number(s) };
        return { isLiteral: false, value: undefined };
    }

    function evaluateWhenAtom(atomStr, runtimeCtx) {
        let s = String(atomStr || "").trim();
        if (!s) return true;
        let negate = false;
        while (s.startsWith("!")) {
            negate = !negate;
            s = s.slice(1).trim();
        }
        const cmpMatch = s.match(/^(.+?)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/);
        let result;
        if (cmpMatch) {
            const evalSide = (part) => {
                const lit = parseLiteralAtom(part);
                if (lit.isLiteral) return lit.value;
                const r = resolveExpression(part, runtimeCtx, { strict: false });
                return r.found ? r.value : undefined;
            };
            const lhs = evalSide(cmpMatch[1]);
            const op = cmpMatch[2];
            const rhs = evalSide(cmpMatch[3]);
            if (op === "==" || op === "===") result = lhs === rhs || String(lhs ?? "") === String(rhs ?? "");
            else if (op === "!=" || op === "!==") result = lhs !== rhs && String(lhs ?? "") !== String(rhs ?? "");
            else if (op === ">") result = Number(lhs) > Number(rhs);
            else if (op === ">=") result = Number(lhs) >= Number(rhs);
            else if (op === "<") result = Number(lhs) < Number(rhs);
            else if (op === "<=") result = Number(lhs) <= Number(rhs);
        } else {
            const lit = parseLiteralAtom(s);
            const val = lit.isLiteral ? lit.value : resolveExpression(s, runtimeCtx, { strict: false }).value;
            result = Boolean(val);
        }
        return negate ? !result : result;
    }

    function evaluateWhen(rawWhen, runtimeCtx) {
        const expr = String(rawWhen || "").trim();
        if (!expr) return true;
        const orParts = expr.split("||");
        for (const orPart of orParts) {
            const andParts = orPart.split("&&");
            if (andParts.every((p) => evaluateWhenAtom(p, runtimeCtx))) {
                return true;
            }
        }
        return false;
    }

    function resolveExpression(rawExpr, runtimeCtx, { strict = false } = {}) {
        const expr = String(rawExpr || "").trim();
        if (!expr) return { found: false, value: undefined };

        if (expr.includes("||")) {
            const branches = expr.split("||").map((b) => b.trim()).filter(Boolean);
            let lastRes = { found: false, value: undefined };
            for (let i = 0; i < branches.length; i++) {
                const isLast = i === branches.length - 1;
                const lit = parseLiteralAtom(branches[i]);
                if (lit.isLiteral) {
                    if (lit.value !== undefined && lit.value !== null && lit.value !== "") {
                        return { found: true, value: lit.value };
                    }
                    lastRes = { found: true, value: lit.value };
                    continue;
                }
                let res;
                try {
                    res = resolveExpression(branches[i], runtimeCtx, { strict: strict && isLast });
                } catch (err) {
                    if (isLast && strict) throw err;
                    res = { found: false, value: undefined };
                }
                if (res.found && res.value !== undefined && res.value !== null && res.value !== "") {
                    return res;
                }
                lastRes = res;
            }
            return lastRes;
        }

        if (expr === "index" && runtimeCtx && runtimeCtx.index !== undefined) {
            return { found: true, value: runtimeCtx.index };
        }
        if (expr === "count" && runtimeCtx && runtimeCtx.count !== undefined) {
            return { found: true, value: runtimeCtx.count };
        }
        if (expr === "item" && runtimeCtx && runtimeCtx.item !== undefined) {
            return { found: true, value: runtimeCtx.item };
        }
        if (expr.startsWith("item.") && runtimeCtx && runtimeCtx.item !== undefined) {
            return resolveJsonPath(runtimeCtx.item, expr.slice("item.".length));
        }

        if (expr === "prev.output") {
            const prevId = runtimeCtx && runtimeCtx.prevStepId;
            if (!prevId) return { found: true, value: "" };
            return resolveStepValueById(prevId, "output");
        }
        if (expr === "prev.json" || expr.startsWith("prev.json.") || expr.startsWith("prev.json[")) {
            const prevId = runtimeCtx && runtimeCtx.prevStepId;
            if (!prevId) return { found: true, value: "" };
            return resolveStepValueById(prevId, expr.slice("prev.".length));
        }

        if (expr.startsWith("vars.")) {
            return resolveJsonPath(workflowVars, expr.slice("vars.".length).trim());
        }
        if (expr === "vars") {
            return { found: true, value: workflowVars };
        }

        if (expr.startsWith("inputs.")) {
            const inputId = expr.slice("inputs.".length).trim();
            if (Object.prototype.hasOwnProperty.call(inputValues, inputId)) {
                return { found: true, value: inputValues[inputId] };
            }
            return { found: false, value: undefined };
        }

        if (expr.startsWith("steps.")) {
            const rest = expr.slice("steps.".length);
            const dotIdx = rest.indexOf(".");
            if (dotIdx === -1) {
                return resolveStepValueById(rest.trim(), "output");
            }
            const stepId = rest.slice(0, dotIdx).trim();
            const fieldSpec = rest.slice(dotIdx + 1).trim();
            const res = resolveStepValueById(stepId, fieldSpec);
            if (strict && res.error) throw new Error(res.error);
            return res;
        }

        // Shorthand step reference (useful in LLM-generated reuse[] arrays like "outline.json.story_arc" or "ch_1")
        const dotIdx = expr.indexOf(".");
        const head = dotIdx === -1 ? expr : expr.slice(0, dotIdx).trim();
        const isKnownStep = Boolean(stepStates[head] || (workflow?.steps || []).some((s) => s.id === head));
        if (isKnownStep) {
            const fieldSpec = dotIdx === -1 ? "output" : expr.slice(dotIdx + 1).trim();
            const res = resolveStepValueById(head, fieldSpec);
            if (strict && res.error) throw new Error(res.error);
            return res;
        }

        return { found: false, value: undefined };
    }

    function extractSourceStepIdFromRef(refExpr) {
        const trimmed = String(refExpr || "").trim();
        if (trimmed.startsWith("steps.")) {
            const rest = trimmed.slice("steps.".length);
            const dotIdx = rest.indexOf(".");
            return dotIdx === -1 ? rest.trim() : rest.slice(0, dotIdx).trim();
        }
        const dotIdx = trimmed.indexOf(".");
        return dotIdx === -1 ? trimmed : trimmed.slice(0, dotIdx).trim();
    }

    function interpolateSyncString(templateText, runtimeCtx) {
        const src = String(templateText ?? "");
        return src.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (whole, expr) => {
            const res = resolveExpression(expr, runtimeCtx, { strict: false });
            if (!res.found) return whole;
            return stringifyTemplateValue(res.value);
        });
    }

    function resolveSaveToPath(rawPattern, runtimeCtx, confineDir = "") {
        if (typeof rawPattern !== "string" || !rawPattern.trim()) return "";
        const interpolated = rawPattern.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (whole, expr) => {
            const res = resolveExpression(expr, runtimeCtx, { strict: false });
            if (!res.found) return "";
            return sanitizePathSegmentValue(stringifyTemplateValue(res.value));
        });

        let clean = interpolated.trim().replace(/\\/g, "/").replace(/^\/+/, "");
        if (!clean) return "";

        if (confineDir) {
            const cleanDir = String(confineDir).trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
            if (cleanDir.split("/").some((s) => !s || s === "." || s === "..")) {
                throw new Error(`Unsafe saveDir: "${confineDir}"`);
            }
            if (cleanDir && clean.startsWith(cleanDir + "/")) {
                clean = clean.slice(cleanDir.length + 1);
            }
            const safeSegs = clean
                .split("/")
                .filter((s) => s && s !== "." && s !== "..")
                .map((s) => sanitizeFilenameSegment(s))
                .filter(Boolean);
            if (!safeSegs.length) return "";
            return cleanDir ? `${cleanDir}/${safeSegs.join("/")}` : safeSegs.join("/");
        }

        const segs = clean.split("/");
        if (segs.some((s) => !s || s === "." || s === "..")) {
            throw new Error(`Unsafe saveTo path: "${clean}"`);
        }
        return segs.join("/");
    }

    function expandDynamicGroup(templateStep, { preserveChildStates = false } = {}) {
        const meta = {
            error: null,
            warning: null,
            sourceCount: 0,
            sourceStepId: null,
            sourceEditEpoch: 0
        };

        const isForEach = !!templateStep.forEach;
        const cfg = isForEach ? templateStep.forEach : templateStep.dynamicSteps;
        const fromExpr = String(cfg.from || "").trim();
        const srcStepId = extractSourceStepIdFromRef(fromExpr);
        meta.sourceStepId = srcStepId;
        meta.sourceEditEpoch = stepStates[srcStepId]?.editEpoch || 0;

        let resolved;
        try {
            resolved = resolveExpression(fromExpr, null, { strict: true });
        } catch (err) {
            meta.error = err?.message || String(err);
            dynamicGroupMeta[templateStep.id] = meta;
            return { ok: false, error: meta.error, children: [] };
        }

        if (!resolved.found) {
            meta.error = `Could not resolve "${fromExpr}". Ensure the upstream step has run and produced valid JSON.`;
            dynamicGroupMeta[templateStep.id] = meta;
            return { ok: false, error: meta.error, children: [] };
        }

        if (!Array.isArray(resolved.value)) {
            meta.error = `Expected "${fromExpr}" to be a JSON array, got ${typeof resolved.value}.`;
            dynamicGroupMeta[templateStep.id] = meta;
            return { ok: false, error: meta.error, children: [] };
        }

        const rawItems = resolved.value;
        meta.sourceCount = rawItems.length;
        if (rawItems.length === 0) {
            meta.warning = `Source "${fromExpr}" returned an empty array (0 steps to run).`;
            dynamicExpansions[templateStep.id] = [];
            dynamicGroupMeta[templateStep.id] = meta;
            return { ok: true, children: [] };
        }

        const requestedMax = Number(cfg.maxSteps);
        const cap = Number.isFinite(requestedMax) && requestedMax > 0
            ? Math.min(Math.floor(requestedMax), HARD_MAX_DYNAMIC_STEPS)
            : DEFAULT_MAX_DYNAMIC_STEPS;
        const items = rawItems.slice(0, cap);
        if (rawItems.length > cap) {
            meta.warning = `Truncated ${rawItems.length} dynamic items to maxSteps (${cap}).`;
        }

        const usedIds = new Set(
            (workflow?.steps || []).filter((s) => s.id !== templateStep.id).map((s) => s.id)
        );
        const children = [];
        let prevStepId = null;

        for (let i = 0; i < items.length; i++) {
            const rawItem = items[i];
            const index = i + 1;
            const count = items.length;
            const runtimeCtx = { item: rawItem, index, count, prevStepId };

            if (isForEach) {
                const prefix = cfg.idPrefix || templateStep.id;
                const itemIdCandidate = (rawItem && typeof rawItem === "object" && typeof rawItem.id === "string")
                    ? sanitizeIdentifier(rawItem.id, `${prefix}_${index}`)
                    : `${prefix}_${index}`;
                let childId = itemIdCandidate;
                if (usedIds.has(childId)) childId = `${prefix}_${index}`;
                let suffix = 2;
                while (usedIds.has(childId)) {
                    childId = `${prefix}_${index}_${suffix++}`;
                }
                usedIds.add(childId);

                const reqConc = Math.min(MAX_FOREACH_CONCURRENCY, Math.max(1, Math.floor(Number(cfg.concurrency) || 1)));
                const toolInfo = isToolStep(templateStep) ? toolsByName.get(templateStep.tool) : null;
                const concurrentTool = isToolStep(templateStep) && reqConc > 1 && toolInfo && toolInfo.ioKind === "read";
                const childCtx = concurrentTool ? { ...runtimeCtx, prevStepId: null } : runtimeCtx;

                const itemName = cfg.itemName
                    ? interpolateSyncString(cfg.itemName, childCtx)
                    : `${templateStep.name || templateStep.id} (${index}/${count})`;

                const childStep = isToolStep(templateStep)
                    ? {
                        id: childId,
                        name: itemName,
                        tool: templateStep.tool.trim(),
                        args: isPlainObject(templateStep.args) ? templateStep.args : {},
                        timeoutSec: templateStep.timeoutSec,
                        onError: templateStep.onError || "fail",
                        pauseAfter: !!templateStep.pauseAfter,
                        output: templateStep.output ? { ...templateStep.output } : undefined,
                        setVars: templateStep.setVars,
                        __dynamic: true,
                        __groupId: templateStep.id,
                        __kind: "forEach",
                        __runtimeCtx: childCtx
                    }
                    : {
                        id: childId,
                        name: itemName,
                        model: templateStep.model || "active",
                        system: templateStep.system || "",
                        prompt: templateStep.prompt || "",
                        messages: Array.isArray(templateStep.messages) ? templateStep.messages : undefined,
                        images: Array.isArray(templateStep.images) ? templateStep.images.slice() : undefined,
                        params: mergeParams(templateStep.params),
                        pauseAfter: !!templateStep.pauseAfter,
                        output: templateStep.output ? { ...templateStep.output } : undefined,
                        setVars: templateStep.setVars,
                        __dynamic: true,
                        __groupId: templateStep.id,
                        __kind: "forEach",
                        __runtimeCtx: childCtx
                    };
                children.push(childStep);
                prevStepId = childId;
            } else {
                const taskObj = (rawItem && typeof rawItem === "object" && !Array.isArray(rawItem))
                    ? rawItem
                    : { prompt: String(rawItem ?? "") };

                let childId = sanitizeIdentifier(taskObj.id, `${templateStep.id}_${index}`);
                let suffix = 2;
                while (usedIds.has(childId)) {
                    childId = `${sanitizeIdentifier(taskObj.id, templateStep.id)}_${index}_${suffix++}`;
                }
                usedIds.add(childId);

                const childName = String(taskObj.name || taskObj.title || `${templateStep.name || templateStep.id} #${index}`).trim();
                const hasTaskTool = typeof taskObj.tool === "string" && taskObj.tool.trim().length > 0;
                const rawFile = typeof taskObj.filename === "string" && taskObj.filename.trim()
                    ? taskObj.filename.trim()
                    : (typeof taskObj.saveTo === "string" && taskObj.saveTo.trim() ? taskObj.saveTo.trim() : "");

                const baseOut = templateStep.output ? { ...templateStep.output } : {};
                const format = taskObj.format || cfg.format || baseOut.format || (hasTaskTool ? "auto" : "markdown");
                const saveField = taskObj.saveField || cfg.saveField || baseOut.saveField || "";
                const saveImagesDir = taskObj.saveImagesDir || cfg.saveImagesDir || baseOut.saveImagesDir || "";
                const autoSave = cfg.autoSave !== undefined ? !!cfg.autoSave : !!baseOut.autoSave;
                const retryOnInvalidJson = cfg.retryOnInvalidJson !== undefined
                    ? cfg.retryOnInvalidJson
                    : baseOut.retryOnInvalidJson;

                let saveTo = "";
                const confineDir = typeof cfg.saveDir === "string" ? cfg.saveDir.trim() : "";
                if (rawFile) {
                    try {
                        saveTo = resolveSaveToPath(rawFile, runtimeCtx, confineDir);
                    } catch (_) {
                        saveTo = "";
                    }
                } else if (confineDir && autoSave) {
                    const ext = format === "json" ? "json" : (format === "text" ? "txt" : "md");
                    saveTo = resolveSaveToPath(`${String(index).padStart(2, "0")}-${childId}.${ext}`, runtimeCtx, confineDir);
                }

                if (hasTaskTool) {
                    const toolName = taskObj.tool.trim();
                    const allowed = Array.isArray(cfg.allowedTools) ? cfg.allowedTools : [];
                    const securityError = allowed.includes(toolName)
                        ? null
                        : `Security error: planner emitted tool "${toolName}", which is not in dynamicSteps.allowedTools${allowed.length ? ` ([${allowed.join(", ")}])` : " (no tools allowed)"}.`;

                    const childStep = {
                        id: childId,
                        name: childName,
                        tool: toolName,
                        args: isPlainObject(taskObj.args) ? taskObj.args : {},
                        timeoutSec: taskObj.timeoutSec ?? cfg.timeoutSec ?? templateStep.timeoutSec,
                        onError: taskObj.onError || cfg.onError || templateStep.onError || "fail",
                        pauseAfter: taskObj.pauseAfter !== undefined
                            ? !!taskObj.pauseAfter
                            : (cfg.pauseAfter !== undefined ? !!cfg.pauseAfter : !!templateStep.pauseAfter),
                        output: {
                            format,
                            ...(saveTo ? { saveTo } : {}),
                            ...(saveField ? { saveField } : {}),
                            ...(saveImagesDir ? { saveImagesDir } : {}),
                            ...(autoSave ? { autoSave: true } : {})
                        },
                        setVars: taskObj.setVars || templateStep.setVars,
                        __securityError: securityError,
                        __dynamic: true,
                        __groupId: templateStep.id,
                        __kind: "dynamicSteps",
                        __confineDir: confineDir,
                        __runtimeCtx: runtimeCtx
                    };
                    children.push(childStep);
                    prevStepId = childId;
                } else {
                    const corePrompt = String(taskObj.prompt || taskObj.instruction || taskObj.instructions || taskObj.description || "").trim();
                    const promptParts = [];
                    if (typeof cfg.promptPrefix === "string" && cfg.promptPrefix.trim()) promptParts.push(cfg.promptPrefix.trim());
                    if (corePrompt) promptParts.push(corePrompt);
                    if (typeof cfg.promptSuffix === "string" && cfg.promptSuffix.trim()) promptParts.push(cfg.promptSuffix.trim());

                    const reuseList = Array.isArray(taskObj.reuse)
                        ? taskObj.reuse.map((r) => String(r || "").trim()).filter(Boolean)
                        : (typeof taskObj.reuse === "string" && taskObj.reuse.trim() ? [taskObj.reuse.trim()] : []);

                    const imagesList = Array.isArray(taskObj.images)
                        ? taskObj.images.map((r) => String(r || "").trim()).filter(Boolean)
                        : (Array.isArray(templateStep.images) ? templateStep.images.slice() : undefined);

                    const childStep = {
                        id: childId,
                        name: childName,
                        model: taskObj.model || cfg.model || templateStep.model || "active",
                        system: taskObj.system || cfg.system || templateStep.system || "",
                        prompt: promptParts.join("\n\n"),
                        images: imagesList,
                        params: mergeParams(templateStep.params, cfg.params, taskObj.params),
                        pauseAfter: taskObj.pauseAfter !== undefined
                            ? !!taskObj.pauseAfter
                            : (cfg.pauseAfter !== undefined ? !!cfg.pauseAfter : !!templateStep.pauseAfter),
                        reuse: reuseList,
                        output: {
                            format,
                            ...(saveTo ? { saveTo } : {}),
                            ...(saveField ? { saveField } : {}),
                            ...(autoSave ? { autoSave: true } : {}),
                            ...(retryOnInvalidJson ? { retryOnInvalidJson } : {})
                        },
                        setVars: taskObj.setVars || templateStep.setVars,
                        __dynamic: true,
                        __groupId: templateStep.id,
                        __kind: "dynamicSteps",
                        __confineDir: confineDir,
                        __runtimeCtx: runtimeCtx
                    };
                    children.push(childStep);
                    prevStepId = childId;
                }
            }
        }

        // Preserve existing state for matching child IDs if requested, else initialize fresh
        const oldChildren = dynamicExpansions[templateStep.id] || [];
        const newIdSet = new Set(children.map((c) => c.id));
        for (const old of oldChildren) {
            if (!newIdSet.has(old.id)) {
                delete stepStates[old.id];
            }
        }
        for (const child of children) {
            if (!preserveChildStates || !stepStates[child.id]) {
                stepStates[child.id] = createEmptyStepState();
            }
            if (child.__securityError) {
                stepStates[child.id].status = "error";
                stepStates[child.id].error = child.__securityError;
                if (!meta.warning) meta.warning = child.__securityError;
            }
        }

        dynamicExpansions[templateStep.id] = children;
        dynamicGroupMeta[templateStep.id] = meta;
        return { ok: true, children, warning: meta.warning };
    }

    async function loadSidecarRun(path) {
        if (!path) return;
        await revokeActiveToolGrant();
        try {
            const raw = await api.readRelatedText(path, { rootRelative: true });
            const rec = JSON.parse(raw);
            if (!rec || typeof rec !== "object") throw new Error("Invalid run record.");
            runId = rec.runId || null;
            runStartedAt = rec.startedAt || null;
            runFinishedAt = rec.finishedAt || null;
            currentSidecarPath = path;
            selectedRunHistoryPath = path;
            pausedCursor = null;

            if (rec.inputs && typeof rec.inputs === "object") {
                initInputsFromWorkflow(rec.inputs);
            }
            if (isPlainObject(rec.vars)) {
                workflowVars = JSON.parse(JSON.stringify(rec.vars));
            } else {
                const baseVars = isPlainObject(workflow?.vars) ? workflow.vars : {};
                workflowVars = JSON.parse(JSON.stringify(baseVars));
            }

            // Restore persisted dynamic expansions first
            dynamicExpansions = {};
            dynamicGroupMeta = {};
            const savedExp = (rec.dynamicExpansions && typeof rec.dynamicExpansions === "object") ? rec.dynamicExpansions : {};
            const savedMeta = (rec.dynamicGroupMeta && typeof rec.dynamicGroupMeta === "object") ? rec.dynamicGroupMeta : {};

            for (const tStep of workflow?.steps || []) {
                if (isDynamicTemplateStep(tStep)) {
                    dynamicExpansions[tStep.id] = Array.isArray(savedExp[tStep.id]) ? savedExp[tStep.id] : [];
                    dynamicGroupMeta[tStep.id] = savedMeta[tStep.id] || { error: null, warning: null, sourceCount: dynamicExpansions[tStep.id].length };
                }
            }

            const nextSteps = {};
            for (const st of getAllMaterializedSteps()) {
                const saved = rec.steps && rec.steps[st.id];
                const base = createEmptyStepState();
                if (saved && typeof saved === "object") {
                    base.status = saved.status || (saved.output ? "done" : "idle");
                    base.model = saved.model || null;
                    base.params = saved.params || {};
                    base.messages = Array.isArray(saved.messages) ? saved.messages : null;
                    base.reasoning = typeof saved.reasoning === "string" ? saved.reasoning : "";
                    base.output = typeof saved.output === "string" ? saved.output : "";
                    base.tool = typeof saved.tool === "string" ? saved.tool : (isToolStep(st) ? st.tool : null);
                    base.resolvedArgs = isPlainObject(saved.resolvedArgs) ? saved.resolvedArgs : null;
                    base.toolSummary = typeof saved.toolSummary === "string" ? saved.toolSummary : "";
                    base.savedImages = Array.isArray(saved.savedImages) ? saved.savedImages.filter((p) => typeof p === "string") : [];
                    base.imageMeta = Array.isArray(saved.imageMeta) ? saved.imageMeta : [];
                    base.edited = !!saved.edited;
                    base.usage = saved.usage || null;
                    base.elapsedMs = Number(saved.elapsedMs) || 0;
                    base.savedTo = saved.savedTo || null;
                    base.error = saved.error || null;
                }
                nextSteps[st.id] = base;
            }
            stepStates = nextSteps;
            updateDocBarActions();
            render();

            // Lazily reload thumbnails from savedImages on disk (sidecars never store raw base64)
            if (typeof api.readRelatedImageDataUrl === "function") {
                let hydratedAny = false;
                for (const st of getAllMaterializedSteps()) {
                    const stateObj = stepStates[st.id];
                    if (!stateObj || !Array.isArray(stateObj.savedImages) || !stateObj.savedImages.length) continue;
                    const loadedImgs = [];
                    for (let i = 0; i < stateObj.savedImages.length; i++) {
                        const imgPath = stateObj.savedImages[i];
                        try {
                            const res = await api.readRelatedImageDataUrl(imgPath, { rootRelative: true });
                            if (res && res.dataUrl) {
                                const metaLabel = stateObj.imageMeta?.[i]?.label || imgPath.split("/").pop();
                                loadedImgs.push({ url: res.dataUrl, label: metaLabel, savedPath: imgPath });
                            }
                        } catch (_) {}
                    }
                    if (loadedImgs.length) {
                        stateObj.images = loadedImgs;
                        hydratedAny = true;
                    }
                }
                if (hydratedAny) render();
            }
        } catch (err) {
            api.showToast("Failed to load run: " + (err?.message || String(err)), "error");
        }
    }

    function computeOverallRunStatus() {
        const steps = getAllMaterializedSteps();
        const states = steps.map((s) => ensureStepState(s.id).status);
        if (states.includes("running")) return "running";
        if (states.includes("error")) return "error";
        if (pausedCursor || states.includes("paused")) return "paused";
        if (states.includes("aborted")) return "aborted";
        if (states.length > 0 && states.every((st) => st === "done" || st === "warn" || st === "skipped")) return "completed";
        if (states.some((st) => st === "done" || st === "warn" || st === "skipped")) return "partial";
        return "idle";
    }

    function stripBase64FromMessages(msgs) {
        if (!Array.isArray(msgs)) return msgs;
        return msgs.map((m) => {
            if (!m || typeof m !== "object" || !Array.isArray(m.content)) return m;
            return {
                role: m.role,
                content: m.content.map((part) => {
                    if (part && part.type === "image_url") {
                        return { type: "image_url", image_url: { url: "[image omitted in run sidecar]" } };
                    }
                    return part;
                })
            };
        });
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
        for (const step of getAllMaterializedSteps()) {
            const st = ensureStepState(step.id);
            if (isToolStep(step)) {
                serializedSteps[step.id] = {
                    status: st.status,
                    tool: step.tool,
                    resolvedArgs: st.resolvedArgs,
                    toolSummary: st.toolSummary || "",
                    output: st.output,
                    edited: !!st.edited,
                    elapsedMs: st.elapsedMs,
                    savedTo: st.savedTo,
                    savedImages: Array.isArray(st.savedImages) ? st.savedImages.slice() : [],
                    imageMeta: Array.isArray(st.images) && st.images.length
                        ? st.images.map((im) => ({ label: im.label || "" }))
                        : (Array.isArray(st.imageMeta) ? st.imageMeta : []),
                    error: st.error
                };
            } else {
                const rawMessages = saveFullFilesInRun
                    ? st.messages
                    : (st.redactedMessages || st.messages);
                serializedSteps[step.id] = {
                    status: st.status,
                    model: st.model,
                    params: st.params,
                    messages: stripBase64FromMessages(rawMessages),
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
            vars: workflowVars,
            dynamicExpansions,
            dynamicGroupMeta,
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

    async function interpolateTemplate(templateText, fileCache, runtimeCtx) {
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
            } else {
                const res = resolveExpression(expr, runtimeCtx, { strict: true });
                if (res.found) {
                    const str = stringifyTemplateValue(res.value);
                    wireOut += str;
                    redactedOut += str;
                } else {
                    wireOut += match[0];
                    redactedOut += match[0];
                }
            }
        }

        const tail = src.slice(lastIdx);
        wireOut += tail;
        redactedOut += tail;
        return { wire: wireOut, redacted: redactedOut };
    }

    async function interpolateArgs(val, fileCache, runtimeCtx) {
        if (Array.isArray(val)) {
            const out = [];
            for (const item of val) {
                out.push(await interpolateArgs(item, fileCache, runtimeCtx));
            }
            return out;
        }
        if (isPlainObject(val)) {
            const out = {};
            for (const [k, v] of Object.entries(val)) {
                out[k] = await interpolateArgs(v, fileCache, runtimeCtx);
            }
            return out;
        }
        if (typeof val === "string") {
            const exact = val.match(/^\{\{\s*([^}]+?)\s*\}\}$/);
            if (exact && !exact[1].trim().startsWith("file:")) {
                const res = resolveExpression(exact[1].trim(), runtimeCtx, { strict: true });
                return res.found ? res.value : val;
            }
            const interp = await interpolateTemplate(val, fileCache, runtimeCtx);
            return interp.wire;
        }
        return val;
    }

    async function applyStepSetVars(step, runtimeCtx) {
        if (!step || !isPlainObject(step.setVars)) return;
        const fileCache = new Map();
        for (const [varName, spec] of Object.entries(step.setVars)) {
            if (!varName) continue;
            if (isPlainObject(spec) && Object.prototype.hasOwnProperty.call(spec, "append")) {
                const appended = await interpolateArgs(spec.append, fileCache, runtimeCtx);
                if (!Array.isArray(workflowVars[varName])) {
                    workflowVars[varName] = workflowVars[varName] === undefined ? [] : [workflowVars[varName]];
                }
                workflowVars[varName].push(appended);
            } else {
                workflowVars[varName] = await interpolateArgs(spec, fileCache, runtimeCtx);
            }
        }
    }

    async function resolveStepImages(step, runtimeCtx) {
        const rawList = Array.isArray(step?.images) ? step.images : [];
        if (!rawList.length) return [];
        const out = [];

        for (const rawEntry of rawList) {
            const entry = String(rawEntry || "").trim();
            if (!entry) continue;

            if (entry.startsWith("file:")) {
                const rest = entry.slice("file:".length).trim();
                let imgPath = "";
                if (rest.startsWith("inputs.")) {
                    const inputId = rest.slice("inputs.".length).trim();
                    imgPath = String(inputValues[inputId] ?? "").trim();
                    if (!imgPath) {
                        throw new Error(`Input "${inputId}" has no image file selected (required by images entry "${entry}").`);
                    }
                } else {
                    imgPath = interpolateSyncString(rest, runtimeCtx).trim();
                }
                if (!imgPath) throw new Error(`Empty image path resolved from "${entry}".`);
                const rootRelative = !(imgPath.startsWith("./") || imgPath.startsWith("../"));
                const loaded = await api.readRelatedImageDataUrl(imgPath, { rootRelative });
                if (!loaded || !loaded.dataUrl) {
                    throw new Error(`Could not load workspace image "${imgPath}".`);
                }
                out.push({ url: loaded.dataUrl, label: loaded.path || imgPath, source: entry });
                continue;
            }

            const expr = entry.replace(/^\{\{\s*|\s*\}\}$/g, "").trim();
            const res = resolveExpression(expr, runtimeCtx, { strict: true });
            const items = [];
            if (res.found && res.value !== undefined && res.value !== null) {
                const list = Array.isArray(res.value) ? res.value : [res.value];
                for (const item of list) {
                    if (typeof item === "string" && item.startsWith("data:image/")) {
                        items.push({ url: item, label: expr, source: entry });
                    } else if (item && typeof item === "object" && typeof item.url === "string" && item.url.startsWith("data:image/")) {
                        items.push({ url: item.url, label: item.label || expr, source: entry });
                    }
                }
            }

            // Fallback: if in-memory images were cleared (e.g. loaded from sidecar) but savedImages exist on disk, reload them
            if (items.length === 0) {
                const srcStepId = extractSourceStepIdFromRef(expr);
                const savedRes = resolveStepValueById(srcStepId, "savedImages");
                if (savedRes.found && Array.isArray(savedRes.value) && savedRes.value.length > 0 && typeof api.readRelatedImageDataUrl === "function") {
                    const idxMatch = expr.match(/\[(\d+)\]\s*$/);
                    const pathsToLoad = idxMatch
                        ? (savedRes.value[Number(idxMatch[1])] ? [savedRes.value[Number(idxMatch[1])]] : [])
                        : savedRes.value;
                    for (const p of pathsToLoad) {
                        const loaded = await api.readRelatedImageDataUrl(p, { rootRelative: true });
                        if (loaded && loaded.dataUrl) {
                            items.push({ url: loaded.dataUrl, label: loaded.path || p, source: entry });
                        }
                    }
                }
            }

            out.push(...items);
        }

        return out;
    }

    async function buildReuseContextBlock(reuseList, fileCache, runtimeCtx) {
        if (!Array.isArray(reuseList) || reuseList.length === 0) {
            return { wire: "", redacted: "" };
        }
        const wireBlocks = [];
        const redactedBlocks = [];

        for (const rawRef of reuseList) {
            const ref = String(rawRef || "").trim();
            if (!ref) continue;

            if (ref.startsWith("file:")) {
                const interp = await interpolateTemplate(`{{${ref}}}`, fileCache, runtimeCtx);
                wireBlocks.push(`[${ref}]\n${interp.wire}`);
                redactedBlocks.push(`[${ref}]\n${interp.redacted}`);
                continue;
            }

            let resolved;
            try {
                resolved = resolveExpression(ref, runtimeCtx, { strict: false });
            } catch (_) {
                resolved = { found: false };
            }
            if (resolved.found && resolved.value !== undefined && resolved.value !== null) {
                const text = stringifyTemplateValue(resolved.value);
                if (text.trim()) {
                    wireBlocks.push(`[${ref}]\n${text}`);
                    redactedBlocks.push(`[${ref}]\n${text}`);
                }
            } else {
                wireBlocks.push(`[${ref}]\n(unavailable)`);
                redactedBlocks.push(`[${ref}]\n(unavailable)`);
            }
        }

        if (!wireBlocks.length) return { wire: "", redacted: "" };
        return {
            wire: `--- Reused Context ---\n${wireBlocks.join("\n\n")}\n--- End Context ---`,
            redacted: `--- Reused Context ---\n${redactedBlocks.join("\n\n")}\n--- End Context ---`
        };
    }

    async function resolveStepPayload(step) {
        const fileCache = new Map();
        const runtimeCtx = step.__runtimeCtx || null;
        const wireMessages = [];
        const redactedMessages = [];

        const reuseBlock = await buildReuseContextBlock(step.reuse, fileCache, runtimeCtx);

        if (Array.isArray(step.messages) && step.messages.length > 0) {
            if (typeof step.system === "string" && step.system.trim() && step.messages[0].role !== "system") {
                const sys = await interpolateTemplate(step.system, fileCache, runtimeCtx);
                if (sys.wire.trim()) {
                    wireMessages.push({ role: "system", content: sys.wire });
                    redactedMessages.push({ role: "system", content: sys.redacted });
                }
            }
            for (let i = 0; i < step.messages.length; i++) {
                const m = step.messages[i];
                const interp = await interpolateTemplate(m.content || "", fileCache, runtimeCtx);
                let wContent = interp.wire;
                let rContent = interp.redacted;
                if (i === step.messages.length - 1 && m.role === "user" && reuseBlock.wire) {
                    wContent = `${reuseBlock.wire}\n\n${wContent}`;
                    rContent = `${reuseBlock.redacted}\n\n${rContent}`;
                }
                wireMessages.push({ role: m.role, content: wContent });
                redactedMessages.push({ role: m.role, content: rContent });
            }
        } else {
            if (typeof step.system === "string" && step.system.trim()) {
                const sys = await interpolateTemplate(step.system, fileCache, runtimeCtx);
                if (sys.wire.trim()) {
                    wireMessages.push({ role: "system", content: sys.wire });
                    redactedMessages.push({ role: "system", content: sys.redacted });
                }
            }
            const usr = await interpolateTemplate(step.prompt || "", fileCache, runtimeCtx);
            const wUser = reuseBlock.wire ? `${reuseBlock.wire}\n\n${usr.wire}` : usr.wire;
            const rUser = reuseBlock.redacted ? `${reuseBlock.redacted}\n\n${usr.redacted}` : usr.redacted;
            wireMessages.push({ role: "user", content: wUser });
            redactedMessages.push({ role: "user", content: rUser });
        }

        const resolvedImages = await resolveStepImages(step, runtimeCtx);
        if (resolvedImages.length > 0) {
            let lastUserIdx = -1;
            for (let i = wireMessages.length - 1; i >= 0; i--) {
                if (wireMessages[i].role === "user") {
                    lastUserIdx = i;
                    break;
                }
            }
            if (lastUserIdx === -1) {
                wireMessages.push({ role: "user", content: "" });
                redactedMessages.push({ role: "user", content: "" });
                lastUserIdx = wireMessages.length - 1;
            }
            const userText = String(wireMessages[lastUserIdx].content ?? "");
            wireMessages[lastUserIdx] = {
                role: "user",
                content: [
                    { type: "text", text: userText },
                    ...resolvedImages.map((im) => ({ type: "image_url", image_url: { url: im.url } }))
                ]
            };
            const imgTags = resolvedImages.map((im, idx) => `[image ${idx + 1}: ${im.label || "attached"}]`).join("\n");
            const redactedText = String(redactedMessages[lastUserIdx].content ?? "");
            redactedMessages[lastUserIdx] = {
                role: "user",
                content: redactedText ? `${redactedText}\n\n${imgTags}` : imgTags
            };
        }

        const params = mergeParams(workflow?.defaults?.params, step.params);
        const modelRes = resolveStepModel(step);
        return { wireMessages, redactedMessages, params, modelRes, resolvedImages };
    }

    function getStepContentForSave(step, st) {
        const raw = st.output || "";
        const field = step?.output?.saveField;
        if (typeof field === "string" && field.trim()) {
            const parsed = extractJsonFromText(raw);
            if (parsed.ok) {
                const res = resolveJsonPath(parsed.value, field.trim());
                if (res.found && res.value !== undefined && res.value !== null) {
                    return stringifyTemplateValue(res.value);
                }
            }
        }
        return raw;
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
            const contentToWrite = getStepContentForSave(step, st);
            const res = await api.writeRelatedFile(trimmed, contentToWrite, { rootRelative, sidecar: false });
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

    async function saveStepImagesToDir(step, dirPattern, { silent = false } = {}) {
        if (api.file.readOnly) {
            if (!silent) api.showToast("Workspace is read-only.", "error");
            return [];
        }
        const st = ensureStepState(step.id);
        const imgs = Array.isArray(st.images) ? st.images : [];
        if (!imgs.length) return [];

        let dirPath = "";
        try {
            dirPath = resolveSaveToPath(String(dirPattern || "").replace(/\/+$/, ""), step.__runtimeCtx, step.__confineDir || "");
        } catch (err) {
            if (!silent) api.showToast("Invalid image directory: " + (err?.message || String(err)), "error");
            return [];
        }
        if (!dirPath) {
            dirPath = `${wfParts.runsDir}/images`;
        }

        const saved = [];
        const baseSlug = sanitizeFilenameSegment(step.id) || "image";
        for (let i = 0; i < imgs.length; i++) {
            const im = imgs[i];
            try {
                const decoded = dataUrlToImageBytes(im.url);
                const idxStr = String(i + 1).padStart(2, "0");
                const filePath = `${dirPath}/${baseSlug}-${idxStr}.${decoded.ext}`;
                const res = await api.writeRelatedFile(filePath, decoded.bytes, { rootRelative: true, sidecar: false });
                const finalPath = (res && res.path) ? res.path : filePath;
                saved.push(finalPath);
                im.savedPath = finalPath;
            } catch (err) {
                if (!silent) api.showToast(`Failed to save image ${i + 1}: ${err?.message || String(err)}`, "error");
                else st.error = `Image save failed: ${err?.message || String(err)}`;
            }
        }
        if (saved.length > 0) {
            st.savedImages = saved;
            if (!silent) api.showToast(`Saved ${saved.length} image(s) to ${dirPath}/`, "success");
            await persistRunSidecar();
            render();
        }
        return saved;
    }

    function updateStreamingToolCardDom(stepId) {
        const card = root.querySelector(`[data-step-card="${CSS.escape(stepId)}"]`);
        if (!card) return;
        const st = ensureStepState(stepId);
        const statusEl = card.querySelector("[data-live-tool-status]");
        if (statusEl) {
            statusEl.textContent = st.toolStatus || "Running tool…";
        }
        const outWrap = card.querySelector("[data-live-output]");
        if (outWrap && st.status === "running" && !st.output) {
            outWrap.innerHTML = `<div class="wf-output-empty">${esc(st.toolStatus || "Running tool…")}</div>`;
        }
    }

    function updateStreamingCardDom(stepId) {
        const card = root.querySelector(`[data-step-card="${CSS.escape(stepId)}"]`);
        if (!card) return;
        const st = ensureStepState(stepId);
        const step = findRuntimeStepById(stepId);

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

    async function runStreamTurn(stepId, modelId, messages, params) {
        const st = ensureStepState(stepId);
        let rafScheduled = false;
        const schedulePaint = () => {
            if (rafScheduled) return;
            rafScheduled = true;
            setTimeout(() => {
                rafScheduled = false;
                updateStreamingCardDom(stepId);
            }, 40);
        };

        const handle = api.chatStream(
            { model: modelId, messages, params },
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
        return done;
    }

    async function executeToolStep(step, { persistSidecar = true } = {}) {
        const st = ensureStepState(step.id);
        st.status = "running";
        st.error = null;
        st.tool = step.tool;
        st.resolvedArgs = null;
        st.toolStatus = "Preparing arguments…";
        st.toolSummary = "";
        st.output = "";
        st.images = [];
        st.savedImages = [];
        st.imageMeta = [];
        st.edited = false;
        st.elapsedMs = 0;
        st.savedTo = null;
        st.editMode = false;

        if (step.__securityError) {
            st.status = "error";
            st.error = step.__securityError;
            st.output = "ERROR: " + step.__securityError;
            st.toolStatus = "";
            if (persistSidecar) await persistRunSidecar();
            render();
            return { ok: false, aborted: false };
        }

        let resolvedArgs;
        try {
            const rawArgs = isPlainObject(step.args) ? step.args : {};
            resolvedArgs = await interpolateArgs(rawArgs, new Map(), step.__runtimeCtx || null);
            if (!isPlainObject(resolvedArgs)) {
                throw new Error("Resolved tool args must be an object.");
            }
        } catch (err) {
            const msg = err?.message || String(err);
            st.toolStatus = "";
            if (step.onError === "continue") {
                st.status = "warn";
                st.error = msg;
                st.output = "ERROR: " + msg;
                st.editEpoch = (st.editEpoch || 0) + 1;
                if (persistSidecar) await persistRunSidecar();
                render();
                return { ok: true, aborted: false };
            }
            st.status = "error";
            st.error = msg;
            st.output = "ERROR: " + msg;
            if (persistSidecar) await persistRunSidecar();
            render();
            return { ok: false, aborted: false };
        }

        st.resolvedArgs = resolvedArgs;
        st.toolStatus = `Running ${step.tool}…`;
        render();

        let handle = null;
        try {
            handle = api.runTool(
                {
                    tool: step.tool,
                    args: resolvedArgs,
                    grantId: activeToolGrantId,
                    timeoutSec: step.timeoutSec
                },
                {
                    onStatus: ({ message }) => {
                        st.toolStatus = message || `Running ${step.tool}…`;
                        updateStreamingToolCardDom(step.id);
                    }
                }
            );
            activeToolHandles.add(handle);
            const done = await handle.promise;
            activeToolHandles.delete(handle);

            st.output = typeof done.output === "string" ? done.output : String(done.output ?? "");
            st.toolSummary = typeof done.summary === "string" ? done.summary : "";
            st.elapsedMs = Number(done.elapsedMs) || 0;
            st.images = Array.isArray(done.images) ? done.images : [];
            st.imageMeta = st.images.map((im) => ({ label: im.label || "" }));
            st.toolStatus = "";

            if (done.aborted || runAbortRequested) {
                st.status = "aborted";
                runFinishedAt = Date.now();
                if (persistSidecar) await persistRunSidecar();
                render();
                return { ok: false, aborted: true };
            }

            if (!done.ok) {
                const errText = st.toolSummary || st.output || `Tool "${step.tool}" returned an error.`;
                if (step.onError === "continue") {
                    st.status = "warn";
                    st.error = errText;
                    st.editEpoch = (st.editEpoch || 0) + 1;
                    await applyStepSetVars(step, step.__runtimeCtx);
                    runFinishedAt = Date.now();
                    if (persistSidecar) await persistRunSidecar();
                    render();
                    return { ok: true, aborted: false };
                }
                st.status = "error";
                st.error = errText;
                runFinishedAt = Date.now();
                if (persistSidecar) await persistRunSidecar();
                render();
                return { ok: false, aborted: false };
            }

            st.status = "done";
            st.editEpoch = (st.editEpoch || 0) + 1;

            if (step.output?.saveImagesDir && st.images.length > 0 && !api.file.readOnly) {
                await saveStepImagesToDir(step, step.output.saveImagesDir, { silent: true });
            }

            if (isStepAutoSaveEnabled(step) && step.output && step.output.saveTo && !api.file.readOnly) {
                try {
                    const savePath = resolveSaveToPath(step.output.saveTo, step.__runtimeCtx, step.__confineDir || "");
                    if (savePath) {
                        const contentToWrite = getStepContentForSave(step, st);
                        const res = await api.writeRelatedFile(savePath, contentToWrite, { rootRelative: true, sidecar: false });
                        st.savedTo = (res && res.path) ? res.path : savePath;
                        api.showToast(`Auto-saved output to ${st.savedTo}`, "success");
                    }
                } catch (saveErr) {
                    st.error = `Step completed, but autoSave failed: ${saveErr?.message || String(saveErr)}`;
                }
            }

            await applyStepSetVars(step, step.__runtimeCtx);
            runFinishedAt = Date.now();
            if (persistSidecar) await persistRunSidecar();
            render();
            return { ok: true, aborted: false };
        } catch (err) {
            if (handle) activeToolHandles.delete(handle);
            st.toolStatus = "";
            if (err?.aborted || runAbortRequested) {
                st.status = "aborted";
                runFinishedAt = Date.now();
                if (persistSidecar) await persistRunSidecar();
                render();
                return { ok: false, aborted: true };
            }
            const msg = err?.message || String(err);
            if (step.onError === "continue") {
                st.status = "warn";
                st.error = msg;
                st.output = "ERROR: " + msg;
                st.editEpoch = (st.editEpoch || 0) + 1;
                await applyStepSetVars(step, step.__runtimeCtx);
                runFinishedAt = Date.now();
                if (persistSidecar) await persistRunSidecar();
                render();
                return { ok: true, aborted: false };
            }
            st.status = "error";
            st.error = msg;
            st.output = "ERROR: " + msg;
            runFinishedAt = Date.now();
            if (persistSidecar) await persistRunSidecar();
            render();
            return { ok: false, aborted: false };
        }
    }

    async function executeSingleStep(step, opts = {}) {
        if (isToolStep(step)) {
            return await executeToolStep(step, opts);
        }

        const st = ensureStepState(step.id);
        st.status = "running";
        st.error = null;
        st.reasoning = "";
        st.output = "";
        st.edited = false;
        st.jsonRetried = 0;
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

        if (Array.isArray(payload.resolvedImages) && payload.resolvedImages.length > 0 && !payload.modelRes.model.vision) {
            st.status = "error";
            st.error = `Step attaches ${payload.resolvedImages.length} image(s), but "${formatModelLabel(payload.modelRes.model)}" does not have vision enabled in Settings → Models.`;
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

        try {
            let done = await runStreamTurn(step.id, payload.modelRes.model.id, payload.wireMessages, payload.params);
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

            // Optional JSON repair retry loop
            const maxJsonRetries = Math.min(3, Math.max(0, Math.floor(Number(step.output?.retryOnInvalidJson) || 0)));
            const expectsJson = (step.output?.format || "").toLowerCase() === "json" || maxJsonRetries > 0;
            if (expectsJson && maxJsonRetries > 0) {
                let check = extractJsonFromText(st.output);
                let attempt = 0;
                let repairMessages = payload.wireMessages.slice();
                while (!check.ok && attempt < maxJsonRetries && !runAbortRequested) {
                    attempt++;
                    st.jsonRetried = attempt;
                    const badOutput = st.output;
                    repairMessages = [
                        ...repairMessages,
                        { role: "assistant", content: badOutput },
                        {
                            role: "user",
                            content: `Your previous response could not be parsed as valid JSON (${check.error}). Reply again with ONLY valid raw JSON matching the requested schema—no markdown fences, no prose, and properly escaped strings.`
                        }
                    ];
                    st.output = "";
                    st.reasoning = "";
                    render();
                    done = await runStreamTurn(step.id, payload.modelRes.model.id, repairMessages, payload.params);
                    st.output = typeof done.text === "string" ? done.text : st.output;
                    st.reasoning = typeof done.reasoning === "string" ? done.reasoning : st.reasoning;
                    st.usage = addUsage(st.usage, done.usage);
                    st.elapsedMs += Number(done.elapsedMs) || 0;
                    if (done.aborted || runAbortRequested) {
                        st.status = "aborted";
                        runFinishedAt = Date.now();
                        await persistRunSidecar();
                        render();
                        return { ok: false, aborted: true };
                    }
                    check = extractJsonFromText(st.output);
                }
            }

            st.status = "done";
            st.editEpoch = (st.editEpoch || 0) + 1;

            // Tier 2 autoSave
            if (isStepAutoSaveEnabled(step) && step.output && step.output.saveTo && !api.file.readOnly) {
                try {
                    const savePath = resolveSaveToPath(step.output.saveTo, step.__runtimeCtx, step.__confineDir || "");
                    if (savePath) {
                        const contentToWrite = getStepContentForSave(step, st);
                        const res = await api.writeRelatedFile(savePath, contentToWrite, { rootRelative: true, sidecar: false });
                        st.savedTo = (res && res.path) ? res.path : savePath;
                        api.showToast(`Auto-saved output to ${st.savedTo}`, "success");
                    }
                } catch (saveErr) {
                    st.error = `Step completed, but autoSave failed: ${saveErr?.message || String(saveErr)}`;
                }
            }

            await applyStepSetVars(step, step.__runtimeCtx);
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

    async function runSequence(startTemplateIndex, startChildIndex = 0, { singleStep = false, isContinue = false } = {}) {
        if (isRunning || parseState.kind !== "ready" || !workflow) return;
        if (!validateRequiredInputs()) return;

        // Refresh tools catalog & request run-scoped tool approval before touching state
        await loadToolsCatalog();
        const neededTools = collectToolsForSlice(startTemplateIndex, startChildIndex, singleStep);
        if (neededTools.length > 0) {
            const scopeLabel = singleStep ? "Single step" : (isContinue ? "Continue workflow" : (startTemplateIndex === 0 && startChildIndex <= 0 ? "Run All" : "Run from step"));
            const approval = await ensureToolApproval(neededTools, scopeLabel);
            if (!approval.ok) return;
        }

        isRunning = true;
        runAbortRequested = false;
        pausedCursor = null;
        api.setBusy?.(true);

        const isFreshRunAll = !isContinue && !singleStep && startTemplateIndex === 0 && startChildIndex <= 0;
        if (isFreshRunAll) {
            runId = makeRunId();
            runStartedAt = Date.now();
            runFinishedAt = null;
            currentSidecarPath = null;
            selectedRunHistoryPath = "";
            initStepsFromWorkflow(false);
        } else if (!runId) {
            runId = makeRunId();
            runStartedAt = Date.now();
        }

        updateDocBarActions();
        render();

        const templateSteps = workflow.steps || [];

        try {
            outerLoop:
            for (let tIdx = startTemplateIndex; tIdx < templateSteps.length; tIdx++) {
                if (runAbortRequested) break;
                const tStep = templateSteps[tIdx];

                if (!isDynamicTemplateStep(tStep)) {
                    if (!singleStep && tStep.when && !evaluateWhen(tStep.when, null)) {
                        const st = ensureStepState(tStep.id);
                        st.status = "skipped";
                        st.output = "";
                        st.reasoning = "";
                        st.error = null;
                        st.elapsedMs = 0;
                        st.usage = null;
                        st.toolStatus = "";
                        st.images = [];
                        st.savedImages = [];
                        await persistRunSidecar();
                        render();
                        continue;
                    }
                    const outcome = await executeSingleStep(tStep);
                    if (!outcome.ok || outcome.aborted) break;

                    // If the next template step is dynamic, preview-expand it right away so user sees spawned steps even if paused
                    const nextTStep = templateSteps[tIdx + 1];
                    if (nextTStep && isDynamicTemplateStep(nextTStep)) {
                        const prevExp = expandDynamicGroup(nextTStep, { preserveChildStates: false });
                        if (prevExp.warning) api.showToast(prevExp.warning, "info");
                    }

                    if (singleStep) break;

                    if (!autoProceed && isStepPauseEnabled(tStep) && hasStepsAfter(tIdx, -1)) {
                        const st = ensureStepState(tStep.id);
                        st.status = "paused";
                        pausedCursor = { templateIndex: tIdx, childIndex: -1, stepId: tStep.id };
                        await persistRunSidecar();
                        break;
                    }
                } else {
                    if (!singleStep && tStep.when && !evaluateWhen(tStep.when, null)) {
                        dynamicExpansions[tStep.id] = [];
                        dynamicGroupMeta[tStep.id] = {
                            error: null,
                            warning: `Skipped (when: ${tStep.when})`,
                            sourceCount: 0,
                            sourceStepId: null,
                            sourceEditEpoch: 0
                        };
                        await persistRunSidecar();
                        render();
                        continue;
                    }
                    const enteringFresh = (tIdx > startTemplateIndex) || (startChildIndex <= 0);
                    const existingChildren = dynamicExpansions[tStep.id] || [];
                    const gMeta = dynamicGroupMeta[tStep.id] || {};
                    const srcStepId = gMeta.sourceStepId || extractSourceStepIdFromRef((tStep.forEach || tStep.dynamicSteps).from);
                    const currentSrcEpoch = stepStates[srcStepId]?.editEpoch || 0;
                    const upstreamChanged = existingChildren.length === 0 || gMeta.sourceEditEpoch !== currentSrcEpoch;

                    if (enteringFresh && (!singleStep || existingChildren.length === 0) && (upstreamChanged || isFreshRunAll)) {
                        const expRes = expandDynamicGroup(tStep, { preserveChildStates: false });
                        if (!expRes.ok) {
                            render();
                            await persistRunSidecar();
                            break;
                        }
                        if (expRes.warning) api.showToast(expRes.warning, "info");
                        render();
                    }

                    const children = dynamicExpansions[tStep.id] || [];
                    if (children.length === 0) {
                        if (singleStep) break;
                        continue;
                    }

                    const firstChild = (tIdx === startTemplateIndex && startChildIndex > 0) ? startChildIndex : 0;

                    // Bounded parallel execution for read-only forEach tool loops
                    const reqConc = tStep.forEach
                        ? Math.min(MAX_FOREACH_CONCURRENCY, Math.max(1, Math.floor(Number(tStep.forEach.concurrency) || 1)))
                        : 1;
                    const toolInfo = isToolStep(tStep) ? toolsByName.get(tStep.tool) : null;
                    const canRunConcurrent = !singleStep && tStep.forEach && isToolStep(tStep) && reqConc > 1 && toolInfo && toolInfo.ioKind === "read";

                    if (canRunConcurrent) {
                        const slice = children.slice(firstChild);
                        let cursor = 0;
                        let fatalStop = false;
                        const workerCount = Math.min(reqConc, slice.length);
                        const runWorker = async () => {
                            while (!fatalStop && !runAbortRequested) {
                                const myIdx = cursor++;
                                if (myIdx >= slice.length) break;
                                const childStep = slice[myIdx];
                                const outcome = await executeToolStep(childStep, { persistSidecar: false });
                                if (!outcome.ok || outcome.aborted) {
                                    fatalStop = true;
                                    break;
                                }
                            }
                        };
                        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
                        runFinishedAt = Date.now();
                        await persistRunSidecar();
                        render();
                        if (fatalStop || runAbortRequested) break outerLoop;

                        const lastChildIdx = children.length - 1;
                        const lastChild = children[lastChildIdx];
                        if (!autoProceed && lastChild && isStepPauseEnabled(tStep) && hasStepsAfter(tIdx, lastChildIdx)) {
                            const st = ensureStepState(lastChild.id);
                            st.status = "paused";
                            pausedCursor = { templateIndex: tIdx, childIndex: lastChildIdx, stepId: lastChild.id };
                            await persistRunSidecar();
                            break outerLoop;
                        }
                    } else {
                        for (let cIdx = firstChild; cIdx < children.length; cIdx++) {
                            if (runAbortRequested) break outerLoop;
                            const childStep = children[cIdx];
                            const outcome = await executeSingleStep(childStep);
                            if (!outcome.ok || outcome.aborted) break outerLoop;
                            if (singleStep) break outerLoop;

                            if (!autoProceed && isStepPauseEnabled(childStep) && hasStepsAfter(tIdx, cIdx)) {
                                const st = ensureStepState(childStep.id);
                                st.status = "paused";
                                pausedCursor = { templateIndex: tIdx, childIndex: cIdx, stepId: childStep.id };
                                await persistRunSidecar();
                                break outerLoop;
                            }
                        }
                    }
                }
            }
        } finally {
            isRunning = false;
            activeStreamHandle = null;
            activeToolHandles.clear();
            if (!pausedCursor) {
                await revokeActiveToolGrant();
            }
            api.setBusy?.(false);
            updateDocBarActions();
            render();
        }
    }

    async function continueFromPause() {
        if (!pausedCursor || isRunning) return;
        const { templateIndex, childIndex, stepId } = pausedCursor;
        if (stepId && stepStates[stepId]) {
            stepStates[stepId].status = "done";
        }
        const next = getNextCursorAfter(templateIndex, childIndex);
        pausedCursor = null;
        if (!next) {
            await revokeActiveToolGrant();
            updateDocBarActions();
            render();
            return;
        }
        await runSequence(next.templateIndex, next.childIndex, { isContinue: true });
    }

    async function stopActiveRun() {
        runAbortRequested = true;
        if (activeStreamHandle) {
            try { await activeStreamHandle.abort(); } catch (_) {}
        }
        const handles = Array.from(activeToolHandles);
        activeToolHandles.clear();
        await Promise.all(handles.map((h) => Promise.resolve().then(() => h.abort()).catch(() => {})));
        await revokeActiveToolGrant();
    }

    function resetAllOutputs() {
        if (isRunning) return;
        pausedCursor = null;
        runId = null;
        runStartedAt = null;
        runFinishedAt = null;
        currentSidecarPath = null;
        selectedRunHistoryPath = "";
        revokeActiveToolGrant();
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
                if (isToolStep(step)) {
                    const resolvedArgs = await interpolateArgs(isPlainObject(step.args) ? step.args : {}, new Map(), step.__runtimeCtx || null);
                    st.inspectPreview = {
                        kind: "tool",
                        tool: step.tool,
                        args: resolvedArgs,
                        timeoutSec: step.timeoutSec || null,
                        onError: step.onError || "fail"
                    };
                } else {
                    const payload = await resolveStepPayload(step);
                    st.inspectPreview = {
                        kind: "llm",
                        model: payload.modelRes.model,
                        modelFallback: payload.modelRes.fallback,
                        params: payload.params,
                        messages: payload.redactedMessages,
                        images: payload.resolvedImages || []
                    };
                }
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

    function renderToolsBannerHtml() {
        const referenced = collectWorkflowTools(workflow);
        if (!referenced.length) return "";

        const blockers = [];
        let hasAsk = false;
        const chipsHtml = referenced.map((name) => {
            const info = toolsByName.get(name);
            if (!info) {
                blockers.push(`"${name}" is not installed (Settings → Tools / MCP)`);
                return `<span class="wf-tool-chip status-blocked" title="Tool not installed in this workspace">${esc(name)} <span class="wf-tool-tag perm-blocked">missing</span></span>`;
            }
            if (info.error) {
                blockers.push(`"${name}" is broken (${info.error})`);
                return `<span class="wf-tool-chip status-blocked" title="${esc(info.error)}">${esc(name)} <span class="wf-tool-tag perm-blocked">broken</span></span>`;
            }
            if (info.permission === "never") {
                blockers.push(`"${name}" is disabled in Settings → Security (never)`);
                return `<span class="wf-tool-chip status-blocked" title="Disabled in Settings → Security">${esc(name)} <span class="wf-tool-tag">${esc(info.ioKind)}</span> <span class="wf-tool-tag perm-blocked">blocked</span></span>`;
            }
            if (api.file.readOnly && info.ioKind !== "read") {
                blockers.push(`"${name}" (${info.ioKind}) is blocked while workspace is read-only`);
                return `<span class="wf-tool-chip status-ask" title="Write/mixed tool blocked in read-only mode">${esc(name)} <span class="wf-tool-tag">${esc(info.ioKind)}</span> <span class="wf-tool-tag perm-ask">read-only</span></span>`;
            }
            if (info.permission === "ask") {
                hasAsk = true;
                return `<span class="wf-tool-chip status-ask" title="Requires run-scoped approval when clicking Run">${esc(name)} <span class="wf-tool-tag">${esc(info.ioKind)}</span> <span class="wf-tool-tag perm-ask">ask</span></span>`;
            }
            return `<span class="wf-tool-chip status-ok" title="Permitted automatically (always)">${esc(name)} <span class="wf-tool-tag">${esc(info.ioKind)}</span> <span class="wf-tool-tag perm-always">always</span></span>`;
        }).join("");

        return `
            <div class="wf-tools-bar ${blockers.length ? "has-blocker" : ""}">
                <div class="wf-tools-row">
                    <span class="wf-ctrl-label">Tools Used</span>
                    ${chipsHtml}
                    <button type="button" class="wf-btn wf-btn-sm" data-refresh-tools ${isRunning ? "disabled" : ""} title="Refresh installed tools & permissions">↻</button>
                </div>
                ${blockers.length
                    ? `<div class="wf-tools-note blocker">Run blocked: ${esc(blockers.join(" · "))}</div>`
                    : (hasAsk ? `<div class="wf-tools-note">Tools marked <code>ask</code> will prompt once for run approval when you click Run.</div>` : "")
                }
            </div>
        `;
    }

    function renderImageStripHtml(stepId, images) {
        if (!Array.isArray(images) || !images.length) return "";
        return `
            <div class="wf-img-strip">
                ${images.map((im, idx) => `
                    <div class="wf-img-card" data-open-lightbox-step="${esc(stepId)}" data-open-lightbox-idx="${idx}" title="${esc(im.label || `Image ${idx + 1}`)} — click to inspect">
                        <img class="wf-img-thumb" src="${esc(im.url)}" alt="${esc(im.label || `Image ${idx + 1}`)}" />
                        <div class="wf-img-label">${esc(im.label || `Image ${idx + 1}`)}</div>
                    </div>
                `).join("")}
            </div>
        `;
    }

    function renderOutputBodyHtml(step, st) {
        if (st.editMode) {
            return `<textarea class="wf-output-edit" data-edit-output="${esc(step.id)}">${esc(st.output || "")}</textarea>`;
        }
        const imgStrip = renderImageStripHtml(step.id, st.images);
        if (!st.output && !imgStrip) {
            const waitingMsg = st.status === "skipped"
                ? `Skipped (condition not met: ${step.when || "when"}).`
                : isToolStep(step)
                    ? (st.status === "running" ? (st.toolStatus || `Running ${step.tool}…`) : "No output yet.")
                    : (st.status === "running" ? "Streaming…" : "No output yet.");
            return `<div class="wf-output-empty">${esc(waitingMsg)}</div>`;
        }
        if (!st.output && imgStrip) {
            return imgStrip;
        }
        const defaultFmt = isToolStep(step) ? "auto" : "markdown";
        const fmt = (step.output && step.output.format ? String(step.output.format) : defaultFmt).toLowerCase();
        if (fmt === "auto") {
            const trimmed = String(st.output || "").trim();
            if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
                try {
                    const parsed = JSON.parse(trimmed);
                    return `${imgStrip}<pre class="wf-output-text">${esc(JSON.stringify(parsed, null, 2))}</pre>`;
                } catch (_) {}
            }
            return `${imgStrip}<pre class="wf-output-text">${esc(st.output)}</pre>`;
        }
        if (fmt === "json") {
            const parsed = extractJsonFromText(st.output);
            const pretty = parsed.ok ? JSON.stringify(parsed.value, null, 2) : st.output;
            return `
                ${imgStrip}
                <div class="wf-json-meta">
                    <span class="wf-pill ${parsed.ok ? "done" : "warn"}">${parsed.ok ? "Valid JSON" : "Raw Text (JSON parse failed)"}</span>
                    ${st.jsonRetried > 0 ? `<span class="wf-pill">Repaired (${st.jsonRetried} retry)</span>` : ""}
                    ${step.output?.saveField ? `<span class="wf-stat-text">saveField: ${esc(step.output.saveField)}</span>` : ""}
                </div>
                <pre class="wf-output-text">${esc(pretty)}</pre>
            `;
        }
        if (fmt === "text") {
            return `${imgStrip}<pre class="wf-output-text">${esc(st.output)}</pre>`;
        }
        return `${imgStrip}<div class="wf-md">${renderMarkdown(st.output)}</div>`;
    }

    function renderInspectHtml(st) {
        if (!st.inspectOpen) return "";
        if (st.inspectLoading) {
            return `<div class="wf-inspect-panel"><div class="wf-output-empty">Resolving templates and files…</div></div>`;
        }
        if (st.inspectError) {
            return `<div class="wf-inspect-panel"><div class="wf-error-banner">${esc(st.inspectError)}</div></div>`;
        }
        if (!st.inspectPreview) return "";
        if (st.inspectPreview.kind === "tool") {
            const { tool, args, timeoutSec, onError } = st.inspectPreview;
            return `
                <div class="wf-inspect-panel">
                    <div class="wf-stat-text">Tool: ${esc(tool)} · onError: ${esc(onError)}${timeoutSec ? ` · timeoutSec: ${esc(timeoutSec)}` : ""}</div>
                    <div class="wf-inspect-msg">
                        <div class="wf-inspect-role">resolved args (JSON)</div>
                        <pre class="wf-inspect-body">${esc(JSON.stringify(args || {}, null, 2))}</pre>
                    </div>
                </div>
            `;
        }
        const { model, params, messages, images } = st.inspectPreview;
        const paramKeys = Object.keys(params || {});
        const paramsLine = paramKeys.length ? JSON.stringify(params) : "{} (model defaults)";
        const imgPreviewHtml = Array.isArray(images) && images.length
            ? `
                <div class="wf-stat-text">Attached images (${images.length}): ${esc(images.map((im, i) => im.label || `image ${i + 1}`).join(", "))}</div>
                <div class="wf-img-strip">
                    ${images.map((im, idx) => `
                        <div class="wf-img-card">
                            <img class="wf-img-thumb" src="${esc(im.url)}" alt="${esc(im.label || `Image ${idx + 1}`)}" />
                            <div class="wf-img-label">${esc(im.label || `Image ${idx + 1}`)}</div>
                        </div>
                    `).join("")}
                </div>
            `
            : "";
        return `
            <div class="wf-inspect-panel">
                <div class="wf-stat-text">Model: ${esc(formatModelLabel(model))} · Params: ${esc(paramsLine)}</div>
                ${imgPreviewHtml}
                ${(messages || []).map((m) => {
                    const txt = typeof m.content === "string" ? m.content : JSON.stringify(m.content, null, 2);
                    return `
                        <div class="wf-inspect-msg">
                            <div class="wf-inspect-role">${esc(m.role)} (${txt.length.toLocaleString()} chars)</div>
                            <pre class="wf-inspect-body">${esc(txt)}</pre>
                        </div>
                    `;
                }).join("")}
            </div>
        `;
    }

    function renderStepCardHtml(step, templateIndex, childIndex) {
        const st = ensureStepState(step.id);
        const toolMode = isToolStep(step);
        const toolInfo = toolMode ? toolsByName.get(step.tool) : null;
        const ioKind = toolInfo?.ioKind || null;

        const modelRes = toolMode ? null : resolveStepModel(step);
        const wfDefault = getDefaultModelForWorkflow();
        const overrideVal = stepModelOverrides[step.id] || "";
        const statusLabel = st.status === "idle" ? "Idle"
            : st.status === "running" ? "Running"
            : st.status === "paused" ? "Paused"
            : st.status === "done" ? "Done"
            : st.status === "warn" ? "Warn"
            : st.status === "skipped" ? "Skipped"
            : st.status === "aborted" ? "Stopped"
            : "Error";

        let saveTargetPreview = "";
        if (step.output && step.output.saveTo) {
            try {
                saveTargetPreview = resolveSaveToPath(step.output.saveTo, step.__runtimeCtx, step.__confineDir || "");
            } catch (_) {
                saveTargetPreview = step.output.saveTo;
            }
        }

        const statsParts = [];
        if (st.elapsedMs > 0) statsParts.push(formatDurationMs(st.elapsedMs));
        if (!toolMode) {
            const tokStr = formatTokens(st.usage);
            if (tokStr) statsParts.push(tokStr);
        }

        let modelOptionsHtml = "";
        if (!toolMode) {
            const defaultOptLabel = step.model && String(step.model).trim().toLowerCase() !== "active"
                ? (modelRes.matched ? `Step hint: ${formatModelLabel(modelRes.model)}` : `Fallback: ${formatModelLabel(wfDefault)}`)
                : `Default (${wfDefault ? (wfDefault.displayName || wfDefault.name) : "none"})`;

            modelOptionsHtml = [
                `<option value="" ${!overrideVal ? "selected" : ""}>${esc(defaultOptLabel)}</option>`,
                ...modelsList.map((m) => `<option value="${esc(m.id)}" ${overrideVal === m.id ? "selected" : ""}>${esc(formatModelLabel(m))}</option>`)
            ].join("");
        }

        const autoSaveOn = isStepAutoSaveEnabled(step);
        const pauseOn = isStepPauseEnabled(step);
        const isPausedHere = pausedCursor && pausedCursor.stepId === step.id;
        const reuseList = Array.isArray(step.reuse) ? step.reuse : [];
        const imagesRefs = Array.isArray(step.images) ? step.images : [];
        const hasImages = Array.isArray(st.images) && st.images.length > 0;
        const hasSavedImages = Array.isArray(st.savedImages) && st.savedImages.length > 0;

        return `
            <div class="wf-step-card status-${esc(st.status)}${st.expanded ? " output-expanded" : ""}" data-step-card="${esc(step.id)}">
                <div class="wf-step-head">
                    <div class="wf-step-title-row">
                        <span class="wf-step-name">${esc(step.name || step.id)}</span>
                        <span class="wf-step-id">${esc(step.id)}</span>
                        ${toolMode ? `<span class="wf-pill tool">tool: ${esc(step.tool)}</span>` : ""}
                        ${toolMode && ioKind ? `<span class="wf-pill io-${esc(ioKind)}">${esc(ioKind)}</span>` : ""}
                        <span class="wf-pill ${esc(st.status)}">${esc(statusLabel)}</span>
                        ${step.when ? `<span class="wf-pill" title="Runs only when ${esc(step.when)}">when: ${esc(step.when)}</span>` : ""}
                        ${step.__dynamic ? `<span class="wf-pill dynamic">${step.__kind === "forEach" ? "Loop" : "Spawned"}</span>` : ""}
                        ${st.edited ? `<span class="wf-pill edited">Edited</span>` : ""}
                        ${!toolMode && modelRes.fallback && !overrideVal ? `<span class="wf-pill warn" title="Step model hint "${esc(step.model)}" not found; using default">Model fallback</span>` : ""}
                    </div>
                    <div class="wf-step-actions">
                        <button type="button" class="wf-btn wf-btn-sm" data-run-step-t="${templateIndex}" data-run-step-c="${childIndex}" ${isRunning ? "disabled" : ""} title="Run only this step">Run Step</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-run-from-t="${templateIndex}" data-run-from-c="${childIndex}" ${isRunning ? "disabled" : ""} title="Run this step and all following steps">Run From Here</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-inspect-step="${esc(step.id)}" title="${toolMode ? "Inspect resolved tool arguments" : "Inspect resolved messages & parameters"}">${st.inspectOpen ? (toolMode ? "Hide Args" : "Hide Prompt") : (toolMode ? "Inspect Args" : "Inspect Prompt")}</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-toggle-expand="${esc(step.id)}" ${!st.output && !hasImages && st.status !== "running" ? "disabled" : ""} title="Toggle full height vs scrollable output">${st.expanded ? "Collapse" : "Expand"}</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-toggle-edit="${esc(step.id)}" ${isRunning ? "disabled" : ""} title="Edit step output manually">${st.editMode ? "Preview" : "Edit"}</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-copy-output="${esc(step.id)}" ${!st.output ? "disabled" : ""}>Copy</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-save-output="${esc(step.id)}" ${!st.output || api.file.readOnly ? "disabled" : ""}>Save</button>
                        ${hasImages && !hasSavedImages && !api.file.readOnly
                            ? `<button type="button" class="wf-btn wf-btn-sm" data-save-images="${esc(step.id)}" ${isRunning ? "disabled" : ""} title="Write returned image(s) to workspace">Save Images</button>`
                            : ""
                        }
                    </div>
                </div>
                <div class="wf-step-subbar">
                    <div class="wf-step-meta-left">
                        ${toolMode
                            ? `<span class="wf-stat-text" data-live-tool-status>${esc(st.status === "running" ? (st.toolStatus || `Running ${step.tool}…`) : (st.toolSummary || (step.onError === "continue" ? "onError: continue" : "")))}</span>`
                            : `<select class="wf-select" data-step-model="${esc(step.id)}" ${isRunning ? "disabled" : ""} title="Model for this step">${modelOptionsHtml}</select>`
                        }
                        <label class="wf-check-label" title="${autoProceed ? "Auto-proceed is enabled in header (pauses are skipped)" : "Pause after this step finishes during Run All"}">
                            <input type="checkbox" data-step-pause="${esc(step.id)}" ${pauseOn ? "checked" : ""} ${isRunning ? "disabled" : ""} />
                            <span>Pause after${autoProceed && pauseOn ? " (bypassed)" : ""}</span>
                        </label>
                        ${saveTargetPreview ? `
                            <label class="wf-check-label" title="${autoSaveOn ? "Will automatically write output to this file on completion" : "Check to automatically write output on completion, or click Save manually"}">
                                <input type="checkbox" data-step-autosave="${esc(step.id)}" ${autoSaveOn ? "checked" : ""} ${api.file.readOnly || isRunning ? "disabled" : ""} />
                                <span class="wf-stat-text">${autoSaveOn ? "Auto-save → " : "Save target → "}${esc(saveTargetPreview)}${step.output?.saveField ? ` (.${esc(step.output.saveField)})` : ""}</span>
                            </label>
                        ` : ""}
                        ${step.output?.saveImagesDir ? `<span class="wf-stat-text">Images dir → ${esc(step.output.saveImagesDir)}/</span>` : ""}
                        ${hasImages ? `<span class="wf-pill done">${st.images.length} image${st.images.length === 1 ? "" : "s"}</span>` : ""}
                        ${st.savedTo ? `<button type="button" class="wf-save-link" data-open-file="${esc(st.savedTo)}" title="Open saved file in tab">Saved: ${esc(st.savedTo)}</button>` : ""}
                        ${hasSavedImages ? st.savedImages.slice(0, 3).map((fp) => `<button type="button" class="wf-save-link" data-open-file="${esc(fp)}" title="Open saved image">${esc(fp.split("/").pop())}</button>`).join("") : ""}
                    </div>
                    <div class="wf-step-meta-right">
                        ${statsParts.length ? `<span class="wf-stat-text">${esc(statsParts.join(" · "))}</span>` : ""}
                    </div>
                </div>
                ${reuseList.length || imagesRefs.length ? `
                    <div class="wf-reuse-chips">
                        ${reuseList.length ? `<span class="wf-ctrl-label">Reuses:</span>${reuseList.map((r) => `<span class="wf-reuse-chip">${esc(r)}</span>`).join("")}` : ""}
                        ${imagesRefs.length ? `<span class="wf-ctrl-label">Images:</span>${imagesRefs.map((r) => `<span class="wf-reuse-chip">${esc(r)}</span>`).join("")}` : ""}
                    </div>
                ` : ""}
                ${st.savePromptOpen ? `
                    <div class="wf-save-inline">
                        <span class="wf-ctrl-label">Save path${step.output?.saveField ? ` (extracting .${esc(step.output.saveField)})` : ""}:</span>
                        <input type="text" class="wf-input" data-save-path-input="${esc(step.id)}" value="${esc(st.saveDraftPath || saveTargetPreview || `${step.id}.md`)}" placeholder="docs/output.md" />
                        <button type="button" class="wf-btn wf-btn-sm wf-btn-primary" data-confirm-save="${esc(step.id)}">Write File</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-cancel-save="${esc(step.id)}">Cancel</button>
                    </div>
                ` : ""}
                ${isPausedHere ? `
                    <div class="wf-pause-banner">
                        <span>Paused after this step. Review or edit the output before continuing.</span>
                        <button type="button" class="wf-btn wf-btn-sm wf-btn-success" data-continue-run>Continue Workflow</button>
                    </div>
                ` : ""}
                ${st.error ? `<div class="${st.status === "warn" ? "wf-warn-banner" : "wf-error-banner"}">${esc(st.error)}</div>` : ""}
                ${renderInspectHtml(st)}
                ${toolMode ? "" : `
                    <details class="wf-reasoning" data-live-reasoning style="${st.reasoning ? "" : "display:none;"}">
                        <summary>Thinking (${st.reasoning ? st.reasoning.length.toLocaleString() : "0"} chars)</summary>
                        <pre class="wf-reasoning-body">${esc(st.reasoning)}</pre>
                    </details>
                `}
                <div class="wf-output-wrap" data-live-output>
                    ${renderOutputBodyHtml(step, st)}
                </div>
            </div>
        `;
    }

    function renderDynamicGroupHtml(tStep, tIdx) {
        const isForEach = !!tStep.forEach;
        const cfg = isForEach ? tStep.forEach : tStep.dynamicSteps;
        const children = dynamicExpansions[tStep.id] || [];
        const meta = dynamicGroupMeta[tStep.id] || {};
        const maxSteps = Math.min(HARD_MAX_DYNAMIC_STEPS, Math.max(1, Math.floor(Number(cfg.maxSteps) || DEFAULT_MAX_DYNAMIC_STEPS)));

        const srcStepId = extractSourceStepIdFromRef(cfg.from);
        const srcReady = !!(stepStates[srcStepId] && stepStates[srcStepId].output);
        const extraMeta = [];
        if (isForEach && isToolStep(tStep)) extraMeta.push(`tool: ${tStep.tool}`);
        if (isForEach && cfg.concurrency > 1) extraMeta.push(`concurrency: ${cfg.concurrency}`);
        if (!isForEach && Array.isArray(cfg.allowedTools) && cfg.allowedTools.length) {
            extraMeta.push(`allowedTools: ${cfg.allowedTools.join(", ")}`);
        }
        if (cfg.saveDir) extraMeta.push(`saveDir: ${cfg.saveDir}/`);

        const banner = `
            <div class="wf-group-banner ${meta.error ? "has-error" : ""}">
                <div class="wf-group-top">
                    <div class="wf-group-title-row">
                        <span class="wf-step-name">${esc(tStep.name || tStep.id)}</span>
                        <span class="wf-step-id">${esc(tStep.id)}</span>
                        <span class="wf-pill dynamic">${isForEach ? "forEach Loop" : "Dynamic Tasks"}</span>
                        ${isForEach && isToolStep(tStep) ? `<span class="wf-pill tool">tool: ${esc(tStep.tool)}</span>` : ""}
                        <span class="wf-pill">${children.length > 0 ? `${children.length} step${children.length === 1 ? "" : "s"}` : "Pending"}</span>
                    </div>
                    <div class="wf-step-actions">
                        <button type="button" class="wf-btn wf-btn-sm" data-expand-group="${esc(tStep.id)}" ${isRunning || !srcReady ? "disabled" : ""} title="Materialize steps from ${esc(cfg.from)}">${children.length > 0 ? "Re-expand" : "Expand Now"}</button>
                        <button type="button" class="wf-btn wf-btn-sm" data-run-from-t="${tIdx}" data-run-from-c="0" ${isRunning || !srcReady ? "disabled" : ""} title="Expand (if needed) and run all steps from this group onward">Run Group</button>
                    </div>
                </div>
                <div class="wf-group-meta">from: ${esc(cfg.from)} · maxSteps: ${maxSteps}${extraMeta.length ? ` · ${esc(extraMeta.join(" · "))}` : ""}</div>
                ${meta.error ? `<div class="wf-error-banner">${esc(meta.error)}</div>` : ""}
                ${meta.warning ? `<div class="wf-warn-banner">${esc(meta.warning)}</div>` : ""}
                ${children.length === 0 && !meta.error ? `<div class="wf-output-empty">Steps will be spawned automatically once <code>${esc(cfg.from)}</code> produces a JSON array.</div>` : ""}
            </div>
        `;

        if (children.length === 0) return banner;

        return `
            ${banner}
            <div class="wf-group-children">
                ${children.map((child, cIdx) => renderStepCardHtml(child, tIdx, cIdx)).join("")}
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

        const hasInputs = Array.isArray(workflow.inputs) && workflow.inputs.length > 0;
        const effectiveStorage = effectiveRunStorageMode();
        const defaultModelsHtml = modelsList.length
            ? modelsList.map((m) => {
                const isInitActive = initialActiveModel && m.id === initialActiveModel.id;
                const label = formatModelLabel(m) + (isInitActive ? " ★" : "");
                return `<option value="${esc(m.id)}" ${m.id === selectedDefaultModelId ? "selected" : ""}>${esc(label)}</option>`;
            }).join("")
            : `<option value="">No models configured</option>`;

        const runHistoryOptions = [
            `<option value="" ${!selectedRunHistoryPath ? "selected" : ""}>Current session${runId ? ` (${runId})` : ""}</option>`,
            ...runHistoryFiles.map((fp) => {
                const label = fp.split("/").pop().replace(/\.wf\.run\.json$/i, "");
                return `<option value="${esc(fp)}" ${selectedRunHistoryPath === fp ? "selected" : ""}>${esc(label)}</option>`;
            })
        ].join("");

        const stepsHtml = (workflow.steps || []).map((tStep, tIdx) => {
            return isDynamicTemplateStep(tStep)
                ? renderDynamicGroupHtml(tStep, tIdx)
                : renderStepCardHtml(tStep, tIdx, -1);
        }).join("");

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
                                : (pausedCursor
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
                        <label class="wf-check-label ${autoProceed ? "active-accent" : ""}" title="Run straight through all steps and dynamic tasks without stopping at pauseAfter checkpoints">
                            <input type="checkbox" data-auto-proceed-toggle ${autoProceed ? "checked" : ""} />
                            <span>Auto-proceed</span>
                        </label>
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
                    ${renderToolsBannerHtml()}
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
                        ${stepsHtml}
                    </main>
                </div>
                ${lightboxImage ? `
                    <div class="wf-lightbox" data-close-lightbox>
                        <img src="${esc(lightboxImage.url)}" alt="${esc(lightboxImage.label || "Image preview")}" />
                        <div class="wf-lightbox-bar">
                            <span>${esc(lightboxImage.label || "Image preview")}</span>
                            ${lightboxImage.savedPath ? `<button type="button" class="wf-btn wf-btn-sm" data-open-file="${esc(lightboxImage.savedPath)}">Open File</button>` : ""}
                            <button type="button" class="wf-btn wf-btn-sm" data-close-lightbox-btn>Close</button>
                        </div>
                    </div>
                ` : ""}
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
        root.querySelector("[data-run-all]")?.addEventListener("click", () => runSequence(0, 0));
        root.querySelectorAll("[data-continue-run]").forEach((btn) => {
            btn.addEventListener("click", () => continueFromPause());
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

        root.querySelector("[data-refresh-tools]")?.addEventListener("click", async () => {
            await loadToolsCatalog({ notifyOnError: true });
            render();
            api.showToast(`Loaded ${toolsCatalog.length} tool(s)`, "info");
        });

        root.querySelector("[data-auto-proceed-toggle]")?.addEventListener("change", (e) => {
            autoProceed = !!e.target.checked;
            userToggledAutoProceed = true;
            render();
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

        // Dynamic group manual expand
        root.querySelectorAll("[data-expand-group]").forEach((btn) => {
            const groupId = btn.getAttribute("data-expand-group");
            const tStep = (workflow?.steps || []).find((s) => s.id === groupId);
            if (!tStep) return;
            btn.addEventListener("click", async () => {
                const res = expandDynamicGroup(tStep, { preserveChildStates: true });
                if (!res.ok) {
                    api.showToast(res.error || "Could not expand dynamic steps", "error");
                } else {
                    api.showToast(`Expanded ${res.children.length} step(s)`, "success");
                    if (res.warning) api.showToast(res.warning, "info");
                    await persistRunSidecar();
                }
                render();
            });
        });

        // Step run controls
        root.querySelectorAll("[data-run-step-t]").forEach((btn) => {
            const tIdx = Number(btn.getAttribute("data-run-step-t"));
            const cIdx = Number(btn.getAttribute("data-run-step-c"));
            btn.addEventListener("click", () => runSequence(tIdx, cIdx, { singleStep: true }));
        });

        root.querySelectorAll("[data-run-from-t]").forEach((btn) => {
            const tIdx = Number(btn.getAttribute("data-run-from-t"));
            const cIdx = Number(btn.getAttribute("data-run-from-c"));
            btn.addEventListener("click", () => runSequence(tIdx, cIdx, { singleStep: false }));
        });

        root.querySelectorAll("[data-inspect-step]").forEach((btn) => {
            const stepId = btn.getAttribute("data-inspect-step");
            const step = findRuntimeStepById(stepId);
            if (step) btn.addEventListener("click", () => toggleInspectPrompt(step));
        });

        root.querySelectorAll("[data-step-model]").forEach((sel) => {
            const stepId = sel.getAttribute("data-step-model");
            sel.addEventListener("change", () => {
                stepModelOverrides[stepId] = sel.value;
                render();
            });
        });

        root.querySelectorAll("[data-step-pause]").forEach((cb) => {
            const stepId = cb.getAttribute("data-step-pause");
            cb.addEventListener("change", () => {
                stepPauseOverrides[stepId] = !!cb.checked;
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
                st.editEpoch = (st.editEpoch || 0) + 1;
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
            const step = findRuntimeStepById(stepId);
            if (!step) return;
            btn.addEventListener("click", () => {
                const st = ensureStepState(stepId);
                st.savePromptOpen = !st.savePromptOpen;
                if (st.savePromptOpen && !st.saveDraftPath) {
                    let suggested = `${step.id}.md`;
                    if (step.output && step.output.saveTo) {
                        try {
                            suggested = resolveSaveToPath(step.output.saveTo, step.__runtimeCtx, step.__confineDir || "") || suggested;
                        } catch (_) {}
                    }
                    st.saveDraftPath = suggested;
                }
                render();
            });
        });

        root.querySelectorAll("[data-save-path-input]").forEach((inp) => {
            const stepId = inp.getAttribute("data-save-path-input");
            const step = findRuntimeStepById(stepId);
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
            const step = findRuntimeStepById(stepId);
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

        root.querySelectorAll("[data-save-images]").forEach((btn) => {
            const stepId = btn.getAttribute("data-save-images");
            const step = findRuntimeStepById(stepId);
            if (!step) return;
            btn.addEventListener("click", () => {
                const defaultDir = step.output?.saveImagesDir || `${wfParts.runsDir}/images`;
                saveStepImagesToDir(step, defaultDir, { silent: false });
            });
        });

        root.querySelectorAll("[data-open-lightbox-step]").forEach((card) => {
            const stepId = card.getAttribute("data-open-lightbox-step");
            const idx = Number(card.getAttribute("data-open-lightbox-idx"));
            card.addEventListener("click", () => {
                const st = ensureStepState(stepId);
                const img = Array.isArray(st.images) ? st.images[idx] : null;
                if (!img) return;
                lightboxImage = {
                    url: img.url,
                    label: img.label || `Image ${idx + 1}`,
                    savedPath: img.savedPath || st.savedImages?.[idx] || null
                };
                render();
            });
        });

        const lb = root.querySelector("[data-close-lightbox]");
        if (lb) {
            lb.addEventListener("click", (e) => {
                if (e.target === lb || e.target.closest("[data-close-lightbox-btn]")) {
                    lightboxImage = null;
                    render();
                }
            });
        }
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

        if (!userToggledAutoProceed) {
            if (typeof workflow?.defaults?.autoProceed === "boolean") {
                autoProceed = workflow.defaults.autoProceed;
            } else {
                autoProceed = !!settings.defaultAutoProceed;
            }
        }

        initInputsFromWorkflow(initialOpen ? null : inputValues);
        initStepsFromWorkflow(!initialOpen);

        if (!modelsLoaded || modelsList.length === 0) {
            await loadModelsSnapshot();
        } else {
            applyDefaultModelSelection();
        }

        await loadToolsCatalog();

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
            await runSequence(0, 0);
        } else if (id === "continue" && pausedCursor) {
            await continueFromPause();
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
        if (!userToggledAutoProceed && typeof workflow?.defaults?.autoProceed !== "boolean") {
            autoProceed = !!settings.defaultAutoProceed;
        }
        render();
    });

    await Promise.all([loadModelsSnapshot(), loadToolsCatalog()]);
    const initialText = await api.readText();
    await loadWorkflowFromText(initialText, { initialOpen: true });

    return () => {
        document.removeEventListener("click", onDocumentClick);
        runAbortRequested = true;
        if (activeStreamHandle) {
            try { activeStreamHandle.abort(); } catch (_) {}
            activeStreamHandle = null;
        }
        for (const h of activeToolHandles) {
            try { h.abort(); } catch (_) {}
        }
        activeToolHandles.clear();
        revokeActiveToolGrant();
    };
}
