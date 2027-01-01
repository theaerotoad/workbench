// Microphone capture and VAD segmentation for interactive dictation.
// Audio stays in memory and is handed to the transcription layer as WAV Blobs.

const SPEECH_VAD_SCRIPTS = [
    'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.wasm.min.js',
    'https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.29/dist/bundle.min.js'
];
const SPEECH_VAD_ASSET_PATH = 'https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.29/dist/';
const SPEECH_ONNX_PATH = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';

let _speechVadLoadPromise = null;

const SPEECH_VAD_DEFAULTS = Object.freeze({
    positiveSpeechThreshold: 0.5,
    negativeSpeechThreshold: 0.35,
    redemptionMs: 1400
});

function readOptionalNumber(configKey, fallback) {
    const raw = String(window.AppConfig?.get(configKey, '') ?? '').trim();
    if (raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value)) {
        throw new Error(`Invalid speech detection value for ${configKey}. Check Settings → Workspace → Speech to text detection.`);
    }
    return value;
}

function resolveSpeechVadOptions() {
    const positiveSpeechThreshold = readOptionalNumber(
        'speech-positive-threshold', SPEECH_VAD_DEFAULTS.positiveSpeechThreshold
    );
    const negativeSpeechThreshold = readOptionalNumber(
        'speech-negative-threshold', SPEECH_VAD_DEFAULTS.negativeSpeechThreshold
    );
    const redemptionMs = Math.max(0, readOptionalNumber('speech-redemption-ms', SPEECH_VAD_DEFAULTS.redemptionMs));
    if (positiveSpeechThreshold < 0 || positiveSpeechThreshold > 1 ||
        negativeSpeechThreshold < 0 || negativeSpeechThreshold > 1 ||
        negativeSpeechThreshold >= positiveSpeechThreshold) {
        throw new Error('Speech detection thresholds must be between 0 and 1, with the end threshold lower than the start threshold. Check Settings → Workspace → Speech to text detection.');
    }
    return { positiveSpeechThreshold, negativeSpeechThreshold, redemptionMs };
}

function loadScriptOnce(src) {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing?.dataset.loaded === 'true') return Promise.resolve();
    return new Promise((resolve, reject) => {
        const script = existing || document.createElement('script');
        const cleanup = () => {
            script.removeEventListener('load', onLoad);
            script.removeEventListener('error', onError);
        };
        const onLoad = () => { cleanup(); script.dataset.loaded = 'true'; resolve(); };
        const onError = () => { cleanup(); reject(new Error(`Could not load speech dependency: ${src}`)); };
        script.addEventListener('load', onLoad);
        script.addEventListener('error', onError);
        if (!existing) {
            script.src = src;
            script.async = true;
            document.head.appendChild(script);
        } else {
            // A script tag may already have fired before this loader ran. Re-dispatch
            // the readiness probe without assuming a particular global name.
            queueMicrotask(() => {
                if (src.includes('vad-web') && detectVadLibrary()) onLoad();
                else if (src.includes('onnxruntime-web') && window.ort) onLoad();
                else if (existing.readyState === 'complete') onLoad();
                else onError();
            });
        }
    });
}

function detectVadLibrary() {
    const candidates = [
        window.vad,
        window.VAD,
        window.MicVAD,
        globalThis.vad,
        globalThis.VAD
    ];
    for (const candidate of candidates) {
        if (!candidate) continue;
        if (candidate.MicVAD?.new) return candidate;
        if (typeof candidate.new === 'function') return { MicVAD: candidate };
    }
    return null;
}

async function waitForVadLibrary(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
        const library = detectVadLibrary();
        if (library) return library;
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    return null;
}

function detectVadLibraryFromModule(namespace) {
    if (!namespace || typeof namespace !== 'object') return null;
    if (namespace.MicVAD?.new) return { MicVAD: namespace.MicVAD };
    const fallback = namespace.default;
    if (fallback?.MicVAD?.new) return fallback;
    if (typeof fallback?.new === 'function') return { MicVAD: fallback };
    for (const value of Object.values(namespace)) {
        if (value?.MicVAD?.new) return value;
        if (typeof value?.new === 'function' && value !== namespace) return { MicVAD: value };
    }
    return null;
}

async function loadVadViaEsm() {
    const namespace = await import('https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.29/+esm');
    const library = detectVadLibraryFromModule(namespace);
    if (!library) {
        throw new Error(`VAD ESM module loaded but no MicVAD export was found (exports: ${Object.keys(namespace).join(', ') || 'none'}).`);
    }
    return library;
}

