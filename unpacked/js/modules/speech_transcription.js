// Ordered, generation-aware transcription requests for interactive dictation.

const SPEECH_TOOL_NAME = 'speech_to_text';
const SPEECH_DEFAULT_TIMEOUT_MS = 120000;
const SPEECH_MAX_TIMEOUT_MS = 600000;

function resolveSpeechConfiguration() {
    const tool = window.getAllTools?.().find(item => item?.name === SPEECH_TOOL_NAME) || window.toolRegistry?.[SPEECH_TOOL_NAME];
    if (!tool || tool.error) {
        throw new Error('The speech_to_text tool is not installed. Enable it in Settings → Tools, then choose a transcription model.');
    }
    const picked = String(window.getToolSettingValue?.(SPEECH_TOOL_NAME, 'audioModel') || '').trim();
    const fallback = window.getDefaultModel?.('stt');
    const modelId = picked || fallback?.uuid;
    if (!modelId) {
        throw new Error('Choose a transcription model in Settings → Models → Default Roles → Speech-to-Text.');
    }
    const entry = window.findModelEntryById?.(modelId);
    if (!entry) throw new Error('The selected transcription model no longer exists. Choose another model.');
    if (!window.toolMayUseModel?.(SPEECH_TOOL_NAME, entry)) {
        throw new Error('The selected model is not assigned to speech_to_text. Choose it in Settings → Tools → speech_to_text.');
    }
    const timeoutDef = (tool.settings || []).find(setting => setting.key === 'timeoutMs');
    const configuredTimeout = Number(window.getToolSettingValue?.(SPEECH_TOOL_NAME, 'timeoutMs')) || Number(timeoutDef?.default) || SPEECH_DEFAULT_TIMEOUT_MS;
    const timeoutMs = Math.min(SPEECH_MAX_TIMEOUT_MS, Math.max(1000, configuredTimeout));
    return { entry, timeoutMs };
}

function normalizeSpeechTarget(entry, path) {
    const base = String(entry.url || '').trim().replace(/\/+$/, '');
    let baseUrl;
    try { baseUrl = new URL(base); } catch (_) { throw new Error('The transcription model endpoint is not configured.'); }
    if (!['http:', 'https:'].includes(baseUrl.protocol)) throw new Error('The transcription model endpoint is not configured.');
    let normalizedPath = path;
    if (/\/v1$/i.test(base) && /^\/v1(\/|$)/i.test(normalizedPath)) normalizedPath = normalizedPath.slice(3);
    if (base.toLowerCase().endsWith(normalizedPath.toLowerCase())) normalizedPath = '';
    const target = new URL(base + normalizedPath);
    if (target.origin !== baseUrl.origin) throw new Error('Invalid transcription model endpoint.');
    return target.href;
}

function parseSpeechTranscript(responseText) {
    let transcript = '';
    try {
        const parsed = JSON.parse(responseText);
        if (parsed && typeof parsed === 'object') {
            transcript = parsed.text ?? (Array.isArray(parsed.segments) ? parsed.segments.map(segment => segment.text).join('') : '');
        } else {
            transcript = String(parsed ?? '');
        }
    } catch (_) {
        transcript = responseText;
    }
    return String(transcript || '').trim();
}

function speechErrorMessage(result) {
    if (!result) return 'The transcription endpoint returned no response.';
    if (result.error === 'timeout') return 'Transcription timed out. Check the model timeout setting and endpoint.';
    if (result.error === 'unreachable') return 'Could not reach the transcription endpoint. Check its URL, CORS policy, and proxy setting.';
    if (result.error) return `Transcription failed: ${result.error}`;
    let detail = result.text || '';
    try {
        const parsed = JSON.parse(detail);
        detail = parsed.error?.message || parsed.error || parsed.detail || detail;
    } catch (_) {}
    return `Transcription endpoint returned HTTP ${result.status || 'error'}: ${String(detail || 'Unknown error').slice(0, 300)}`;
}

