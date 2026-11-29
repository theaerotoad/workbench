// In-tab audio/video player: mirrors window.pdfViewer (pdf_viewer.js).
// Reuses native <video>/<audio> elements per filepath so playback state
// (time, rate, loop) survives tab switches. No transcoding — unsupported
// codecs (avi/mov/mkv/wma…) surface via the element's `error` event.
(function () {
    'use strict';

    const $ = (id) => document.getElementById(id);

    const MEDIA_VIEWER_ID = 'media-viewer-container';

    // Prefer the shared constants from constants.js when available (window is
    // assigned at constants load time, which precedes this module in the
    // bundle); fall back to local copies.
    const AUDIO_EXT_RE = (typeof window !== 'undefined' && window.AUDIO_FILE_EXT_RE)
        || /\.(mp3|ogg|oga|opus|m4a|aac|wav|flac|wma)$/i;
    const VIDEO_EXT_RE = (typeof window !== 'undefined' && window.VIDEO_FILE_EXT_RE)
        || /\.(mp4|m4v|webm|ogv|mov|avi|mkv)$/i;

    const RATES = [0.5, 1, 1.25, 1.5, 2];

    // fp -> { fp, mediaEl, url, time, speed, closed }
    const views = new Map();

    let containerEl = null;

    function isMediaPath(fp) {
        if (typeof fp !== 'string' || !fp) return false;
        if (fp.startsWith('attachment:')) return false;
        return AUDIO_EXT_RE.test(fp) || VIDEO_EXT_RE.test(fp);
    }
    function isAudioPath(fp) { return typeof fp === 'string' && AUDIO_EXT_RE.test(fp); }
    function isVideoPath(fp) { return typeof fp === 'string' && VIDEO_EXT_RE.test(fp); }

    function baseEl() {
        containerEl = containerEl || $(MEDIA_VIEWER_ID);
        return containerEl;
    }

    // The active tab id (workspace path for media tabs, materialized path for
    // media attachments) whose view is currently shown.
    function activeFp() {
        const st = (typeof window !== 'undefined' && window.state) || (typeof state !== 'undefined' ? state : null);
        const tab = (st && st.activeTab) || '';
        if (typeof tab !== 'string' || !tab) return null;
        if (tab.startsWith('attachment:')) {
            const att = (st.attachmentStore && st.attachmentStore[tab.replace('attachment:', '')]);
            return (att && att.materializedPath) || null;
        }
        return isMediaPath(tab) ? tab : null;
    }

    function normalizeFp(raw) {
        return (typeof raw === 'string' ? raw : '')
            .replace(/\\/g, '/').replace(/\/{2,}/g, '/')
            .replace(/^(\.\/)+/, '').replace(/^\/+/, '');
    }

    // Resolve a tab id to the view key (materialized path for media
    // attachments, plain path otherwise) — mirrors pdfViewer.fpForTab.
    function fpForTab(tabId) {
        if (typeof tabId !== 'string' || !tabId) return tabId;
        if (tabId.startsWith('attachment:')) {
            const st = (typeof window !== 'undefined' && window.state) || (typeof state !== 'undefined' ? state : null);
            const att = (st && st.attachmentStore) ? st.attachmentStore[tabId.replace('attachment:', '')] : null;
            return att && att.materializedPath ? att.materializedPath : null;
        }
        return tabId;
    }

    // Reuse the existing <video>/<audio> element per filepath so playback
    // position and speed survive tab switches, exactly like pdfViewer keeps `views`.
    function ensureMediaEl(fp) {
        let vs = views.get(fp);
        if (vs && !vs.closed && vs.mediaEl.isConnected) return vs;
        if (vs) destroyView(vs);
        const audio = isAudioPath(fp);
        const el = document.createElement(audio ? 'audio' : 'video');
        el.controls = true;
        el.preload = 'metadata';
        el.className = audio ? 'media-audio-el' : 'media-video-el';
        vs = { fp, mediaEl: el, url: null, time: 0, speed: 1, closed: false, unsupported: false };
        vs.mediaEl.addEventListener('error', () => handleMediaError(vs));
        views.set(fp, vs);
        return vs;
    }

    function showUnsupported(vs) {
        vs.unsupported = true;
        vs.mediaEl.style.display = 'none';
        const msg = $('media-unsupported-msg');
        if (msg) {
            const name = vs.fp.split('/').pop();
            msg.textContent = `This browser cannot play this ${isAudioPath(vs.fp) ? 'audio' : 'video'} codec (${name}). Download the file to play it elsewhere.`;
        }
        // The #media-stage / #media-unsupported-msg elements are shared across
        // all media views. A decode error can fire late (after the user has
        // already switched to a different tab), so only re-parent the overlay
        // when this view is actually the active one — otherwise we'd clobber
        // whatever is currently displayed. The message re-surfaces via
        // open()'s reuse branch when this tab is activated again.
        if (activeFp() !== vs.fp) return;
        if (msg) {
            const stage = document.getElementById('media-stage');
            if (stage) {
                stage.innerHTML = '';
                msg.style.display = 'flex';
                stage.appendChild(msg);
            }
        }
    }

    // Hide the unsupported overlay (used when re-opening a file whose
    // element may have failed previously, e.g. after a codec change).
    function hideUnsupported(stage) {
        const msg = $('media-unsupported-msg');
        if (msg && msg.isConnected) msg.style.display = 'none';
        if (stage) {
            const m = stage.querySelector('.media-unsupported-msg');
            if (m) m.style.display = 'none';
        }
    }

    // Recover from a media decode/load error. A genuine codec failure
    // (MEDIA_ERR_SRC_NOT_SUPPORTED, code 4) is terminal. Anything else is most
    // often an opaque-origin (file://, "blob:null/…") fetch failure, which we
    // retry using a data: URL — data URLs have no origin, so the media stack
    // can always decode them.
    function handleMediaError(vs) {
        const code = vs.mediaEl && vs.mediaEl.error ? vs.mediaEl.error.code : 0;
        if (code === 4 || vs._dataUrlRetried) {
            showUnsupported(vs);
            return;
        }
        retryAsDataUrl(vs);
    }

    function blobToDataURL(blob) {
        return new Promise((resolve, reject) => {
            const fr = new FileReader();
            fr.onload = () => resolve(fr.result);
            fr.onerror = () => reject(fr.error || new Error('read failed'));
            fr.readAsDataURL(blob);
        });
    }

    async function retryAsDataUrl(vs) {
        if (!vs.blob) { showUnsupported(vs); return; }
        vs._dataUrlRetried = true;
        try {
            const dataUrl = await blobToDataURL(vs.blob);
            if (vs.closed) return;
            if (vs.url) { try { URL.revokeObjectURL(vs.url); } catch (_) {} vs.url = null; }
            vs.url = dataUrl;
            vs.mediaEl.src = dataUrl;
            vs.mediaEl.load();
        } catch (e) {
            showUnsupported(vs);
        }
    }

    async function open(filepath, opts = {}) {
        const base = baseEl();
        if (!base) return;
        const fp = normalizeFp(fpForTab(filepath));
        if (!fp) return;
        const container = base.querySelector('.media-viewer-body');
        const stage = base.querySelector('#media-stage') || base.querySelector('.media-stage');
        const statusEl = base.querySelector('.media-viewer-status');
        if (!container) return;
        const msgEl = $('media-unsupported-msg');

        // Reuse existing view (tab switch back): restore time/rate.
        let vs = views.get(fp);
        if (vs && !vs.closed) {
            if (vs.unsupported) {
                // Codec failed before and the element still can't play it:
                // keep the friendly message, re-append the stage content.
                vs.mediaEl.style.display = 'none';
                if (stage) {
                    stage.innerHTML = '';
                    if (msgEl) { msgEl.style.display = 'flex'; stage.appendChild(msgEl); }
                }
                base.style.display = 'flex';
                return;
            }
            hideUnsupported(stage);
            vs.mediaEl.style.display = '';
            if (stage) {
                stage.innerHTML = '';
                stage.appendChild(vs.mediaEl);
            }
            if (vs.url && vs.mediaEl.src !== vs.url) vs.mediaEl.src = vs.url;
            if (opts.time != null) {
                try { vs.mediaEl.currentTime = opts.time; } catch (_) {}
            } else if (vs.mediaEl.readyState >= 1 && Math.abs(vs.mediaEl.currentTime - vs.time) > 0.5) {
                try { vs.mediaEl.currentTime = vs.time; } catch (_) {}
            }
            vs.mediaEl.playbackRate = vs.speed || 1;
            base.style.display = 'flex';
            updateControls(vs);
            return;
        }

        vs = ensureMediaEl(fp);
        if (stage) {
            stage.innerHTML = '';
            stage.appendChild(vs.mediaEl);
        }
        if (statusEl) { statusEl.classList.add('visible'); statusEl.classList.remove('error'); }

        let url = null;
        try {
            // Virtual (registry-only) files: read the Blob straight from the
            // registry (attachments, VFS uploads). Disk files go through the
            // File System Access API handle, so large files stream from disk.
            const reg = (typeof window !== 'undefined' && window.registry) || (typeof registry !== 'undefined' ? registry : null);
            const stored = (reg && reg.files) ? reg.files[fp] : undefined;
            if (typeof Blob !== 'undefined' && stored instanceof Blob) {
                vs.blob = stored;
                url = URL.createObjectURL(stored);
            } else {
                // Flat-bundle global from fs_core.js (same as ui_layout/checkpoints).
                const handle = await getHandleByPath(fp);
                const file = await handle.getFile();
                vs.blob = file;
                url = URL.createObjectURL(file);
            }
        } catch (e) {
            if (statusEl) {
                statusEl.classList.remove('visible');
                statusEl.classList.add('error');
                const st = base.querySelector('#media-status-text');
                if (st) st.textContent = 'Could not load file.';
            }
            return;
        }
        if (vs.closed) { try { URL.revokeObjectURL(url); } catch (_) {} return; }

        vs.url = url;
        if (statusEl) statusEl.classList.remove('visible');
        vs.mediaEl.src = url;

        // Track position so we can restore on re-open after a tab switch.
        if (!vs._tracked) {
            vs._tracked = true;
            vs.mediaEl.addEventListener('timeupdate', () => {
                vs.time = vs.mediaEl.currentTime;
            }, { passive: true });
            vs.mediaEl.addEventListener('ratechange', () => {
                vs.speed = vs.mediaEl.playbackRate || 1;
            }, { passive: true });
        }
        updateControls(vs);
        if (opts.autoplay) { try { vs.mediaEl.play(); } catch (_) {} }
    }

    function fmtTime(t) {
        if (!isFinite(t) || t < 0) return '0:00';
        const m = Math.floor(t / 60);
        const s = Math.floor(t % 60);
        return m + ':' + String(s).padStart(2, '0');
    }

    // Doc-bar speed/loop/time wiring — the elements live in the template.
    function updateControls(vs) {
        const rateBtn = $('media-rate-btn');
        const loopBtn = $('media-loop-btn');
        const timeEl = $('media-time-label');
        if (rateBtn) rateBtn.textContent = (vs.speed || 1) + '\u00D7';
        if (timeEl) {
            timeEl.textContent = fmtTime(vs.mediaEl.currentTime || 0) + ' / ' + fmtTime(vs.mediaEl.duration || 0);
        }
        if (loopBtn) loopBtn.classList.toggle('active', !!vs.mediaEl.loop);
    }

    function bindControls() {
        const rateBtn = $('media-rate-btn');
        if (rateBtn) rateBtn.addEventListener('click', () => {
            const fp = activeFp();
            const vs = fp && views.get(fp);
            if (!vs || !vs.mediaEl.isConnected) return;
            const i = RATES.indexOf(vs.speed || 1);
            const next = RATES[(i + 1) % RATES.length];
            vs.speed = next;
            try { vs.mediaEl.playbackRate = next; } catch (_) {}
            updateControls(vs);
        });
        const loopBtn = $('media-loop-btn');
        if (loopBtn) loopBtn.addEventListener('click', () => {
            const fp = activeFp();
            const vs = fp && views.get(fp);
            if (!vs || !vs.mediaEl.isConnected) return;
            vs.mediaEl.loop = !vs.mediaEl.loop;
            updateControls(vs);
        });
        // Live time label for the active media tab.
        const t = setInterval(() => {
            const fp = activeFp();
            const vs = fp && views.get(fp);
            if (vs && vs.mediaEl.isConnected) updateControls(vs);
        }, 500);
        window.addEventListener('pagehide', () => clearInterval(t));
    }

    // Save the current media tab's position/pause it before state.activeTab
    // changes (called by ui_layout.switchTab, mirroring the PDF hide-on-switch).
    function saveActiveState() {
        const fp = activeFp();
        const vs = fp && views.get(fp);
        if (vs && vs.mediaEl.isConnected) {
            vs.time = vs.mediaEl.currentTime;
            try { vs.mediaEl.pause(); } catch (_) {}
        }
    }

    function hide() {
        saveActiveState();
        const base = baseEl();
        if (base) base.style.display = 'none';
    }

    function destroyView(vs) {
        vs.closed = true;
        if (vs.url) { try { URL.revokeObjectURL(vs.url); } catch (_) {} vs.url = null; }
        if (vs.mediaEl) {
            try {
                vs.mediaEl.pause();
                vs.mediaEl.removeAttribute('src');
                vs.mediaEl.load();
                vs.mediaEl.remove();
            } catch (_) {}
        }
        views.delete(vs.fp);
    }

    function close(filepath) {
        const fp = normalizeFp(fpForTab(filepath));
        const vs = views.get(fp);
        if (!vs) return;
        destroyView(vs);
        const base = baseEl();
        if (base && fp !== activeFp()) base.style.display = 'none';
    }

    function pauseAll() {
        saveActiveState();
        const base = baseEl();
        if (base) base.style.display = 'none';
    }

    function closeAll() {
        for (const fp of Array.from(views.keys())) close(fp);
        const base = baseEl();
        if (base) base.style.display = 'none';
    }

    // Same shape as window.pdfViewer (pdf_viewer.js api block).
    window.mediaViewer = {
        open, hide, close, pauseAll, closeAll,
        isMediaPath, isAudioPath, isVideoPath,
        saveActiveState,
        _exts: { audio: AUDIO_EXT_RE, video: VIDEO_EXT_RE }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindControls);
    } else {
        bindControls();
    }
})();
