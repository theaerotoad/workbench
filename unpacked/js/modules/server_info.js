// server_info.js - Cached probe of the server-hosted capability endpoint (GET /api/server/info).
//
// server.py advertises what it serves (unpacked dev build vs. single-file build, whether a
// WebDAV mount exists, and the stdio MCP servers declared in --stdio-mcp-cfg). A static
// single-file index.html has no such endpoint, so every helper here must fail soft: the
// probe resolves null on 404/network error/timeout, caches that null for the session, and
// never throws. Relative URL only, so it works behind any host/port or reverse proxy.

const SERVER_INFO_URL = '/api/server/info';

let cached = null;
let probed = false;
let pending = null;

async function fetchServerInfo(timeoutMs = 2500) {
    const controller = (typeof AbortController === 'function') ? new AbortController() : null;
    let timer = null;
    try {
        if (controller) {
            timer = setTimeout(() => {
                try { controller.abort(); } catch (e) { /* ignore */ }
            }, Math.max(100, timeoutMs));
        }
        const res = await fetch(SERVER_INFO_URL, {
            method: 'GET',
            cache: 'no-store',
            signal: controller ? controller.signal : undefined
        });
        if (!res || !res.ok) return null;
        const data = await res.json();
        if (!data || typeof data !== 'object') return null;
        return data;
    } catch (e) {
        return null;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Resolve the cached server info, probing at most once per session (opts.force re-probes).
 * @param {{force?: boolean, timeoutMs?: number}} [opts]
 * @returns {Promise<Object|null>} Resolves null when no server.py is present.
 */
function getServerInfo(opts = {}) {
    if (opts && opts.force) {
        pending = fetchServerInfo(opts.timeoutMs).then((info) => {
            cached = info;
            probed = true;
            pending = null;
            return info;
        });
        return pending;
    }
    if (probed) return Promise.resolve(cached);
    if (!pending) {
        pending = fetchServerInfo(opts && opts.timeoutMs).then((info) => {
            cached = info;
            probed = true;
            pending = null;
            return info;
        });
    }
    return pending;
}

/**
 * Suggested Server URL for the "Connect WebDAV Workspace" dialog: current origin plus the
 * server's WebDAV mount. Empty string when the server isn't serving a WebDAV mount
 * (static build, or server.py started without --webdav-dir).
 * @param {Object|null} [info] Optional pre-resolved server info.
 * @returns {Promise<string>}
 */
async function getSuggestedWebDAVUrl(info) {
    let data = info;
    if (data === undefined) data = await getServerInfo();
    if (!data || data.static_mode !== 'unpacked') return '';
    if (!data.webdav || !data.webdav.enabled) return '';
    const mount = data.webdav.mount_path || '/webdav';
    let origin = '';
    try {
        origin = (typeof window !== 'undefined' && window.location) ? window.location.origin : '';
    } catch (e) {
        origin = '';
    }
    if (!origin) return '';
    return origin + mount;
}

/**
 * MCP servers advertised by server.py (possibly empty on a static build).
 * @param {Object|null} [info] Optional pre-resolved server info.
 * @returns {Array<Object>}
 */
function getMcpServers(info) {
    const data = info || cached || {};
    return (data && Array.isArray(data.mcp_servers)) ? data.mcp_servers : [];
}

/**
 * Kick a best-effort probe so consumers (WebDAV dialog, Connect MCP pane) get a settled
 * value by the time they are clicked. Never throws, never blocks.
 * @returns {Promise<Object|null>}
 */
function warmServerInfo() {
    return getServerInfo();
}

// Warm the cache as soon as the module evaluates (module scripts are deferred, so the
// document exists and the request races the rest of the boot sequence).
if (typeof document !== 'undefined' && typeof fetch === 'function') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => { warmServerInfo(); }, { once: true });
    } else {
        warmServerInfo();
    }
}

// --- AST_EXPORTS_START ---
window.getServerInfo = getServerInfo;
window.getSuggestedWebDAVUrl = getSuggestedWebDAVUrl;
window.getMcpServers = getMcpServers;
window.warmServerInfo = warmServerInfo;
// --- AST_EXPORTS_END ---
