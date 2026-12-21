const VIEWER_META = {
    id: "abc_viewer",
    name: "ABC Sheet Music",
    description: "Renders ABC notation files (and fenced ABC song answers) as interactive sheet music with synchronized playback and live note highlighting.",
    icon: "music_note",
    color: "var(--purple)",
    extensions: [".abc", ".abc.txt"],
    mode: "text",
    defaultView: "viewer",
    capabilities: ["read"],
    settings: [
        {
            key: "paperStyle",
            label: "Sheet appearance",
            type: "select",
            options: ["theme", "paper"],
            default: "theme",
            description: "Match Ion's active theme or render black ink on classic white sheet music paper."
        },
        {
            key: "audioEngine",
            label: "Audio engine",
            type: "select",
            options: ["auto", "soundfont", "webaudio"],
            default: "auto",
            description: "Auto loads SoundFont instruments from jsDelivr and falls back to the built-in Web Audio synth if offline."
        },
        {
            key: "scale",
            label: "Default zoom (%)",
            type: "number",
            default: 100,
            min: 50,
            max: 250,
            description: "Initial zoom percentage for rendered sheet music (also adjustable live with Ctrl+Wheel, Ctrl+/-, or toolbar controls)."
        },
        {
            key: "playChords",
            label: "Play chord accompaniment",
            type: "boolean",
            default: true,
            description: "Play guitar or accompaniment chords written in quotes (e.g. Am, G7) during SoundFont playback."
        },
        {
            key: "autoScroll",
            label: "Auto-scroll while playing",
            type: "boolean",
            default: true,
            description: "Keep the currently highlighted measure scrolled into view during playback."
        }
    ]
};

const ABCJS_SCRIPT_URL = "https://cdn.jsdelivr.net/npm/abcjs@6.6.4/dist/abcjs-basic-min.js";
const SOUNDFONT_CDN_URL = "https://cdn.jsdelivr.net/gh/paulrosen/midi-js-soundfonts@gh-pages/abcjs/";
const CODE_FENCE = String.fromCharCode(96, 96, 96);

let abcjsLoadPromise = null;

function loadAbcjs() {
    if (window.ABCJS) return Promise.resolve(window.ABCJS);
    if (abcjsLoadPromise) return abcjsLoadPromise;
    abcjsLoadPromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = ABCJS_SCRIPT_URL;
        script.async = true;
        script.onload = () => {
            if (window.ABCJS) resolve(window.ABCJS);
            else {
                abcjsLoadPromise = null;
                reject(new Error("abcjs loaded but window.ABCJS is unavailable."));
            }
        };
        script.onerror = () => {
            abcjsLoadPromise = null;
            reject(new Error("Failed to load abcjs from cdn.jsdelivr.net. Check network connectivity or CSP settings."));
        };
        document.head.appendChild(script);
    });
    return abcjsLoadPromise;
}

function extractAbcBody(rawText) {
    const normalized = String(rawText || "").replace(/\r\n?/g, "\n");
    if (!normalized.trim()) return "";

    // Extract fenced abc code blocks when viewing LLM-generated song answers.
    const fenceRegex = new RegExp(CODE_FENCE + "(?:abcjs|abc)\\s*\\n([\\s\\S]*?)" + CODE_FENCE, "gi");
    const fencedBlocks = [];
    let match;
    while ((match = fenceRegex.exec(normalized)) !== null) {
        const block = match[1].trim();
        if (block) fencedBlocks.push(block);
    }

    const hasTopLevelHeader = /(?:^|\n)\s*[XTK]:/m.test(normalized);
    if (fencedBlocks.length > 0 && !hasTopLevelHeader) {
        return fencedBlocks.map((b, idx) => {
            if (/^\s*X:/m.test(b)) return b;
            return `X:${idx + 1}\n${b}`;
        }).join("\n\n");
    }

    if (fencedBlocks.length > 0) {
        fenceRegex.lastIndex = 0;
        const outside = normalized.replace(fenceRegex, "").trim();
        const outsideHasMusic = /(?:^|\n)\s*K:\s*[A-Ga-g]/m.test(outside);
        if (!outsideHasMusic) {
            return fencedBlocks.map((b, idx) => {
                if (/^\s*X:/m.test(b)) return b;
                return `X:${idx + 1}\n${b}`;
            }).join("\n\n");
        }
    }

    return normalized;
}

function parseTuneMetadata(abc, fallbackIndex) {
    const lines = abc.split("\n");
    let ref = String(fallbackIndex + 1);
    let title = "";
    let composer = "";
    let meter = "";
    let key = "";
    let tempo = "";
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("%")) continue;
        const m = /^([A-Za-z]):\s*(.*)$/.exec(trimmed);
        if (!m) continue;
        const field = m[1];
        const value = m[2].replace(/%.*$/, "").trim();
        if (field === "X" && value) ref = value;
        else if (field === "T" && !title && value) title = value;
        else if (field === "C" && !composer && value) composer = value;
        else if (field === "M" && !meter && value) meter = value;
        else if (field === "K" && !key && value) key = value;
        else if (field === "Q" && !tempo && value) tempo = value;
    }
    return {
        ref,
        title: title || `Tune ${ref}`,
        composer,
        meter,
        key,
        tempo
    };
}

function splitAbcTunes(rawText) {
    const body = extractAbcBody(rawText);
    if (!body.trim()) return [];

    const lines = body.split("\n");
    const globalDirectives = [];
    const chunks = [];
    let current = null;

    for (const line of lines) {
        if (/^\s*X\s*:/.test(line)) {
            if (current && current.join("\n").trim()) {
                chunks.push(current.join("\n").trim());
            }
            current = [line];
        } else if (current) {
            current.push(line);
        } else if (/^\s*%%/.test(line)) {
            globalDirectives.push(line);
        } else if (line.trim()) {
            current = [line];
        }
    }
    if (current && current.join("\n").trim()) {
        chunks.push(current.join("\n").trim());
    }

    const prefix = globalDirectives.length ? globalDirectives.join("\n") + "\n" : "";

    return chunks.map((chunk, idx) => {
        let abc = chunk;
        if (!/^\s*X\s*:/m.test(abc)) {
            abc = `X:${idx + 1}\n${abc}`;
        }
        if (!/^\s*K\s*:/m.test(abc)) {
            const tuneLines = abc.split("\n");
            let insertAt = 0;
            while (insertAt < tuneLines.length && /^\s*([A-Za-z]:|%)/.test(tuneLines[insertAt])) {
                insertAt++;
            }
            tuneLines.splice(insertAt, 0, "K:C");
            abc = tuneLines.join("\n");
        }
        const fullAbc = prefix + abc;
        return {
            index: idx,
            abc: fullAbc,
            meta: parseTuneMetadata(fullAbc, idx)
        };
    });
}

