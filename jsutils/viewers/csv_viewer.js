const VIEWER_META = {
    id: "csv_viewer",
    name: "CSV Table",
    description: "Spreadsheet-style viewer and inline editor for CSV and TSV files with sorting, filtering, pagination, and JSON copy.",
    icon: "table_chart",
    color: "var(--green)",
    extensions: [".csv", ".tsv"],
    mode: "text",
    defaultView: "viewer",
    capabilities: ["read", "write"],
    settings: [
        {
            key: "hasHeader",
            label: "First row is header",
            type: "boolean",
            default: true,
            description: "Use the first row as sticky column titles."
        },
        {
            key: "delimiter",
            label: "Delimiter",
            type: "select",
            options: ["auto", ",", "tab", ";", "|"],
            default: "auto",
            description: "Field separator character (auto detects from filename and content)."
        },
        {
            key: "pageSize",
            label: "Rows per page",
            type: "number",
            default: 250,
            min: 25,
            max: 5000,
            description: "Maximum rows rendered per page for smooth scrolling."
        }
    ]
};

function detectDelimiter(text, ext, setting) {
    if (setting && setting !== "auto") {
        return setting === "tab" ? "\t" : setting;
    }
    if (ext === ".tsv") return "\t";
    const sample = String(text || "").split(/\r?\n/).slice(0, 10).filter(Boolean).join("\n");
    const candidates = [",", "\t", ";", "|"];
    let best = ",", bestScore = -1;
    for (const d of candidates) {
        const lines = sample.split("\n");
        const counts = lines.map(l => {
            let inQ = false, c = 0;
            for (let i = 0; i < l.length; i++) {
                const ch = l[i];
                if (ch === '"') inQ = !inQ;
                else if (!inQ && ch === d) c++;
            }
            return c;
        });
        const nonZero = counts.filter(c => c > 0);
        if (!nonZero.length) continue;
        const avg = nonZero.reduce((a, b) => a + b, 0) / lines.length;
        const variance = counts.reduce((a, b) => a + Math.abs(b - avg), 0) / lines.length;
        const score = avg * 10 - variance * 3;
        if (score > bestScore) {
            bestScore = score;
            best = d;
        }
    }
    return best;
}

function parseDelimited(text, delim) {
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    const s = String(text || "");
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (inQuotes) {
            if (ch === '"') {
                if (s[i + 1] === '"') {
                    field += '"';
                    i++;
                } else {
                    inQuotes = false;
                }
            } else {
                field += ch;
            }
        } else {
            if (ch === '"' && field.length === 0) {
                inQuotes = true;
            } else if (ch === delim) {
                row.push(field);
                field = "";
            } else if (ch === "\r") {
                if (s[i + 1] === "\n") i++;
                row.push(field);
                rows.push(row);
                row = [];
                field = "";
            } else if (ch === "\n") {
                row.push(field);
                rows.push(row);
                row = [];
                field = "";
            } else {
                field += ch;
            }
        }
    }
    if (field.length > 0 || row.length > 0) {
        row.push(field);
        rows.push(row);
    }
    return rows;
}

