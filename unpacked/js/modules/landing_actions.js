// landing_actions.js — the only place the start screen is allowed to *do* things.
//
// Every function here either opens a workspace or removes a catalog entry,
// reusing the existing flows verbatim. Nothing here renames or re-keys a
// workspace: for WebDAV the name is hashed into the derived storage key that
// namespaces all of that workspace's sessions and baselines, so a rename would
// silently orphan its history (and, for local folders, break reconnection by
// name). Keeping the surface to "open / resume / new / remove" is deliberate.

function _kindOf(entry) {
    if (!entry) return 'local';
    if (entry.virtual) return 'virtual';
    if (entry.type === 'webdav') return 'webdav';
    return 'local';
}

function _toast(msg, kind) {
    if (typeof window.showToast === 'function') window.showToast(msg, kind || 'info');
}

/** Tear down whatever is open before switching (the landing page implies none). */
async function _leaveCurrentWorkspace() {
    if (!window.rootHandle) return;
    if (typeof window.closeWorkspaceNoConfirm === 'function') {
        await window.closeWorkspaceNoConfirm();
    } else if (typeof window.closeWorkspace === 'function') {
        window.closeWorkspace();
    }
}

/**
 * Open a catalog entry, dispatching on kind.
 * @param {Object} entry raw recent_folders_json record (passed through from the view-model)
 * @param {{quiet?: boolean}} [opts]
 * @returns {Promise<boolean>} true when a workspace actually became active
 */
async function openFromCatalogEntry(entry, opts = {}) {
    if (!entry || typeof entry !== 'object') return false;
    const kind = _kindOf(entry);

    if (kind === 'virtual') {
        if (typeof window.openVirtualWorkspaceById !== 'function') return false;
        await _leaveCurrentWorkspace();
        await window.openVirtualWorkspaceById(entry.vid);
        return !!window.rootHandle;
    }

    if (kind === 'webdav') {
        if (typeof window.WebDAVDirHandle !== 'function' || typeof window.setWorkspace !== 'function') return false;
        try {
            const targetUrl = entry.sameOrigin ? window.location.origin : entry.url;
            const handle = new window.WebDAVDirHandle(targetUrl, entry.webdavPath || '/', entry.auth, entry.name);
            // Honour the pinned key (read from the catalog) so history lines up;
            // never invent one here.
            if (entry.storageKey) handle._storageKey = entry.storageKey;
            await handle._checkExists('');
            await _leaveCurrentWorkspace();
            await window.setWorkspace(handle);
            if (typeof window.markRecentFolderAccessed === 'function') {
                window.markRecentFolderAccessed(entry.name, entry);
            }
            return true;
        } catch (e) {
            if (!opts.quiet) _toast('Failed to connect to WebDAV workspace: ' + (e && e.message ? e.message : e), 'error');
            return false;
        }
    }

    // local folder: the FileSystemDirectoryHandle lives in IDB and cannot be
    // rebuilt from the catalog, so fall back to the picker when it's gone.
    if (typeof window.setWorkspace !== 'function') return false;
    try {
        const handle = (typeof window.loadRecentHandleFromDB === 'function')
            ? await window.loadRecentHandleFromDB(entry.name)
            : null;
        if (handle) {
            const perm = await handle.requestPermission({ mode: 'readwrite' });
            if (perm === 'granted') {
                await _leaveCurrentWorkspace();
                if (typeof window.markRecentFolderAccessed === 'function') {
                    window.markRecentFolderAccessed(entry.name);
                }
                await window.setWorkspace(handle);
                return true;
            }
        }
    } catch (err) { /* fall through to the picker */ }

    if (opts.quiet) return false;
    try {
        if (typeof window.pickFolderWithMemory !== 'function') throw new Error('showDirectoryPicker is not supported in this browser');
        const newHandle = await window.pickFolderWithMemory();
        await _leaveCurrentWorkspace();
        await window.setWorkspace(newHandle);
        if (typeof window.addToRecentFolders === 'function') await window.addToRecentFolders(newHandle);
        return true;
    } catch (e2) {
        return false;   // user cancelled the picker
    }
}