function formatTime(ms) {
    const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${mins}:${String(secs).padStart(2, "0")}`;
}

function midiToFreq(midi) {
    return 440 * Math.pow(2, (midi - 69) / 12);
}

class FallbackWebAudioSynth {
    constructor() {
        this.activeNodes = new Set();
    }

    playNote(audioCtx, midiPitch, durationSec, velocity = 90) {
        if (!audioCtx || typeof midiPitch !== "number" || !Number.isFinite(midiPitch)) return;
        const now = audioCtx.currentTime;
        const dur = Math.max(0.06, Math.min(4.0, durationSec || 0.3));
        const freq = midiToFreq(midiPitch);
        const gainLevel = Math.max(0.02, Math.min(0.22, (velocity / 127) * 0.18));

        const osc1 = audioCtx.createOscillator();
        const osc2 = audioCtx.createOscillator();
        const filter = audioCtx.createBiquadFilter();
        const env = audioCtx.createGain();

        osc1.type = "triangle";
        osc1.frequency.setValueAtTime(freq, now);

        osc2.type = "sine";
        osc2.frequency.setValueAtTime(freq * 2, now);

        const osc2Gain = audioCtx.createGain();
        osc2Gain.gain.setValueAtTime(0.18, now);

        filter.type = "lowpass";
        filter.frequency.setValueAtTime(Math.min(6000, freq * 5), now);
        filter.frequency.exponentialRampToValueAtTime(Math.max(400, freq * 1.8), now + dur);

        env.gain.setValueAtTime(0.0001, now);
        env.gain.linearRampToValueAtTime(gainLevel, now + 0.01);
        env.gain.exponentialRampToValueAtTime(Math.max(0.001, gainLevel * 0.45), now + Math.min(dur * 0.6, 0.25));
        env.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.06);

        osc1.connect(filter);
        osc2.connect(osc2Gain);
        osc2Gain.connect(filter);
        filter.connect(env);
        env.connect(audioCtx.destination);

        const entry = { osc1, osc2, env };
        this.activeNodes.add(entry);

        const cleanup = () => {
            this.activeNodes.delete(entry);
            try { osc1.disconnect(); } catch (_) {}
            try { osc2.disconnect(); } catch (_) {}
            try { osc2Gain.disconnect(); } catch (_) {}
            try { filter.disconnect(); } catch (_) {}
            try { env.disconnect(); } catch (_) {}
        };
        osc1.onended = cleanup;

        osc1.start(now);
        osc2.start(now);
        osc1.stop(now + dur + 0.08);
        osc2.stop(now + dur + 0.08);
    }

    stopAll() {
        for (const entry of Array.from(this.activeNodes)) {
            try {
                if (entry.env && entry.env.context) {
                    const now = entry.env.context.currentTime;
                    entry.env.gain.cancelScheduledValues(now);
                    entry.env.gain.setTargetAtTime(0.0001, now, 0.015);
                }
            } catch (_) {}
            try { entry.osc1.stop(); } catch (_) {}
            try { entry.osc2.stop(); } catch (_) {}
        }
        this.activeNodes.clear();
    }
}

async function mount(root, api) {
    const style = document.createElement("style");
    style.textContent = `
        .abc-shell {
            display: flex;
            flex-direction: column;
            width: 100%;
            height: 100%;
            background: var(--bg-main);
            color: var(--fg);
            font-family: var(--font-sans);
            overflow: hidden;
            user-select: none;
        }
        .abc-toolbar {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 8px 12px;
            background: var(--bg-panel);
            border-bottom: 1px solid var(--border);
            flex-shrink: 0;
            flex-wrap: wrap;
        }
        .abc-group {
            display: inline-flex;
            align-items: center;
            gap: 6px;
        }
        .abc-sep {
            width: 1px;
            height: 18px;
            background: var(--border);
            margin: 0 2px;
            flex-shrink: 0;
        }
        .abc-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 5px;
            height: 28px;
            padding: 0 10px;
            border-radius: 5px;
            border: 1px solid var(--border);
            background: var(--bg-input);
            color: var(--fg);
            font-size: 12px;
            font-family: var(--font-sans);
            cursor: pointer;
            transition: border-color 0.12s, background 0.12s, color 0.12s;
            white-space: nowrap;
        }
        .abc-btn:hover:not(:disabled) {
            border-color: var(--primary);
            color: var(--primary-text, var(--primary));
        }
        .abc-btn:disabled {
            opacity: 0.45;
            cursor: default;
        }
        .abc-btn.primary {
            background: var(--primary);
            border-color: var(--primary);
            color: var(--on-accent, #ffffff);
            font-weight: 600;
            min-width: 78px;
        }
        .abc-btn.primary:hover:not(:disabled) {
            filter: brightness(1.08);
            color: var(--on-accent, #ffffff);
        }
        .abc-btn.active {
            border-color: var(--primary);
            color: var(--primary-text, var(--primary));
            background: rgba(var(--primary-rgb, 124, 92, 255), 0.14);
        }
        .abc-btn.icon-only {
            width: 28px;
            padding: 0;
        }
        .abc-select {
            height: 28px;
            padding: 0 8px;
            border-radius: 5px;
            border: 1px solid var(--border);
            background: var(--bg-input);
            color: var(--fg);
            font-size: 12px;
            max-width: 240px;
            outline: none;
            cursor: pointer;
        }
        .abc-select:focus {
            border-color: var(--primary);
        }
        .abc-progress-wrap {
            display: flex;
            align-items: center;
            gap: 8px;
            flex: 1;
            min-width: 170px;
        }
        .abc-time {
            font-size: 11px;
            font-family: var(--font-mono);
            color: var(--dim);
            min-width: 78px;
            text-align: center;
            white-space: nowrap;
        }
        .abc-scrub {
            position: relative;
            flex: 1;
            height: 20px;
            display: flex;
            align-items: center;
            cursor: pointer;
        }
        .abc-scrub-track {
            width: 100%;
            height: 5px;
            border-radius: 999px;
            background: var(--bg-input);
            border: 1px solid var(--border);
            overflow: hidden;
        }
        .abc-scrub-fill {
            height: 100%;
            width: 0%;
            background: var(--primary);
            border-radius: 999px;
            transition: width 0.06s linear;
        }
        .abc-control-label {
            font-size: 11px;
            color: var(--dim);
            font-family: var(--font-mono);
            white-space: nowrap;
        }
        .abc-range {
            width: 78px;
            accent-color: var(--primary);
            cursor: pointer;
        }
        .abc-status-bar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            padding: 5px 14px;
            background: var(--bg-main);
            border-bottom: 1px solid var(--border);
            font-size: 11px;
            color: var(--dim);
            flex-shrink: 0;
            flex-wrap: wrap;
        }
        .abc-meta-pills {
            display: flex;
            align-items: center;
            gap: 10px;
            flex-wrap: wrap;
        }
        .abc-pill {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            font-family: var(--font-mono);
            font-size: 11px;
        }
        .abc-pill strong {
            color: var(--fg);
            font-weight: 600;
        }
        .abc-engine-btn {
            background: none;
            border: 1px solid transparent;
            border-radius: 4px;
            color: var(--dim);
            font-family: var(--font-mono);
            font-size: 11px;
            padding: 1px 6px;
            cursor: pointer;
        }
        .abc-engine-btn:hover {
            border-color: var(--border);
            color: var(--fg);
        }
        .abc-beat-dot {
            width: 7px;
            height: 7px;
            border-radius: 50%;
            background: var(--border-highlight, var(--border));
            transition: transform 0.08s ease, background 0.08s ease;
        }
        .abc-beat-dot.pulse {
            background: var(--primary);
            transform: scale(1.35);
        }
        .abc-warnings-toggle {
            background: none;
            border: none;
            color: var(--yellow, #eab308);
            font-size: 11px;
            font-family: var(--font-mono);
            cursor: pointer;
            padding: 0;
        }
        .abc-warnings-toggle:hover {
            text-decoration: underline;
        }
        .abc-warnings-panel {
            padding: 8px 14px;
            background: var(--bg-panel);
            border-bottom: 1px solid var(--border);
            font-family: var(--font-mono);
            font-size: 11px;
            color: var(--yellow, #eab308);
            max-height: 120px;
            overflow: auto;
            white-space: pre-wrap;
            flex-shrink: 0;
        }
        .abc-stage {
            flex: 1;
            overflow: auto;
            background: var(--bg-main);
        }
        .abc-stage-inner {
            min-width: 100%;
            width: max-content;
            padding: 20px;
            box-sizing: border-box;
            display: flex;
            justify-content: center;
            align-items: flex-start;
        }
        .abc-paper {
            width: 980px;
            flex-shrink: 0;
            min-height: 220px;
            border-radius: 10px;
            border: 1px solid var(--border);
            padding: 22px 26px 32px;
            box-sizing: border-box;
            transition: background 0.15s, border-color 0.15s;
        }
        .abc-paper.mode-theme {
            background: var(--bg-card, var(--bg-panel));
            color: var(--fg);
        }
        .abc-paper.mode-paper {
            background: #fcfbf7;
            color: #18181b;
            border-color: #d6d3cb;
            box-shadow: 0 4px 18px rgba(0, 0, 0, 0.16);
        }
        .abc-paper svg {
            display: block;
            width: 100%;
            height: auto;
            overflow: visible;
        }
        .abc-paper svg .abcjs-note,
        .abc-paper svg .abcjs-rest {
            cursor: pointer;
        }
        .abc-paper.mode-theme svg path[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-theme svg rect[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-theme svg circle[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-theme svg ellipse[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-theme svg polygon[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-theme svg text {
            fill: var(--fg);
        }
        .abc-paper.mode-theme svg path[stroke]:not([stroke="none"]):not([stroke="transparent"]),
        .abc-paper.mode-theme svg line[stroke]:not([stroke="none"]):not([stroke="transparent"]),
        .abc-paper.mode-theme svg rect[stroke]:not([stroke="none"]):not([stroke="transparent"]) {
            stroke: var(--fg);
        }
        .abc-paper.mode-paper svg path[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-paper svg rect[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-paper svg circle[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-paper svg ellipse[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-paper svg polygon[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-paper svg text {
            fill: #18181b;
        }
        .abc-paper.mode-paper svg path[stroke]:not([stroke="none"]):not([stroke="transparent"]),
        .abc-paper.mode-paper svg line[stroke]:not([stroke="none"]):not([stroke="transparent"]),
        .abc-paper.mode-paper svg rect[stroke]:not([stroke="none"]):not([stroke="transparent"]) {
            stroke: #18181b;
        }
        .abc-paper svg .abc-note-active,
        .abc-paper svg .abc-note-active path[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper svg .abc-note-active ellipse[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper svg .abc-note-active circle[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper svg .abc-note-active text {
            fill: var(--primary) !important;
        }
        .abc-paper svg .abc-note-active path[stroke]:not([stroke="none"]),
        .abc-paper svg .abc-note-active line[stroke]:not([stroke="none"]) {
            stroke: var(--primary) !important;
        }
        .abc-paper.mode-paper svg .abc-note-active,
        .abc-paper.mode-paper svg .abc-note-active path[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-paper svg .abc-note-active ellipse[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-paper svg .abc-note-active circle[fill]:not([fill="none"]):not([fill="transparent"]):not([fill-opacity="0"]),
        .abc-paper.mode-paper svg .abc-note-active text {
            fill: #d94600 !important;
        }
        .abc-paper.mode-paper svg .abc-note-active path[stroke]:not([stroke="none"]),
        .abc-paper.mode-paper svg .abc-note-active line[stroke]:not([stroke="none"]) {
            stroke: #d94600 !important;
        }
        .abc-paper svg .abc-play-cursor {
            stroke: var(--primary) !important;
            stroke-width: 2.5;
            stroke-linecap: round;
            opacity: 0.85;
            pointer-events: none;
        }
        .abc-paper.mode-paper svg .abc-play-cursor {
            stroke: #d94600 !important;
        }
        .abc-message {
            padding: 36px 24px;
            text-align: center;
            color: var(--dim);
            font-size: 13px;
            line-height: 1.6;
        }
        .abc-message.error {
            color: var(--red, #ef4444);
        }
        .abc-fallback-pre {
            margin: 14px auto 0;
            max-width: 760px;
            text-align: left;
            padding: 12px 14px;
            border-radius: 6px;
            border: 1px solid var(--border);
            background: var(--bg-panel);
            color: var(--fg);
            font-family: var(--font-mono);
            font-size: 12px;
            overflow: auto;
            white-space: pre-wrap;
            user-select: text;
        }
    `;
    document.head.appendChild(style);

    let settings = (await api.getAllSettings()) || {};
    let lastSettingsJson = JSON.stringify(settings);
    let lastLoadedRawText = null;
    let paperStyleOverride = null;
    let engineOverride = null;
    let tunes = [];
    let activeTuneIdx = 0;
    let visualObj = null;
    let cursorLine = null;
    let highlightedEls = [];
    let currentWarnings = [];
    let warningsExpanded = false;

    let audioCtx = null;
    let abcSynth = null;
    let abcSynthPrimedKey = "";
    let abcSynthDurationMs = 0;
    let timingCallbacks = null;
    let fallbackSynth = new FallbackWebAudioSynth();
    let activeEngine = "webaudio";
    let playSessionId = 0;
    let isPlaying = false;
    let isPaused = false;
    let isLoadingAudio = false;
    const MIN_ZOOM = 50;
    const MAX_ZOOM = 250;
    let isLooping = false;
    let tempoPercent = 100;
    let transposeSemitones = 0;
    let zoomPercent = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(settings.scale) || 100));
    let lastStageWidth = 0;
    let currentProgress = 0;
    let totalDurationMs = 0;
    let currentMeasure = 0;
    let beatPulseTimer = 0;
    let loopRestartTimer = 0;
    let tempoRestartTimer = 0;
    let lastActionsSignature = "";
    let destroyed = false;

    const shell = document.createElement("div");
    shell.className = "abc-shell";
    shell.tabIndex = 0;

    const toolbar = document.createElement("div");
    toolbar.className = "abc-toolbar";

    const transportGroup = document.createElement("div");
    transportGroup.className = "abc-group";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "abc-btn primary";
    playBtn.textContent = "Play";
    playBtn.title = "Play / Pause (Space)";

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "abc-btn icon-only";
    stopBtn.textContent = "■";
    stopBtn.title = "Stop and reset to start";

    const loopBtn = document.createElement("button");
    loopBtn.type = "button";
    loopBtn.className = "abc-btn";
    loopBtn.textContent = "Loop";
    loopBtn.title = "Repeat playback continuously";

    transportGroup.append(playBtn, stopBtn, loopBtn);

    const progressWrap = document.createElement("div");
    progressWrap.className = "abc-progress-wrap";

    const scrubEl = document.createElement("div");
    scrubEl.className = "abc-scrub";
    scrubEl.title = "Click to seek";
    const scrubTrack = document.createElement("div");
    scrubTrack.className = "abc-scrub-track";
    const scrubFill = document.createElement("div");
    scrubFill.className = "abc-scrub-fill";
    scrubTrack.appendChild(scrubFill);
    scrubEl.appendChild(scrubTrack);

    const timeLabel = document.createElement("span");
    timeLabel.className = "abc-time";
    timeLabel.textContent = "0:00 / 0:00";

    progressWrap.append(scrubEl, timeLabel);

    const sep1 = document.createElement("div");
    sep1.className = "abc-sep";

    const tempoGroup = document.createElement("div");
    tempoGroup.className = "abc-group";
    const tempoSlider = document.createElement("input");
    tempoSlider.type = "range";
    tempoSlider.className = "abc-range";
    tempoSlider.min = "50";
    tempoSlider.max = "160";
    tempoSlider.step = "5";
    tempoSlider.value = "100";
    tempoSlider.title = "Adjust playback speed";
    const tempoLabel = document.createElement("span");
    tempoLabel.className = "abc-control-label";
    tempoLabel.textContent = "100%";
    tempoGroup.append(tempoSlider, tempoLabel);

    const sep2 = document.createElement("div");
    sep2.className = "abc-sep";

    const transposeGroup = document.createElement("div");
    transposeGroup.className = "abc-group";
    const transDownBtn = document.createElement("button");
    transDownBtn.type = "button";
    transDownBtn.className = "abc-btn icon-only";
    transDownBtn.textContent = "−";
    transDownBtn.title = "Transpose down 1 semitone";
    const transLabel = document.createElement("span");
    transLabel.className = "abc-control-label";
    transLabel.textContent = "Key 0";
    transLabel.title = "Click to reset transposition";
    transLabel.style.cursor = "pointer";
    const transUpBtn = document.createElement("button");
    transUpBtn.type = "button";
    transUpBtn.className = "abc-btn icon-only";
    transUpBtn.textContent = "+";
    transUpBtn.title = "Transpose up 1 semitone";
    transposeGroup.append(transDownBtn, transLabel, transUpBtn);

    const sepZoom = document.createElement("div");
    sepZoom.className = "abc-sep";

    const zoomGroup = document.createElement("div");
    zoomGroup.className = "abc-group";
    const zoomOutBtn = document.createElement("button");
    zoomOutBtn.type = "button";
    zoomOutBtn.className = "abc-btn icon-only";
    zoomOutBtn.textContent = "−";
    zoomOutBtn.title = "Zoom out (Ctrl+- / Ctrl+Wheel)";
    const zoomLabel = document.createElement("span");
    zoomLabel.className = "abc-control-label";
    zoomLabel.textContent = `${Math.round(zoomPercent)}%`;
    zoomLabel.title = "Click to reset zoom to 100% (Ctrl+0)";
    zoomLabel.style.cursor = "pointer";
    zoomLabel.style.minWidth = "38px";
    zoomLabel.style.textAlign = "center";
    const zoomInBtn = document.createElement("button");
    zoomInBtn.type = "button";
    zoomInBtn.className = "abc-btn icon-only";
    zoomInBtn.textContent = "+";
    zoomInBtn.title = "Zoom in (Ctrl++ / Ctrl+Wheel)";
    zoomGroup.append(zoomOutBtn, zoomLabel, zoomInBtn);

    const tuneGroup = document.createElement("div");
    tuneGroup.className = "abc-group";
    tuneGroup.style.display = "none";
    const sep3 = document.createElement("div");
    sep3.className = "abc-sep";
    const tuneSelect = document.createElement("select");
    tuneSelect.className = "abc-select";
    tuneSelect.title = "Select tune in file";
    tuneGroup.append(sep3, tuneSelect);

    toolbar.append(transportGroup, progressWrap, sep1, tempoGroup, sep2, transposeGroup, sepZoom, zoomGroup, tuneGroup);

    const statusBar = document.createElement("div");
    statusBar.className = "abc-status-bar";
    const metaPills = document.createElement("div");
    metaPills.className = "abc-meta-pills";
    const rightStatus = document.createElement("div");
    rightStatus.className = "abc-group";

    const beatDot = document.createElement("span");
    beatDot.className = "abc-beat-dot";
    beatDot.title = "Beat indicator";

    const measureSpan = document.createElement("span");
    measureSpan.className = "abc-pill";
    measureSpan.textContent = "Bar 1";

    const engineSpan = document.createElement("button");
    engineSpan.type = "button";
    engineSpan.className = "abc-engine-btn";
    engineSpan.title = "Click to switch between SoundFont and built-in Web Audio synth";
    engineSpan.textContent = (settings.audioEngine === "webaudio") ? "WebAudio" : "SoundFont";

    const warningsBtn = document.createElement("button");
    warningsBtn.type = "button";
    warningsBtn.className = "abc-warnings-toggle";
    warningsBtn.style.display = "none";

    rightStatus.append(beatDot, measureSpan, engineSpan, warningsBtn);
    statusBar.append(metaPills, rightStatus);

    const warningsPanel = document.createElement("div");
    warningsPanel.className = "abc-warnings-panel";
    warningsPanel.style.display = "none";

    const stage = document.createElement("div");
    stage.className = "abc-stage";
    const stageInner = document.createElement("div");
    stageInner.className = "abc-stage-inner";
    const paper = document.createElement("div");
    paper.className = "abc-paper mode-theme";
    stageInner.appendChild(paper);
    stage.appendChild(stageInner);

    shell.append(toolbar, statusBar, warningsPanel, stage);
    root.innerHTML = "";
    root.appendChild(shell);

    function getEffectivePaperStyle() {
        return paperStyleOverride || settings.paperStyle || "theme";
    }

    function applyPaperStyle() {
        const mode = getEffectivePaperStyle();
        paper.classList.toggle("mode-paper", mode === "paper");
        paper.classList.toggle("mode-theme", mode !== "paper");
    }

    function updateDocActions(force = false) {
        const isPaper = getEffectivePaperStyle() === "paper";
        const sig = `${isPlaying}|${isPaper}`;
        if (!force && sig === lastActionsSignature) return;
        lastActionsSignature = sig;
        api.setActions([
            {
                id: "play_toggle",
                label: isPlaying ? "Pause" : "Play",
                icon: isPlaying ? "pause" : "play_arrow",
                active: isPlaying,
                title: "Play or pause sheet music"
            },
            {
                id: "paper_toggle",
                label: isPaper ? "Theme Ink" : "White Paper",
                icon: "contrast",
                active: isPaper,
                title: "Toggle between Ion theme styling and classic white sheet paper"
            },
            {
                id: "copy_svg",
                label: "Copy SVG",
                icon: "content_copy",
                title: "Copy rendered sheet music SVG to clipboard"
            }
        ]);
    }

    function getEffectiveBpm() {
        const base = (visualObj && typeof visualObj.getBpm === "function" && visualObj.getBpm()) || 120;
        return Math.max(24, Math.round(base * (tempoPercent / 100)));
    }

    function updateTempoLabel() {
        const bpm = getEffectiveBpm();
        tempoLabel.textContent = `${bpm} BPM (${tempoPercent}%)`;
    }

    function updateTransposeLabel() {
        transLabel.textContent = transposeSemitones === 0
            ? "Key 0"
            : `Key ${transposeSemitones > 0 ? "+" : ""}${transposeSemitones}`;
    }

    function clampZoom(pct) {
        const n = Number(pct);
        if (!Number.isFinite(n)) return 100;
        return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, n));
    }

    function getBasePaperWidth() {
        const w = stage.offsetWidth || root.clientWidth || 980;
        return Math.max(320, Math.min(980, w - 40));
    }

    function applyZoomLayout() {
        const baseWidth = getBasePaperWidth();
        const targetWidth = Math.round(baseWidth * (zoomPercent / 100));
        paper.style.width = `${targetWidth}px`;
        const rounded = Math.round(zoomPercent);
        zoomLabel.textContent = `${rounded}%`;
        zoomOutBtn.disabled = zoomPercent <= MIN_ZOOM + 0.01;
        zoomInBtn.disabled = zoomPercent >= MAX_ZOOM - 0.01;
    }

    function setZoom(nextZoom, focalPoint = null) {
        const clamped = clampZoom(nextZoom);
        if (Math.abs(clamped - zoomPercent) < 0.01) {
            applyZoomLayout();
            return;
        }

        const stageRect = stage.getBoundingClientRect();
        const paperRect = paper.getBoundingClientRect();
        let anchor = null;

        if (paperRect.width > 0 && paperRect.height > 0 && stageRect.width > 0 && stageRect.height > 0) {
            const useCursor = focalPoint
                && focalPoint.clientX >= stageRect.left && focalPoint.clientX <= stageRect.right
                && focalPoint.clientY >= stageRect.top && focalPoint.clientY <= stageRect.bottom;
            const cx = useCursor ? focalPoint.clientX : (stageRect.left + stageRect.width / 2);
            const cy = useCursor ? focalPoint.clientY : (stageRect.top + stageRect.height / 2);
            const rx = Math.max(0, Math.min(1, (cx - paperRect.left) / paperRect.width));
            const ry = Math.max(0, Math.min(1, (cy - paperRect.top) / paperRect.height));
            anchor = {
                rx,
                ry,
                oldX: paperRect.left + rx * paperRect.width,
                oldY: paperRect.top + ry * paperRect.height
            };
        }

        zoomPercent = clamped;
        applyZoomLayout();

        if (anchor) {
            const nextPaperRect = paper.getBoundingClientRect();
            if (nextPaperRect.width > 0 && nextPaperRect.height > 0) {
                const newX = nextPaperRect.left + anchor.rx * nextPaperRect.width;
                const newY = nextPaperRect.top + anchor.ry * nextPaperRect.height;
                stage.scrollLeft += (newX - anchor.oldX);
                stage.scrollTop += (newY - anchor.oldY);
            }
        }
    }

    function stepZoom(delta, focalPoint = null) {
        const next = delta > 0
            ? Math.floor(zoomPercent / 10 + 0.001) * 10 + 10
            : Math.ceil(zoomPercent / 10 - 0.001) * 10 - 10;
        setZoom(next, focalPoint);
    }

    function updateTransportUI() {
        if (isLoadingAudio) {
            playBtn.textContent = "Loading…";
            playBtn.disabled = true;
        } else {
            playBtn.disabled = !visualObj;
            playBtn.textContent = isPlaying ? "Pause" : "Play";
        }
        stopBtn.disabled = !visualObj;
        loopBtn.classList.toggle("active", isLooping);
        scrubFill.style.width = `${Math.max(0, Math.min(100, currentProgress * 100)).toFixed(2)}%`;
        const elapsed = currentProgress * totalDurationMs;
        timeLabel.textContent = `${formatTime(elapsed)} / ${formatTime(totalDurationMs)}`;
        measureSpan.textContent = `Bar ${Math.max(1, currentMeasure + 1)}`;
        updateDocActions();
    }

    function clearHighlights() {
        for (const el of highlightedEls) {
            el.classList.remove("abc-note-active");
        }
        highlightedEls = [];
    }

    function hideCursor() {
        if (cursorLine) {
            cursorLine.setAttribute("visibility", "hidden");
        }
    }

    function ensureCursorElement() {
        const svg = paper.querySelector("svg");
        if (!svg) {
            cursorLine = null;
            return null;
        }
        let line = svg.querySelector(".abc-play-cursor");
        if (!line) {
            line = document.createElementNS("http://www.w3.org/2000/svg", "line");
            line.setAttribute("class", "abc-play-cursor");
            line.setAttribute("x1", "0");
            line.setAttribute("y1", "0");
            line.setAttribute("x2", "0");
            line.setAttribute("y2", "0");
            line.setAttribute("visibility", "hidden");
            svg.appendChild(line);
        }
        cursorLine = line;
        return line;
    }

    function moveCursorTo(left, top, height) {
        const line = ensureCursorElement();
        if (!line || !Number.isFinite(left) || !Number.isFinite(top)) return;
        const h = Number.isFinite(height) && height > 0 ? height : 40;
        line.setAttribute("x1", String(left));
        line.setAttribute("x2", String(left));
        line.setAttribute("y1", String(top - 4));
        line.setAttribute("y2", String(top + h + 4));
        line.setAttribute("visibility", "visible");
    }

    function scrollElementIntoViewIfNeeded(targetEl) {
        if (settings.autoScroll === false || !targetEl) return;
        const stageRect = stage.getBoundingClientRect();
        const elRect = targetEl.getBoundingClientRect();
        if (elRect.height === 0 && elRect.width === 0) return;
        const marginY = 72;
        const marginX = 72;
        let nextTop = null;
        let nextLeft = null;
        if (elRect.top < stageRect.top + marginY || elRect.bottom > stageRect.bottom - marginY) {
            nextTop = Math.max(0, stage.scrollTop + (elRect.top - stageRect.top) - stageRect.height * 0.32);
        }
        if (stage.scrollWidth > stage.clientWidth + 4) {
            if (elRect.left < stageRect.left + marginX || elRect.right > stageRect.right - marginX) {
                nextLeft = Math.max(0, stage.scrollLeft + (elRect.left - stageRect.left) - stageRect.width * 0.32);
            }
        }
        if (nextTop !== null || nextLeft !== null) {
            stage.scrollTo({
                top: nextTop !== null ? nextTop : stage.scrollTop,
                left: nextLeft !== null ? nextLeft : stage.scrollLeft,
                behavior: "smooth"
            });
        }
    }

    function getAudioContextSync() {
        if (!audioCtx) {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) throw new Error("Web Audio API is not supported in this browser.");
            audioCtx = new Ctx();
            audioCtx.onstatechange = () => {
                if (destroyed || !audioCtx) return;
                if (isPlaying && audioCtx.state === "suspended") {
                    audioCtx.resume().catch(() => {});
                }
            };
        }
        return audioCtx;
    }

    async function ensureAudioContext() {
        const ctx = getAudioContextSync();
        if (ctx.state === "suspended") {
            try {
                await ctx.resume();
            } catch (_) {}
        }
        return ctx;
    }

    function getEffectiveEnginePreference() {
        return engineOverride || settings.audioEngine || "auto";
    }

    function getMeasureDurationMs() {
        if (!visualObj || typeof visualObj.millisecondsPerMeasure !== "function") {
            return (60000 / getEffectiveBpm()) * 4;
        }
        const baseMs = visualObj.millisecondsPerMeasure();
        if (Number.isFinite(baseMs) && baseMs > 0) {
            return baseMs * (100 / tempoPercent);
        }
        return visualObj.millisecondsPerMeasure(getEffectiveBpm());
    }

    function stopPlayback({ resetProgress = true } = {}) {
        playSessionId++;
        if (loopRestartTimer) {
            clearTimeout(loopRestartTimer);
            loopRestartTimer = 0;
        }
        if (tempoRestartTimer) {
            clearTimeout(tempoRestartTimer);
            tempoRestartTimer = 0;
        }
        isPlaying = false;
        isPaused = false;
        isLoadingAudio = false;
        if (timingCallbacks) {
            try { timingCallbacks.stop(); } catch (_) {}
            timingCallbacks = null;
        }
        if (abcSynth) {
            try { abcSynth.stop(); } catch (_) {}
        }
        fallbackSynth.stopAll();
        clearHighlights();
        if (resetProgress) {
            currentProgress = 0;
            currentMeasure = 0;
            hideCursor();
        }
        beatDot.classList.remove("pulse");
        updateTransportUI();
    }

    function invalidateSynthCache() {
        abcSynthPrimedKey = "";
        abcSynthDurationMs = 0;
        if (abcSynth) {
            try { abcSynth.stop(); } catch (_) {}
            abcSynth = null;
        }
    }

    async function prepareSoundFontSynth(sessionId) {
        const tune = tunes[activeTuneIdx];
        if (!tune || !visualObj || !window.ABCJS || !window.ABCJS.synth) {
            throw new Error("ABCJS synth unavailable.");
        }
        const ctx = await ensureAudioContext();
        if (destroyed || sessionId !== playSessionId) return null;

        const chordsOff = settings.playChords === false;
        const msPerMeasure = getMeasureDurationMs();
        const cacheKey = `${activeTuneIdx}|${tempoPercent}|${transposeSemitones}|${chordsOff}|${tune.abc.length}`;
        if (abcSynth && abcSynthPrimedKey === cacheKey) {
            return abcSynth;
        }

        const initOpts = {
            audioContext: ctx,
            visualObj,
            options: {
                soundFontUrl: SOUNDFONT_CDN_URL,
                chordsOff
            }
        };
        if (tempoPercent !== 100 && Number.isFinite(msPerMeasure) && msPerMeasure > 0) {
            initOpts.millisecondsPerMeasure = msPerMeasure;
        }

        const synth = new window.ABCJS.synth.CreateSynth();
        let initRes = await synth.init(initOpts);
        if (destroyed || sessionId !== playSessionId) return null;

        // Retry once if jsDelivr dropped any individual note samples during parallel loading.
        if (initRes && Array.isArray(initRes.error) && initRes.error.length > 0) {
            initRes = await synth.init(initOpts);
            if (destroyed || sessionId !== playSessionId) return null;
        }

        if (initRes && Array.isArray(initRes.error) && initRes.error.length > 0) {
            const loadedCount = (initRes.loaded?.length || 0) + (initRes.cached?.length || 0);
            if (loadedCount === 0 || getEffectiveEnginePreference() === "auto") {
                throw new Error(`${initRes.error.length} SoundFont note sample(s) failed to load.`);
            }
        }

        const primeRes = await synth.prime();
        if (destroyed || sessionId !== playSessionId) {
            try { synth.stop(); } catch (_) {}
            return null;
        }

        abcSynth = synth;
        abcSynthPrimedKey = cacheKey;
        abcSynthDurationMs = primeRes && Number.isFinite(primeRes.duration) && primeRes.duration > 0
            ? Math.round(primeRes.duration * 1000)
            : 0;
        return synth;
    }

    function playFallbackMidiPitches(midiPitches, bpm) {
        if (!midiPitches || !midiPitches.length) return;
        const ctx = getAudioContextSync();
        if (ctx.state === "suspended") {
            ctx.resume().catch(() => {});
        }
        const beatLength = (visualObj && typeof visualObj.getBeatLength === "function" && visualObj.getBeatLength()) || 0.25;
        const secPerBeat = 60 / bpm;
        for (const p of midiPitches) {
            if (!p || p.cmd !== "note") continue;
            const beats = (p.duration || beatLength) / beatLength;
            const durSec = Math.max(0.08, beats * secPerBeat * 0.92);
            fallbackSynth.playNote(ctx, p.pitch, durSec, p.volume || 95);
        }
    }

    async function startPlayback(fromPercent = currentProgress) {
        if (!visualObj || !window.ABCJS) return;
        const clampedStart = Math.max(0, Math.min(0.995, fromPercent || 0));
        stopPlayback({ resetProgress: false });
        const sessionId = playSessionId;

        const bpm = getEffectiveBpm();
        const preferred = getEffectiveEnginePreference();
        const useSoundFont = preferred !== "webaudio";

        await ensureAudioContext();
        if (destroyed || sessionId !== playSessionId) return;

        if (useSoundFont) {
            isLoadingAudio = true;
            updateTransportUI();
            try {
                const synth = await prepareSoundFontSynth(sessionId);
                if (destroyed || sessionId !== playSessionId || !synth) return;
                activeEngine = "soundfont";
                engineSpan.textContent = "SoundFont";
            } catch (err) {
                if (destroyed || sessionId !== playSessionId) return;
                if (preferred === "soundfont") {
                    isLoadingAudio = false;
                    updateTransportUI();
                    api.showToast("SoundFont failed to load: " + (err.message || err), "error");
                    return;
                }
                activeEngine = "webaudio";
                engineSpan.textContent = "WebAudio";
                api.showToast("Switched to built-in Web Audio synth (" + (err.message || "SoundFont unavailable") + ")", "info");
            } finally {
                if (sessionId === playSessionId) {
                    isLoadingAudio = false;
                }
            }
        } else {
            activeEngine = "webaudio";
            engineSpan.textContent = "WebAudio";
        }

        if (destroyed || sessionId !== playSessionId) return;

        if (activeEngine === "soundfont" && abcSynthDurationMs > 0) {
            totalDurationMs = abcSynthDurationMs;
        }

        const timingOpts = {
            beatSubdivisions: 4,
            beatCallback: (beatNumber, totalBeats, totalTime) => {
                if (destroyed || sessionId !== playSessionId || !isPlaying) return;
                if (totalTime > 0 && activeEngine !== "soundfont") {
                    totalDurationMs = totalTime;
                } else if (totalTime > 0 && totalDurationMs <= 0) {
                    totalDurationMs = totalTime;
                }
                if (totalBeats > 0) {
                    currentProgress = Math.max(0, Math.min(1, beatNumber / totalBeats));
                }
                if (Math.abs(beatNumber - Math.round(beatNumber)) < 0.05) {
                    beatDot.classList.add("pulse");
                    if (beatPulseTimer) clearTimeout(beatPulseTimer);
                    beatPulseTimer = setTimeout(() => beatDot.classList.remove("pulse"), 110);
                }
                scrubFill.style.width = `${(currentProgress * 100).toFixed(2)}%`;
                timeLabel.textContent = `${formatTime(currentProgress * totalDurationMs)} / ${formatTime(totalDurationMs)}`;
            },
            eventCallback: (ev) => {
                if (destroyed || sessionId !== playSessionId || !isPlaying) return;

                if (!ev) {
                    if (isLooping) {
                        stopPlayback({ resetProgress: true });
                        loopRestartTimer = setTimeout(() => {
                            if (!destroyed) startPlayback(0);
                        }, 60);
                    } else {
                        stopPlayback({ resetProgress: true });
                    }
                    return;
                }

                // Ignore tie continuations across barlines so active note highlights stay steady.
                if (ev.measureStart && ev.left === null) return;

                clearHighlights();

                if (typeof ev.measureNumber === "number") {
                    currentMeasure = ev.measureNumber;
                    measureSpan.textContent = `Bar ${currentMeasure + 1}`;
                }

                if (Array.isArray(ev.elements)) {
                    for (const group of ev.elements) {
                        if (!Array.isArray(group)) continue;
                        for (const el of group) {
                            if (el && el.classList) {
                                el.classList.add("abc-note-active");
                                highlightedEls.push(el);
                            }
                        }
                    }
                }

                if (typeof ev.left === "number" && typeof ev.top === "number") {
                    moveCursorTo(ev.left, ev.top, ev.height);
                }
                scrollElementIntoViewIfNeeded(highlightedEls[0] || cursorLine);

                if (activeEngine === "webaudio" && ev.midiPitches) {
                    playFallbackMidiPitches(ev.midiPitches, bpm);
                }
            }
        };
        if (tempoPercent !== 100) {
            timingOpts.qpm = bpm;
        }

        const myTiming = new window.ABCJS.TimingCallbacks(visualObj, timingOpts);
        timingCallbacks = myTiming;

        isPlaying = true;
        isPaused = false;
        currentProgress = clampedStart;
        updateTransportUI();

        if (activeEngine === "soundfont" && abcSynth) {
            abcSynth.start();
            if (clampedStart > 0.001) {
                try { abcSynth.seek(clampedStart, "percent"); } catch (_) {}
            }
        }

        myTiming.start();
        if (clampedStart > 0.001) {
            try { myTiming.setProgress(clampedStart, "percent"); } catch (_) {}
        }
    }

    function pausePlayback() {
        if (!isPlaying) return;
        isPlaying = false;
        isPaused = true;
        if (timingCallbacks && typeof timingCallbacks.pause === "function") {
            try { timingCallbacks.pause(); } catch (_) {}
        }
        if (activeEngine === "soundfont" && abcSynth && typeof abcSynth.pause === "function") {
            try { abcSynth.pause(); } catch (_) {}
        } else {
            fallbackSynth.stopAll();
        }
        beatDot.classList.remove("pulse");
        updateTransportUI();
    }

    async function resumePlayback() {
        if (!isPaused || !timingCallbacks) {
            return startPlayback(currentProgress >= 0.99 ? 0 : currentProgress);
        }
        await ensureAudioContext();
        if (destroyed) return;
        isPlaying = true;
        isPaused = false;
        if (activeEngine === "soundfont" && abcSynth && typeof abcSynth.resume === "function") {
            try { abcSynth.resume(); } catch (_) {
                return startPlayback(currentProgress);
            }
        }
        try {
            timingCallbacks.start();
        } catch (_) {
            return startPlayback(currentProgress);
        }
        updateTransportUI();
    }

    function togglePlayPause() {
        if (isLoadingAudio) return;
        if (isPlaying) pausePlayback();
        else if (isPaused && currentProgress < 0.99) resumePlayback();
        else startPlayback(currentProgress >= 0.99 ? 0 : currentProgress);
    }

    function seekToPercent(percent) {
        const clamped = Math.max(0, Math.min(0.995, percent));
        currentProgress = clamped;
        if (isPlaying) {
            if (activeEngine === "soundfont" && abcSynth) {
                try { abcSynth.seek(clamped, "percent"); } catch (_) {}
            } else {
                fallbackSynth.stopAll();
            }
            if (timingCallbacks) {
                try { timingCallbacks.setProgress(clamped, "percent"); } catch (_) {}
            }
        } else if (isPaused) {
            stopPlayback({ resetProgress: false });
            currentProgress = clamped;
        }
        updateTransportUI();
    }

    function renderMetaPills(meta) {
        metaPills.innerHTML = "";
        const items = [];
        if (meta.key) items.push(["Key", meta.key]);
        if (meta.meter) items.push(["Meter", meta.meter]);
        if (meta.composer) items.push(["Composer", meta.composer]);
        if (items.length === 0) items.push(["Tune", meta.title]);

        for (const [k, v] of items) {
            const span = document.createElement("span");
            span.className = "abc-pill";
            const label = document.createElement("span");
            label.textContent = `${k}:`;
            const val = document.createElement("strong");
            val.textContent = v;
            span.append(label, val);
            metaPills.appendChild(span);
        }
    }

    function renderWarnings(warnings) {
        currentWarnings = Array.isArray(warnings) ? warnings : [];
        if (currentWarnings.length === 0) {
            warningsBtn.style.display = "none";
            warningsPanel.style.display = "none";
            warningsExpanded = false;
            return;
        }
        warningsBtn.style.display = "inline-block";
        warningsBtn.textContent = `${currentWarnings.length} warning${currentWarnings.length === 1 ? "" : "s"}`;
        warningsPanel.textContent = currentWarnings
            .map(w => String(w).replace(/<[^>]+>/g, ""))
            .join("\n");
        warningsPanel.style.display = warningsExpanded ? "block" : "none";
    }

    function handleNoteClick(abcelem) {
        if (!abcelem) return;
        const bpm = getEffectiveBpm();
        const clickedMs = Array.isArray(abcelem.currentTrackMilliseconds)
            ? abcelem.currentTrackMilliseconds[0]
            : abcelem.currentTrackMilliseconds;

        if (isPlaying && typeof clickedMs === "number" && totalDurationMs > 0) {
            seekToPercent(clickedMs / totalDurationMs);
            return;
        }

        if (abcelem.midiPitches && abcelem.midiPitches.length) {
            try {
                playFallbackMidiPitches(abcelem.midiPitches, bpm);
            } catch (_) {}
        }

        clearHighlights();
        if (abcelem.abselem && Array.isArray(abcelem.abselem.elemset)) {
            for (const el of abcelem.abselem.elemset) {
                if (el && el.classList) {
                    el.classList.add("abc-note-active");
                    highlightedEls.push(el);
                }
            }
        }
        if (typeof clickedMs === "number" && totalDurationMs > 0) {
            currentProgress = Math.max(0, Math.min(0.995, clickedMs / totalDurationMs));
            updateTransportUI();
        }
    }

    function renderActiveTune() {
        stopPlayback({ resetProgress: true });
        invalidateSynthCache();
        visualObj = null;
        cursorLine = null;

        if (!tunes.length) {
            paper.innerHTML = "";
            const msg = document.createElement("div");
            msg.className = "abc-message";
            msg.textContent = "Empty ABC file. Add ABC notation (e.g. X:1, T:Title, M:4/4, K:C) in Monaco to render sheet music.";
            paper.appendChild(msg);
            metaPills.innerHTML = "";
            renderWarnings([]);
            totalDurationMs = 0;
            updateTempoLabel();
            updateTransportUI();
            return;
        }

        if (activeTuneIdx >= tunes.length) activeTuneIdx = 0;
        const tune = tunes[activeTuneIdx];
        renderMetaPills(tune.meta);

        paper.innerHTML = "";
        try {
            const visualObjs = window.ABCJS.renderAbc(paper, tune.abc, {
                responsive: "resize",
                add_classes: true,
                scale: 1,
                paddingtop: 10,
                paddingbottom: 18,
                paddingleft: 10,
                paddingright: 10,
                visualTranspose: transposeSemitones,
                clickListener: (abcelem) => handleNoteClick(abcelem)
            });

            visualObj = visualObjs && visualObjs[0] ? visualObjs[0] : null;
            ensureCursorElement();

            if (visualObj) {
                if (typeof visualObj.setTiming === "function") {
                    if (tempoPercent === 100) visualObj.setTiming();
                    else visualObj.setTiming(getEffectiveBpm());
                }
                if (typeof visualObj.getTotalTime === "function") {
                    totalDurationMs = Math.round(visualObj.getTotalTime() * 1000);
                } else {
                    totalDurationMs = 0;
                }
                renderWarnings(visualObj.warnings || []);
            } else {
                totalDurationMs = 0;
                renderWarnings([]);
            }
        } catch (err) {
            paper.innerHTML = "";
            const msg = document.createElement("div");
            msg.className = "abc-message error";
            msg.textContent = "Failed to render ABC notation: " + (err.message || err);
            paper.appendChild(msg);
            totalDurationMs = 0;
        }

        applyPaperStyle();
        applyZoomLayout();
        updateTempoLabel();
        updateTransposeLabel();
        updateTransportUI();
    }

    function updateTuneSelector() {
        tuneSelect.innerHTML = "";
        if (tunes.length <= 1) {
            tuneGroup.style.display = "none";
            return;
        }
        tuneGroup.style.display = "inline-flex";
        tunes.forEach((t, idx) => {
            const opt = document.createElement("option");
            opt.value = String(idx);
            opt.textContent = `${t.meta.ref}. ${t.meta.title}`;
            tuneSelect.appendChild(opt);
        });
        tuneSelect.value = String(Math.min(activeTuneIdx, tunes.length - 1));
    }

    async function loadFromHost(force = false) {
        const rawText = await api.readText();
        if (!force && rawText === lastLoadedRawText && window.ABCJS && visualObj) {
            return;
        }
        lastLoadedRawText = rawText;
        tunes = splitAbcTunes(rawText);
        if (activeTuneIdx >= tunes.length) activeTuneIdx = 0;
        updateTuneSelector();

        if (!window.ABCJS) {
            paper.innerHTML = "";
            const loading = document.createElement("div");
            loading.className = "abc-message";
            loading.textContent = "Loading ABC sheet music renderer (abcjs)…";
            paper.appendChild(loading);
            try {
                await loadAbcjs();
                if (destroyed) return;
            } catch (err) {
                if (destroyed) return;
                paper.innerHTML = "";
                const errEl = document.createElement("div");
                errEl.className = "abc-message error";
                errEl.textContent = err.message || "Could not load abcjs library.";
                const pre = document.createElement("pre");
                pre.className = "abc-fallback-pre";
                pre.textContent = rawText;
                paper.append(errEl, pre);
                updateTransportUI();
                return;
            }
        }

        renderActiveTune();
    }

    playBtn.addEventListener("click", () => togglePlayPause());
    stopBtn.addEventListener("click", () => stopPlayback({ resetProgress: true }));
    loopBtn.addEventListener("click", () => {
        isLooping = !isLooping;
        updateTransportUI();
    });

    scrubEl.addEventListener("click", (e) => {
        if (!visualObj) return;
        const rect = scrubTrack.getBoundingClientRect();
        if (rect.width <= 0) return;
        const ratio = (e.clientX - rect.left) / rect.width;
        seekToPercent(ratio);
    });

    tempoSlider.addEventListener("input", () => {
        tempoPercent = Number(tempoSlider.value) || 100;
        invalidateSynthCache();
        if (visualObj && typeof visualObj.setTiming === "function") {
            if (tempoPercent === 100) visualObj.setTiming();
            else visualObj.setTiming(getEffectiveBpm());
            if (typeof visualObj.getTotalTime === "function") {
                totalDurationMs = Math.round(visualObj.getTotalTime() * 1000);
            }
        }
        updateTempoLabel();
        if (isPlaying) {
            const resumeAt = currentProgress;
            if (tempoRestartTimer) clearTimeout(tempoRestartTimer);
            tempoRestartTimer = setTimeout(() => {
                tempoRestartTimer = 0;
                if (!destroyed && isPlaying) startPlayback(resumeAt);
            }, 180);
        } else {
            if (isPaused) stopPlayback({ resetProgress: false });
            updateTransportUI();
        }
    });

    engineSpan.addEventListener("click", () => {
        const next = activeEngine === "soundfont" ? "webaudio" : "soundfont";
        engineOverride = next;
        engineSpan.textContent = next === "soundfont" ? "SoundFont" : "WebAudio";
        const resumeAt = currentProgress;
        const wasPlaying = isPlaying;
        stopPlayback({ resetProgress: false });
        if (wasPlaying) {
            startPlayback(resumeAt);
        } else {
            api.showToast(`Audio engine switched to ${next === "soundfont" ? "SoundFont" : "built-in Web Audio synth"}`, "info");
        }
    });

    function setTranspose(next) {
        const clamped = Math.max(-12, Math.min(12, next));
        if (clamped === transposeSemitones) return;
        transposeSemitones = clamped;
        renderActiveTune();
    }

    transDownBtn.addEventListener("click", () => setTranspose(transposeSemitones - 1));
    transUpBtn.addEventListener("click", () => setTranspose(transposeSemitones + 1));
    transLabel.addEventListener("click", () => setTranspose(0));

    zoomOutBtn.addEventListener("click", () => stepZoom(-10));
    zoomInBtn.addEventListener("click", () => stepZoom(10));
    zoomLabel.addEventListener("click", () => setZoom(100));

    tuneSelect.addEventListener("change", () => {
        activeTuneIdx = Number(tuneSelect.value) || 0;
        renderActiveTune();
    });

    warningsBtn.addEventListener("click", () => {
        warningsExpanded = !warningsExpanded;
        warningsPanel.style.display = warningsExpanded ? "block" : "none";
    });

    const onWheel = (e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.deltaY) return;
        const focal = { clientX: e.clientX, clientY: e.clientY };
        if (e.deltaMode !== 0 || Math.abs(e.deltaY) >= 40) {
            stepZoom(e.deltaY < 0 ? 10 : -10, focal);
        } else {
            const factor = Math.exp(-e.deltaY * 0.01);
            setZoom(zoomPercent * factor, focal);
        }
    };
    window.addEventListener("wheel", onWheel, { passive: false, capture: true });

    const onGesture = (e) => {
        e.preventDefault();
    };
    window.addEventListener("gesturestart", onGesture, { passive: false });
    window.addEventListener("gesturechange", onGesture, { passive: false });

    const resizeObserver = typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            const w = stage.offsetWidth;
            if (w > 0 && w !== lastStageWidth) {
                lastStageWidth = w;
                applyZoomLayout();
            }
        })
        : null;
    if (resizeObserver) resizeObserver.observe(stage);

    const onKeyDown = (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey) {
            if (e.key === "+" || e.key === "=" || e.code === "Equal" || e.code === "NumpadAdd") {
                e.preventDefault();
                e.stopPropagation();
                stepZoom(10);
                return;
            }
            if (e.key === "-" || e.key === "_" || e.code === "Minus" || e.code === "NumpadSubtract") {
                e.preventDefault();
                e.stopPropagation();
                stepZoom(-10);
                return;
            }
            if (e.key === "0" || e.code === "Digit0" || e.code === "Numpad0") {
                e.preventDefault();
                e.stopPropagation();
                setZoom(100);
                return;
            }
        }
        if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "SELECT" || e.target.tagName === "TEXTAREA")) {
            return;
        }
        if (e.code === "Space") {
            e.preventDefault();
            togglePlayPause();
        } else if (e.code === "Escape" && isPlaying) {
            e.preventDefault();
            stopPlayback({ resetProgress: true });
        }
    };
    window.addEventListener("keydown", onKeyDown);

    const unsubAction = typeof api.onAction === "function"
        ? api.onAction(async ({ id }) => {
            if (id === "play_toggle") {
                togglePlayPause();
            } else if (id === "paper_toggle") {
                const next = getEffectivePaperStyle() === "paper" ? "theme" : "paper";
                paperStyleOverride = next;
                applyPaperStyle();
                updateDocActions(true);
            } else if (id === "copy_svg") {
                const svg = paper.querySelector("svg");
                if (!svg) {
                    api.showToast("No rendered sheet music to copy.", "error");
                    return;
                }
                const clone = svg.cloneNode(true);
                const cur = clone.querySelector(".abc-play-cursor");
                if (cur) cur.remove();
                try {
                    await api.copyText(new XMLSerializer().serializeToString(clone));
                    api.showToast("Copied sheet music SVG to clipboard", "success");
                } catch (err) {
                    api.showToast("Copy failed: " + (err.message || err), "error");
                }
            }
        })
        : null;

    const unsubFileChanged = typeof api.onFileChanged === "function"
        ? api.onFileChanged(() => loadFromHost())
        : null;
    const unsubThemeChanged = typeof api.onThemeChanged === "function"
        ? api.onThemeChanged(() => applyPaperStyle())
        : null;
    const unsubReadOnlyChanged = typeof api.onReadOnlyChanged === "function"
        ? api.onReadOnlyChanged(() => updateDocActions(true))
        : null;
    const unsubSettingsChanged = typeof api.onSettingsChanged === "function"
        ? api.onSettingsChanged(({ settings: nextSettings }) => {
            const normalized = nextSettings || {};
            const nextJson = JSON.stringify(normalized);
            if (nextJson === lastSettingsJson) return;
            lastSettingsJson = nextJson;
            settings = normalized;
            paperStyleOverride = null;
            engineOverride = null;
            zoomPercent = clampZoom(Number(settings.scale) || 100);
            applyPaperStyle();
            applyZoomLayout();
            invalidateSynthCache();
            renderActiveTune();
        })
        : null;

    applyPaperStyle();
    applyZoomLayout();
    updateDocActions(true);
    await loadFromHost();

    return () => {
        destroyed = true;
        stopPlayback({ resetProgress: true });
        invalidateSynthCache();
        if (beatPulseTimer) clearTimeout(beatPulseTimer);
        if (loopRestartTimer) clearTimeout(loopRestartTimer);
        if (tempoRestartTimer) clearTimeout(tempoRestartTimer);
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("wheel", onWheel, { capture: true });
        window.removeEventListener("gesturestart", onGesture);
        window.removeEventListener("gesturechange", onGesture);
        if (resizeObserver) resizeObserver.disconnect();
        if (typeof unsubAction === "function") unsubAction();
        if (typeof unsubFileChanged === "function") unsubFileChanged();
        if (typeof unsubThemeChanged === "function") unsubThemeChanged();
        if (typeof unsubReadOnlyChanged === "function") unsubReadOnlyChanged();
        if (typeof unsubSettingsChanged === "function") unsubSettingsChanged();
        if (audioCtx) {
            try { audioCtx.close(); } catch (_) {}
            audioCtx = null;
        }
    };
}