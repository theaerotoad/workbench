const VIEWER_META = {
    id: "midi_sequencer",
    name: "MIDI Sequencer",
    description: "Interactive piano roll MIDI sequencer, visual editor, polyphonic Web Audio synth, and real-time audio visualizer for .mid and .midi files.",
    icon: "piano",
    color: "var(--blue)",
    extensions: [".mid", ".midi"],
    mode: "binary",
    defaultView: "viewer",
    capabilities: ["read", "write"],
    settings: [
        {
            key: "visualizerMode",
            label: "Visualizer mode",
            type: "select",
            options: ["spectrum", "waveform", "falling", "off"],
            default: "spectrum",
            description: "Real-time visualizer displayed above the piano roll."
        },
        {
            key: "defaultGrid",
            label: "Default snap grid",
            type: "select",
            options: ["1/4", "1/8", "1/16", "1/32", "1/8T", "free"],
            default: "1/16",
            description: "Initial note quantization grid when opening a MIDI file."
        },
        {
            key: "showVelocityLane",
            label: "Show velocity lane",
            type: "boolean",
            default: true,
            description: "Display the interactive note velocity strip below the piano roll."
        },
        {
            key: "autoScroll",
            label: "Auto-scroll while playing",
            type: "boolean",
            default: true,
            description: "Keep the playhead scrolled into view during playback."
        },
        {
            key: "defaultBpm",
            label: "Default BPM (empty files)",
            type: "number",
            default: 120,
            min: 40,
            max: 240,
            description: "Starting tempo when opening an empty MIDI file."
        }
    ]
};

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const BLACK_KEY_SET = new Set([1, 3, 6, 8, 10]);

const TRACK_COLORS = [
    "#38bdf8", // sky
    "#a78bfa", // violet
    "#34d399", // emerald
    "#fb923c", // orange
    "#f472b6", // pink
    "#facc15", // amber
    "#2dd4bf", // teal
    "#f87171"  // rose
];

const GM_PRESETS = [
    { program: 0, name: "Acoustic Grand Piano", family: "piano" },
    { program: 4, name: "Electric Piano", family: "epiano" },
    { program: 11, name: "Vibraphone / Bells", family: "bell" },
    { program: 16, name: "Drawbar Organ", family: "organ" },
    { program: 24, name: "Acoustic Guitar", family: "pluck" },
    { program: 27, name: "Clean Electric Guitar", family: "pluck" },
    { program: 30, name: "Overdriven Guitar", family: "lead" },
    { program: 33, name: "Finger Electric Bass", family: "bass" },
    { program: 38, name: "Synth Bass", family: "bass" },
    { program: 48, name: "String Ensemble", family: "pad" },
    { program: 52, name: "Choir Aahs", family: "pad" },
    { program: 61, name: "Brass Section", family: "brass" },
    { program: 65, name: "Alto Sax / Reed", family: "brass" },
    { program: 73, name: "Flute", family: "flute" },
    { program: 80, name: "Square Synth Lead", family: "lead" },
    { program: 81, name: "Sawtooth Synth Lead", family: "lead" },
    { program: 89, name: "Warm Synth Pad", family: "pad" }
];

const DRUM_NAMES = {
    35: "Kick 2", 36: "Kick", 37: "Rim", 38: "Snare", 39: "Clap",
    40: "E.Snare", 41: "Lo FlTom", 42: "Closed HH", 43: "Hi FlTom", 44: "Pedal HH",
    45: "Lo Tom", 46: "Open HH", 47: "Lo-Mid Tom", 48: "Hi-Mid Tom", 49: "Crash",
    50: "Hi Tom", 51: "Ride", 52: "China", 53: "Ride Bell", 54: "Tamb",
    55: "Splash", 56: "Cowbell", 57: "Crash 2"
};

function getInstrumentFamily(program, channel) {
    if (channel === 9) return "drums";
    const p = Number(program) || 0;
    if (p <= 3) return "piano";
    if (p <= 7) return "epiano";
    if (p <= 15) return "bell";
    if (p <= 23) return "organ";
    if (p <= 29) return "pluck";
    if (p <= 31) return "lead";
    if (p <= 39) return "bass";
    if (p <= 55) return "pad";
    if (p <= 71) return "brass";
    if (p <= 79) return "flute";
    if (p <= 87) return "lead";
    return "pad";
}

function getProgramLabel(program, channel) {
    if (channel === 9) return "GM Drum Kit";
    const exact = GM_PRESETS.find(g => g.program === program);
    if (exact) return exact.name;
    const fam = getInstrumentFamily(program, channel);
    return `GM #${program + 1} (${fam})`;
}

function midiToFreq(pitch) {
    return 440 * Math.pow(2, (pitch - 69) / 12);
}

function pitchToName(pitch, isDrum = false) {
    if (isDrum && DRUM_NAMES[pitch]) return DRUM_NAMES[pitch];
    const octave = Math.floor(pitch / 12) - 1;
    return `${NOTE_NAMES[pitch % 12]}${octave}`;
}

function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
}

function formatClock(sec) {
    const s = Math.max(0, sec || 0);
    const mins = Math.floor(s / 60);
    const rem = Math.floor(s % 60);
    const tenths = Math.floor((s - Math.floor(s)) * 10);
    return `${mins}:${String(rem).padStart(2, "0")}.${tenths}`;
}

