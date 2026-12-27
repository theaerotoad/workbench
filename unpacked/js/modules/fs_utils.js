// --- agentFileKind.js ---
function agentFileKind(path) {
    if (path === MODELS_FILE) return 'models';
    if (path === CONFIG_FILE) return 'config';
    if (path === TOOLS_FILE) return 'tools_config';
    if (typeof VIEWERS_FILE !== 'undefined' && path === VIEWERS_FILE) return 'viewers_config';
    if (isPromptFileMode(path)) return 'prompt';
    if (isToolFilePath(path)) return 'tool';
    if (isViewerFilePath(path)) return 'viewer';
    return null;
}

// --- AST_EXPORTS_START ---
window.agentFileKind = agentFileKind;
// --- AST_EXPORTS_END ---

// --- applyContextScopes.js ---
function applyContextScopes(node) {
    const entries = Array.from(contextMenu.children);
    const isAgentFile = node && isAgentPath(node.path);
    const isEmptySpace = !node;
    let visible = 0;

    entries.forEach(entry => {
        if (entry.classList.contains('context-menu-separator')) return;
        const scope = entry.getAttribute('data-scope');
        const applies = contextItemApplies(scope, node);

        entry.classList.remove('disabled');
        entry.style.display = '';

        if (applies) {
            visible++;
        } else {
            let shouldDisable = false;

            if (isEmptySpace) {
                shouldDisable = (scope === 'file' || scope === 'changed' || scope === 'restorable' ||
                                scope === 'renameable' || scope === 'deletable');
            } else if (isAgentFile) {
                if (scope === 'dir') {
                    entry.style.display = 'none';
                    return;
                }
                shouldDisable = (scope === 'renameable' || scope === 'deletable' || scope === 'file');
            } else {
                entry.style.display = 'none';
                return;
            }

            if (shouldDisable) {
                entry.classList.add('disabled');
                visible++;
            } else {
                entry.style.display = 'none';
            }
        }
    });

    let lastVisible = null;
    let pending = [];
    entries.forEach(entry => {
        if (entry.classList.contains('context-menu-separator')) { pending.push(entry); return; }
        const shown = entry.style.display !== 'hidden' && entry.style.display !== 'none';
        const separators = shown && lastVisible ? pending : [];
        pending.forEach(sep => { sep.style.display = separators.includes(sep) ? '' : 'none'; });
        pending = [];
        if (shown) lastVisible = entry;
    });
    pending.forEach(sep => { sep.style.display = 'none'; });
    return visible;
}

// --- AST_EXPORTS_START ---
window.applyContextScopes = applyContextScopes;
// --- AST_EXPORTS_END ---

// --- contextItemApplies.js ---
function contextItemApplies(scope, node) {
    if (!scope || scope === 'any') return true;

    if (!node) {
        return scope === 'dir';
    }

    if (scope === 'dir') {
        if (node.kind === 'directory') {
            return !isAgentPath(node.path);
        } else {
            const parentPath = node.path.split('/').slice(0, -1).join('/');
            return !isAgentPath(parentPath) && !isAgentPath(node.path);
        }
    }

    if (scope === 'downloadable') return node.kind !== 'directory' && isDownloadablePath(node.path);
    if (scope === 'downloaddir') return node.kind === 'directory' && isDownloadablePath(node.path);
    // Markdown-only entries (e.g. "Export as .docx"); mirrors the doc-bar renderer check.
    if (scope === 'markdown') return node.kind !== 'directory' && /\.(md|markdown|mdown|mkd)$/i.test(node.path || '');
    if (scope === 'file') return node.kind !== 'directory';
    if (scope === 'changed') return node.kind !== 'directory' && state.modifiedFiles.has(node.path);
    if (scope === 'restorable') return node.kind !== 'directory' && isRestorableAgentFile(node.path) && (!isToolFilePath(node.path) || isToolModified(toolNameFromPath(node.path)));
    if (scope === 'renameable') return !isAgentPath(node.path);
    if (scope === 'deletable') return !isAgentPath(node.path) || isDeletableAgentFile(node.path);
    return true;
}

// --- AST_EXPORTS_START ---
window.contextItemApplies = contextItemApplies;
// --- AST_EXPORTS_END ---