class SpeechTranscriptionQueue {
    constructor(callbacks = {}) {
        this.callbacks = callbacks;
        this.generation = 0;
        this.nextSequence = 0;
        this.tail = Promise.resolve();
        this.controllers = new Set();
        this.pending = 0;
    }

    enqueue(wavBlob) {
        const generation = this.generation;
        const sequence = ++this.nextSequence;
        this.pending++;
        this.callbacks.onPendingChange?.(this.pending);
        const job = this.tail.then(() => this._run(wavBlob, generation, sequence));
        this.tail = job.catch(() => {}).finally(() => {
            this.pending--;
            this.callbacks.onPendingChange?.(this.pending);
        });
        return job;
    }

    async _run(wavBlob, generation, sequence) {
        if (generation !== this.generation) return;
        let configuration;
        try {
            configuration = resolveSpeechConfiguration();
        } catch (error) {
            this._fail(error.message, generation, sequence);
            return;
        }
        const file = new File([wavBlob], 'audio.wav', { type: 'audio/wav' });
        const body = { file, response_format: 'json' };
        try {
            let result = await this._request(configuration.entry, '/v1/audio/transcriptions', body, configuration.timeoutMs, generation);
            if (generation !== this.generation) return;
            if (result?.status === 404) {
                result = await this._request(configuration.entry, '/audio/transcriptions', body, configuration.timeoutMs, generation);
            }
            if (generation !== this.generation) return;
            if (!result || result.error || !result.ok) {
                this._fail(speechErrorMessage(result), generation, sequence);
                return;
            }
            const text = parseSpeechTranscript(result.text);
            if (!text) {
                this._fail('The transcription endpoint returned an empty transcript.', generation, sequence);
                return;
            }
            this.callbacks.onText?.(text, { generation, sequence });
        } catch (error) {
            if (generation === this.generation && error.name !== 'AbortError') {
                this._fail(`Transcription failed: ${error.message}`, generation, sequence);
            }
        }
    }

    async _request(entry, path, body, timeoutMs, generation) {
        if (generation !== this.generation) return null;
        if (!entry.useProxy) {
            return window.TOOL_API_METHODS.callModel(SPEECH_TOOL_NAME, [entry.uuid, { path, body, multipart: true, timeoutMs }]);
        }
        const form = new FormData();
        Object.entries(body).forEach(([key, value]) => form.append(key, value));
        form.append('model', entry.name);
        const controller = new AbortController();
        this.controllers.add(controller);
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const target = normalizeSpeechTarget(entry, path);
            const headers = { 'x-proxy-target': target };
            if (entry.key) headers.Authorization = `Bearer ${entry.key}`;
            const response = await fetch('/proxy', {
                method: 'POST', headers, body: form, signal: controller.signal,
                credentials: 'omit', redirect: 'error'
            });
            let text = (await response.text()).slice(0, 2000000);
            if (entry.key) text = text.split(entry.key).join('[redacted]');
            return { ok: response.ok, status: response.status, text };
        } catch (error) {
            if (error.name === 'AbortError') return { error: 'timeout' };
            return { error: 'unreachable' };
        } finally {
            clearTimeout(timer);
            this.controllers.delete(controller);
        }
    }

    _fail(message, generation, sequence) {
        if (generation === this.generation) this.callbacks.onError?.(message, { generation, sequence });
    }

    invalidate() {
        this.generation++;
        this.controllers.forEach(controller => controller.abort());
        this.controllers.clear();
        // Each dictation session owns a new queue. Let obsolete jobs settle so
        // pending counters remain accurate; their generation guards drop results.
    }
}

// --- AST_EXPORTS_START ---
window.SpeechTranscriptionQueue = SpeechTranscriptionQueue;
window.resolveSpeechConfiguration = resolveSpeechConfiguration;
window.normalizeSpeechTarget = normalizeSpeechTarget;
window.parseSpeechTranscript = parseSpeechTranscript;
// --- AST_EXPORTS_END ---

export { SpeechTranscriptionQueue, resolveSpeechConfiguration, normalizeSpeechTarget, parseSpeechTranscript };