function hexToRgba(hex, alpha) {
    if (!hex || hex[0] !== "#") return `rgba(99, 102, 241, ${alpha})`;
    const clean = hex.slice(1);
    const full = clean.length === 3
        ? clean.split("").map(c => c + c).join("")
        : clean;
    const n = parseInt(full, 16);
    if (Number.isNaN(n)) return `rgba(99, 102, 241, ${alpha})`;
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// ============================================================================
// Standard MIDI File (SMF Format 0 & 1) Binary Parser & Encoder
// ============================================================================

let _idCounter = 1;
function nextUid() {
    return _idCounter++;
}

function createEmptyProject(defaultBpm = 120) {
    const bpm = clamp(Number(defaultBpm) || 120, 40, 240);
    return {
        ppq: 480,
        bpm,
        timeSigNum: 4,
        timeSigDen: 4,
        tracks: [
            {
                id: nextUid(),
                name: "Piano",
                channel: 0,
                program: 0,
                color: TRACK_COLORS[0],
                volume: 0.85,
                muted: false,
                solo: false,
                notes: []
            }
        ]
    };
}

function decodeAscii(bytes, start, len) {
    let out = "";
    const end = Math.min(bytes.length, start + len);
    for (let i = start; i < end; i++) {
        out += String.fromCharCode(bytes[i]);
    }
    return out;
}

function encodeUtf8Bytes(str) {
    const encoder = new TextEncoder();
    return encoder.encode(String(str || ""));
}

function readUint16BE(bytes, off) {
    return ((bytes[off] << 8) | bytes[off + 1]) >>> 0;
}

function readUint32BE(bytes, off) {
    return (((bytes[off] << 24) >>> 0) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
}

function readVLQ(bytes, pos, limit) {
    let val = 0;
    let count = 0;
    while (pos < limit && count < 4) {
        const b = bytes[pos++];
        val = (val << 7) | (b & 0x7f);
        count++;
        if ((b & 0x80) === 0) break;
    }
    return { value: val, pos };
}

function writeVLQ(out, value) {
    let v = Math.max(0, Math.floor(value));
    const buf = [v & 0x7f];
    v >>>= 7;
    while (v > 0) {
        buf.push((v & 0x7f) | 0x80);
        v >>>= 7;
    }
    for (let i = buf.length - 1; i >= 0; i--) {
        out.push(buf[i]);
    }
}

function writeUint16BE(out, v) {
    out.push((v >>> 8) & 0xff, v & 0xff);
}

function writeUint32BE(out, v) {
    out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
}

function parseMidiBytes(bytes, defaultBpm = 120) {
    if (!bytes || bytes.length === 0) {
        return createEmptyProject(defaultBpm);
    }

    if (bytes.length < 14 || decodeAscii(bytes, 0, 4) !== "MThd") {
        throw new Error("File does not start with a valid Standard MIDI header (MThd).");
    }

    const headerLen = readUint32BE(bytes, 4);
    const format = readUint16BE(bytes, 8);
    const numTracks = readUint16BE(bytes, 10);
    const rawDivision = readUint16BE(bytes, 12);

    let ppq = 480;
    if ((rawDivision & 0x8000) === 0) {
        ppq = Math.max(24, rawDivision);
    } else {
        const fps = 256 - ((rawDivision >> 8) & 0xff);
        const sub = rawDivision & 0xff;
        ppq = Math.max(24, Math.round((fps * sub) / 2));
    }

    let pos = 8 + headerLen;
    let initialBpm = null;
    let timeSigNum = 4;
    let timeSigDen = 4;
    let foundTimeSig = false;
    const rawTracks = [];

    for (let t = 0; t < numTracks && pos + 8 <= bytes.length; t++) {
        while (pos + 8 <= bytes.length && decodeAscii(bytes, pos, 4) !== "MTrk") {
            const skipLen = readUint32BE(bytes, pos + 4);
            pos += 8 + skipLen;
        }
        if (pos + 8 > bytes.length) break;

        const trackLen = readUint32BE(bytes, pos + 4);
        const trackStart = pos + 8;
        const trackEnd = Math.min(bytes.length, trackStart + trackLen);
        pos = trackEnd;

        let p = trackStart;
        let absTick = 0;
        let runningStatus = 0;
        let trackName = "";
        const channelPrograms = new Map();
        const channelVolumes = new Map();
        const activeNotes = new Map(); // key = `${ch}:${pitch}` -> array of { startTick, velocity, channel, pitch }
        const notes = [];

        while (p < trackEnd) {
            const vlq = readVLQ(bytes, p, trackEnd);
            absTick += vlq.value;
            p = vlq.pos;
            if (p >= trackEnd) break;

            let status = bytes[p];
            if (status >= 0x80) {
                p++;
                if (status < 0xf0) runningStatus = status;
            } else {
                status = runningStatus;
            }

            if (status === 0xff) {
                if (p >= trackEnd) break;
                const metaType = bytes[p++];
                const lenRes = readVLQ(bytes, p, trackEnd);
                const metaLen = lenRes.value;
                p = lenRes.pos;
                const dataEnd = Math.min(trackEnd, p + metaLen);

                if (metaType === 0x03 && !trackName) {
                    try {
                        trackName = new TextDecoder().decode(bytes.subarray(p, dataEnd)).trim();
                    } catch (_) {
                        trackName = decodeAscii(bytes, p, dataEnd - p).trim();
                    }
                } else if (metaType === 0x51 && dataEnd - p >= 3 && initialBpm === null) {
                    const usPerBeat = (bytes[p] << 16) | (bytes[p + 1] << 8) | bytes[p + 2];
                    if (usPerBeat > 0) {
                        initialBpm = Math.round((60000000 / usPerBeat) * 10) / 10;
                    }
                } else if (metaType === 0x58 && dataEnd - p >= 2 && !foundTimeSig) {
                    timeSigNum = clamp(bytes[p] || 4, 1, 16);
                    timeSigDen = clamp(1 << (bytes[p + 1] || 2), 1, 16);
                    foundTimeSig = true;
                }
                p = dataEnd;
                if (metaType === 0x2f) break;
            } else if (status === 0xf0 || status === 0xf7) {
                const lenRes = readVLQ(bytes, p, trackEnd);
                p = Math.min(trackEnd, lenRes.pos + lenRes.value);
            } else if (status >= 0x80 && status <= 0xef) {
                const type = status & 0xf0;
                const ch = status & 0x0f;
                const d1 = p < trackEnd ? bytes[p++] : 0;
                const needsTwo = type !== 0xc0 && type !== 0xd0;
                const d2 = needsTwo && p < trackEnd ? bytes[p++] : 0;

                if (type === 0x90 && d2 > 0) {
                    const key = `${ch}:${d1}`;
                    if (!activeNotes.has(key)) activeNotes.set(key, []);
                    activeNotes.get(key).push({
                        startTick: absTick,
                        velocity: clamp(d2, 1, 127),
                        channel: ch,
                        pitch: clamp(d1, 0, 127)
                    });
                } else if (type === 0x80 || (type === 0x90 && d2 === 0)) {
                    const key = `${ch}:${d1}`;
                    const stack = activeNotes.get(key);
                    if (stack && stack.length > 0) {
                        const opened = stack.shift();
                        notes.push({
                            id: nextUid(),
                            channel: opened.channel,
                            pitch: opened.pitch,
                            startTick: opened.startTick,
                            durationTicks: Math.max(Math.round(ppq / 16), absTick - opened.startTick),
                            velocity: opened.velocity
                        });
                    }
                } else if (type === 0xc0) {
                    if (!channelPrograms.has(ch)) channelPrograms.set(ch, clamp(d1, 0, 127));
                } else if (type === 0xb0 && d1 === 7) {
                    if (!channelVolumes.has(ch)) channelVolumes.set(ch, clamp(d2 / 127, 0.05, 1));
                }
            } else {
                break;
            }
        }

        // Close any dangling note-ons gracefully
        for (const stack of activeNotes.values()) {
            for (const opened of stack) {
                notes.push({
                    id: nextUid(),
                    channel: opened.channel,
                    pitch: opened.pitch,
                    startTick: opened.startTick,
                    durationTicks: Math.max(Math.round(ppq / 4), absTick - opened.startTick),
                    velocity: opened.velocity
                });
            }
        }

        rawTracks.push({
            name: trackName,
            notes,
            channelPrograms,
            channelVolumes
        });
    }

    const tracks = [];
    for (const rt of rawTracks) {
        if (rt.notes.length === 0) continue;
        // Group notes by channel if this track mixes multiple channels (common in Format 0 files)
        const byCh = new Map();
        for (const n of rt.notes) {
            if (!byCh.has(n.channel)) byCh.set(n.channel, []);
            byCh.get(n.channel).push(n);
        }

        const multiCh = byCh.size > 1 || format === 0;
        for (const [ch, chNotes] of byCh.entries()) {
            chNotes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
            const program = rt.channelPrograms.has(ch) ? rt.channelPrograms.get(ch) : 0;
            const volume = rt.channelVolumes.has(ch) ? rt.channelVolumes.get(ch) : 0.85;
            const defaultLabel = ch === 9 ? "Drums" : getProgramLabel(program, ch);
            const name = rt.name && !multiCh
                ? rt.name
                : (rt.name ? `${rt.name} (Ch ${ch + 1})` : defaultLabel);
            tracks.push({
                id: nextUid(),
                name,
                channel: ch,
                program,
                color: TRACK_COLORS[tracks.length % TRACK_COLORS.length],
                volume,
                muted: false,
                solo: false,
                notes: chNotes.map(n => ({
                    id: n.id,
                    pitch: n.pitch,
                    startTick: n.startTick,
                    durationTicks: n.durationTicks,
                    velocity: n.velocity
                }))
            });
        }
    }

    if (tracks.length === 0) {
        const empty = createEmptyProject(initialBpm || defaultBpm);
        empty.ppq = ppq;
        empty.timeSigNum = timeSigNum;
        empty.timeSigDen = timeSigDen;
        return empty;
    }

    return {
        ppq,
        bpm: clamp(initialBpm || defaultBpm, 30, 300),
        timeSigNum,
        timeSigDen,
        tracks
    };
}

function buildTrackChunk(events) {
    // Sort by tick, then priority (meta=0, program/cc=1, noteOff=2, noteOn=3)
    events.sort((a, b) => a.tick - b.tick || a.priority - b.priority);
    const body = [];
    let lastTick = 0;
    for (const ev of events) {
        const tick = Math.max(lastTick, Math.round(ev.tick));
        writeVLQ(body, tick - lastTick);
        for (let i = 0; i < ev.bytes.length; i++) body.push(ev.bytes[i]);
        lastTick = tick;
    }
    // End of track
    writeVLQ(body, 0);
    body.push(0xff, 0x2f, 0x00);

    const chunk = [0x4d, 0x54, 0x72, 0x6b]; // "MTrk"
    writeUint32BE(chunk, body.length);
    for (let i = 0; i < body.length; i++) chunk.push(body[i]);
    return chunk;
}

function encodeMidiProject(project) {
    const ppq = clamp(Math.round(project.ppq || 480), 48, 960);
    const bpm = clamp(Number(project.bpm) || 120, 30, 300);
    const usPerBeat = Math.round(60000000 / bpm);
    const num = clamp(Math.round(project.timeSigNum || 4), 1, 16);
    const den = clamp(Math.round(project.timeSigDen || 4), 1, 16);
    const denPow = Math.max(0, Math.round(Math.log2(den)));

    const tracks = project.tracks || [];
    const totalChunks = 1 + tracks.length;
    const out = [0x4d, 0x54, 0x68, 0x64]; // "MThd"
    writeUint32BE(out, 6);
    writeUint16BE(out, 1); // SMF Format 1
    writeUint16BE(out, totalChunks);
    writeUint16BE(out, ppq);

    // Conductor track (Track 0)
    const conductorEvents = [
        {
            tick: 0,
            priority: 0,
            bytes: [0xff, 0x58, 0x04, num, denPow, 24, 8]
        },
        {
            tick: 0,
            priority: 0,
            bytes: [
                0xff, 0x51, 0x03,
                (usPerBeat >>> 16) & 0xff,
                (usPerBeat >>> 8) & 0xff,
                usPerBeat & 0xff
            ]
        }
    ];
    const condChunk = buildTrackChunk(conductorEvents);
    for (let i = 0; i < condChunk.length; i++) out.push(condChunk[i]);

    // Instrument tracks
    for (const tr of tracks) {
        const ch = clamp(tr.channel || 0, 0, 15);
        const prog = clamp(tr.program || 0, 0, 127);
        const vol = clamp(Math.round((tr.volume ?? 0.85) * 127), 0, 127);
        const events = [];

        if (tr.name) {
            const nameBytes = encodeUtf8Bytes(tr.name);
            const meta = [0xff, 0x03];
            writeVLQ(meta, nameBytes.length);
            for (let i = 0; i < nameBytes.length; i++) meta.push(nameBytes[i]);
            events.push({ tick: 0, priority: 0, bytes: meta });
        }

        if (ch !== 9) {
            events.push({ tick: 0, priority: 1, bytes: [0xc0 | ch, prog] });
        }
        events.push({ tick: 0, priority: 1, bytes: [0xb0 | ch, 7, vol] });

        for (const n of tr.notes) {
            const start = Math.max(0, Math.round(n.startTick));
            const dur = Math.max(1, Math.round(n.durationTicks));
            const pitch = clamp(Math.round(n.pitch), 0, 127);
            const vel = clamp(Math.round(n.velocity), 1, 127);
            events.push({ tick: start, priority: 3, bytes: [0x90 | ch, pitch, vel] });
            events.push({ tick: start + dur, priority: 2, bytes: [0x80 | ch, pitch, 0] });
        }

        const chunk = buildTrackChunk(events);
        for (let i = 0; i < chunk.length; i++) out.push(chunk[i]);
    }

    return new Uint8Array(out);
}

// ============================================================================
// Polyphonic Web Audio Synthesizer + Drum Kit + Analyser
// ============================================================================

class MidiSynthEngine {
    constructor() {
        this.ctx = null;
        this.masterGain = null;
        this.compressor = null;
        this.analyser = null;
        this.noiseBuffer = null;
        this.activeVoices = new Set();
    }

    ensureContext() {
        if (!this.ctx) {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) throw new Error("Web Audio API is unavailable in this browser.");
            this.ctx = new Ctx();

            this.compressor = this.ctx.createDynamicsCompressor();
            this.compressor.threshold.setValueAtTime(-14, this.ctx.currentTime);
            this.compressor.knee.setValueAtTime(18, this.ctx.currentTime);
            this.compressor.ratio.setValueAtTime(4, this.ctx.currentTime);
            this.compressor.attack.setValueAtTime(0.005, this.ctx.currentTime);
            this.compressor.release.setValueAtTime(0.12, this.ctx.currentTime);

            this.masterGain = this.ctx.createGain();
            this.masterGain.gain.setValueAtTime(0.8, this.ctx.currentTime);

            this.analyser = this.ctx.createAnalyser();
            this.analyser.fftSize = 1024;
            this.analyser.smoothingTimeConstant = 0.8;

            this.compressor.connect(this.masterGain);
            this.masterGain.connect(this.analyser);
            this.analyser.connect(this.ctx.destination);

            // Precompute 1s white noise buffer for percussion synthesis
            const len = this.ctx.sampleRate;
            this.noiseBuffer = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
            const data = this.noiseBuffer.getChannelData(0);
            for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
        }
        if (this.ctx.state === "suspended") {
            this.ctx.resume().catch(() => {});
        }
        return this.ctx;
    }

    playMetronome(when, accent) {
        const ctx = this.ensureContext();
        const t = Math.max(ctx.currentTime, when);
        const osc = ctx.createOscillator();
        const env = ctx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(accent ? 1320 : 880, t);
        env.gain.setValueAtTime(0.0001, t);
        env.gain.linearRampToValueAtTime(accent ? 0.14 : 0.08, t + 0.003);
        env.gain.exponentialRampToValueAtTime(0.0001, t + 0.045);
        osc.connect(env);
        env.connect(this.compressor);
        osc.start(t);
        osc.stop(t + 0.055);
    }

    scheduleNote({ pitch, velocity, startTime, durationSec, program, channel, trackVolume = 0.85 }) {
        const ctx = this.ensureContext();
        const t = Math.max(ctx.currentTime, startTime);
        const velGain = clamp((velocity / 127) * trackVolume, 0.02, 1);

        if (channel === 9) {
            this._scheduleDrum(ctx, pitch, velGain, t);
            return;
        }

        const family = getInstrumentFamily(program, channel);
        const freq = midiToFreq(pitch);
        const dur = clamp(durationSec, 0.05, 8.0);

        const voiceGain = ctx.createGain();
        const filter = ctx.createBiquadFilter();
        const nodes = [voiceGain, filter];
        const oscs = [];

        let attack = 0.008;
        let decay = 0.25;
        let sustain = 0.45;
        let release = 0.16;
        let gainScale = 0.22;

        if (family === "piano") {
            const o1 = ctx.createOscillator();
            const o2 = ctx.createOscillator();
            const g2 = ctx.createGain();
            o1.type = "triangle";
            o1.frequency.setValueAtTime(freq, t);
            o2.type = "sine";
            o2.frequency.setValueAtTime(freq * 2, t);
            g2.gain.setValueAtTime(0.22, t);
            o1.connect(filter);
            o2.connect(g2);
            g2.connect(filter);
            oscs.push(o1, o2);
            nodes.push(g2);
            filter.type = "lowpass";
            filter.frequency.setValueAtTime(Math.min(7200, freq * 6.5), t);
            filter.frequency.exponentialRampToValueAtTime(Math.max(450, freq * 1.9), t + dur + 0.2);
            attack = 0.006; decay = 0.3; sustain = 0.38; release = 0.18; gainScale = 0.24;
        } else if (family === "epiano" || family === "bell") {
            const o1 = ctx.createOscillator();
            const o2 = ctx.createOscillator();
            const g2 = ctx.createGain();
            o1.type = "sine";
            o1.frequency.setValueAtTime(freq, t);
            o2.type = "sine";
            o2.frequency.setValueAtTime(freq * (family === "bell" ? 3 : 2), t);
            g2.gain.setValueAtTime(family === "bell" ? 0.35 : 0.18, t);
            g2.gain.exponentialRampToValueAtTime(0.01, t + Math.min(dur, 0.4));
            o1.connect(filter);
            o2.connect(g2);
            g2.connect(filter);
            oscs.push(o1, o2);
            nodes.push(g2);
            filter.type = "lowpass";
            filter.frequency.setValueAtTime(8000, t);
            attack = 0.005; decay = 0.35; sustain = family === "bell" ? 0.15 : 0.42; release = 0.24; gainScale = 0.22;
        } else if (family === "organ") {
            const o1 = ctx.createOscillator();
            const o2 = ctx.createOscillator();
            const o3 = ctx.createOscillator();
            const g2 = ctx.createGain();
            const g3 = ctx.createGain();
            o1.type = "sine"; o1.frequency.setValueAtTime(freq, t);
            o2.type = "sine"; o2.frequency.setValueAtTime(freq * 2, t);
            o3.type = "triangle"; o3.frequency.setValueAtTime(freq * 3, t);
            g2.gain.setValueAtTime(0.4, t);
            g3.gain.setValueAtTime(0.18, t);
            o1.connect(filter);
            o2.connect(g2); g2.connect(filter);
            o3.connect(g3); g3.connect(filter);
            oscs.push(o1, o2, o3);
            nodes.push(g2, g3);
            filter.type = "lowpass";
            filter.frequency.setValueAtTime(4800, t);
            attack = 0.01; decay = 0.05; sustain = 0.85; release = 0.08; gainScale = 0.16;
        } else if (family === "pluck") {
            const o1 = ctx.createOscillator();
            o1.type = "sawtooth";
            o1.frequency.setValueAtTime(freq, t);
            o1.connect(filter);
            oscs.push(o1);
            filter.type = "lowpass";
            filter.Q.setValueAtTime(2.2, t);
            filter.frequency.setValueAtTime(Math.min(6000, freq * 7), t);
            filter.frequency.exponentialRampToValueAtTime(Math.max(320, freq * 1.4), t + Math.min(dur, 0.35));
            attack = 0.004; decay = 0.28; sustain = 0.25; release = 0.15; gainScale = 0.2;
        } else if (family === "bass") {
            const o1 = ctx.createOscillator();
            const o2 = ctx.createOscillator();
            const g2 = ctx.createGain();
            o1.type = "triangle"; o1.frequency.setValueAtTime(freq, t);
            o2.type = "sawtooth"; o2.frequency.setValueAtTime(freq, t);
            g2.gain.setValueAtTime(0.32, t);
            o1.connect(filter);
            o2.connect(g2); g2.connect(filter);
            oscs.push(o1, o2);
            nodes.push(g2);
            filter.type = "lowpass";
            filter.frequency.setValueAtTime(Math.min(1800, freq * 5), t);
            filter.frequency.exponentialRampToValueAtTime(Math.max(180, freq * 2), t + Math.min(dur, 0.25));
            attack = 0.007; decay = 0.16; sustain = 0.65; release = 0.1; gainScale = 0.28;
        } else if (family === "pad") {
            const o1 = ctx.createOscillator();
            const o2 = ctx.createOscillator();
            o1.type = "sawtooth"; o1.frequency.setValueAtTime(freq * 0.996, t);
            o2.type = "triangle"; o2.frequency.setValueAtTime(freq * 1.004, t);
            o1.connect(filter);
            o2.connect(filter);
            oscs.push(o1, o2);
            filter.type = "lowpass";
            filter.frequency.setValueAtTime(Math.min(2800, freq * 3.5), t);
            attack = Math.min(0.14, dur * 0.35); decay = 0.2; sustain = 0.72; release = 0.32; gainScale = 0.15;
        } else if (family === "brass") {
            const o1 = ctx.createOscillator();
            o1.type = "sawtooth"; o1.frequency.setValueAtTime(freq, t);
            o1.connect(filter);
            oscs.push(o1);
            filter.type = "lowpass";
            filter.frequency.setValueAtTime(Math.max(300, freq * 1.4), t);
            filter.frequency.linearRampToValueAtTime(Math.min(4800, freq * 5.2), t + Math.min(0.09, dur * 0.4));
            attack = 0.03; decay = 0.12; sustain = 0.72; release = 0.12; gainScale = 0.18;
        } else if (family === "flute") {
            const o1 = ctx.createOscillator();
            o1.type = "sine"; o1.frequency.setValueAtTime(freq, t);
            o1.connect(filter);
            oscs.push(o1);
            filter.type = "lowpass";
            filter.frequency.setValueAtTime(5200, t);
            attack = 0.04; decay = 0.1; sustain = 0.8; release = 0.14; gainScale = 0.22;
        } else {
            // Synth Lead
            const o1 = ctx.createOscillator();
            const o2 = ctx.createOscillator();
            o1.type = program === 80 ? "square" : "sawtooth";
            o1.frequency.setValueAtTime(freq * 0.997, t);
            o2.type = "sawtooth";
            o2.frequency.setValueAtTime(freq * 1.003, t);
            o1.connect(filter);
            o2.connect(filter);
            oscs.push(o1, o2);
            filter.type = "lowpass";
            filter.Q.setValueAtTime(1.5, t);
            filter.frequency.setValueAtTime(Math.min(5400, freq * 5.5), t);
            attack = 0.008; decay = 0.15; sustain = 0.65; release = 0.12; gainScale = 0.15;
        }

        const peak = Math.max(0.005, velGain * gainScale);
        const susLevel = Math.max(0.002, peak * sustain);
        const decayEnd = Math.min(t + dur, t + attack + decay);

        voiceGain.gain.setValueAtTime(0.0001, t);
        voiceGain.gain.linearRampToValueAtTime(peak, t + attack);
        voiceGain.gain.exponentialRampToValueAtTime(susLevel, decayEnd);
        voiceGain.gain.setValueAtTime(susLevel, t + dur);
        voiceGain.gain.exponentialRampToValueAtTime(0.0001, t + dur + release);

        filter.connect(voiceGain);
        voiceGain.connect(this.compressor);

        const voice = { oscs, voiceGain, nodes };
        this.activeVoices.add(voice);

        const stopAt = t + dur + release + 0.03;
        oscs[0].onended = () => {
            this.activeVoices.delete(voice);
            for (const o of oscs) { try { o.disconnect(); } catch (_) {} }
            for (const n of nodes) { try { n.disconnect(); } catch (_) {} }
        };
        for (const o of oscs) {
            o.start(t);
            o.stop(stopAt);
        }
    }

    _scheduleDrum(ctx, pitch, velGain, t) {
        const gain = ctx.createGain();
        gain.connect(this.compressor);
        const voice = { oscs: [], voiceGain: gain, nodes: [gain] };
        this.activeVoices.add(voice);

        const cleanupAfter = (src, stopAt) => {
            src.onended = () => {
                this.activeVoices.delete(voice);
                for (const o of voice.oscs) { try { o.disconnect(); } catch (_) {} }
                for (const n of voice.nodes) { try { n.disconnect(); } catch (_) {} }
            };
            src.stop(stopAt);
        };

        if (pitch === 35 || pitch === 36) {
            // Kick drum
            const osc = ctx.createOscillator();
            osc.type = "sine";
            osc.frequency.setValueAtTime(145, t);
            osc.frequency.exponentialRampToValueAtTime(42, t + 0.11);
            gain.gain.setValueAtTime(0.0001, t);
            gain.gain.linearRampToValueAtTime(velGain * 0.55, t + 0.004);
            gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
            osc.connect(gain);
            voice.oscs.push(osc);
            osc.start(t);
            cleanupAfter(osc, t + 0.26);
        } else if (pitch === 38 || pitch === 39 || pitch === 40) {
            // Snare / Clap
            const noise = ctx.createBufferSource();
            noise.buffer = this.noiseBuffer;
            const hp = ctx.createBiquadFilter();
            hp.type = "highpass";
            hp.frequency.setValueAtTime(pitch === 39 ? 1100 : 800, t);
            const nGain = ctx.createGain();
            nGain.gain.setValueAtTime(velGain * 0.36, t);
            nGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
            noise.connect(hp);
            hp.connect(nGain);
            nGain.connect(gain);

            const body = ctx.createOscillator();
            body.type = "triangle";
            body.frequency.setValueAtTime(195, t);
            body.frequency.exponentialRampToValueAtTime(115, t + 0.08);
            const bGain = ctx.createGain();
            bGain.gain.setValueAtTime(velGain * 0.26, t);
            bGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.11);
            body.connect(bGain);
            bGain.connect(gain);

            voice.oscs.push(noise, body);
            voice.nodes.push(hp, nGain, bGain);
            noise.start(t);
            body.start(t);
            body.stop(t + 0.13);
            cleanupAfter(noise, t + 0.2);
        } else if (pitch === 42 || pitch === 44 || pitch === 46 || pitch >= 49) {
            // Hi-hats & Cymbals
            const isOpen = pitch === 46 || pitch >= 49;
            const dur = pitch >= 49 ? 0.55 : (isOpen ? 0.28 : 0.065);
            const noise = ctx.createBufferSource();
            noise.buffer = this.noiseBuffer;
            const hp = ctx.createBiquadFilter();
            hp.type = "highpass";
            hp.frequency.setValueAtTime(pitch >= 49 ? 4200 : 6500, t);
            gain.gain.setValueAtTime(velGain * (pitch >= 49 ? 0.22 : 0.18), t);
            gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
            noise.connect(hp);
            hp.connect(gain);
            voice.oscs.push(noise);
            voice.nodes.push(hp);
            noise.start(t);
            cleanupAfter(noise, t + dur + 0.03);
        } else {
            // Toms / Rim / Cowbell
            const baseFreq = 85 + clamp(pitch - 40, 0, 24) * 14;
            const osc = ctx.createOscillator();
            osc.type = pitch === 56 ? "square" : "triangle";
            osc.frequency.setValueAtTime(baseFreq * 1.35, t);
            osc.frequency.exponentialRampToValueAtTime(baseFreq, t + 0.09);
            gain.gain.setValueAtTime(velGain * 0.34, t);
            gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
            osc.connect(gain);
            voice.oscs.push(osc);
            osc.start(t);
            cleanupAfter(osc, t + 0.22);
        }
    }

    stopAll() {
        const now = this.ctx ? this.ctx.currentTime : 0;
        for (const voice of Array.from(this.activeVoices)) {
            try {
                voice.voiceGain.gain.cancelScheduledValues(now);
                voice.voiceGain.gain.setTargetAtTime(0.0001, now, 0.012);
            } catch (_) {}
            for (const o of voice.oscs) {
                try { o.stop(now + 0.04); } catch (_) {}
            }
        }
        this.activeVoices.clear();
    }

    close() {
        this.stopAll();
        if (this.ctx) {
            try { this.ctx.close(); } catch (_) {}
            this.ctx = null;
        }
    }
}