// --- cropAndEncodeImage.js ---
function encodeCanvas(canvas, format = 'jpeg', quality = 0.85) {
    const fmt = ['jpeg', 'png', 'auto'].includes(format) ? format : 'jpeg';
    const q = Math.max(0.3, Math.min(1, Number(quality) || 0.85));
    const png = () => canvas.toDataURL('image/png');
    const jpeg = () => canvas.toDataURL('image/jpeg', q);
    if (fmt === 'png') return { dataUrl: png(), mime: 'image/png' };
    if (fmt === 'auto') {
        const pngUrl = png();
        const ctx = canvas.getContext('2d');
        ctx.save();
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const jpegUrl = jpeg();
        ctx.restore();
        return jpegUrl.length < pngUrl.length
            ? { dataUrl: jpegUrl, mime: 'image/jpeg' }
            : { dataUrl: pngUrl, mime: 'image/png' };
    }
    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const dataUrl = jpeg();
    ctx.restore();
    return { dataUrl, mime: 'image/jpeg' };
}

async function cropAndEncodeImage(dataUrl, { x, y, width, height, maxMegapixels = null, format = 'jpeg', quality = 0.85 } = {}) {
return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
        let naturalW = img.naturalWidth || img.width;
        let naturalH = img.naturalHeight || img.height;
        // SVGs without width/height/viewBox can report 0x0; render at a fallback size.
        const noIntrinsicSize = !naturalW || !naturalH;
        if (noIntrinsicSize) { naturalW = 1024; naturalH = 1024; }
        // Inputs are normalized fractions 0.0-1.0 relative to image dimensions. Convert to pixels.
        let sx = 0, sy = 0, sw = naturalW, sh = naturalH;
        const hasCrop = [x, y, width, height].some(v => v !== undefined && v !== null);
        if (hasCrop) {
            const rawX = (x ?? 0) * naturalW, rawY = (y ?? 0) * naturalH;
            const rawW = (width ?? (1 - (x ?? 0))) * naturalW, rawH = (height ?? (1 - (y ?? 0))) * naturalH;
            sx = Math.max(0, Math.min(naturalW - 1, Math.round(rawX)));
            sy = Math.max(0, Math.min(naturalH - 1, Math.round(rawY)));
            sw = Math.max(1, Math.min(naturalW - sx, Math.round(rawW)));
            sh = Math.max(1, Math.min(naturalH - sy, Math.round(rawH)));
        }
        const MAX_SIDE = 1568;
        const MIN_ZOOM_SIDE = 768;
        let outW = sw, outH = sh;
        const longSide = Math.max(outW, outH);
        if (hasCrop && longSide < MIN_ZOOM_SIDE) {
            const scale = MIN_ZOOM_SIDE / longSide;
            outW = Math.round(outW * scale);
            outH = Math.round(outH * scale);
        }
        const longSide2 = Math.max(outW, outH);
        if (longSide2 > MAX_SIDE) {
            const scale = MAX_SIDE / longSide2;
            outW = Math.round(outW * scale);
            outH = Math.round(outH * scale);
        }
        // Additional per-image megapixel budget (only shrinks further; 1568px cap always applies first).
        if (maxMegapixels && maxMegapixels > 0) {
            const budgetPx = Math.sqrt(maxMegapixels * 1e6);
            const longSide3 = Math.max(outW, outH);
            if (longSide3 > budgetPx) {
                const scale = budgetPx / longSide3;
                outW = Math.max(1, Math.round(outW * scale));
                outH = Math.max(1, Math.round(outH * scale));
            }
        }
        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        let source = img;
        if (noIntrinsicSize) {
            // Rasterize to the fallback box first so source-rect cropping is well defined.
            const tmp = document.createElement('canvas');
            tmp.width = naturalW;
            tmp.height = naturalH;
            try { tmp.getContext('2d').drawImage(img, 0, 0, naturalW, naturalH); } catch (_) { /* leave blank */ }
            source = tmp;
        }
        ctx.drawImage(source, sx, sy, sw, sh, 0, 0, outW, outH);
        const encoded = encodeCanvas(canvas, format, quality);
        const comma = encoded.dataUrl.indexOf(',');
        const bytes = Math.round((encoded.dataUrl.length - comma - 1) * 3 / 4);
        resolve({
            dataUrl: encoded.dataUrl,
            mime: encoded.mime,
            bytes,
            crop: hasCrop ? { x: sx, y: sy, width: sw, height: sh } : null,
            width: outW,
            height: outH,
            sourceWidth: naturalW,
            sourceHeight: naturalH,
            ...(noIntrinsicSize ? { noIntrinsicSize: true } : {})
        });
    };
    img.onerror = () => reject(new Error('Failed to load image for preview'));
    img.src = dataUrl;
});
}