function loadSpeechVad(timeoutMs = 30000) {
    const existing = detectVadLibrary();
    if (existing) return Promise.resolve(existing);
    if (_speechVadLoadPromise) return _speechVadLoadPromise;
    _speechVadLoadPromise = (async () => {
        let timer;
        try {
            await Promise.race([
                (async () => {
                    for (const src of SPEECH_VAD_SCRIPTS) await loadScriptOnce(src);
                })(),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Speech VAD loading timed out.')), timeoutMs); })
            ]);
            console.debug('[speech-vad] globals after load', {
                vad: typeof window.vad, VAD: typeof window.VAD, MicVAD: typeof window.MicVAD,
                vadKeys: window.vad && typeof window.vad === 'object' ? Object.keys(window.vad) : [],
                ort: typeof window.ort
            });
            let library = await waitForVadLibrary(Math.min(5000, Math.max(0, timeoutMs)));
            if (!library) {
                // The IIFE bundle may not expose its global in some builds/browsers.
                // Fall back to jsDelivr's ESM bundle, which exports MicVAD directly.
                try {
                    library = await loadVadViaEsm();
                } catch (esmError) {
                    throw new Error(`Speech VAD did not expose MicVAD via the script global or the ESM bundle. ${esmError.message}`);
                }
            }
            return library;
        } catch (error) {
            _speechVadLoadPromise = null;
            throw error;
        } finally {
            clearTimeout(timer);
        }
    })();
    return _speechVadLoadPromise;
}