// ============================================================================
// Main Viewer Plugin
// ============================================================================

async function mount(root, api) {
    const style = document.createElement("style");
    style.textContent = `
        .midi-shell {
            display: flex;
            flex-direction: column;
            width: 100%;
            height: 100%;
            background: var(--bg-main);
            color: var(--fg);
            font-family: var(--font-sans);
            overflow: hidden;
            user-select: none;
            outline: none;
        }
        .midi-toolbar {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 7px 12px;
            background: var(--bg-panel);
            border-bottom: 1px solid var(--border);
            flex-shrink: 0;
            flex-wrap: wrap;
        }
        .midi-group {
            display: inline-flex;
            align-items: center;
            gap: 5px;
        }
        .midi-sep {
            width: 1px;
            height: 18px;
            background: var(--border);
            margin: 0 2px;
            flex-shrink: 0;
        }
        .midi-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 4px;
            height: 27px;
            padding: 0 9px;
            border-radius: 5px;
            border: 1px solid var(--border);
            background: var(--bg-input);
            color: var(--fg);
            font-size: 12px;
            font-family: var(--font-sans);
            cursor: pointer;
            white-space: nowrap;
            transition: border-color 0.12s, background 0.12s, color 0.12s;
        }
        .midi-btn:hover:not(:disabled) {
            border-color: var(--primary);
            color: var(--primary-text, var(--primary));
        }
        .midi-btn:disabled {
            opacity: 0.42;
            cursor: default;
        }
        .midi-btn.primary {
            background: var(--primary);
            border-color: var(--primary);
            color: var(--on-accent, #ffffff);
            font-weight: 600;
            min-width: 72px;
        }
        .midi-btn.primary:hover:not(:disabled) {
            filter: brightness(1.08);
            color: var(--on-accent, #ffffff);
        }
        .midi-btn.active {
            border-color: var(--primary);
            color: var(--primary-text, var(--primary));
            background: rgba(var(--primary-rgb, 56, 189, 248), 0.15);
        }
        .midi-btn.icon-only {
            width: 27px;
            padding: 0;
        }
        .midi-input-num {
            width: 56px;
            height: 27px;
            padding: 0 6px;
            border-radius: 5px;
            border: 1px solid var(--border);
            background: var(--bg-input);
            color: var(--fg);
            font-family: var(--font-mono);
            font-size: 12px;
            text-align: center;
            outline: none;
        }
        .midi-input-num:focus {
            border-color: var(--primary);
        }
        .midi-select {
            height: 27px;
            padding: 0 7px;
            border-radius: 5px;
            border: 1px solid var(--border);
            background: var(--bg-input);
            color: var(--fg);
            font-size: 12px;
            outline: none;
            cursor: pointer;
        }
        .midi-select:focus {
            border-color: var(--primary);
        }
        .midi-label {
            font-size: 11px;
            color: var(--dim);
            font-family: var(--font-mono);
            white-space: nowrap;
        }
        .midi-clock {
            font-size: 12px;
            font-family: var(--font-mono);
            color: var(--fg);
            background: var(--bg-input);
            border: 1px solid var(--border);
            border-radius: 5px;
            padding: 3px 8px;
            min-width: 112px;
            text-align: center;
        }
        .midi-viz-wrap {
            height: 112px;
            flex-shrink: 0;
            position: relative;
            background: var(--bg-canvas, var(--bg-main));
            border-bottom: 1px solid var(--border);
            overflow: hidden;
        }
        .midi-viz-wrap.hidden {
            display: none;
        }
        .midi-viz-canvas {
            display: block;
            width: 100%;
            height: 100%;
        }
        .midi-viz-badge {
            position: absolute;
            top: 6px;
            right: 10px;
            font-size: 10px;
            font-family: var(--font-mono);
            color: var(--dim);
            background: rgba(0, 0, 0, 0.25);
            padding: 2px 6px;
            border-radius: 4px;
            pointer-events: none;
        }
        .midi-workspace {
            display: flex;
            flex: 1;
            min-height: 0;
            overflow: hidden;
        }
        .midi-sidebar {
            width: 224px;
            flex-shrink: 0;
            background: var(--bg-panel);
            border-right: 1px solid var(--border);
            display: flex;
            flex-direction: column;
            min-height: 0;
        }
        .midi-sidebar.collapsed {
            display: none;
        }
        .midi-sidebar-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 7px 10px;
            border-bottom: 1px solid var(--border);
            font-size: 11px;
            font-weight: 600;
            color: var(--dim);
            text-transform: uppercase;
            letter-spacing: 0.04em;
        }
        .midi-track-list {
            flex: 1;
            overflow-y: auto;
            padding: 6px;
            display: flex;
            flex-direction: column;
            gap: 6px;
        }
        .midi-track-card {
            border-radius: 6px;
            border: 1px solid var(--border);
            background: var(--bg-card, var(--bg-main));
            padding: 7px 8px;
            cursor: pointer;
            display: flex;
            flex-direction: column;
            gap: 6px;
            transition: border-color 0.12s, background 0.12s;
        }
        .midi-track-card:hover {
            border-color: var(--border-highlight, var(--primary));
        }
        .midi-track-card.selected {
            border-color: var(--primary);
            box-shadow: inset 3px 0 0 var(--primary);
        }
        .midi-track-top {
            display: flex;
            align-items: center;
            gap: 6px;
            min-width: 0;
        }
        .midi-track-dot {
            width: 10px;
            height: 10px;
            border-radius: 50%;
            flex-shrink: 0;
        }
        .midi-track-name {
            flex: 1;
            font-size: 12px;
            font-weight: 600;
            color: var(--fg);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .midi-track-count {
            font-size: 10px;
            font-family: var(--font-mono);
            color: var(--dim);
            flex-shrink: 0;
        }
        .midi-track-controls {
            display: flex;
            align-items: center;
            gap: 4px;
        }
        .midi-mini-btn {
            height: 21px;
            min-width: 22px;
            padding: 0 5px;
            border-radius: 4px;
            border: 1px solid var(--border);
            background: var(--bg-input);
            color: var(--dim);
            font-size: 10px;
            font-family: var(--font-mono);
            font-weight: 600;
            cursor: pointer;
        }
        .midi-mini-btn:hover {
            color: var(--fg);
            border-color: var(--primary);
        }
        .midi-mini-btn.mute-on {
            background: var(--red, #ef4444);
            border-color: var(--red, #ef4444);
            color: #ffffff;
        }
        .midi-mini-btn.solo-on {
            background: var(--yellow, #eab308);
            border-color: var(--yellow, #eab308);
            color: #111827;
        }
        .midi-track-inst {
            flex: 1;
            min-width: 0;
            height: 21px;
            padding: 0 4px;
            border-radius: 4px;
            border: 1px solid var(--border);
            background: var(--bg-input);
            color: var(--fg);
            font-size: 10px;
            outline: none;
        }
        .midi-editor-col {
            flex: 1;
            min-width: 0;
            display: flex;
            flex-direction: column;
            overflow: hidden;
        }
        .midi-roll-scroll {
            flex: 1;
            overflow: auto;
            position: relative;
            background: var(--bg-main);
        }
        .midi-roll-spacer {
            position: relative;
        }
        .midi-roll-canvas {
            position: sticky;
            top: 0;
            left: 0;
            display: block;
            cursor: crosshair;
        }
        .midi-vel-wrap {
            height: 64px;
            flex-shrink: 0;
            border-top: 1px solid var(--border);
            background: var(--bg-panel);
            position: relative;
            overflow: hidden;
        }
        .midi-vel-wrap.hidden {
            display: none;
        }
        .midi-vel-canvas {
            display: block;
            width: 100%;
            height: 100%;
            cursor: ns-resize;
        }
        .midi-statusbar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            padding: 4px 12px;
            background: var(--bg-panel);
            border-top: 1px solid var(--border);
            font-size: 11px;
            font-family: var(--font-mono);
            color: var(--dim);
            flex-shrink: 0;
            flex-wrap: wrap;
        }
        .midi-ro-pill {
            color: var(--yellow, #eab308);
            font-weight: 600;
        }
        .midi-error-box {
            padding: 28px;
            text-align: center;
            color: var(--red, #ef4444);
            font-size: 13px;
        }
    `;
    document.head.appendChild(style);

    let settings = (await api.getAllSettings()) || {};
    let project = createEmptyProject(settings.defaultBpm);
    let selectedTrackIdx = 0;
    let selectedNoteIds = new Set();
    let clipboardNotes = [];

    const synth = new MidiSynthEngine();

    // Editor & view state
    const PIANO_W = 58;
    const RULER_H = 26;
    const MIN_PITCH = 0;
    const MAX_PITCH = 127;
    const TOTAL_PITCHES = MAX_PITCH - MIN_PITCH + 1;

    let pxPerBeat = 72;
    let rowHeight = 16;
    let gridMode = settings.defaultGrid || "1/16";
    let toolMode = "draw"; // "draw" | "select" | "erase"
    let vizMode = settings.visualizerMode || "spectrum";
    let showVelocity = settings.showVelocityLane !== false;
    let sidebarOpen = true;
    let isLooping = true;
    let metronomeOn = false;
    let isDirty = false;
    let isSaving = false;
    let lastNoteDurationTicks = 240;

    // Undo / Redo stacks
    const MAX_HISTORY = 60;
    let undoStack = [];
    let redoStack = [];

    // Playback state
    let isPlaying = false;
    let playheadTick = 0;
    let playStartCtxTime = 0;
    let playStartTick = 0;
    let scheduledUntilTick = 0;
    let lastMetronomeBeat = -1;
    let schedulerTimer = 0;
    let rafId = 0;
    let destroyed = false;

    // Interaction state
    let dragState = null;
    let hoverHint = "";
    let lastActionsSig = "";

    // Cached theme palette for Canvas rendering
    let palette = {};
    function refreshPalette() {
        const cs = getComputedStyle(document.documentElement);
        const get = (v, fb) => (cs.getPropertyValue(v) || "").trim() || fb;
        const isLight = document.documentElement.classList.contains("theme-light");
        palette = {
            isLight,
            bgMain: get("--bg-main", isLight ? "#f8fafc" : "#11131a"),
            bgPanel: get("--bg-panel", isLight ? "#eef2f6" : "#171a24"),
            bgCard: get("--bg-card", isLight ? "#ffffff" : "#1c202d"),
            bgCanvas: get("--bg-canvas", isLight ? "#f1f5f9" : "#0d1017"),
            border: get("--border", isLight ? "#cbd5e1" : "#2a3042"),
            fg: get("--fg", isLight ? "#0f172a" : "#e2e8f0"),
            dim: get("--dim", isLight ? "#64748b" : "#94a3b8"),
            primary: get("--primary", "#38bdf8"),
            rowWhite: isLight ? "#ffffff" : "#151923",
            rowBlack: isLight ? "#f1f5f9" : "#10131b",
            gridBar: isLight ? "rgba(15,23,42,0.22)" : "rgba(255,255,255,0.18)",
            gridBeat: isLight ? "rgba(15,23,42,0.10)" : "rgba(255,255,255,0.08)",
            gridSub: isLight ? "rgba(15,23,42,0.045)" : "rgba(255,255,255,0.035)",
            keyWhite: isLight ? "#ffffff" : "#e2e8f0",
            keyWhiteBorder: isLight ? "#cbd5e1" : "#94a3b8",
            keyBlack: isLight ? "#1e293b" : "#111827",
            keyLabel: isLight ? "#475569" : "#334155"
        };
    }
    refreshPalette();

    // ========================================================================
    // Build DOM
    // ========================================================================
    const shell = document.createElement("div");
    shell.className = "midi-shell";
    shell.tabIndex = 0;

    // Toolbar
    const toolbar = document.createElement("div");
    toolbar.className = "midi-toolbar";

    const transportGrp = document.createElement("div");
    transportGrp.className = "midi-group";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "midi-btn primary";
    playBtn.textContent = "Play";
    playBtn.title = "Play / Pause (Space)";

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "midi-btn icon-only";
    stopBtn.textContent = "■";
    stopBtn.title = "Stop and return to bar 1";

    const loopBtn = document.createElement("button");
    loopBtn.type = "button";
    loopBtn.className = "midi-btn active";
    loopBtn.textContent = "Loop";
    loopBtn.title = "Loop playback";

    const metroBtn = document.createElement("button");
    metroBtn.type = "button";
    metroBtn.className = "midi-btn";
    metroBtn.textContent = "Click";
    metroBtn.title = "Toggle metronome click";

    const clockEl = document.createElement("div");
    clockEl.className = "midi-clock";
    clockEl.textContent = "1.1 | 0:00.0";

    transportGrp.append(playBtn, stopBtn, loopBtn, metroBtn, clockEl);

    const sep1 = document.createElement("div");
    sep1.className = "midi-sep";

    const tempoGrp = document.createElement("div");
    tempoGrp.className = "midi-group";
    const bpmLabel = document.createElement("span");
    bpmLabel.className = "midi-label";
    bpmLabel.textContent = "BPM";
    const bpmInput = document.createElement("input");
    bpmInput.type = "number";
    bpmInput.className = "midi-input-num";
    bpmInput.min = "30";
    bpmInput.max = "300";
    bpmInput.value = String(project.bpm);
    bpmInput.title = "Master tempo (BPM)";

    const gridLabel = document.createElement("span");
    gridLabel.className = "midi-label";
    gridLabel.textContent = "Grid";
    const gridSelect = document.createElement("select");
    gridSelect.className = "midi-select";
    gridSelect.title = "Snap quantization grid";
    for (const g of ["1/4", "1/8", "1/16", "1/32", "1/8T", "free"]) {
        const opt = document.createElement("option");
        opt.value = g;
        opt.textContent = g === "free" ? "Free" : g;
        gridSelect.appendChild(opt);
    }
    gridSelect.value = gridMode;
    tempoGrp.append(bpmLabel, bpmInput, gridLabel, gridSelect);

    const sep2 = document.createElement("div");
    sep2.className = "midi-sep";

    const toolGrp = document.createElement("div");
    toolGrp.className = "midi-group";
    const drawToolBtn = document.createElement("button");
    drawToolBtn.type = "button";
    drawToolBtn.className = "midi-btn active";
    drawToolBtn.textContent = "Draw";
    drawToolBtn.title = "Click empty to add note, drag to move/resize, right-click to delete (1)";

    const selectToolBtn = document.createElement("button");
    selectToolBtn.type = "button";
    selectToolBtn.className = "midi-btn";
    selectToolBtn.textContent = "Select";
    selectToolBtn.title = "Drag to box-select multiple notes (2)";

    const eraseToolBtn = document.createElement("button");
    eraseToolBtn.type = "button";
    eraseToolBtn.className = "midi-btn";
    eraseToolBtn.textContent = "Erase";
    eraseToolBtn.title = "Click or drag across notes to erase (3)";

    toolGrp.append(drawToolBtn, selectToolBtn, eraseToolBtn);

    const sep3 = document.createElement("div");
    sep3.className = "midi-sep";

    const viewGrp = document.createElement("div");
    viewGrp.className = "midi-group";
    const tracksBtn = document.createElement("button");
    tracksBtn.type = "button";
    tracksBtn.className = "midi-btn active";
    tracksBtn.textContent = "Tracks";
    tracksBtn.title = "Toggle tracks sidebar";

    const vizSelect = document.createElement("select");
    vizSelect.className = "midi-select";
    vizSelect.title = "Visualizer mode";
    for (const [val, label] of [
        ["spectrum", "Viz: Spectrum"],
        ["waveform", "Viz: Wave"],
        ["falling", "Viz: Falling"],
        ["off", "Viz: Off"]
    ]) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = label;
        vizSelect.appendChild(opt);
    }
    vizSelect.value = vizMode;

    const velBtn = document.createElement("button");
    velBtn.type = "button";
    velBtn.className = "midi-btn" + (showVelocity ? " active" : "");
    velBtn.textContent = "Vel";
    velBtn.title = "Toggle velocity lane";

    const zoomOutBtn = document.createElement("button");
    zoomOutBtn.type = "button";
    zoomOutBtn.className = "midi-btn icon-only";
    zoomOutBtn.textContent = "−";
    zoomOutBtn.title = "Zoom out horizontally (Ctrl+Wheel)";

    const zoomFitBtn = document.createElement("button");
    zoomFitBtn.type = "button";
    zoomFitBtn.className = "midi-btn";
    zoomFitBtn.textContent = "Fit";
    zoomFitBtn.title = "Fit song in viewport";

    const zoomInBtn = document.createElement("button");
    zoomInBtn.type = "button";
    zoomInBtn.className = "midi-btn icon-only";
    zoomInBtn.textContent = "+";
    zoomInBtn.title = "Zoom in horizontally (Ctrl+Wheel)";

    viewGrp.append(tracksBtn, vizSelect, velBtn, zoomOutBtn, zoomFitBtn, zoomInBtn);

    toolbar.append(transportGrp, sep1, tempoGrp, sep2, toolGrp, sep3, viewGrp);

    // Visualizer strip
    const vizWrap = document.createElement("div");
    vizWrap.className = "midi-viz-wrap" + (vizMode === "off" ? " hidden" : "");
    const vizCanvas = document.createElement("canvas");
    vizCanvas.className = "midi-viz-canvas";
    const vizBadge = document.createElement("div");
    vizBadge.className = "midi-viz-badge";
    vizWrap.append(vizCanvas, vizBadge);

    // Workspace (Sidebar + Piano Roll + Velocity Lane)
    const workspace = document.createElement("div");
    workspace.className = "midi-workspace";

    const sidebar = document.createElement("div");
    sidebar.className = "midi-sidebar";
    const sideHead = document.createElement("div");
    sideHead.className = "midi-sidebar-head";
    const sideTitle = document.createElement("span");
    sideTitle.textContent = "Tracks";
    const addTrackBtn = document.createElement("button");
    addTrackBtn.type = "button";
    addTrackBtn.className = "midi-mini-btn";
    addTrackBtn.textContent = "+ Add";
    addTrackBtn.title = "Add new MIDI track";
    sideHead.append(sideTitle, addTrackBtn);

    const trackListEl = document.createElement("div");
    trackListEl.className = "midi-track-list";
    sidebar.append(sideHead, trackListEl);

    const editorCol = document.createElement("div");
    editorCol.className = "midi-editor-col";

    const rollScroll = document.createElement("div");
    rollScroll.className = "midi-roll-scroll";
    const rollSpacer = document.createElement("div");
    rollSpacer.className = "midi-roll-spacer";
    const rollCanvas = document.createElement("canvas");
    rollCanvas.className = "midi-roll-canvas";
    rollSpacer.appendChild(rollCanvas);
    rollScroll.appendChild(rollSpacer);

    const velWrap = document.createElement("div");
    velWrap.className = "midi-vel-wrap" + (showVelocity ? "" : " hidden");
    const velCanvas = document.createElement("canvas");
    velCanvas.className = "midi-vel-canvas";
    velWrap.appendChild(velCanvas);

    editorCol.append(rollScroll, velWrap);
    workspace.append(sidebar, editorCol);

    // Status bar
    const statusBar = document.createElement("div");
    statusBar.className = "midi-statusbar";
    const statusLeft = document.createElement("span");
    const statusRight = document.createElement("span");
    statusBar.append(statusLeft, statusRight);

    shell.append(toolbar, vizWrap, workspace, statusBar);
    root.innerHTML = "";
    root.appendChild(shell);

    // ========================================================================
    // Helpers & Derived Timing
    // ========================================================================

    function getActiveTrack() {
        if (!project.tracks.length) return null;
        selectedTrackIdx = clamp(selectedTrackIdx, 0, project.tracks.length - 1);
        return project.tracks[selectedTrackIdx];
    }

    function getTicksPerMeasure() {
        return Math.round(project.ppq * project.timeSigNum * (4 / project.timeSigDen));
    }

    function getSnapTicks() {
        const ppq = project.ppq;
        if (gridMode === "1/4") return ppq;
        if (gridMode === "1/8") return Math.max(1, Math.round(ppq / 2));
        if (gridMode === "1/16") return Math.max(1, Math.round(ppq / 4));
        if (gridMode === "1/32") return Math.max(1, Math.round(ppq / 8));
        if (gridMode === "1/8T") return Math.max(1, Math.round(ppq / 3));
        return 1;
    }

    function snapTick(tick, mode = "round") {
        const snap = getSnapTicks();
        if (snap <= 1) return Math.max(0, Math.round(tick));
        if (mode === "floor") return Math.max(0, Math.floor(tick / snap) * snap);
        return Math.max(0, Math.round(tick / snap) * snap);
    }

    function ticksPerSecond() {
        return (project.bpm / 60) * project.ppq;
    }

    function tickToSec(tick) {
        return tick / ticksPerSecond();
    }

    function getSongLengthTicks() {
        const mTicks = getTicksPerMeasure();
        let maxEnd = mTicks * 4;
        for (const tr of project.tracks) {
            for (const n of tr.notes) {
                const end = n.startTick + n.durationTicks;
                if (end > maxEnd) maxEnd = end;
            }
        }
        return Math.ceil(maxEnd / mTicks) * mTicks;
    }

    function getTimelineTotalTicks() {
        return getSongLengthTicks() + getTicksPerMeasure() * 4;
    }

    function getPxPerTick() {
        return pxPerBeat / project.ppq;
    }

    function isTrackAudible(track) {
        if (track.muted) return false;
        const anySolo = project.tracks.some(t => t.solo);
        if (anySolo && !track.solo) return false;
        return true;
    }

    function totalNoteCount() {
        let count = 0;
        for (const t of project.tracks) count += t.notes.length;
        return count;
    }

    // ========================================================================
    // Undo / Redo & Dirty State
    // ========================================================================

    function cloneProjectState() {
        return {
            ppq: project.ppq,
            bpm: project.bpm,
            timeSigNum: project.timeSigNum,
            timeSigDen: project.timeSigDen,
            selectedTrackIdx,
            tracks: project.tracks.map(t => ({
                ...t,
                notes: t.notes.map(n => ({ ...n }))
            }))
        };
    }

    function pushUndoSnapshot() {
        if (api.file.readOnly) return;
        undoStack.push(cloneProjectState());
        if (undoStack.length > MAX_HISTORY) undoStack.shift();
        redoStack = [];
    }

    function restoreSnapshot(snap) {
        project.ppq = snap.ppq;
        project.bpm = snap.bpm;
        project.timeSigNum = snap.timeSigNum;
        project.timeSigDen = snap.timeSigDen;
        project.tracks = snap.tracks.map(t => ({
            ...t,
            notes: t.notes.map(n => ({ ...n }))
        }));
        selectedTrackIdx = clamp(snap.selectedTrackIdx, 0, Math.max(0, project.tracks.length - 1));
        selectedNoteIds.clear();
        bpmInput.value = String(project.bpm);
        markDirty();
        renderTrackSidebar();
        syncCanvasLayout();
        drawAll();
    }

    function undo() {
        if (api.file.readOnly || undoStack.length === 0) return;
        redoStack.push(cloneProjectState());
        const prev = undoStack.pop();
        restoreSnapshot(prev);
        api.showToast("Undo", "info");
    }

    function redo() {
        if (api.file.readOnly || redoStack.length === 0) return;
        undoStack.push(cloneProjectState());
        const next = redoStack.pop();
        restoreSnapshot(next);
        api.showToast("Redo", "info");
    }

    function markDirty() {
        if (api.file.readOnly) return;
        if (!isDirty) {
            isDirty = true;
            if (typeof api.setDirty === "function") {
                api.setDirty(true).catch(() => {});
            }
        }
        updateStatusText();
        updateDocActions();
    }

    async function saveToHost() {
        if (api.file.readOnly) {
            api.showToast("Workspace is read-only.", "error");
            return;
        }
        if (isSaving) return;
        isSaving = true;
        try {
            const encoded = encodeMidiProject(project);
            await api.writeFile(encoded);
            isDirty = false;
            if (typeof api.setDirty === "function") {
                await api.setDirty(false);
            }
            updateStatusText();
            updateDocActions(true);
            api.showToast(`Saved ${api.file.name} (${project.tracks.length} tracks, ${totalNoteCount()} notes)`, "success");
        } catch (err) {
            api.showToast("Save failed: " + (err.message || err), "error");
        } finally {
            isSaving = false;
        }
    }

    // ========================================================================
    // Doc-Bar Actions & Status
    // ========================================================================

    function updateDocActions(force = false) {
        const sig = `${isPlaying}|${vizMode}|${api.file.readOnly}|${undoStack.length > 0}`;
        if (!force && sig === lastActionsSig) return;
        lastActionsSig = sig;
        const actions = [
            {
                id: "play_toggle",
                label: isPlaying ? "Pause" : "Play",
                icon: isPlaying ? "pause" : "play_arrow",
                active: isPlaying,
                title: "Play or pause MIDI playback (Space)"
            },
            {
                id: "viz_cycle",
                label: vizMode === "off" ? "Visualizer" : `Viz: ${vizMode}`,
                icon: "graphic_eq",
                active: vizMode !== "off",
                title: "Cycle visualizer mode"
            },
            {
                id: "fit_view",
                label: "Fit View",
                icon: "fit_screen",
                title: "Fit song into piano roll viewport"
            }
        ];
        if (!api.file.readOnly) {
            actions.push({
                id: "undo_action",
                label: "Undo",
                icon: "undo",
                title: "Undo last edit (Ctrl+Z)"
            });
        }
        api.setActions(actions);
    }

    function updateStatusText() {
        const tr = getActiveTrack();
        const activeInfo = tr
            ? `Track: ${tr.name} (${tr.channel === 9 ? "Ch 10 Drums" : `Ch ${tr.channel + 1}`})`
            : "No tracks";
        const selInfo = selectedNoteIds.size > 0 ? ` | Selected: ${selectedNoteIds.size}` : "";
        const hintInfo = hoverHint ? ` | ${hoverHint}` : "";
        statusLeft.textContent = `${activeInfo} | ${totalNoteCount()} notes | ${project.timeSigNum}/${project.timeSigDen}${selInfo}${hintInfo}`;

        statusRight.textContent = "";
        if (api.file.readOnly) {
            const ro = document.createElement("span");
            ro.className = "midi-ro-pill";
            ro.textContent = "READ-ONLY  ";
            statusRight.appendChild(ro);
        }
        const tip = document.createElement("span");
        tip.textContent = api.file.readOnly
            ? "Space: Play | Ctrl+Wheel: Zoom"
            : "Click: Add | Drag: Move/Resize | Right-click: Delete | Ctrl+Wheel: Zoom | Ctrl+S: Save";
        statusRight.appendChild(tip);
    }

    function updateClockUI() {
        const mTicks = getTicksPerMeasure();
        const bar = Math.floor(playheadTick / mTicks) + 1;
        const beat = Math.floor((playheadTick % mTicks) / project.ppq) + 1;
        clockEl.textContent = `${bar}.${beat} | ${formatClock(tickToSec(playheadTick))}`;
    }

    // ========================================================================
    // Track Sidebar UI
    // ========================================================================

    function renderTrackSidebar() {
        trackListEl.innerHTML = "";
        addTrackBtn.disabled = !!api.file.readOnly;

        project.tracks.forEach((tr, idx) => {
            const card = document.createElement("div");
            card.className = "midi-track-card" + (idx === selectedTrackIdx ? " selected" : "");
            card.addEventListener("click", () => {
                if (selectedTrackIdx !== idx) {
                    selectedTrackIdx = idx;
                    selectedNoteIds.clear();
                    renderTrackSidebar();
                    updateStatusText();
                    drawAll();
                }
            });

            const top = document.createElement("div");
            top.className = "midi-track-top";

            const dot = document.createElement("span");
            dot.className = "midi-track-dot";
            dot.style.background = tr.color;

            const nameEl = document.createElement("span");
            nameEl.className = "midi-track-name";
            nameEl.textContent = tr.name;
            nameEl.title = api.file.readOnly ? tr.name : `${tr.name} (double-click to rename)`;
            nameEl.addEventListener("dblclick", (e) => {
                if (api.file.readOnly) return;
                e.stopPropagation();
                const input = document.createElement("input");
                input.type = "text";
                input.value = tr.name;
                input.style.cssText = "width:100%;font-size:12px;background:var(--bg-input);color:var(--fg);border:1px solid var(--primary);border-radius:3px;padding:1px 4px;outline:none;";
                nameEl.replaceWith(input);
                input.focus();
                input.select();
                let finished = false;
                const finish = (commit) => {
                    if (finished) return;
                    finished = true;
                    const next = input.value.trim();
                    if (commit && next && next !== tr.name) {
                        pushUndoSnapshot();
                        tr.name = next;
                        markDirty();
                    }
                    renderTrackSidebar();
                    updateStatusText();
                };
                input.addEventListener("blur", () => finish(true));
                input.addEventListener("keydown", (ke) => {
                    if (ke.key === "Enter") { ke.preventDefault(); finish(true); }
                    else if (ke.key === "Escape") { ke.preventDefault(); finish(false); }
                });
            });

            const countEl = document.createElement("span");
            countEl.className = "midi-track-count";
            countEl.textContent = `${tr.notes.length}n`;

            top.append(dot, nameEl, countEl);

            const ctrls = document.createElement("div");
            ctrls.className = "midi-track-controls";

            const muteBtn = document.createElement("button");
            muteBtn.type = "button";
            muteBtn.className = "midi-mini-btn" + (tr.muted ? " mute-on" : "");
            muteBtn.textContent = "M";
            muteBtn.title = "Mute track";
            muteBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                tr.muted = !tr.muted;
                renderTrackSidebar();
                drawAll();
            });

            const soloBtn = document.createElement("button");
            soloBtn.type = "button";
            soloBtn.className = "midi-mini-btn" + (tr.solo ? " solo-on" : "");
            soloBtn.textContent = "S";
            soloBtn.title = "Solo track";
            soloBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                tr.solo = !tr.solo;
                renderTrackSidebar();
                drawAll();
            });

            const instSel = document.createElement("select");
            instSel.className = "midi-track-inst";
            instSel.disabled = !!api.file.readOnly;
            instSel.title = "Track instrument";

            const drumOpt = document.createElement("option");
            drumOpt.value = "drums";
            drumOpt.textContent = "GM Drum Kit (Ch 10)";
            instSel.appendChild(drumOpt);

            let matchedPreset = tr.channel === 9;
            for (const preset of GM_PRESETS) {
                const opt = document.createElement("option");
                opt.value = String(preset.program);
                opt.textContent = preset.name;
                if (tr.channel !== 9 && preset.program === tr.program) matchedPreset = true;
                instSel.appendChild(opt);
            }
            if (!matchedPreset) {
                const customOpt = document.createElement("option");
                customOpt.value = String(tr.program);
                customOpt.textContent = getProgramLabel(tr.program, tr.channel);
                instSel.appendChild(customOpt);
            }
            instSel.value = tr.channel === 9 ? "drums" : String(tr.program);
            instSel.addEventListener("click", (e) => e.stopPropagation());
            instSel.addEventListener("change", (e) => {
                e.stopPropagation();
                if (api.file.readOnly) return;
                pushUndoSnapshot();
                if (instSel.value === "drums") {
                    tr.channel = 9;
                    tr.program = 0;
                } else {
                    if (tr.channel === 9) tr.channel = findFreeChannel();
                    tr.program = Number(instSel.value) || 0;
                }
                markDirty();
                renderTrackSidebar();
                drawAll();
            });

            ctrls.append(muteBtn, soloBtn, instSel);

            if (!api.file.readOnly && project.tracks.length > 1) {
                const delBtn = document.createElement("button");
                delBtn.type = "button";
                delBtn.className = "midi-mini-btn";
                delBtn.textContent = "×";
                delBtn.title = "Delete track";
                delBtn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    pushUndoSnapshot();
                    project.tracks.splice(idx, 1);
                    selectedTrackIdx = clamp(selectedTrackIdx, 0, project.tracks.length - 1);
                    selectedNoteIds.clear();
                    markDirty();
                    renderTrackSidebar();
                    syncCanvasLayout();
                    drawAll();
                });
                ctrls.appendChild(delBtn);
            }

            card.append(top, ctrls);
            trackListEl.appendChild(card);
        });
    }

    function findFreeChannel() {
        const used = new Set(project.tracks.map(t => t.channel));
        for (let ch = 0; ch < 16; ch++) {
            if (ch === 9) continue;
            if (!used.has(ch)) return ch;
        }
        return project.tracks.length % 9;
    }

    function addTrack() {
        if (api.file.readOnly) return;
        pushUndoSnapshot();
        const ch = findFreeChannel();
        const idx = project.tracks.length;
        const preset = GM_PRESETS[idx % GM_PRESETS.length];
        project.tracks.push({
            id: nextUid(),
            name: preset.name.split(" ")[0] + " " + (idx + 1),
            channel: ch,
            program: preset.program,
            color: TRACK_COLORS[idx % TRACK_COLORS.length],
            volume: 0.85,
            muted: false,
            solo: false,
            notes: []
        });
        selectedTrackIdx = project.tracks.length - 1;
        selectedNoteIds.clear();
        markDirty();
        renderTrackSidebar();
        syncCanvasLayout();
        drawAll();
    }

    // ========================================================================
    // Playback Engine (Lookahead Web Audio Scheduler)
    // ========================================================================

    function stopPlayback(resetToStart = false) {
        isPlaying = false;
        if (schedulerTimer) {
            clearInterval(schedulerTimer);
            schedulerTimer = 0;
        }
        synth.stopAll();
        if (resetToStart) {
            playheadTick = 0;
        }
        playBtn.textContent = "Play";
        updateClockUI();
        updateDocActions();
        drawAll();
    }

    function scheduleWindow() {
        if (!isPlaying || !synth.ctx) return;
        const ctx = synth.ctx;
        const tps = ticksPerSecond();
        const songEnd = getSongLengthTicks();
        const lookaheadSec = 0.14;
        const nowTick = playStartTick + (ctx.currentTime - playStartCtxTime) * tps;

        if (nowTick >= songEnd) {
            if (isLooping) {
                playStartTick = 0;
                playStartCtxTime = ctx.currentTime;
                playheadTick = 0;
                scheduledUntilTick = 0;
                lastMetronomeBeat = -1;
            } else {
                stopPlayback(true);
                return;
            }
        }

        const windowStart = Math.max(scheduledUntilTick, playStartTick + (ctx.currentTime - playStartCtxTime) * tps - 2);
        const windowEnd = Math.min(songEnd, playStartTick + (ctx.currentTime - playStartCtxTime + lookaheadSec) * tps);
        if (windowEnd <= windowStart) return;

        // Schedule metronome clicks
        if (metronomeOn) {
            const firstBeat = Math.floor(windowStart / project.ppq);
            const lastBeat = Math.floor(windowEnd / project.ppq);
            const beatsPerBar = Math.max(1, Math.round(getTicksPerMeasure() / project.ppq));
            for (let b = firstBeat; b <= lastBeat; b++) {
                if (b <= lastMetronomeBeat) continue;
                const bTick = b * project.ppq;
                if (bTick >= windowStart && bTick < windowEnd) {
                    const when = playStartCtxTime + (bTick - playStartTick) / tps;
                    synth.playMetronome(when, b % beatsPerBar === 0);
                    lastMetronomeBeat = b;
                }
            }
        }

        // Schedule audible tracks' notes in [windowStart, windowEnd)
        for (const tr of project.tracks) {
            if (!isTrackAudible(tr)) continue;
            for (const n of tr.notes) {
                if (n.startTick >= windowStart && n.startTick < windowEnd) {
                    const when = playStartCtxTime + (n.startTick - playStartTick) / tps;
                    const durSec = Math.max(0.05, n.durationTicks / tps);
                    synth.scheduleNote({
                        pitch: n.pitch,
                        velocity: n.velocity,
                        startTime: when,
                        durationSec: durSec,
                        program: tr.program,
                        channel: tr.channel,
                        trackVolume: tr.volume
                    });
                }
            }
        }

        scheduledUntilTick = windowEnd;
    }

    function startPlayback() {
        const ctx = synth.ensureContext();
        const songEnd = getSongLengthTicks();
        if (playheadTick >= songEnd) playheadTick = 0;

        isPlaying = true;
        playStartTick = playheadTick;
        playStartCtxTime = ctx.currentTime + 0.02;
        scheduledUntilTick = playheadTick;
        lastMetronomeBeat = Math.floor(playheadTick / project.ppq) - 1;

        playBtn.textContent = "Pause";
        updateDocActions();
        scheduleWindow();
        if (schedulerTimer) clearInterval(schedulerTimer);
        schedulerTimer = setInterval(scheduleWindow, 25);
    }

    function togglePlayPause() {
        if (isPlaying) stopPlayback(false);
        else startPlayback();
    }

    function seekToTick(tick) {
        const clamped = clamp(tick, 0, getTimelineTotalTicks());
        playheadTick = clamped;
        if (isPlaying && synth.ctx) {
            synth.stopAll();
            playStartTick = clamped;
            playStartCtxTime = synth.ctx.currentTime + 0.01;
            scheduledUntilTick = clamped;
            lastMetronomeBeat = Math.floor(clamped / project.ppq) - 1;
            scheduleWindow();
        }
        updateClockUI();
        drawAll();
    }

    function auditionPitch(pitch, track = getActiveTrack(), durationSec = 0.25) {
        if (!track) return;
        try {
            const ctx = synth.ensureContext();
            synth.scheduleNote({
                pitch: clamp(pitch, 0, 127),
                velocity: 100,
                startTime: ctx.currentTime,
                durationSec,
                program: track.program,
                channel: track.channel,
                trackVolume: track.volume
            });
        } catch (_) {}
    }

    // ========================================================================
    // Canvas Layout & Sizing
    // ========================================================================

    function syncCanvasLayout() {
        const dpr = window.devicePixelRatio || 1;
        const totalW = Math.max(rollScroll.clientWidth || 600, Math.ceil(PIANO_W + getTimelineTotalTicks() * getPxPerTick() + 120));
        const totalH = Math.max(rollScroll.clientHeight || 300, Math.ceil(RULER_H + TOTAL_PITCHES * rowHeight));
        rollSpacer.style.width = `${totalW}px`;
        rollSpacer.style.height = `${totalH}px`;

        const cw = Math.max(1, rollScroll.clientWidth);
        const ch = Math.max(1, rollScroll.clientHeight);
        rollCanvas.style.width = `${cw}px`;
        rollCanvas.style.height = `${ch}px`;
        if (rollCanvas.width !== Math.floor(cw * dpr) || rollCanvas.height !== Math.floor(ch * dpr)) {
            rollCanvas.width = Math.floor(cw * dpr);
            rollCanvas.height = Math.floor(ch * dpr);
        }

        if (!velWrap.classList.contains("hidden")) {
            const vw = Math.max(1, velWrap.clientWidth);
            const vh = Math.max(1, velWrap.clientHeight);
            if (velCanvas.width !== Math.floor(vw * dpr) || velCanvas.height !== Math.floor(vh * dpr)) {
                velCanvas.width = Math.floor(vw * dpr);
                velCanvas.height = Math.floor(vh * dpr);
            }
        }

        if (!vizWrap.classList.contains("hidden")) {
            const zw = Math.max(1, vizWrap.clientWidth);
            const zh = Math.max(1, vizWrap.clientHeight);
            if (vizCanvas.width !== Math.floor(zw * dpr) || vizCanvas.height !== Math.floor(zh * dpr)) {
                vizCanvas.width = Math.floor(zw * dpr);
                vizCanvas.height = Math.floor(zh * dpr);
            }
        }
    }

    function fitViewToSong() {
        const vw = Math.max(200, (rollScroll.clientWidth || 800) - PIANO_W - 24);
        const songTicks = getSongLengthTicks();
        const beats = Math.max(4, songTicks / project.ppq);
        pxPerBeat = clamp(vw / beats, 18, 220);

        let minP = 127, maxP = 0, any = false;
        for (const tr of project.tracks) {
            for (const n of tr.notes) {
                if (n.pitch < minP) minP = n.pitch;
                if (n.pitch > maxP) maxP = n.pitch;
                any = true;
            }
        }

        syncCanvasLayout();
        rollScroll.scrollLeft = 0;

        const targetPitch = any ? Math.round((minP + maxP) / 2) : 60;
        const targetRow = MAX_PITCH - targetPitch;
        const vh = Math.max(120, (rollScroll.clientHeight || 400) - RULER_H);
        rollScroll.scrollTop = Math.max(0, Math.round(targetRow * rowHeight - vh / 2));
        drawAll();
    }

    // ========================================================================
    // Drawing: Piano Roll, Velocity Lane, & Live Visualizer
    // ========================================================================

    function getActivePitchesAtPlayhead() {
        const active = new Map(); // pitch -> color
        if (!isPlaying && !(dragState && dragState.kind === "pianoKey")) return active;
        if (dragState && dragState.kind === "pianoKey" && typeof dragState.pitch === "number") {
            const tr = getActiveTrack();
            active.set(dragState.pitch, tr ? tr.color : palette.primary);
        }
        if (isPlaying) {
            for (const tr of project.tracks) {
                if (!isTrackAudible(tr)) continue;
                for (const n of tr.notes) {
                    if (playheadTick >= n.startTick && playheadTick < n.startTick + n.durationTicks) {
                        active.set(n.pitch, tr.color);
                    }
                }
            }
        }
        return active;
    }

    function drawPianoRoll() {
        const dpr = window.devicePixelRatio || 1;
        const cw = rollCanvas.width / dpr;
        const ch = rollCanvas.height / dpr;
        if (cw <= 0 || ch <= 0) return;

        const ctx = rollCanvas.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const scrollX = rollScroll.scrollLeft;
        const scrollY = rollScroll.scrollTop;
        const ppt = getPxPerTick();
        const activePitches = getActivePitchesAtPlayhead();
        const activeTrack = getActiveTrack();
        const isDrumTrack = activeTrack && activeTrack.channel === 9;

        // Clear background
        ctx.fillStyle = palette.bgMain;
        ctx.fillRect(0, 0, cw, ch);

        // Clip to grid region
        ctx.save();
        ctx.beginPath();
        ctx.rect(PIANO_W, RULER_H, cw - PIANO_W, ch - RULER_H);
        ctx.clip();

        // Visible pitch rows
        const firstRow = Math.max(0, Math.floor(scrollY / rowHeight));
        const lastRow = Math.min(TOTAL_PITCHES - 1, Math.ceil((scrollY + ch - RULER_H) / rowHeight));

        for (let r = firstRow; r <= lastRow; r++) {
            const pitch = MAX_PITCH - r;
            const y = RULER_H + r * rowHeight - scrollY;
            const isBlack = BLACK_KEY_SET.has(pitch % 12);
            ctx.fillStyle = isBlack ? palette.rowBlack : palette.rowWhite;
            ctx.fillRect(PIANO_W, y, cw - PIANO_W, rowHeight);

            if (activePitches.has(pitch)) {
                ctx.fillStyle = hexToRgba(activePitches.get(pitch), 0.12);
                ctx.fillRect(PIANO_W, y, cw - PIANO_W, rowHeight);
            }

            // Horizontal row separator (slightly stronger below C and F)
            ctx.fillStyle = (pitch % 12 === 0) ? palette.gridBeat : palette.gridSub;
            ctx.fillRect(PIANO_W, y + rowHeight - 1, cw - PIANO_W, 1);
        }

        // Vertical grid lines (bars, beats, subdivisions)
        const startTickVis = Math.max(0, scrollX / ppt);
        const endTickVis = (scrollX + cw - PIANO_W) / ppt;
        const mTicks = getTicksPerMeasure();
        const snap = getSnapTicks();
        const drawSubStep = (snap > 1 && snap * ppt >= 8) ? snap : project.ppq;

        const firstStep = Math.floor(startTickVis / drawSubStep) * drawSubStep;
        for (let t = firstStep; t <= endTickVis; t += drawSubStep) {
            const x = Math.round(PIANO_W + t * ppt - scrollX) + 0.5;
            if (x < PIANO_W) continue;
            const isBar = t % mTicks === 0;
            const isBeat = t % project.ppq === 0;
            ctx.strokeStyle = isBar ? palette.gridBar : (isBeat ? palette.gridBeat : palette.gridSub);
            ctx.lineWidth = isBar ? 1.2 : 1;
            ctx.beginPath();
            ctx.moveTo(x, RULER_H);
            ctx.lineTo(x, ch);
            ctx.stroke();
        }

        // Song loop boundary shading
        const songEndTicks = getSongLengthTicks();
        const songEndX = PIANO_W + songEndTicks * ppt - scrollX;
        if (songEndX < cw) {
            ctx.fillStyle = palette.isLight ? "rgba(15, 23, 42, 0.045)" : "rgba(0, 0, 0, 0.22)";
            ctx.fillRect(Math.max(PIANO_W, songEndX), RULER_H, cw - Math.max(PIANO_W, songEndX), ch - RULER_H);
            if (songEndX >= PIANO_W) {
                ctx.strokeStyle = palette.primary;
                ctx.setLineDash([4, 4]);
                ctx.beginPath();
                ctx.moveTo(songEndX + 0.5, RULER_H);
                ctx.lineTo(songEndX + 0.5, ch);
                ctx.stroke();
                ctx.setLineDash([]);
            }
        }

        // Draw notes: ghost tracks first, then active track on top
        const drawOrder = project.tracks
            .map((tr, idx) => ({ tr, idx }))
            .sort((a, b) => (a.idx === selectedTrackIdx ? 1 : 0) - (b.idx === selectedTrackIdx ? 1 : 0));

        for (const { tr, idx } of drawOrder) {
            const isActive = idx === selectedTrackIdx;
            const muted = !isTrackAudible(tr);
            for (const n of tr.notes) {
                const nEnd = n.startTick + n.durationTicks;
                if (nEnd < startTickVis || n.startTick > endTickVis) continue;
                const row = MAX_PITCH - n.pitch;
                const y = RULER_H + row * rowHeight - scrollY;
                if (y + rowHeight < RULER_H || y > ch) continue;

                const x = PIANO_W + n.startTick * ppt - scrollX;
                const w = Math.max(5, n.durationTicks * ppt);
                const h = Math.max(4, rowHeight - 2);
                const selected = isActive && selectedNoteIds.has(n.id);
                const sounding = isPlaying && !muted && playheadTick >= n.startTick && playheadTick < nEnd;

                const velRatio = 0.45 + (n.velocity / 127) * 0.55;
                let alpha = isActive ? velRatio : 0.26;
                if (muted) alpha *= 0.4;
                if (sounding) alpha = 1;

                ctx.fillStyle = hexToRgba(tr.color, alpha);
                ctx.beginPath();
                if (typeof ctx.roundRect === "function") {
                    ctx.roundRect(x + 0.5, y + 1, w - 1, h, 3);
                } else {
                    ctx.rect(x + 0.5, y + 1, w - 1, h);
                }
                ctx.fill();

                if (sounding) {
                    ctx.fillStyle = "rgba(255, 255, 255, 0.28)";
                    ctx.fill();
                }

                if (selected) {
                    ctx.strokeStyle = "#ffffff";
                    ctx.lineWidth = 1.8;
                    ctx.stroke();
                } else if (isActive) {
                    ctx.strokeStyle = palette.isLight ? "rgba(0,0,0,0.28)" : "rgba(0,0,0,0.45)";
                    ctx.lineWidth = 1;
                    ctx.stroke();
                }

                // Pitch label on wide active notes
                if (isActive && w >= 28 && rowHeight >= 13) {
                    ctx.fillStyle = palette.isLight ? "#0f172a" : "#0b0f19";
                    ctx.font = `600 ${Math.min(10, rowHeight - 4)}px monospace`;
                    ctx.textBaseline = "middle";
                    ctx.fillText(pitchToName(n.pitch, tr.channel === 9), x + 4, y + 1 + h / 2, w - 8);
                }
            }
        }

        // Marquee selection box
        if (dragState && dragState.kind === "marquee") {
            const x1 = PIANO_W + Math.min(dragState.startTick, dragState.curTick) * ppt - scrollX;
            const x2 = PIANO_W + Math.max(dragState.startTick, dragState.curTick) * ppt - scrollX;
            const y1 = RULER_H + (MAX_PITCH - Math.max(dragState.startPitch, dragState.curPitch)) * rowHeight - scrollY;
            const y2 = RULER_H + (MAX_PITCH - Math.min(dragState.startPitch, dragState.curPitch) + 1) * rowHeight - scrollY;
            ctx.fillStyle = hexToRgba(palette.primary, 0.16);
            ctx.strokeStyle = palette.primary;
            ctx.lineWidth = 1.2;
            ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
            ctx.strokeRect(x1 + 0.5, y1 + 0.5, x2 - x1, y2 - y1);
        }

        // Playhead vertical line
        const playX = PIANO_W + playheadTick * ppt - scrollX;
        if (playX >= PIANO_W && playX <= cw) {
            ctx.strokeStyle = palette.primary;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(playX, RULER_H);
            ctx.lineTo(playX, ch);
            ctx.stroke();
        }
        ctx.restore();

        // Top Ruler
        ctx.fillStyle = palette.bgPanel;
        ctx.fillRect(PIANO_W, 0, cw - PIANO_W, RULER_H);
        ctx.fillStyle = palette.border;
        ctx.fillRect(0, RULER_H - 1, cw, 1);

        ctx.save();
        ctx.beginPath();
        ctx.rect(PIANO_W, 0, cw - PIANO_W, RULER_H);
        ctx.clip();
        const firstBar = Math.floor(startTickVis / mTicks);
        const lastBar = Math.ceil(endTickVis / mTicks);
        ctx.font = "600 11px monospace";
        ctx.textBaseline = "middle";
        for (let b = Math.max(0, firstBar); b <= lastBar; b++) {
            const t = b * mTicks;
            const x = Math.round(PIANO_W + t * ppt - scrollX);
            ctx.fillStyle = palette.border;
            ctx.fillRect(x, 0, 1, RULER_H);
            ctx.fillStyle = palette.dim;
            ctx.fillText(String(b + 1), x + 5, RULER_H / 2);
        }

        // Playhead handle triangle in ruler
        if (playX >= PIANO_W - 8 && playX <= cw + 8) {
            ctx.fillStyle = palette.primary;
            ctx.beginPath();
            ctx.moveTo(playX - 6, 4);
            ctx.lineTo(playX + 6, 4);
            ctx.lineTo(playX + 6, 13);
            ctx.lineTo(playX, RULER_H - 2);
            ctx.lineTo(playX - 6, 13);
            ctx.closePath();
            ctx.fill();
        }
        ctx.restore();

        // Left Piano Keyboard
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, RULER_H, PIANO_W, ch - RULER_H);
        ctx.clip();
        ctx.fillStyle = palette.bgPanel;
        ctx.fillRect(0, RULER_H, PIANO_W, ch - RULER_H);

        for (let r = firstRow; r <= lastRow; r++) {
            const pitch = MAX_PITCH - r;
            const y = RULER_H + r * rowHeight - scrollY;
            const isBlack = BLACK_KEY_SET.has(pitch % 12);
            const activeColor = activePitches.get(pitch);

            if (activeColor) {
                ctx.fillStyle = activeColor;
            } else {
                ctx.fillStyle = isBlack ? palette.keyBlack : palette.keyWhite;
            }
            ctx.fillRect(0, y, PIANO_W - 1, rowHeight - 0.5);

            ctx.fillStyle = palette.keyWhiteBorder;
            ctx.fillRect(0, y + rowHeight - 1, PIANO_W - 1, 1);

            const showLabel = isDrumTrack
                ? Boolean(DRUM_NAMES[pitch])
                : (pitch % 12 === 0 || rowHeight >= 18);
            if (showLabel) {
                ctx.fillStyle = activeColor
                    ? "#ffffff"
                    : (isBlack ? "#94a3b8" : palette.keyLabel);
                ctx.font = `${pitch % 12 === 0 ? "700" : "500"} ${Math.min(10, Math.max(8, rowHeight - 4))}px monospace`;
                ctx.textBaseline = "middle";
                ctx.fillText(pitchToName(pitch, isDrumTrack), 5, y + rowHeight / 2, PIANO_W - 8);
            }
        }
        ctx.fillStyle = palette.border;
        ctx.fillRect(PIANO_W - 1, RULER_H, 1, ch - RULER_H);
        ctx.restore();

        // Top-left corner cap
        ctx.fillStyle = palette.bgPanel;
        ctx.fillRect(0, 0, PIANO_W, RULER_H);
        ctx.fillStyle = palette.border;
        ctx.fillRect(PIANO_W - 1, 0, 1, RULER_H);
        ctx.fillRect(0, RULER_H - 1, PIANO_W, 1);
        ctx.fillStyle = palette.dim;
        ctx.font = "600 10px monospace";
        ctx.textBaseline = "middle";
        ctx.fillText(isDrumTrack ? "DRUMS" : "KEYS", 8, RULER_H / 2);
    }

    function drawVelocityLane() {
        if (velWrap.classList.contains("hidden")) return;
        const dpr = window.devicePixelRatio || 1;
        const vw = velCanvas.width / dpr;
        const vh = velCanvas.height / dpr;
        if (vw <= 0 || vh <= 0) return;

        const ctx = velCanvas.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const scrollX = rollScroll.scrollLeft;
        const ppt = getPxPerTick();
        const tr = getActiveTrack();

        ctx.fillStyle = palette.bgPanel;
        ctx.fillRect(0, 0, vw, vh);

        // Left label column
        ctx.fillStyle = palette.border;
        ctx.fillRect(PIANO_W - 1, 0, 1, vh);
        ctx.fillStyle = palette.dim;
        ctx.font = "600 10px monospace";
        ctx.textBaseline = "middle";
        ctx.fillText("VEL", 14, vh / 2);

        // Subtle midline
        ctx.fillStyle = palette.gridSub;
        ctx.fillRect(PIANO_W, Math.round(vh * 0.5), vw - PIANO_W, 1);

        ctx.save();
        ctx.beginPath();
        ctx.rect(PIANO_W, 0, vw - PIANO_W, vh);
        ctx.clip();

        if (tr) {
            const startTickVis = Math.max(0, scrollX / ppt);
            const endTickVis = (scrollX + vw - PIANO_W) / ppt;
            const padTop = 8;
            const usableH = vh - padTop - 4;

            for (const n of tr.notes) {
                if (n.startTick + n.durationTicks < startTickVis || n.startTick > endTickVis) continue;
                const x = PIANO_W + n.startTick * ppt - scrollX;
                const barH = Math.max(3, (n.velocity / 127) * usableH);
                const y = vh - 4 - barH;
                const selected = selectedNoteIds.has(n.id);

                ctx.fillStyle = selected ? "#ffffff" : tr.color;
                ctx.fillRect(x, y, 4, barH);
                ctx.beginPath();
                ctx.arc(x + 2, y, selected ? 3.5 : 2.8, 0, Math.PI * 2);
                ctx.fill();
            }
        }

        const playX = PIANO_W + playheadTick * ppt - scrollX;
        if (playX >= PIANO_W && playX <= vw) {
            ctx.strokeStyle = palette.primary;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(playX, 0);
            ctx.lineTo(playX, vh);
            ctx.stroke();
        }
        ctx.restore();
    }

    const freqData = new Uint8Array(512);
    const timeData = new Uint8Array(512);

    function drawMiniKeyboard(ctx, w, yTop, h, activePitches) {
        const minKey = 24; // C1
        const maxKey = 108; // C8
        const whiteKeys = [];
        for (let p = minKey; p <= maxKey; p++) {
            if (!BLACK_KEY_SET.has(p % 12)) whiteKeys.push(p);
        }
        const keyW = w / whiteKeys.length;

        // White keys
        whiteKeys.forEach((p, idx) => {
            const x = idx * keyW;
            const activeCol = activePitches.get(p);
            ctx.fillStyle = activeCol || (palette.isLight ? "#ffffff" : "#cbd5e1");
            ctx.fillRect(x, yTop, keyW - 0.8, h);
            if (activeCol) {
                ctx.fillStyle = hexToRgba(activeCol, 0.35);
                ctx.fillRect(x, yTop - 6, keyW, 6);
            }
        });

        // Black keys
        let wIdx = 0;
        for (let p = minKey; p <= maxKey; p++) {
            if (!BLACK_KEY_SET.has(p % 12)) {
                wIdx++;
            } else {
                const bx = wIdx * keyW - keyW * 0.32;
                const bw = keyW * 0.64;
                const bh = h * 0.62;
                const activeCol = activePitches.get(p);
                ctx.fillStyle = activeCol || "#0f172a";
                ctx.fillRect(bx, yTop, bw, bh);
            }
        }
    }

    function drawVisualizer() {
        if (vizWrap.classList.contains("hidden") || vizMode === "off") return;
        const dpr = window.devicePixelRatio || 1;
        const w = vizCanvas.width / dpr;
        const h = vizCanvas.height / dpr;
        if (w <= 0 || h <= 0) return;

        const ctx = vizCanvas.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const kbH = 26;
        const plotH = Math.max(20, h - kbH);
        const activePitches = getActivePitchesAtPlayhead();

        ctx.fillStyle = palette.bgCanvas;
        ctx.fillRect(0, 0, w, h);

        if (vizMode === "spectrum") {
            vizBadge.textContent = "SPECTRUM";
            const barCount = 64;
            const barW = w / barCount;
            if (synth.analyser) {
                synth.analyser.getByteFrequencyData(freqData);
            } else {
                freqData.fill(0);
            }
            for (let i = 0; i < barCount; i++) {
                // Slight logarithmic frequency mapping so musical fundamentals spread nicely
                const idx = Math.min(freqData.length - 1, Math.floor(Math.pow(i / barCount, 1.45) * (freqData.length * 0.55)));
                const val = freqData[idx] / 255;
                const bh = Math.max(2, val * (plotH - 10));
                const x = i * barW;
                const grad = ctx.createLinearGradient(0, plotH - bh, 0, plotH);
                grad.addColorStop(0, palette.primary);
                grad.addColorStop(1, hexToRgba(palette.primary, 0.25));
                ctx.fillStyle = grad;
                ctx.fillRect(x + 1, plotH - bh, Math.max(1, barW - 2), bh);
            }
            // Pitch glow arcs for currently sounding notes
            for (const [pitch, col] of activePitches.entries()) {
                const ratio = clamp((pitch - 24) / (108 - 24), 0, 1);
                const cx = ratio * w;
                const rad = ctx.createRadialGradient(cx, plotH, 2, cx, plotH, 34);
                rad.addColorStop(0, hexToRgba(col, 0.65));
                rad.addColorStop(1, hexToRgba(col, 0));
                ctx.fillStyle = rad;
                ctx.fillRect(cx - 34, plotH - 34, 68, 34);
            }
        } else if (vizMode === "waveform") {
            vizBadge.textContent = "OSCILLOSCOPE";
            if (synth.analyser) {
                synth.analyser.getByteTimeDomainData(timeData);
            } else {
                timeData.fill(128);
            }
            ctx.strokeStyle = palette.gridBeat;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(0, plotH / 2);
            ctx.lineTo(w, plotH / 2);
            ctx.stroke();

            ctx.strokeStyle = palette.primary;
            ctx.lineWidth = 2;
            ctx.beginPath();
            const slice = w / timeData.length;
            for (let i = 0; i < timeData.length; i++) {
                const v = (timeData[i] - 128) / 128;
                const x = i * slice;
                const y = plotH / 2 + v * (plotH * 0.44);
                if (i === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            }
            ctx.stroke();
        } else if (vizMode === "falling") {
            vizBadge.textContent = "FALLING NOTES";
            const lookaheadTicks = project.ppq * 4;
            const minKey = 24;
            const maxKey = 108;
            for (const tr of project.tracks) {
                if (!isTrackAudible(tr)) continue;
                for (const n of tr.notes) {
                    const relStart = n.startTick - playheadTick;
                    const relEnd = n.startTick + n.durationTicks - playheadTick;
                    if (relEnd < 0 || relStart > lookaheadTicks) continue;
                    const x = clamp((n.pitch - minKey) / (maxKey - minKey), 0, 1) * (w - 8);
                    const yBottom = plotH - (Math.max(0, relStart) / lookaheadTicks) * plotH;
                    const yTop = plotH - (Math.min(lookaheadTicks, relEnd) / lookaheadTicks) * plotH;
                    const bh = Math.max(4, yBottom - yTop);
                    ctx.fillStyle = hexToRgba(tr.color, 0.9);
                    ctx.fillRect(x, yTop, Math.max(6, w / 86), bh);
                }
            }
        }

        drawMiniKeyboard(ctx, w, plotH, kbH, activePitches);
    }

    function drawAll() {
        drawPianoRoll();
        drawVelocityLane();
        drawVisualizer();
    }

    // ========================================================================
    // Animation Loop
    // ========================================================================

    function tickAnimation() {
        if (destroyed) return;
        if (isPlaying && synth.ctx) {
            const tps = ticksPerSecond();
            const songEnd = getSongLengthTicks();
            const rawTick = playStartTick + (synth.ctx.currentTime - playStartCtxTime) * tps;
            if (rawTick >= songEnd) {
                if (isLooping) {
                    playheadTick = rawTick % Math.max(1, songEnd);
                } else {
                    playheadTick = songEnd;
                }
            } else {
                playheadTick = Math.max(0, rawTick);
            }

            if (settings.autoScroll !== false) {
                const playX = playheadTick * getPxPerTick();
                const visW = Math.max(100, rollScroll.clientWidth - PIANO_W);
                if (playX < rollScroll.scrollLeft || playX > rollScroll.scrollLeft + visW - 40) {
                    rollScroll.scrollLeft = Math.max(0, playX - 60);
                }
            }
            updateClockUI();
            drawAll();
        } else if (vizMode !== "off") {
            drawVisualizer();
        }
        rafId = requestAnimationFrame(tickAnimation);
    }

    // ========================================================================
    // Piano Roll Mouse & Editing Interactions
    // ========================================================================

    function eventToRollCoords(e) {
        const rect = rollCanvas.getBoundingClientRect();
        const vx = e.clientX - rect.left;
        const vy = e.clientY - rect.top;
        const worldX = vx - PIANO_W + rollScroll.scrollLeft;
        const worldY = vy - RULER_H + rollScroll.scrollTop;
        const tick = Math.max(0, worldX / getPxPerTick());
        const pitch = clamp(MAX_PITCH - Math.floor(worldY / rowHeight), MIN_PITCH, MAX_PITCH);
        return { vx, vy, worldX, worldY, tick, pitch };
    }

    function hitTestActiveNote(vx, vy) {
        const tr = getActiveTrack();
        if (!tr || vx < PIANO_W || vy < RULER_H) return null;
        const ppt = getPxPerTick();
        const scrollX = rollScroll.scrollLeft;
        const scrollY = rollScroll.scrollTop;
        for (let i = tr.notes.length - 1; i >= 0; i--) {
            const n = tr.notes[i];
            const x = PIANO_W + n.startTick * ppt - scrollX;
            const w = Math.max(6, n.durationTicks * ppt);
            const y = RULER_H + (MAX_PITCH - n.pitch) * rowHeight - scrollY;
            if (vx >= x && vx <= x + w && vy >= y && vy <= y + rowHeight) {
                const nearRight = vx >= x + w - Math.min(8, w * 0.35);
                return { note: n, nearRight };
            }
        }
        return null;
    }

    function deleteNotesByIds(idSet) {
        if (api.file.readOnly || idSet.size === 0) return;
        const tr = getActiveTrack();
        if (!tr) return;
        pushUndoSnapshot();
        tr.notes = tr.notes.filter(n => !idSet.has(n.id));
        for (const id of idSet) selectedNoteIds.delete(id);
        markDirty();
        renderTrackSidebar();
        syncCanvasLayout();
        drawAll();
    }

    rollCanvas.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        if (api.file.readOnly) return;
        const { vx, vy } = eventToRollCoords(e);
        const hit = hitTestActiveNote(vx, vy);
        if (hit) {
            deleteNotesByIds(new Set([hit.note.id]));
        }
    });

    rollCanvas.addEventListener("dblclick", (e) => {
        if (api.file.readOnly) return;
        const { vx, vy } = eventToRollCoords(e);
        const hit = hitTestActiveNote(vx, vy);
        if (hit) {
            deleteNotesByIds(new Set([hit.note.id]));
        }
    });

    rollCanvas.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        shell.focus({ preventScroll: true });
        const coords = eventToRollCoords(e);
        const { vx, vy, tick, pitch } = coords;

        // Top Ruler: seek / scrub
        if (vy < RULER_H && vx >= PIANO_W) {
            dragState = { kind: "scrub" };
            seekToTick(e.shiftKey ? tick : snapTick(tick, "round"));
            return;
        }

        // Left Piano Keyboard: audition keys
        if (vx < PIANO_W && vy >= RULER_H) {
            dragState = { kind: "pianoKey", pitch };
            auditionPitch(pitch);
            drawAll();
            return;
        }

        if (vx < PIANO_W || vy < RULER_H) return;
        const tr = getActiveTrack();
        if (!tr) return;

        const hit = hitTestActiveNote(vx, vy);

        // Erase mode
        if (toolMode === "erase") {
            if (api.file.readOnly) return;
            dragState = { kind: "erase", pushed: false };
            if (hit) {
                pushUndoSnapshot();
                dragState.pushed = true;
                tr.notes = tr.notes.filter(n => n.id !== hit.note.id);
                selectedNoteIds.delete(hit.note.id);
                markDirty();
                renderTrackSidebar();
                drawAll();
            }
            return;
        }

        // Hit an existing note on active track
        if (hit) {
            if (e.shiftKey) {
                if (selectedNoteIds.has(hit.note.id)) selectedNoteIds.delete(hit.note.id);
                else selectedNoteIds.add(hit.note.id);
                updateStatusText();
                drawAll();
                return;
            }
            if (!selectedNoteIds.has(hit.note.id)) {
                selectedNoteIds.clear();
                selectedNoteIds.add(hit.note.id);
            }
            auditionPitch(hit.note.pitch, tr, 0.22);

            if (api.file.readOnly) {
                updateStatusText();
                drawAll();
                return;
            }

            const targets = tr.notes
                .filter(n => selectedNoteIds.has(n.id))
                .map(n => ({
                    note: n,
                    origStart: n.startTick,
                    origDur: n.durationTicks,
                    origPitch: n.pitch
                }));

            if (hit.nearRight) {
                dragState = {
                    kind: "resize",
                    startMouseTick: tick,
                    targets,
                    pushed: false
                };
            } else {
                dragState = {
                    kind: "move",
                    startMouseTick: tick,
                    startMousePitch: pitch,
                    lastAuditionPitch: hit.note.pitch,
                    anchorNote: hit.note,
                    targets,
                    pushed: false
                };
            }
            updateStatusText();
            drawAll();
            return;
        }

        // Empty grid space: Select mode or Shift+drag => Marquee box
        if (toolMode === "select" || e.shiftKey || api.file.readOnly) {
            if (!e.shiftKey) selectedNoteIds.clear();
            dragState = {
                kind: "marquee",
                startTick: tick,
                startPitch: pitch,
                curTick: tick,
                curPitch: pitch,
                additive: e.shiftKey,
                baseSelection: new Set(selectedNoteIds)
            };
            updateStatusText();
            drawAll();
            return;
        }

        // Draw mode on empty space => Create note and allow immediate duration stretch
        pushUndoSnapshot();
        const snappedStart = snapTick(tick, "floor");
        const snap = getSnapTicks();
        const initialDur = Math.max(snap > 1 ? snap : Math.round(project.ppq / 4), lastNoteDurationTicks);
        const newNote = {
            id: nextUid(),
            pitch,
            startTick: snappedStart,
            durationTicks: initialDur,
            velocity: 100
        };
        tr.notes.push(newNote);
        selectedNoteIds.clear();
        selectedNoteIds.add(newNote.id);
        auditionPitch(pitch, tr, 0.22);
        markDirty();
        renderTrackSidebar();
        syncCanvasLayout();
        drawAll();

        dragState = {
            kind: "createStretch",
            note: newNote,
            startTick: snappedStart
        };
    });

    const onWindowMouseMove = (e) => {
        if (!dragState) return;

        if (dragState.kind === "velocity") {
            applyVelocityPaint(e);
            return;
        }

        const { tick, pitch } = eventToRollCoords(e);

        if (dragState.kind === "scrub") {
            seekToTick(e.shiftKey ? tick : snapTick(tick, "round"));
            return;
        }

        if (dragState.kind === "pianoKey") {
            if (pitch !== dragState.pitch) {
                dragState.pitch = pitch;
                auditionPitch(pitch);
                drawAll();
            }
            return;
        }

        if (dragState.kind === "erase") {
            const rect = rollCanvas.getBoundingClientRect();
            const hit = hitTestActiveNote(e.clientX - rect.left, e.clientY - rect.top);
            if (hit) {
                const tr = getActiveTrack();
                if (!tr) return;
                if (!dragState.pushed) {
                    pushUndoSnapshot();
                    dragState.pushed = true;
                }
                tr.notes = tr.notes.filter(n => n.id !== hit.note.id);
                selectedNoteIds.delete(hit.note.id);
                markDirty();
                renderTrackSidebar();
                drawAll();
            }
            return;
        }

        if (dragState.kind === "createStretch") {
            const snap = getSnapTicks();
            const minDur = snap > 1 ? snap : Math.round(project.ppq / 16);
            const rawEnd = snap > 1 ? Math.ceil(tick / snap) * snap : Math.round(tick);
            const nextDur = Math.max(minDur, rawEnd - dragState.startTick);
            if (nextDur !== dragState.note.durationTicks) {
                dragState.note.durationTicks = nextDur;
                lastNoteDurationTicks = nextDur;
                syncCanvasLayout();
                drawAll();
            }
            return;
        }

        if (dragState.kind === "resize") {
            const snap = getSnapTicks();
            const deltaRaw = tick - dragState.startMouseTick;
            const delta = snap > 1 ? Math.round(deltaRaw / snap) * snap : Math.round(deltaRaw);
            const minDur = snap > 1 ? snap : Math.round(project.ppq / 16);
            let changed = false;
            for (const item of dragState.targets) {
                const nextDur = Math.max(minDur, item.origDur + delta);
                if (nextDur !== item.note.durationTicks) {
                    if (!dragState.pushed) {
                        pushUndoSnapshot();
                        dragState.pushed = true;
                    }
                    item.note.durationTicks = nextDur;
                    lastNoteDurationTicks = nextDur;
                    changed = true;
                }
            }
            if (changed) {
                markDirty();
                syncCanvasLayout();
                drawAll();
            }
            return;
        }

        if (dragState.kind === "move") {
            const snap = getSnapTicks();
            const deltaRaw = tick - dragState.startMouseTick;
            const deltaTick = snap > 1 ? Math.round(deltaRaw / snap) * snap : Math.round(deltaRaw);
            const deltaPitch = pitch - dragState.startMousePitch;

            let minOrigStart = Infinity, minOrigPitch = 127, maxOrigPitch = 0;
            for (const item of dragState.targets) {
                if (item.origStart < minOrigStart) minOrigStart = item.origStart;
                if (item.origPitch < minOrigPitch) minOrigPitch = item.origPitch;
                if (item.origPitch > maxOrigPitch) maxOrigPitch = item.origPitch;
            }
            const safeDeltaTick = Math.max(-minOrigStart, deltaTick);
            const safeDeltaPitch = clamp(deltaPitch, MIN_PITCH - minOrigPitch, MAX_PITCH - maxOrigPitch);

            let changed = false;
            for (const item of dragState.targets) {
                const ns = item.origStart + safeDeltaTick;
                const np = item.origPitch + safeDeltaPitch;
                if (ns !== item.note.startTick || np !== item.note.pitch) {
                    if (!dragState.pushed) {
                        pushUndoSnapshot();
                        dragState.pushed = true;
                    }
                    item.note.startTick = ns;
                    item.note.pitch = np;
                    changed = true;
                }
            }
            if (changed) {
                if (dragState.anchorNote.pitch !== dragState.lastAuditionPitch) {
                    dragState.lastAuditionPitch = dragState.anchorNote.pitch;
                    auditionPitch(dragState.anchorNote.pitch, getActiveTrack(), 0.16);
                }
                markDirty();
                syncCanvasLayout();
                drawAll();
            }
            return;
        }

        if (dragState.kind === "marquee") {
            dragState.curTick = tick;
            dragState.curPitch = pitch;
            const minT = Math.min(dragState.startTick, dragState.curTick);
            const maxT = Math.max(dragState.startTick, dragState.curTick);
            const minP = Math.min(dragState.startPitch, dragState.curPitch);
            const maxP = Math.max(dragState.startPitch, dragState.curPitch);
            selectedNoteIds = new Set(dragState.additive ? dragState.baseSelection : []);
            const tr = getActiveTrack();
            if (tr) {
                for (const n of tr.notes) {
                    if (n.pitch >= minP && n.pitch <= maxP && (n.startTick + n.durationTicks) >= minT && n.startTick <= maxT) {
                        selectedNoteIds.add(n.id);
                    }
                }
            }
            updateStatusText();
            drawAll();
        }
    };

    const onWindowMouseUp = () => {
        if (!dragState) return;
        const kind = dragState.kind;
        dragState = null;
        if (kind === "pianoKey" || kind === "marquee") {
            drawAll();
        } else if (kind === "move" || kind === "resize" || kind === "createStretch") {
            const tr = getActiveTrack();
            if (tr) tr.notes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
            drawAll();
        }
    };

    rollCanvas.addEventListener("mousemove", (e) => {
        if (dragState) return;
        const { vx, vy, pitch } = eventToRollCoords(e);
        const tr = getActiveTrack();
        const isDrum = tr && tr.channel === 9;
        if (vy < RULER_H && vx >= PIANO_W) {
            rollCanvas.style.cursor = "pointer";
            hoverHint = "Click ruler to seek";
        } else if (vx < PIANO_W && vy >= RULER_H) {
            rollCanvas.style.cursor = "pointer";
            hoverHint = pitchToName(pitch, isDrum);
        } else {
            const hit = hitTestActiveNote(vx, vy);
            if (hit) {
                rollCanvas.style.cursor = toolMode === "erase"
                    ? "not-allowed"
                    : (hit.nearRight && !api.file.readOnly ? "ew-resize" : "grab");
                hoverHint = `${pitchToName(hit.note.pitch, isDrum)} (vel ${hit.note.velocity})`;
            } else {
                rollCanvas.style.cursor = toolMode === "select" ? "default" : (toolMode === "erase" ? "not-allowed" : "crosshair");
                hoverHint = pitchToName(pitch, isDrum);
            }
        }
        updateStatusText();
    });

    rollCanvas.addEventListener("mouseleave", () => {
        hoverHint = "";
        updateStatusText();
    });

    // Velocity lane painting
    function applyVelocityPaint(e) {
        if (api.file.readOnly) return;
        const tr = getActiveTrack();
        if (!tr) return;
        const rect = velCanvas.getBoundingClientRect();
        const vx = e.clientX - rect.left;
        const vy = e.clientY - rect.top;
        if (vx < PIANO_W) return;
        const ppt = getPxPerTick();
        const tick = (vx - PIANO_W + rollScroll.scrollLeft) / ppt;
        const padTop = 8;
        const usableH = Math.max(10, rect.height - padTop - 4);
        const vel = clamp(Math.round(((rect.height - 4 - vy) / usableH) * 127), 1, 127);

        const tolTicks = Math.max(project.ppq / 8, 10 / ppt);
        let changed = false;
        for (const n of tr.notes) {
            if (selectedNoteIds.size > 0 && !selectedNoteIds.has(n.id)) continue;
            if (Math.abs(n.startTick - tick) <= tolTicks) {
                if (n.velocity !== vel) {
                    if (dragState && !dragState.pushed) {
                        pushUndoSnapshot();
                        dragState.pushed = true;
                    }
                    n.velocity = vel;
                    changed = true;
                }
            }
        }
        if (changed) {
            markDirty();
            drawAll();
        }
    }

    velCanvas.addEventListener("mousedown", (e) => {
        if (e.button !== 0 || api.file.readOnly) return;
        dragState = { kind: "velocity", pushed: false };
        applyVelocityPaint(e);
    });

    window.addEventListener("mousemove", onWindowMouseMove);
    window.addEventListener("mouseup", onWindowMouseUp);

    // ========================================================================
    // Isolated Zoom & Scroll Handling
    // ========================================================================

    function zoomHorizontal(factor, focalClientX = null) {
        const prevPpt = getPxPerTick();
        const rect = rollScroll.getBoundingClientRect();
        const localX = focalClientX !== null
            ? clamp(focalClientX - rect.left - PIANO_W, 0, Math.max(1, rect.width - PIANO_W))
            : Math.max(1, rect.width - PIANO_W) * 0.5;
        const anchorTick = (rollScroll.scrollLeft + localX) / prevPpt;

        pxPerBeat = clamp(pxPerBeat * factor, 16, 320);
        syncCanvasLayout();
        rollScroll.scrollLeft = Math.max(0, anchorTick * getPxPerTick() - localX);
        drawAll();
    }

    function zoomVertical(deltaRows, focalClientY = null) {
        const prevRowH = rowHeight;
        const rect = rollScroll.getBoundingClientRect();
        const localY = focalClientY !== null
            ? clamp(focalClientY - rect.top - RULER_H, 0, Math.max(1, rect.height - RULER_H))
            : Math.max(1, rect.height - RULER_H) * 0.5;
        const anchorRow = (rollScroll.scrollTop + localY) / prevRowH;

        rowHeight = clamp(rowHeight + deltaRows, 9, 32);
        syncCanvasLayout();
        rollScroll.scrollTop = Math.max(0, anchorRow * rowHeight - localY);
        drawAll();
    }

    const onWheel = (e) => {
        if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            e.stopPropagation();
            if (!e.deltaY) return;
            if (e.shiftKey) {
                zoomVertical(e.deltaY < 0 ? 2 : -2, e.clientY);
            } else {
                const factor = e.deltaY < 0 ? 1.18 : (1 / 1.18);
                zoomHorizontal(factor, e.clientX);
            }
            return;
        }
        if (e.altKey) {
            e.preventDefault();
            e.stopPropagation();
            if (e.deltaY) zoomVertical(e.deltaY < 0 ? 2 : -2, e.clientY);
        }
    };
    window.addEventListener("wheel", onWheel, { passive: false, capture: true });

    const onGesture = (e) => { e.preventDefault(); };
    window.addEventListener("gesturestart", onGesture, { passive: false });
    window.addEventListener("gesturechange", onGesture, { passive: false });

    rollScroll.addEventListener("scroll", () => {
        drawPianoRoll();
        drawVelocityLane();
    });

    // ========================================================================
    // Toolbar & Keyboard Wiring
    // ========================================================================

    function setTool(nextTool) {
        toolMode = nextTool;
        drawToolBtn.classList.toggle("active", toolMode === "draw");
        selectToolBtn.classList.toggle("active", toolMode === "select");
        eraseToolBtn.classList.toggle("active", toolMode === "erase");
    }

    function setVisualizerMode(nextMode) {
        vizMode = nextMode;
        vizSelect.value = vizMode;
        vizWrap.classList.toggle("hidden", vizMode === "off");
        syncCanvasLayout();
        updateDocActions();
        drawAll();
    }

    playBtn.addEventListener("click", () => togglePlayPause());
    stopBtn.addEventListener("click", () => stopPlayback(true));
    loopBtn.addEventListener("click", () => {
        isLooping = !isLooping;
        loopBtn.classList.toggle("active", isLooping);
    });
    metroBtn.addEventListener("click", () => {
        metronomeOn = !metronomeOn;
        metroBtn.classList.toggle("active", metronomeOn);
    });

    bpmInput.addEventListener("change", () => {
        const nextBpm = clamp(Number(bpmInput.value) || 120, 30, 300);
        bpmInput.value = String(nextBpm);
        if (nextBpm === project.bpm) return;
        if (!api.file.readOnly) pushUndoSnapshot();
        const wasPlaying = isPlaying;
        const pos = playheadTick;
        project.bpm = nextBpm;
        if (wasPlaying) {
            stopPlayback(false);
            playheadTick = pos;
            startPlayback();
        }
        if (!api.file.readOnly) markDirty();
        updateClockUI();
    });

    gridSelect.addEventListener("change", () => {
        gridMode = gridSelect.value;
        drawPianoRoll();
    });

    drawToolBtn.addEventListener("click", () => setTool("draw"));
    selectToolBtn.addEventListener("click", () => setTool("select"));
    eraseToolBtn.addEventListener("click", () => setTool("erase"));

    tracksBtn.addEventListener("click", () => {
        sidebarOpen = !sidebarOpen;
        tracksBtn.classList.toggle("active", sidebarOpen);
        sidebar.classList.toggle("collapsed", !sidebarOpen);
        syncCanvasLayout();
        drawAll();
    });

    vizSelect.addEventListener("change", () => setVisualizerMode(vizSelect.value));

    velBtn.addEventListener("click", () => {
        showVelocity = !showVelocity;
        velBtn.classList.toggle("active", showVelocity);
        velWrap.classList.toggle("hidden", !showVelocity);
        syncCanvasLayout();
        drawAll();
    });

    zoomOutBtn.addEventListener("click", () => zoomHorizontal(1 / 1.25));
    zoomInBtn.addEventListener("click", () => zoomHorizontal(1.25));
    zoomFitBtn.addEventListener("click", () => fitViewToSong());
    addTrackBtn.addEventListener("click", () => addTrack());

    const onKeyDown = (e) => {
        if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "SELECT" || e.target.tagName === "TEXTAREA")) {
            return;
        }
        const mod = e.ctrlKey || e.metaKey;

        if (mod && !e.altKey) {
            const k = e.key.toLowerCase();
            if (k === "z" && !e.shiftKey) {
                e.preventDefault();
                undo();
                return;
            }
            if (k === "y" || (k === "z" && e.shiftKey)) {
                e.preventDefault();
                redo();
                return;
            }
            if (k === "a") {
                e.preventDefault();
                const tr = getActiveTrack();
                if (tr) {
                    selectedNoteIds = new Set(tr.notes.map(n => n.id));
                    updateStatusText();
                    drawAll();
                }
                return;
            }
            if (k === "c") {
                const tr = getActiveTrack();
                if (tr && selectedNoteIds.size > 0) {
                    e.preventDefault();
                    const picked = tr.notes.filter(n => selectedNoteIds.has(n.id));
                    const minTick = Math.min(...picked.map(n => n.startTick));
                    clipboardNotes = picked.map(n => ({
                        pitch: n.pitch,
                        offsetTick: n.startTick - minTick,
                        durationTicks: n.durationTicks,
                        velocity: n.velocity
                    }));
                    api.showToast(`Copied ${clipboardNotes.length} note(s)`, "info");
                }
                return;
            }
            if (k === "v" && !api.file.readOnly) {
                const tr = getActiveTrack();
                if (tr && clipboardNotes.length > 0) {
                    e.preventDefault();
                    pushUndoSnapshot();
                    const baseTick = snapTick(playheadTick, "round");
                    selectedNoteIds.clear();
                    for (const cn of clipboardNotes) {
                        const created = {
                            id: nextUid(),
                            pitch: cn.pitch,
                            startTick: baseTick + cn.offsetTick,
                            durationTicks: cn.durationTicks,
                            velocity: cn.velocity
                        };
                        tr.notes.push(created);
                        selectedNoteIds.add(created.id);
                    }
                    tr.notes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
                    markDirty();
                    renderTrackSidebar();
                    syncCanvasLayout();
                    drawAll();
                }
                return;
            }
            if (e.key === "+" || e.key === "=" || e.code === "Equal") {
                e.preventDefault();
                e.stopPropagation();
                zoomHorizontal(1.25);
                return;
            }
            if (e.key === "-" || e.key === "_" || e.code === "Minus") {
                e.preventDefault();
                e.stopPropagation();
                zoomHorizontal(1 / 1.25);
                return;
            }
            if (e.key === "0" || e.code === "Digit0") {
                e.preventDefault();
                e.stopPropagation();
                fitViewToSong();
                return;
            }
        }

        if (e.code === "Space") {
            e.preventDefault();
            togglePlayPause();
        } else if (e.code === "Escape") {
            if (isPlaying) stopPlayback(true);
            else if (selectedNoteIds.size > 0) {
                selectedNoteIds.clear();
                updateStatusText();
                drawAll();
            }
        } else if (e.key === "1") {
            setTool("draw");
        } else if (e.key === "2") {
            setTool("select");
        } else if (e.key === "3") {
            setTool("erase");
        } else if ((e.key === "Delete" || e.key === "Backspace") && !api.file.readOnly && selectedNoteIds.size > 0) {
            e.preventDefault();
            deleteNotesByIds(new Set(selectedNoteIds));
        } else if (!api.file.readOnly && selectedNoteIds.size > 0 && (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowRight")) {
            e.preventDefault();
            const tr = getActiveTrack();
            if (!tr) return;
            const picked = tr.notes.filter(n => selectedNoteIds.has(n.id));
            if (!picked.length) return;
            pushUndoSnapshot();
            const stepTicks = Math.max(1, getSnapTicks());
            const semi = e.shiftKey ? 12 : 1;
            for (const n of picked) {
                if (e.key === "ArrowUp") n.pitch = clamp(n.pitch + semi, MIN_PITCH, MAX_PITCH);
                else if (e.key === "ArrowDown") n.pitch = clamp(n.pitch - semi, MIN_PITCH, MAX_PITCH);
                else if (e.key === "ArrowRight") n.startTick += stepTicks;
                else if (e.key === "ArrowLeft") n.startTick = Math.max(0, n.startTick - stepTicks);
            }
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                auditionPitch(picked[0].pitch, tr, 0.16);
            }
            tr.notes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
            markDirty();
            syncCanvasLayout();
            drawAll();
        }
    };
    window.addEventListener("keydown", onKeyDown);

    // ========================================================================
    // Host Lifecycle & File Loading
    // ========================================================================

    async function loadFromHost() {
        stopPlayback(true);
        undoStack = [];
        redoStack = [];
        selectedNoteIds.clear();
        isDirty = false;
        if (typeof api.setDirty === "function") {
            api.setDirty(false).catch(() => {});
        }
        try {
            const bytes = await api.readBytes();
            project = parseMidiBytes(bytes, settings.defaultBpm);
            selectedTrackIdx = 0;
            bpmInput.value = String(project.bpm);
            renderTrackSidebar();
            updateStatusText();
            updateClockUI();
            updateDocActions(true);
            fitViewToSong();
        } catch (err) {
            rollScroll.innerHTML = "";
            const box = document.createElement("div");
            box.className = "midi-error-box";
            box.textContent = "Failed to parse MIDI file: " + (err.message || err);
            rollScroll.appendChild(box);
        }
    }

    const resizeObserver = typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            syncCanvasLayout();
            drawAll();
        })
        : null;
    if (resizeObserver) {
        resizeObserver.observe(rollScroll);
        resizeObserver.observe(vizWrap);
        resizeObserver.observe(velWrap);
    }

    const unsubAction = typeof api.onAction === "function"
        ? api.onAction(async ({ id }) => {
            if (id === "__save") {
                await saveToHost();
            } else if (id === "play_toggle") {
                togglePlayPause();
            } else if (id === "viz_cycle") {
                const order = ["spectrum", "waveform", "falling", "off"];
                const next = order[(order.indexOf(vizMode) + 1) % order.length];
                setVisualizerMode(next);
            } else if (id === "fit_view") {
                fitViewToSong();
            } else if (id === "undo_action") {
                undo();
            }
        })
        : null;

    const unsubSave = typeof api.onSaveRequested === "function"
        ? api.onSaveRequested(() => saveToHost())
        : null;

    const unsubFileChanged = typeof api.onFileChanged === "function"
        ? api.onFileChanged(() => loadFromHost())
        : null;

    const unsubTheme = typeof api.onThemeChanged === "function"
        ? api.onThemeChanged(() => {
            refreshPalette();
            drawAll();
        })
        : null;

    const unsubReadOnly = typeof api.onReadOnlyChanged === "function"
        ? api.onReadOnlyChanged(() => {
            renderTrackSidebar();
            updateStatusText();
            updateDocActions(true);
        })
        : null;

    const unsubSettings = typeof api.onSettingsChanged === "function"
        ? api.onSettingsChanged(({ settings: next }) => {
            settings = next || {};
            if (settings.visualizerMode) setVisualizerMode(settings.visualizerMode);
            if (typeof settings.showVelocityLane === "boolean") {
                showVelocity = settings.showVelocityLane;
                velBtn.classList.toggle("active", showVelocity);
                velWrap.classList.toggle("hidden", !showVelocity);
            }
            if (settings.defaultGrid) {
                gridMode = settings.defaultGrid;
                gridSelect.value = gridMode;
            }
            syncCanvasLayout();
            drawAll();
        })
        : null;

    await loadFromHost();
    rafId = requestAnimationFrame(tickAnimation);

    return () => {
        destroyed = true;
        stopPlayback(false);
        if (rafId) cancelAnimationFrame(rafId);
        if (resizeObserver) resizeObserver.disconnect();
        window.removeEventListener("mousemove", onWindowMouseMove);
        window.removeEventListener("mouseup", onWindowMouseUp);
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("wheel", onWheel, { capture: true });
        window.removeEventListener("gesturestart", onGesture);
        window.removeEventListener("gesturechange", onGesture);
        if (typeof unsubAction === "function") unsubAction();
        if (typeof unsubSave === "function") unsubSave();
        if (typeof unsubFileChanged === "function") unsubFileChanged();
        if (typeof unsubTheme === "function") unsubTheme();
        if (typeof unsubReadOnly === "function") unsubReadOnly();
        if (typeof unsubSettings === "function") unsubSettings();
        synth.close();
    };
}