// --- AST_EXPORTS_START ---
window.cropAndEncodeImage = cropAndEncodeImage;
window.encodeCanvas = encodeCanvas;
// --- AST_EXPORTS_END ---

// --- buildContactSheet.js ---
// Fit caption text into maxW pixels, shortening from the middle while keeping
// a leading "N. " prefix and the end of the name (e.g. "3. Screenshot 2…133144.png").
function fitCaption(ctx, text, maxW) {
    const s = String(text ?? '');
    if (ctx.measureText(s).width <= maxW) return s;
    const m = s.match(/^(\d+\.\s)/);
    const prefix = m ? m[1] : '';
    const body = s.slice(prefix.length);
    const build = (keep) => {
        if (keep <= 0) return prefix + '…';
        const headN = Math.ceil(keep / 2), tailN = Math.floor(keep / 2);
        return prefix + body.slice(0, headN) + '…' + (tailN > 0 ? body.slice(body.length - tailN) : '');
    };
    let lo = 0, hi = body.length - 1, best = build(0);
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const candidate = build(mid);
        if (ctx.measureText(candidate).width <= maxW) { best = candidate; lo = mid + 1; }
        else hi = mid - 1;
    }
    return best;
}

// Heuristic: does an SVG data URL contain CSS/SMIL animation? (first frame only is drawn)
function svgDataUrlIsAnimated(dataUrl) {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/svg+xml')) return false;
    const comma = dataUrl.indexOf(',');
    if (comma === -1) return false;
    const header = dataUrl.slice(0, comma), payload = dataUrl.slice(comma + 1);
    let text;
    try {
        text = header.includes(';base64') ? atob(payload) : decodeURIComponent(payload);
    } catch (_) {
        return false;
    }
    return /@keyframes|<animate\b|<animateTransform\b|<animateMotion\b|<set\b/i.test(text);
}

async function buildContactSheet(entries, { columns = 0, thumb = 256, aspect = 1, maxSide = 1568, numbered = true, format = 'jpeg', quality = 0.8 } = {}) {
    const n = entries.length;
    const gutter = 4, captionH = 20;
    const asp = Math.max(0.5, Math.min(2, Number(aspect) || 1));
    const thumbPx = Math.max(1, Number(thumb) || 256);
    const side = Math.max(64, Number(maxSide) || 1568);
    const tileWidthFor = (c) => {
        const r = Math.max(1, Math.ceil(n / c));
        return Math.floor(Math.min(
            thumbPx,
            (side - (c - 1) * gutter) / c,
            ((side - (r - 1) * gutter) / r - captionH) / asp
        ));
    };
    let cols, tw;
    if (columns && columns > 0) {
        cols = Math.max(1, Math.floor(columns));
        tw = tileWidthFor(cols);
    } else {
        cols = 1; tw = -Infinity;
        let bestSkew = Infinity;
        for (let c = 1; c <= Math.max(1, n); c++) {
            const r = Math.max(1, Math.ceil(n / c));
            const w = tileWidthFor(c);
            const skew = Math.abs(c - r * asp);
            if (w > tw || (w === tw && skew < bestSkew)) { cols = c; tw = w; bestSkew = skew; }
        }
    }
    const rows = Math.max(1, Math.ceil(n / cols));
    const tileW = Math.max(32, tw);
    const tileH = Math.round(tileW * asp);
    const canvas = document.createElement('canvas');
    canvas.width = cols * tileW + (cols - 1) * gutter;
    canvas.height = rows * (tileH + captionH) + (rows - 1) * gutter;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#666'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    const failed = [], tiles = [];
    const drawErrorTile = (x, y, msg) => {
        ctx.fillStyle = '#a22'; ctx.fillRect(x, y, tileW, tileH);
        ctx.fillStyle = '#fff'; ctx.font = 'bold 12px sans-serif';
        const tw2 = ctx.measureText(msg).width;
        ctx.fillText(msg, x + Math.max(4, (tileW - tw2) / 2), y + tileH / 2 + 4);
    };
    for (let i = 0; i < n; i++) {
        const e = entries[i] || {};
        const x = (i % cols) * (tileW + gutter), y = Math.floor(i / cols) * (tileH + captionH + gutter);
        const markError = (err) => {
            const errMsg = String(err || 'unreadable');
            const short = /protected|hidden|private/i.test(errMsg) ? 'blocked' : 'unreadable';
            failed.push(i + 1);
            drawErrorTile(x, y, short);
            tiles.push({ index: i + 1, label: e.label, error: errMsg });
        };
        if (e.error || !e.dataUrl) {
            markError(e.error || 'unreadable');
        } else {
            const img = new Image();
            let loaded = false;
            try {
                await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = e.dataUrl; });
                loaded = true;
            } catch (_) {
                markError('unreadable');
            }
            if (loaded) {
                const nw = img.naturalWidth, nh = img.naturalHeight;
                if (!nw || !nh) {
                    try {
                        ctx.drawImage(img, x, y, tileW, tileH);
                        tiles.push({ index: i + 1, label: e.label, sourceWidth: null, sourceHeight: null, noIntrinsicSize: true });
                    } catch (err) {
                        markError('unreadable');
                    }
                } else {
                    try {
                        const scale = Math.min(tileW / nw, tileH / nh);
                        const w = nw * scale, h = nh * scale;
                        ctx.drawImage(img, x + (tileW - w) / 2, y + (tileH - h) / 2, w, h);
                        tiles.push({ index: i + 1, label: e.label, sourceWidth: nw, sourceHeight: nh });
                    } catch (err) {
                        markError('unreadable');
                    }
                }
            }
        }
        const base = e.caption ?? e.label ?? '';
        const text = numbered ? `${i + 1}. ${base}` : String(base);
        ctx.fillStyle = '#222'; ctx.fillRect(x, y + tileH, tileW, captionH);
        ctx.fillStyle = '#fff'; ctx.font = '12px sans-serif';
        ctx.fillText(fitCaption(ctx, text, tileW - 8), x + 4, y + tileH + 14);
    }
    const encoded = encodeCanvas(canvas, format, quality), comma = encoded.dataUrl.indexOf(',');
    return {
        dataUrl: encoded.dataUrl,
        width: canvas.width,
        height: canvas.height,
        bytes: Math.round((encoded.dataUrl.length - comma - 1) * 3 / 4),
        tileWidth: tileW,
        tileHeight: tileH,
        columns: cols,
        rows,
        failed,
        tiles
    };
}