function encodeSpeechWav(samples, sampleRate = 16000) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const writeString = (offset, text) => {
        for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    writeString(0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeString(36, 'data');
    view.setUint32(40, samples.length * 2, true);
    let offset = 44;
    for (let i = 0; i < samples.length; i++, offset += 2) {
        const sample = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    }
    return new Blob([view], { type: 'audio/wav' });
}

function joinSpeechSamples(blocks) {
    const length = blocks.reduce((sum, block) => sum + block.length, 0);
    const joined = new Float32Array(length);
    let offset = 0;
    for (const block of blocks) {
        joined.set(block, offset);
        offset += block.length;
    }
    return joined;
}

class SpeechAudioController {
    constructor(callbacks = {}) {
        this.callbacks = callbacks;
        this.generation = 0;
        this.vad = null;
        this.audioContext = null;
        this.stream = null;
        this.source = null;
        this.processor = null;
        this.gain = null;
        this.blocks = [];
        this.speaking = false;
        this.stopping = false;
        this.active = false;
        this.startPromise = null;
        this.stopNotified = false;
        this.pendingCleanup = null;
    }

    status(status, detail) {
        if (this.active) this.callbacks.onStatus?.(status, detail);
    }

    async start() {
        if (this.startPromise) return this.startPromise;
        if (this.active) return;
        const generation = ++this.generation;
        this.active = true;
        this.stopping = false;
        this.stopNotified = false;
        this.blocks = [];
        this.speaking = false;
        this.status('initializing');
        let startPromise;
        startPromise = this._start(generation).finally(() => {
            if (this.startPromise === startPromise) this.startPromise = null;
        });
        this.startPromise = startPromise;
        return startPromise;
    }

    async _start(generation) {
        let audioContext = null;
        let stream = null;
        let source = null;
        let processor = null;
        let gain = null;
        let vad = null;
        const pendingCleanups = new Set();
        const own = (resource, cleanup) => {
            if (resource) pendingCleanups.add(cleanup);
            return resource;
        };
        const releasePending = () => {
            // A resource can arrive after stop/cancel resolved its await. Keep
            // cleanup repeatable, but remove each cleanup after it runs so the
            // same resource is never released twice.
            const cleanups = Array.from(pendingCleanups);
            pendingCleanups.clear();
            cleanups.forEach(cleanup => {
                try { cleanup(); } catch (_) {}
            });
        };
        const clearPendingCleanup = () => {
            if (this.pendingCleanup === releasePending) this.pendingCleanup = null;
        };
        this.pendingCleanup = releasePending;
        try {
            const vadLibrary = await loadSpeechVad();
            if (!this._isCurrent(generation)) {
                releasePending();
                clearPendingCleanup();
                return;
            }
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (!AudioContextClass || !navigator.mediaDevices?.getUserMedia) {
                throw new Error('This browser does not support microphone capture.');
            }
            audioContext = own(new AudioContextClass({ sampleRate: 16000 }), () => {
                audioContext?.close().catch(() => {});
            });
            stream = own(await navigator.mediaDevices.getUserMedia({
                audio: { channelCount: 1, sampleRate: 16000, echoCancellation: true, noiseSuppression: true }
            }), () => {
                stream?.getTracks().forEach(track => track.stop());
            });
            if (!this._isCurrent(generation)) {
                releasePending();
                clearPendingCleanup();
                return;
            }
            source = own(audioContext.createMediaStreamSource(stream), () => source?.disconnect());
            processor = own(audioContext.createScriptProcessor(4096, 1, 1), () => {
                if (processor) processor.onaudioprocess = null;
                processor?.disconnect();
            });
            gain = own(audioContext.createGain(), () => gain?.disconnect());
            gain.gain.value = 0;
            processor.onaudioprocess = (event) => {
                if (!this._isCurrent(generation) || this.stopping || !this.speaking) return;
                this.blocks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
            };
            source.connect(processor);
            processor.connect(gain);
            gain.connect(audioContext.destination);
            const vadOptions = resolveSpeechVadOptions();
            vad = own(await vadLibrary.MicVAD.new({
                stream,
                ...vadOptions,
                onSpeechStart: () => {
                    if (!this._isCurrent(generation) || this.stopping) return;
                    this.blocks = [];
                    this.speaking = true;
                    this.status('listening', 'speaking');
                },
                onSpeechEnd: (audio) => {
                    if (!this._isCurrent(generation) || this.stopping) return;
                    const blocks = this.speaking ? this.blocks : [audio];
                    this.blocks = [];
                    this.speaking = false;
                    if (blocks.length) this._emitSegment(joinSpeechSamples(blocks));
                    this.status('listening', 'listening');
                },
                onnxWASMBasePath: SPEECH_ONNX_PATH,
                baseAssetPath: SPEECH_VAD_ASSET_PATH
            }), () => {
                try { vad?.pause(); } catch (_) {}
                try { vad?.destroy(); } catch (_) {}
            });
            if (!this._isCurrent(generation)) {
                releasePending();
                clearPendingCleanup();
                return;
            }
            vad.start();
            await audioContext.resume?.();
            if (!this._isCurrent(generation)) {
                releasePending();
                clearPendingCleanup();
                return;
            }
            pendingCleanups.clear();
            clearPendingCleanup();
            // Publish resources only after every await has completed. If stop
            // or cancel happened meanwhile, releasePending() above owns them.
            this.audioContext = audioContext;
            this.sampleRate = audioContext.sampleRate || 16000;
            this.stream = stream;
            this.source = source;
            this.processor = processor;
            this.gain = gain;
            this.vad = vad;
            this.status('listening', 'listening');
        } catch (error) {
            releasePending();
            clearPendingCleanup();
            if (this._isCurrent(generation)) {
                this.active = false;
                this._teardown();
                this.callbacks.onError?.(error);
            }
        }
    }

    _isCurrent(generation) {
        return this.active && this.generation === generation;
    }

    _emitSegment(samples) {
        if (!samples.length || !this.active || this.stopping) return;
        this.callbacks.onSegment?.(encodeSpeechWav(samples, this.sampleRate || 16000));
    }

    async stopAndFlush() {
        if (this.stopping || this.stopNotified) return;
        this.stopping = true;
        const claimed = this.active && this.speaking ? joinSpeechSamples(this.blocks) : new Float32Array(0);
        this.blocks = [];
        this.speaking = false;
        const sampleRate = this.sampleRate || this.audioContext?.sampleRate || 16000;
        // Pending startup owns and releases its local resources on a late
        // resolution. Only fully initialized resources live on the controller.
        const pendingCleanup = this.pendingCleanup;
        this.pendingCleanup = null;
        pendingCleanup?.();
        this._teardownCapture();
        this.active = false;
        this.generation++;
        if (claimed.length) this.callbacks.onSegment?.(encodeSpeechWav(claimed, sampleRate));
        // Stop is a terminal request even when initialization has not finished
        // or the controller is already inactive. A cancelled replacement must
        // not notify, so cancel marks the terminal notification as handled.
        this.stopNotified = true;
        this.stopping = false;
        this.startPromise = null;
        this.callbacks.onStopped?.();
    }

    cancel() {
        this.generation++;
        this.active = false;
        this.stopping = false;
        this.stopNotified = true;
        this.blocks = [];
        this.speaking = false;
        this.sampleRate = null;
        const pendingCleanup = this.pendingCleanup;
        this.pendingCleanup = null;
        pendingCleanup?.();
        this._teardown();
        // Do not leave a cancelled controller returning an in-flight start to
        // a caller which might interpret it as a successful restart.
        this.startPromise = null;
    }

    _teardownCapture() {
        if (this.vad) {
            try { this.vad.pause(); } catch (_) {}
            try { this.vad.destroy(); } catch (_) {}
            this.vad = null;
        }
        if (this.processor) {
            this.processor.onaudioprocess = null;
            this.processor.disconnect();
            this.processor = null;
        }
        this.source?.disconnect();
        this.source = null;
        this.gain?.disconnect();
        this.gain = null;
        this.stream?.getTracks().forEach(track => track.stop());
        this.stream = null;
        if (this.audioContext) {
            this.audioContext.close().catch(() => {});
            this.audioContext = null;
        }
    }

    _teardown() {
        this._teardownCapture();
    }
}

// --- AST_EXPORTS_START ---
window.SpeechAudioController = SpeechAudioController;
window.encodeSpeechWav = encodeSpeechWav;
window.joinSpeechSamples = joinSpeechSamples;
window.loadSpeechVad = loadSpeechVad;
window.resolveSpeechVadOptions = resolveSpeechVadOptions;
// --- AST_EXPORTS_END ---

export { SpeechAudioController, encodeSpeechWav, joinSpeechSamples, loadSpeechVad, resolveSpeechVadOptions };