// --- AST_EXPORTS_START ---
window.openFromCatalogEntry = openFromCatalogEntry;
// --- AST_EXPORTS_END ---

/**
 * Open the entry and switch to a specific conversation.
 * @param {Object} entry raw catalog record
 * @param {string} sessionId
 * @returns {Promise<boolean>}
 */
async function resumeWorkspaceSession(entry, sessionId) {
    const opened = await openFromCatalogEntry(entry);
    if (!opened) return false;
    if (!sessionId) return true;
    try {
        if (typeof window.loadAllSessions === 'function') await window.loadAllSessions();
    } catch (e) { /* state already has an active session */ }
    const ids = (window.state && Array.isArray(window.state.sessionIds)) ? window.state.sessionIds : [];
    if (ids.includes(sessionId) && typeof window.switchSession === 'function') {
        await window.switchSession(sessionId);
        return window.state && window.state.activeSessionId === sessionId;
    }
    _toast('Session no longer available', 'error');
    return true;    // landed on the workspace, just not that conversation
}

// --- AST_EXPORTS_START ---
window.resumeWorkspaceSession = resumeWorkspaceSession;
// --- AST_EXPORTS_END ---

/** Open the entry and start a fresh conversation in it. */
async function newSessionInWorkspace(entry) {
    const opened = await openFromCatalogEntry(entry);
    if (!opened) return false;
    try {
        if (typeof window.loadAllSessions === 'function') await window.loadAllSessions();
        if (typeof window.createNewSession === 'function') await window.createNewSession();
    } catch (e) {
        _toast('Could not start a new session: ' + (e && e.message ? e.message : e), 'error');
        return false;
    }
    return true;
}

// --- AST_EXPORTS_START ---
window.newSessionInWorkspace = newSessionInWorkspace;
// --- AST_EXPORTS_END ---

/**
 * Remove a catalog entry, reusing the existing confirm semantics verbatim:
 * virtual workspaces ask before deleting the VFS snapshot (via
 * removeVirtualWorkspace), webdav/local entries only change
 * `recent_folders_json`. No rename, no re-key, no new destructive capability.
 * @param {Object} entry raw catalog record
 */
async function removeCatalogEntry(entry) {
    if (!entry) return false;
    const kind = _kindOf(entry);
    if (kind === 'virtual') {
        if (typeof window.removeVirtualWorkspace !== 'function') return false;
        await window.removeVirtualWorkspace(entry.vid, entry.name);
        return true;
    }
    if (kind === 'webdav') {
        // Same predicate as the old hover-remove handler: match on the full
        // triple so two entries sharing a name don't both disappear.
        if (typeof window.getRecentFolders !== 'function' || typeof window.saveRecentFolders !== 'function') return false;
        const kept = (window.getRecentFolders() || []).filter(f => !(
            f && f.type === 'webdav' && f.name === entry.name
            && (f.url || '') === (entry.url || '')
            && (f.webdavPath || '') === (entry.webdavPath || '')
        ));
        window.saveRecentFolders(kept);
        return true;
    }
    if (typeof window.removeFromRecentFolders === 'function') {
        window.removeFromRecentFolders(entry.name);
        return true;
    }
    return false;
}

// --- AST_EXPORTS_START ---
window.removeCatalogEntry = removeCatalogEntry;
// --- AST_EXPORTS_END ---

/**
 * Open the workspace and show its file explorer. The explorer is the IDE
 * sidebar, which only exists once a workspace is open.
 * @param {Object} entry raw catalog record
 */
async function openEntryExplorer(entry) {
    const opened = await openFromCatalogEntry(entry);
    if (!opened) return false;
    try {
        if (typeof window.setSidebarCollapsed === 'function') window.setSidebarCollapsed(false);
        const nav = document.getElementById('tab-nav-explorer');
        const view = document.getElementById('sidebar-view-explorer');
        if (typeof window.activateSidebarView === 'function') window.activateSidebarView(nav, view);
    } catch (e) { /* cosmetic only */ }
    return true;
}

// --- AST_EXPORTS_START ---
window.openEntryExplorer = openEntryExplorer;
// --- AST_EXPORTS_END ---