// --- AST_EXPORTS_START ---
window.buildContactSheet = buildContactSheet;
window.svgDataUrlIsAnimated = svgDataUrlIsAnimated;
// --- AST_EXPORTS_END ---

// --- dataUrlByteSize.js ---
// Writes an attached image/paste into the virtual, read-only .agent/attachments
// directory so tools can reference it like a normal file instead of having its
// full content dropped inline into the prompt. Returns the virtual file path.
// Idempotent per ref (re-sending an edited prompt won't duplicate the file).
// Re-registers meta entries for whatever attachment content already lives in
// registry.files. Needed because syncWorkspace() rebuilds registry.meta from a
// fresh disk scan (which knows nothing about in-memory attachments), so this
// must be called alongside the other registerXVirtualFile() functions there.

// Approximate decoded byte size of a data URL, for display purposes.
function dataUrlByteSize(dataUrl) {
    const idx = (dataUrl || '').indexOf(',');
    const b64 = idx === -1 ? '' : dataUrl.slice(idx + 1);
    if (!b64) return (dataUrl || '').length;
    const padding = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
    return Math.max(0, Math.floor(b64.length * 3 / 4) - padding);
}

// --- AST_EXPORTS_START ---
window.dataUrlByteSize = dataUrlByteSize;
// --- AST_EXPORTS_END ---

// --- encodingLabel.js ---
function encodingLabel(enc) {
    return enc === 'utf-8-bom' ? 'utf-8' : enc;
}

// --- AST_EXPORTS_START ---
window.encodingLabel = encodingLabel;
// --- AST_EXPORTS_END ---