function serializeDelimited(rows, delim, eol) {
    const needsQuote = (v) => {
        const str = String(v ?? "");
        return str.includes(delim) || str.includes('"') || str.includes("\n") || str.includes("\r");
    };
    return rows.map(r => r.map(cell => {
        const str = String(cell ?? "");
        return needsQuote(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
    }).join(delim)).join(eol);
}

function colLetter(idx) {
    let n = idx + 1, label = "";
    while (n > 0) {
        const rem = (n - 1) % 26;
        label = String.fromCharCode(65 + rem) + label;
        n = Math.floor((n - 1) / 26);
    }
    return label;
}

function compareCells(a, b) {
    const sa = String(a ?? "").trim();
    const sb = String(b ?? "").trim();
    if (sa === sb) return 0;
    if (sa === "") return 1;
    if (sb === "") return -1;
    const na = Number(sa), nb = Number(sb);
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
    return sa.localeCompare(sb, undefined, { numeric: true, sensitivity: "base" });
}

async function mount(root, api) {
    const style = document.createElement("style");
    style.textContent = `
        .csv-shell { display: flex; flex-direction: column; width: 100%; height: 100%; background: var(--bg-main); color: var(--fg); }
        .csv-toolbar { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: var(--bg-panel); border-bottom: 1px solid var(--border); flex-shrink: 0; flex-wrap: wrap; }
        .csv-search { flex: 1; min-width: 160px; max-width: 320px; padding: 5px 10px; border-radius: 5px; border: 1px solid var(--border); background: var(--bg-input); color: var(--fg); font-size: 12px; outline: none; }
        .csv-search:focus { border-color: var(--primary); }
        .csv-stats { font-size: 11px; color: var(--dim); font-family: var(--font-mono); }
        .csv-spacer { flex: 1; }
        .csv-pager { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--dim); }
        .csv-btn { padding: 4px 9px; border-radius: 5px; border: 1px solid var(--border); background: var(--bg-input); color: var(--fg); font-size: 11px; cursor: pointer; }
        .csv-btn:hover:not(:disabled) { border-color: var(--primary); color: var(--primary); }
        .csv-btn:disabled { opacity: 0.45; cursor: default; }
        .csv-table-wrap { flex: 1; overflow: auto; position: relative; }
        .csv-table { border-collapse: separate; border-spacing: 0; width: max-content; min-width: 100%; font-size: 12px; font-family: var(--font-mono); }
        .csv-table th, .csv-table td { border-right: 1px solid var(--border); border-bottom: 1px solid var(--border); padding: 5px 10px; text-align: left; max-width: 360px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .csv-table thead th { position: sticky; top: 0; z-index: 2; background: var(--bg-panel); color: var(--fg); font-weight: 600; cursor: pointer; user-select: none; }
        .csv-table thead th:hover { background: var(--bg-hover, rgba(255,255,255,0.06)); }
        .csv-table thead th.row-num-col { position: sticky; left: 0; z-index: 3; width: 46px; min-width: 46px; text-align: right; color: var(--dim); cursor: default; }
        .csv-table tbody td.row-num-cell { position: sticky; left: 0; z-index: 1; background: var(--bg-panel); color: var(--dim); text-align: right; user-select: none; width: 46px; min-width: 46px; }
        .csv-table tbody tr:hover td:not(.row-num-cell) { background: rgba(128, 128, 128, 0.08); }
        .csv-table tbody td.editing { padding: 0; background: var(--bg-input); }
        .csv-cell-input { width: 100%; min-width: 120px; height: 100%; border: 2px solid var(--primary); background: var(--bg-input); color: var(--fg); font: inherit; padding: 4px 8px; outline: none; }
        .csv-sort-badge { margin-left: 6px; font-size: 10px; color: var(--primary); }
        .csv-empty { padding: 32px; text-align: center; color: var(--dim); font-size: 13px; }
    `;
    document.head.appendChild(style);

    let allRows = [];
    let delim = ",";
    let eol = "\n";
    let settings = await api.getAllSettings();
    let filterText = "";
    let sortCol = -1;
    let sortDir = 0; // 0 = none, 1 = asc, -1 = desc
    let page = 0;

    const shell = document.createElement("div");
    shell.className = "csv-shell";
    shell.innerHTML = `
        <div class="csv-toolbar">
            <input type="text" class="csv-search" placeholder="Filter rows..." spellcheck="false" autocomplete="off" />
            <span class="csv-stats"></span>
            <div class="csv-spacer"></div>
            <div class="csv-pager">
                <button type="button" class="csv-btn" data-prev>Prev</button>
                <span data-page-label>Page 1 / 1</span>
                <button type="button" class="csv-btn" data-next>Next</button>
            </div>
        </div>
        <div class="csv-table-wrap"></div>
    `;
    root.innerHTML = "";
    root.appendChild(shell);

    const searchInput = shell.querySelector(".csv-search");
    const statsEl = shell.querySelector(".csv-stats");
    const prevBtn = shell.querySelector("[data-prev]");
    const nextBtn = shell.querySelector("[data-next]");
    const pageLabel = shell.querySelector("[data-page-label]");
    const tableWrap = shell.querySelector(".csv-table-wrap");

    function updateDocActions() {
        const actions = [
            { id: "copy_json", label: "Copy JSON", icon: "content_copy", title: "Copy visible rows as JSON" }
        ];
        if (!api.file.readOnly) {
            actions.unshift({ id: "add_row", label: "Add Row", icon: "add", title: "Append a new empty row" });
        }
        api.setActions(actions);
    }

    function getHeaderAndData() {
        const hasHeader = settings.hasHeader !== false;
        const maxCols = allRows.reduce((m, r) => Math.max(m, r.length), 0);
        if (allRows.length === 0) return { headers: [], dataEntries: [], colCount: 0 };
        const headers = hasHeader
            ? Array.from({ length: maxCols }, (_, i) => allRows[0][i] ?? "")
            : Array.from({ length: maxCols }, (_, i) => colLetter(i));
        const startIdx = hasHeader ? 1 : 0;
        const dataEntries = [];
        for (let r = startIdx; r < allRows.length; r++) {
            dataEntries.push({ rowIndex: r, cells: allRows[r] });
        }
        return { headers, dataEntries, colCount: maxCols };
    }

    function getVisibleEntries(dataEntries) {
        let list = dataEntries;
        const q = filterText.trim().toLowerCase();
        if (q) {
            list = list.filter(entry => entry.cells.some(c => String(c ?? "").toLowerCase().includes(q)));
        }
        if (sortCol >= 0 && sortDir !== 0) {
            list = list.slice().sort((a, b) => sortDir * compareCells(a.cells[sortCol], b.cells[sortCol]));
        }
        return list;
    }

    async function commitChange() {
        const serialized = serializeDelimited(allRows, delim, eol);
        await api.updateContent(serialized);
    }

    function startCellEdit(td, rowIndex, colIndex) {
        if (api.file.readOnly || td.classList.contains("editing")) return;
        const original = allRows[rowIndex]?.[colIndex] ?? "";
        td.classList.add("editing");
        td.textContent = "";
        const input = document.createElement("input");
        input.type = "text";
        input.className = "csv-cell-input";
        input.value = original;
        td.appendChild(input);
        input.focus();
        input.select();

        let done = false;
        const finish = async (save) => {
            if (done) return;
            done = true;
            const nextVal = save ? input.value : original;
            td.classList.remove("editing");
            td.textContent = nextVal;
            td.title = nextVal;
            if (save && nextVal !== original) {
                while (allRows[rowIndex].length <= colIndex) allRows[rowIndex].push("");
                allRows[rowIndex][colIndex] = nextVal;
                await commitChange();
            }
        };

        input.addEventListener("blur", () => finish(true));
        input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") { e.preventDefault(); finish(true); }
            else if (e.key === "Escape") { e.preventDefault(); finish(false); }
        });
    }

    function renderTable() {
        const { headers, dataEntries, colCount } = getHeaderAndData();
        const visible = getVisibleEntries(dataEntries);
        const pageSize = Math.max(25, Number(settings.pageSize) || 250);
        const totalPages = Math.max(1, Math.ceil(visible.length / pageSize));
        if (page >= totalPages) page = totalPages - 1;
        if (page < 0) page = 0;

        const slice = visible.slice(page * pageSize, (page + 1) * pageSize);

        const delimLabel = delim === "\t" ? "TAB" : delim;
        statsEl.textContent = filterText.trim()
            ? `${visible.length} / ${dataEntries.length} rows × ${colCount} cols (${delimLabel})`
            : `${dataEntries.length} rows × ${colCount} cols (${delimLabel})`;

        pageLabel.textContent = `Page ${page + 1} / ${totalPages}`;
        prevBtn.disabled = page <= 0;
        nextBtn.disabled = page >= totalPages - 1;

        if (colCount === 0) {
            tableWrap.innerHTML = `<div class="csv-empty">Empty CSV file.</div>`;
            return;
        }

        const table = document.createElement("table");
        table.className = "csv-table";

        const thead = document.createElement("thead");
        const headTr = document.createElement("tr");
        const cornerTh = document.createElement("th");
        cornerTh.className = "row-num-col";
        cornerTh.textContent = "#";
        headTr.appendChild(cornerTh);

        headers.forEach((h, cIdx) => {
            const th = document.createElement("th");
            th.title = `${h || colLetter(cIdx)} (click to sort)`;
            const labelSpan = document.createElement("span");
            labelSpan.textContent = h || colLetter(cIdx);
            th.appendChild(labelSpan);
            if (sortCol === cIdx && sortDir !== 0) {
                const badge = document.createElement("span");
                badge.className = "csv-sort-badge";
                badge.textContent = sortDir === 1 ? "▲" : "▼";
                th.appendChild(badge);
            }
            th.addEventListener("click", () => {
                if (sortCol !== cIdx) { sortCol = cIdx; sortDir = 1; }
                else if (sortDir === 1) { sortDir = -1; }
                else { sortCol = -1; sortDir = 0; }
                renderTable();
            });
            headTr.appendChild(th);
        });
        thead.appendChild(headTr);
        table.appendChild(thead);

        const tbody = document.createElement("tbody");
        if (slice.length === 0) {
            const tr = document.createElement("tr");
            const td = document.createElement("td");
            td.colSpan = colCount + 1;
            td.className = "csv-empty";
            td.textContent = "No matching rows.";
            tr.appendChild(td);
            tbody.appendChild(tr);
        } else {
            for (const entry of slice) {
                const tr = document.createElement("tr");
                const numTd = document.createElement("td");
                numTd.className = "row-num-cell";
                numTd.textContent = String(entry.rowIndex + 1);
                tr.appendChild(numTd);

                for (let c = 0; c < colCount; c++) {
                    const val = entry.cells[c] ?? "";
                    const td = document.createElement("td");
                    td.textContent = val;
                    td.title = api.file.readOnly ? val : (val ? `${val}\n(double-click to edit)` : "Double-click to edit");
                    td.addEventListener("dblclick", () => startCellEdit(td, entry.rowIndex, c));
                    tr.appendChild(td);
                }
                tbody.appendChild(tr);
            }
        }
        table.appendChild(tbody);
        tableWrap.innerHTML = "";
        tableWrap.appendChild(table);
    }

    async function loadFromHost() {
        const text = await api.readText();
        eol = text.includes("\r\n") ? "\r\n" : "\n";
        delim = detectDelimiter(text, api.file.ext, settings.delimiter);
        allRows = parseDelimited(text, delim);
        renderTable();
    }

    searchInput.addEventListener("input", () => {
        filterText = searchInput.value;
        page = 0;
        renderTable();
    });
    prevBtn.addEventListener("click", () => { if (page > 0) { page--; renderTable(); } });
    nextBtn.addEventListener("click", () => { page++; renderTable(); });

    api.onAction(async ({ id }) => {
        if (id === "copy_json") {
            const { headers, dataEntries } = getHeaderAndData();
            const visible = getVisibleEntries(dataEntries);
            const objects = visible.map(entry => {
                const obj = {};
                headers.forEach((h, i) => {
                    const key = h || colLetter(i);
                    obj[key] = entry.cells[i] ?? "";
                });
                return obj;
            });
            try {
                await api.copyText(JSON.stringify(objects, null, 2));
                api.showToast(`Copied ${objects.length} rows as JSON`, "success");
            } catch (err) {
                api.showToast("Copy failed: " + err.message, "error");
            }
        } else if (id === "add_row" && !api.file.readOnly) {
            const colCount = Math.max(1, allRows.reduce((m, r) => Math.max(m, r.length), 0));
            allRows.push(Array(colCount).fill(""));
            await commitChange();
            const pageSize = Math.max(25, Number(settings.pageSize) || 250);
            const dataCount = Math.max(0, allRows.length - (settings.hasHeader !== false ? 1 : 0));
            page = Math.max(0, Math.ceil(dataCount / pageSize) - 1);
            renderTable();
            tableWrap.scrollTop = tableWrap.scrollHeight;
        }
    });

    api.onFileChanged(() => loadFromHost());
    api.onSettingsChanged(({ settings: nextSettings }) => {
        settings = nextSettings || {};
        loadFromHost();
    });
    api.onReadOnlyChanged(() => {
        updateDocActions();
        renderTable();
    });

    updateDocActions();
    await loadFromHost();
}