// --- formatFileSize.js ---
function formatFileSize(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

// --- AST_EXPORTS_START ---
window.formatFileSize = formatFileSize;
// --- AST_EXPORTS_END ---

// --- getFileVisualInfo.js ---
function getFileVisualInfo(filepath) {
    const ext = filepath.split('.').pop().toLowerCase();
    const basename = filepath.split('/').pop().toLowerCase();
    if (basename === 'tools.json') return { icon: 'build', color: 'var(--yellow)' };
    if (basename === 'viewers.json') return { icon: 'preview', color: 'var(--primary)' };
    if (basename.startsWith('.git')) return FILE_ICON_MAP.gitignore;
    if (FILE_ICON_MAP[ext]) return FILE_ICON_MAP[ext];
    if (typeof window.getPrimaryFileTypeViewer === 'function') {
        const viewer = window.getPrimaryFileTypeViewer(filepath);
        if (viewer && viewer.icon) {
            return { icon: viewer.icon, color: viewer.color || 'var(--primary)' };
        }
    }
    return { icon: 'draft', color: 'var(--dim)' };
}

// --- AST_EXPORTS_START ---
window.getFileVisualInfo = getFileVisualInfo;
// --- AST_EXPORTS_END ---

// --- guessImageMimeType.js ---
function guessImageMimeType(filepath) {
const ext = (filepath.match(/\.([a-zA-Z0-9]+)$/)?.[1] || '').toLowerCase();
const map = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon' };
return map[ext] || 'application/octet-stream';
}

// --- AST_EXPORTS_START ---
window.guessImageMimeType = guessImageMimeType;
// --- AST_EXPORTS_END ---

// --- isAgentPath.js ---
function isAgentPath(path) {
const skillsDir = window.SKILLS_DIR || '.agent/skills';
const viewersDir = window.VIEWERS_DIR || '.agent/viewers';
return path === CUSTOM_TOOLS_DIR ||
       path === TOOLS_DIR ||
       path === viewersDir ||
       path === PROMPTS_DIR ||
       path === ATTACHMENTS_DIR ||
       path === skillsDir ||
       path.startsWith(CUSTOM_TOOLS_DIR + '/');
}

// --- AST_EXPORTS_START ---
window.isAgentPath = isAgentPath;
// --- AST_EXPORTS_END ---

// --- isSkillPath.js ---
function isSkillPath(path) {
    const dir = window.SKILLS_DIR || '.agent/skills';
    return path === dir || (typeof path === 'string' && path.startsWith(dir + '/'));
}

// --- AST_EXPORTS_START ---
window.isSkillPath = isSkillPath;
// --- AST_EXPORTS_END ---

// --- isAttachmentPath.js ---
// Session attachments: virtual, read-only files under .agent/attachments.
// Always visible to tools regardless of the "hide .agent files" toggle, and
// always excluded from writes/edits/deletes/renames.
function isAttachmentPath(path) {
    return path === ATTACHMENTS_DIR || path.startsWith(ATTACHMENTS_DIR + '/');
}

// --- AST_EXPORTS_START ---
window.isAttachmentPath = isAttachmentPath;
// --- AST_EXPORTS_END ---

// --- isSubagentLogPath.js ---
// Host-written subagent run logs under .agent/subagent/ (report .md + optional trace .json;
// see modules/subagents_persist.js). POLICY INVARIANT: this predicate is exempted ONLY at
// direct-read guards (shouldHideFromTools, readFileContentForTool, image/PDF/viewer guards).
// It must never be folded into isVirtualAgentFile or isToolOrAgentPath: those predicates
// also drive listFiles/statFile/fileExists and the workspace_changes snapshot filter, so
// adding it there would un-hide the logs in discovery. Log paths stay blocked from writes
// via the plain isAgentPath prefix test.
function isSubagentLogPath(path) {
    if (typeof path !== 'string') return false;
    const dir = (typeof SUBAGENT_LOG_DIR !== 'undefined' ? SUBAGENT_LOG_DIR : (window.SUBAGENT_LOG_DIR || '.agent/subagent'));
    return path.startsWith(dir + '/');
}

// --- AST_EXPORTS_START ---
window.isSubagentLogPath = isSubagentLogPath;
// --- AST_EXPORTS_END ---

// --- isDeletableAgentFile.js ---
function isDeletableAgentFile(path) {
    const kind = agentFileKind(path);
    return (kind === 'tool' || kind === 'viewer') && !isRestorableAgentFile(path);
}

// --- AST_EXPORTS_START ---
window.isDeletableAgentFile = isDeletableAgentFile;
// --- AST_EXPORTS_END ---

// --- isGitignoredPath.js ---
function isGitignoredPath(path) {
    if (!path) return false;
    const parts = path.split('/');
    const baseName = parts[parts.length - 1];
    for (const [dir, patterns] of gitignoreCache.entries()) {
        // Only applies to paths inside (or equal to) the directory that owns this .gitignore.
        if (dir && path !== dir && !path.startsWith(dir + '/')) continue;
        const relPath = dir ? path.slice(dir.length + 1) : path;
        const relBase = relPath.split('/').pop();
        for (const pattern of patterns) {
            if (pattern.endsWith('/')) {
                if (isUnderDirPattern(pattern, relPath) || relPath === pattern.slice(0, -1)) return true;
            } else if (matchesPattern(pattern, relPath, relBase, false)) {
                return true;
            }
        }
    }
    return false;
}

// --- AST_EXPORTS_START ---
window.isGitignoredPath = isGitignoredPath;
// --- AST_EXPORTS_END ---

// --- isImageFilePath.js ---
function isImageFilePath(path) {
return IMAGE_FILE_EXT_RE.test(path || '');
}

// --- AST_EXPORTS_START ---
window.isImageFilePath = isImageFilePath;
// --- AST_EXPORTS_END ---

// --- isPromptFileMode.js ---
function isPromptFileMode(path) {
    return Object.prototype.hasOwnProperty.call(PROMPT_FILE_MODES, path);
}

// --- AST_EXPORTS_START ---
window.isPromptFileMode = isPromptFileMode;
// --- AST_EXPORTS_END ---

// --- isRestorableAgentFile.js ---
function isRestorableAgentFile(path) {
    const kind = agentFileKind(path);
    if (!kind) return false;
    if (kind === 'tool') {
        const seeded = seedBuiltinToolSources();
        return Object.prototype.hasOwnProperty.call(seeded, toolNameFromPath(path));
    }
    if (kind === 'viewer') return false;
    return true;
}

// --- AST_EXPORTS_START ---
window.isRestorableAgentFile = isRestorableAgentFile;
// --- AST_EXPORTS_END ---

// --- isScanVisiblePath.js ---
// Same visibility rules the scan applies: is this path something a scan would list?
function isScanVisiblePath(fp, isDir = false) {
    const parts = fp.split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        cur = cur ? `${cur}/${part}` : part;
        const partIsDir = i < parts.length - 1 ? true : isDir;
        if (shouldSkipScanEntry(part, cur, partIsDir)) return false;
    }
    return parts.length > 0;
}

// --- AST_EXPORTS_START ---
window.isScanVisiblePath = isScanVisiblePath;
// --- AST_EXPORTS_END ---

// --- isSecurityProtectedPath.js ---
// Single source of truth: is this path protected from ALL tool calls and hidden from the explorer (regardless of .agent toggle)?
function isSecurityProtectedPath(path) {
    if (!path) return false;
    return isHardProtectedPath(path) || isGitignoredPath(path);
}

// --- AST_EXPORTS_START ---
window.isSecurityProtectedPath = isSecurityProtectedPath;
// --- AST_EXPORTS_END ---

// --- isSensitiveUserFile.js ---
function isSensitiveUserFile(path) {
    return SENSITIVE_USER_FILES.includes(path) || path === TOOLS_FILE || (typeof VIEWERS_FILE !== 'undefined' && path === VIEWERS_FILE);
}

// --- AST_EXPORTS_START ---
window.isSensitiveUserFile = isSensitiveUserFile;
// --- AST_EXPORTS_END ---

// --- isToolFilePath.js ---
function isToolFilePath(path) {
    return path.startsWith(TOOLS_DIR + '/') && path.endsWith('.js');
}

// --- AST_EXPORTS_START ---
window.isToolFilePath = isToolFilePath;
// --- AST_EXPORTS_END ---

// --- isViewerFilePath.js ---
function isViewerFilePath(path) {
    const dir = window.VIEWERS_DIR || '.agent/viewers';
    return typeof path === 'string' && path.startsWith(dir + '/') && path.endsWith('.js');
}

function viewerIdFromPath(path) {
    const dir = window.VIEWERS_DIR || '.agent/viewers';
    return typeof path === 'string' ? path.slice((dir + '/').length, -3) : '';
}

// --- AST_EXPORTS_START ---
window.isViewerFilePath = isViewerFilePath;
window.viewerIdFromPath = viewerIdFromPath;
// --- AST_EXPORTS_END ---

// --- isToolOrAgentPath.js ---
function isToolOrAgentPath(path) {
    const skillsDir = window.SKILLS_DIR || '.agent/skills';
    const viewersDir = window.VIEWERS_DIR || '.agent/viewers';
    return isVirtualAgentFile(path) || path === CUSTOM_TOOLS_DIR || path === TOOLS_DIR || path === viewersDir || path === PROMPTS_DIR || path === skillsDir;
}

// --- AST_EXPORTS_START ---
window.isToolOrAgentPath = isToolOrAgentPath;
// --- AST_EXPORTS_END ---

// --- isVirtualAgentFile.js ---
function isVirtualAgentFile(path) {
    return VIRTUAL_AGENT_FILES.includes(path) || path === TOOLS_FILE || (typeof VIEWERS_FILE !== 'undefined' && path === VIEWERS_FILE) || isToolFilePath(path) || isViewerFilePath(path) || isAttachmentPath(path) || isSkillPath(path) || !!PROMPT_FILE_MODES[path];
}

// --- AST_EXPORTS_START ---
window.isVirtualAgentFile = isVirtualAgentFile;
// --- AST_EXPORTS_END ---

// --- langOf.js ---
function langOf(filepath) {
    if (!filepath) return 'plaintext';
    const ext = filepath.split('.').pop().toLowerCase();
    return LANG_MAP[ext] || 'plaintext';
}

// --- AST_EXPORTS_START ---
window.langOf = langOf;
// --- AST_EXPORTS_END ---

// --- normalizeSaveAsPath.js ---
// Normalizes a user-entered workspace path and rejects anything we can't safely write.
// Returns { path } or { error }.
function normalizeSaveAsPath(raw) {
    const p = String(raw || '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
    if (!p) return { error: 'Enter a file path.' };
    if (p.endsWith('/')) return { error: 'The path must end with a file name.' };
    if (p.split('/').some(seg => seg === '.' || seg === '..')) return { error: 'Paths can\'t contain "." or ".." segments.' };
    if (/[<>:"|?*\x00-\x1f]/.test(p)) return { error: 'The path contains characters that aren\'t allowed: < > : " | ? *' };
    if (isAgentPath(p) || isVirtualAgentFile(p) || isSecurityProtectedPath(p)) return { error: 'That location is protected and can\'t be written to.' };
    const meta = registry.meta[p];
    if (meta && meta.kind === 'directory') return { error: 'A folder with that name already exists.' };
    return { path: p };
}

// --- AST_EXPORTS_START ---
window.normalizeSaveAsPath = normalizeSaveAsPath;
// --- AST_EXPORTS_END ---

// --- normalizeToolPath.js ---
// bash_run and py_run expose the workspace root as /workspace/..., but every file tool (and
// the registry that backs it) is keyed workspace-RELATIVE with no leading slash. A path copied
// out of bash or Pyodide output therefore keeps `workspace` as a real path segment: reads 404,
// searches silently return zero matches, and a write creates a phantom nested file.
//
// Stripping the root makes both vocabularies resolve to the same file. Deliberately narrow:
//   - `/workspace` -> ''  (the bare root names a directory, which is not a valid tool path)
//   - any other leading-slash path -> ''  (not our root; the host rejects it anyway)
//   - anything WITHOUT a leading slash -> unchanged
// The last rule is what makes this safe: `workspace/x` and `workbench/x` are perfectly ordinary
// user directories inside a workspace and must never be touched, so the root token is only ever
// recognised behind its leading slash. Scratch paths (/tmp, /home/user) are not workspace paths
// and pass through too.
//
// Returns { path, bareRoot }. `bareRoot` is true for /workspace and / alone, where there is no
// safe non-empty interpretation; callers must keep the original and let the existing not-found
// path run rather than retarget it. `path` is '' when the result is the empty root.
//
// Every owner of a path argument runs this BEFORE its own slash-trimming (which is what creates
// the phantom `workspace` segment in the first place), and each keeps its own byte-identical
// copy of the rule: tools are compiled with `new Function` in a worker and cannot import.
function normalizeToolPath(raw) {
    if (typeof raw !== 'string') return { path: raw, stripped: false, bareRoot: false };
    const s = raw.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^(?:\.\/)+/, '').replace(/^(?:\/\.)+(?=\/)/g, '');
    if (!s.startsWith('/')) return { path: s, stripped: false, bareRoot: false };
    const m = /^\/workspace(?:\/([\s\S]*))?$/.exec(s);
    if (m) {
        const rest = (m[1] == null ? '' : m[1]).replace(/\/\.$/, '');
        if (rest === '' || rest === '.') return { path: '', stripped: false, bareRoot: true };
        return { path: rest, stripped: rest !== raw, bareRoot: false };
    }
    if (s === '/') return { path: '', stripped: false, bareRoot: true };
    return { path: s, stripped: false, bareRoot: false };
}

// --- AST_EXPORTS_START ---
window.normalizeToolPath = normalizeToolPath;
// --- AST_EXPORTS_END ---

// --- parseGitignoreContent.js ---
function parseGitignoreContent(text) {
    return String(text || '')
        .split('\n')
        .map(l => l.trim())
        .filter(l => l && !l.startsWith('#'));
}

// --- AST_EXPORTS_START ---
window.parseGitignoreContent = parseGitignoreContent;
// --- AST_EXPORTS_END ---

// --- prescanGitignoreFiles.js ---
// Pre-scans every .gitignore so parent rules are known before filtering.
async function prescanGitignoreFiles(handle, path = "") {
    for await (const entry of handle.values()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const fullPath = path ? `${path}/${entry.name}` : entry.name;
        if (entry.kind === 'file') {
            if (entry.name === '.gitignore') {
                try {
                    const file = await window.getFileByPath(fullPath, { handle: entry });
                    const text = await file.text();
                    registerGitignoreRules(fullPath, text);
                } catch(e) {}
            }
        } else if (entry.kind === 'directory') {
            await prescanGitignoreFiles(entry, fullPath);
        }
    }
}

// --- AST_EXPORTS_START ---
window.prescanGitignoreFiles = prescanGitignoreFiles;
// --- AST_EXPORTS_END ---

// --- registerGitignoreRules.js ---
// Maps directory path to the raw pattern lines of its .gitignore.
function registerGitignoreRules(gitignorePath, content) {
    const dir = dirnameOf(gitignorePath);
    gitignoreCache.set(dir, parseGitignoreContent(content));
}

// --- AST_EXPORTS_START ---
window.registerGitignoreRules = registerGitignoreRules;
// --- AST_EXPORTS_END ---

// --- shouldHideFromTools.js ---
function shouldHideFromTools(path) {
    if (isAttachmentPath(path)) return false; // attachments are always readable by tools
    if (isSkillPath(path)) return false; // skills are always readable by tools
    if (typeof isSubagentLogPath === 'function' && isSubagentLogPath(path)) return false; // host-written subagent reports/traces: readable by exact path only (see isSubagentLogPath)
    if (AppConfig.get('hide-agent-files', 'true') !== 'true') {
        return false;
    }
    return path === CUSTOM_TOOLS_DIR || path.startsWith(CUSTOM_TOOLS_DIR + '/');
}

// --- AST_EXPORTS_START ---
window.shouldHideFromTools = shouldHideFromTools;
// --- AST_EXPORTS_END ---

// --- shouldSkipScanEntry.js ---
// Single rule for what a workspace scan skips (also used by refreshPathMeta so both agree).
function shouldSkipScanEntry(name, fullPath, isDir = false) {
    if (IGNORED_DIRS.has(name)) return true;
    if (fullPath) {
        const parts = fullPath.split('/').filter(Boolean);
        for (let i = 0; i < parts.length - 1; i++) {
            if (IGNORED_DIRS.has(parts[i])) return true;
        }
    }
    return isSecurityProtectedPath(fullPath);
}

// --- AST_EXPORTS_START ---
window.shouldSkipScanEntry = shouldSkipScanEntry;
// --- AST_EXPORTS_END ---

// --- toPngDataUrl.js ---
// Re-encodes an image as a PNG data URL.
async function toPngDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const img = new Image();
            img.onload = () => {
                const canvas = document.createElement('canvas');
                canvas.width = img.naturalWidth || img.width;
                canvas.height = img.naturalHeight || img.height;
                if (!canvas.width || !canvas.height) {
                    canvas.width = img.width;
                    canvas.height = img.height;
                }
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                resolve(canvas.toDataURL('image/png'));
            };
            img.onerror = () => reject(new Error('Failed to load image'));
            img.src = reader.result;
        };
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });
}

// --- AST_EXPORTS_START ---
window.toPngDataUrl = toPngDataUrl;
// --- AST_EXPORTS_END ---

// --- validateEntryName.js ---
// Validator for file/folder names typed into promptDialog. Returns an error string or null.
function validateEntryName(v, { allowSlash = true } = {}) {
    const s = String(v || '').trim();
    if (!s) return 'Enter a name.';
    if (!allowSlash && /[\/\\]/.test(s)) return 'The name can\'t contain slashes.';
    if (s.replace(/\\/g, '/').split('/').some(seg => seg === '.' || seg === '..')) return 'The name can\'t contain "." or ".." segments.';
    if (/[<>:"|?*\x00-\x1f]/.test(s)) return 'The name contains characters that aren\'t allowed: < > : " | ? *';
    return null;
}

// --- AST_EXPORTS_START ---
window.validateEntryName = validateEntryName;
// --- AST_EXPORTS_END ---
