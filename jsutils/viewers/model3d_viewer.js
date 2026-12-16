const VIEWER_META = {
    id: "model3d_viewer",
    name: "3D Model Viewer",
    description: "Interactive WebGL 3D viewer for binary/ASCII STL, GLB, and glTF models with orbit controls, PBR studio lighting, wireframe/normals shading, and animation playback.",
    icon: "view_in_ar",
    color: "var(--blue)",
    extensions: [".stl", ".glb", ".gltf", ".glbf"],
    mode: "any",
    defaultView: "viewer",
    capabilities: ["read", "relatedFiles"],
    settings: [
        {
            key: "shading",
            label: "Shading Mode",
            type: "select",
            options: ["shaded", "wireframe", "normals"],
            default: "shaded",
            description: "Default surface rendering mode."
        },
        {
            key: "upAxis",
            label: "Up Axis",
            type: "select",
            options: ["auto", "Y-up", "Z-up"],
            default: "auto",
            description: "Auto treats STL as Z-up (CAD convention) and GLB/glTF as Y-up."
        },
        {
            key: "showGrid",
            label: "Show Ground Grid",
            type: "boolean",
            default: true,
            description: "Display a reference floor grid scaled to the model."
        },
        {
            key: "showAxes",
            label: "Show Axes",
            type: "boolean",
            default: false,
            description: "Display XYZ orientation axes at the origin."
        },
        {
            key: "autoRotate",
            label: "Auto-Rotate",
            type: "boolean",
            default: false,
            description: "Slowly orbit the camera around the model."
        }
    ]
};

const THREE_VER = "0.170.0";
const THREE_CDN_BASE = `https://cdn.jsdelivr.net/npm/three@${THREE_VER}`;

let _threeModulesPromise = null;
function loadThreeModules() {
    if (!_threeModulesPromise) {
        _threeModulesPromise = Promise.all([
            import(`${THREE_CDN_BASE}/+esm`),
            import(`${THREE_CDN_BASE}/examples/jsm/controls/OrbitControls.js/+esm`),
            import(`${THREE_CDN_BASE}/examples/jsm/loaders/STLLoader.js/+esm`),
            import(`${THREE_CDN_BASE}/examples/jsm/loaders/GLTFLoader.js/+esm`),
            import(`${THREE_CDN_BASE}/examples/jsm/environments/RoomEnvironment.js/+esm`)
        ]).then(([THREE, controlsMod, stlMod, gltfMod, envMod]) => ({
            THREE,
            OrbitControls: controlsMod.OrbitControls,
            STLLoader: stlMod.STLLoader,
            GLTFLoader: gltfMod.GLTFLoader,
            RoomEnvironment: envMod.RoomEnvironment
        })).catch((err) => {
            _threeModulesPromise = null;
            throw err;
        });
    }
    return _threeModulesPromise;
}

function guessMimeForUri(uri) {
    const clean = String(uri || "").split("?")[0].split("#")[0].toLowerCase();
    if (clean.endsWith(".png")) return "image/png";
    if (clean.endsWith(".jpg") || clean.endsWith(".jpeg")) return "image/jpeg";
    if (clean.endsWith(".webp")) return "image/webp";
    if (clean.endsWith(".ktx2")) return "image/ktx2";
    if (clean.endsWith(".bin")) return "application/octet-stream";
    return "application/octet-stream";
}

function isGlbMagic(bytes) {
    return bytes && bytes.byteLength >= 4 &&
        bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46; // "glTF"
}

function isAsciiStl(bytes) {
    if (!bytes || bytes.byteLength < 84) return true;
    const head = new TextDecoder("ascii", { fatal: false }).decode(bytes.subarray(0, Math.min(256, bytes.byteLength)));
    if (!/^\s*solid\b/i.test(head)) return false;
    // Binary STLs sometimes start with "solid" in the 80-byte header; check exact binary size formula.
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const triCount = dv.getUint32(80, true);
    const expectedBinaryLen = 84 + triCount * 50;
    if (expectedBinaryLen === bytes.byteLength) return false;
    return /\bfacet\s+normal\b/i.test(head) || !bytes.subarray(0, Math.min(512, bytes.byteLength)).includes(0);
}

function formatNum(n) {
    return Number(n || 0).toLocaleString();
}

function formatDim(v) {
    if (!Number.isFinite(v)) return "0";
    if (Math.abs(v) >= 100) return v.toFixed(1);
    if (Math.abs(v) >= 1) return v.toFixed(2);
    return v.toFixed(3);
}

async function mount(root, api) {
    const style = document.createElement("style");
    style.textContent = `
        .m3d-shell { position: relative; width: 100%; height: 100%; overflow: hidden; background: var(--bg-main); user-select: none; }
        .m3d-canvas-host { position: absolute; inset: 0; width: 100%; height: 100%; }
        .m3d-canvas-host canvas { display: block; width: 100%; height: 100%; outline: none; }
        .m3d-overlay {
            position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
            background: rgba(15, 17, 22, 0.72); color: var(--fg); z-index: 10; padding: 20px; text-align: center;
        }
        html.theme-light .m3d-overlay { background: rgba(245, 247, 250, 0.8); }
        /* The dark default above is a cold near-black rgba, which reads as navy
           film inside warm brown chrome. medium is a dark-variant theme, so it
           inherits dark's branch — but it needs its own warm veil. */
        html.theme-medium .m3d-overlay { background: rgba(51, 45, 39, 0.72); }
        .m3d-overlay.hidden { display: none; }
        .m3d-overlay-card {
            max-width: 480px; padding: 14px 18px; border-radius: 8px;
            background: var(--bg-panel); border: 1px solid var(--border);
            font-size: 12.5px; line-height: 1.5; display: flex; align-items: center; gap: 10px;
        }
        .m3d-overlay-card.error { border-color: var(--red, #f85149); color: var(--red, #f85149); text-align: left; white-space: pre-wrap; font-family: var(--font-mono); font-size: 11.5px; }
        .m3d-spinner {
            width: 15px; height: 15px; border-radius: 50%; flex-shrink: 0;
            border: 2px solid rgba(148, 163, 184, 0.25); border-top-color: var(--primary);
            animation: m3d-spin 0.85s linear infinite;
        }
        @keyframes m3d-spin { to { transform: rotate(360deg); } }
        .m3d-hud-bottom {
            position: absolute; left: 12px; right: 12px; bottom: 12px; z-index: 5;
            display: flex; align-items: flex-end; justify-content: space-between; gap: 10px;
            pointer-events: none; flex-wrap: wrap;
        }
        .m3d-stats {
            pointer-events: auto;
            display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
            padding: 6px 10px; border-radius: 6px;
            background: rgba(18, 20, 26, 0.78); backdrop-filter: blur(6px);
            border: 1px solid var(--border); color: var(--fg);
            font-family: var(--font-mono); font-size: 11px;
        }
        html.theme-light .m3d-stats,
        html.theme-light .m3d-anim-bar,
        html.theme-light .m3d-hint {
            background: rgba(255, 255, 255, 0.86);
        }
        /* Floating chips, so RAISED above the field (rgb(92,81,71) is
           --bg-panel), matching dark's rgba(18,20,26,.78) on a #0e0e10 ground.
           A darker-than-field chip here would read as a hole. */
        html.theme-medium .m3d-stats,
        html.theme-medium .m3d-anim-bar,
        html.theme-medium .m3d-hint {
            background: rgba(92, 81, 71, 0.85);
        }
        .m3d-badge {
            padding: 1px 6px; border-radius: 3px; font-weight: 700; font-size: 10px;
            background: rgba(var(--primary-rgb, 56, 189, 248), 0.16); color: var(--primary);
            border: 1px solid rgba(var(--primary-rgb, 56, 189, 248), 0.35);
        }
        .m3d-stat-dim { color: var(--dim); }
        .m3d-right-stack { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; pointer-events: none; }
        .m3d-anim-bar {
            pointer-events: auto; display: none; align-items: center; gap: 6px;
            padding: 5px 8px; border-radius: 6px;
            background: rgba(18, 20, 26, 0.78); backdrop-filter: blur(6px);
            border: 1px solid var(--border); font-size: 11px; color: var(--fg);
        }
        .m3d-anim-bar.visible { display: flex; }
        .m3d-anim-btn {
            padding: 3px 8px; border-radius: 4px; border: 1px solid var(--border);
            background: var(--bg-input); color: var(--fg); font-size: 11px; cursor: pointer;
        }
        .m3d-anim-btn:hover { border-color: var(--primary); color: var(--primary); }
        .m3d-anim-select {
            max-width: 180px; padding: 3px 6px; border-radius: 4px;
            border: 1px solid var(--border); background: var(--bg-input); color: var(--fg);
            font-size: 11px; outline: none;
        }
        .m3d-hint {
            padding: 4px 8px; border-radius: 5px;
            background: rgba(18, 20, 26, 0.65); border: 1px solid var(--border);
            color: var(--dim); font-size: 10.5px;
        }
    `;
    document.head.appendChild(style);

    const shell = document.createElement("div");
    shell.className = "m3d-shell";
    shell.innerHTML = `
        <div class="m3d-canvas-host"></div>
        <div class="m3d-overlay"><div class="m3d-overlay-card"><span class="m3d-spinner"></span><span data-status>Loading 3D engine…</span></div></div>
        <div class="m3d-hud-bottom">
            <div class="m3d-stats" style="display:none;"></div>
            <div class="m3d-right-stack">
                <div class="m3d-anim-bar">
                    <button type="button" class="m3d-anim-btn" data-anim-toggle>Pause</button>
                    <select class="m3d-anim-select" data-anim-select></select>
                </div>
                <div class="m3d-hint">Drag: Orbit · Right-drag: Pan · Scroll: Zoom · Dbl-click: Reset</div>
            </div>
        </div>
    `;
    root.innerHTML = "";
    root.appendChild(shell);

    const canvasHost = shell.querySelector(".m3d-canvas-host");
    const overlayEl = shell.querySelector(".m3d-overlay");
    const overlayCard = shell.querySelector(".m3d-overlay-card");
    const statsEl = shell.querySelector(".m3d-stats");
    const animBarEl = shell.querySelector(".m3d-anim-bar");
    const animToggleBtn = shell.querySelector("[data-anim-toggle]");
    const animSelectEl = shell.querySelector("[data-anim-select]");

    function setOverlay(text, isError = false) {
        if (!text) {
            overlayEl.classList.add("hidden");
            return;
        }
        overlayEl.classList.remove("hidden");
        overlayCard.className = "m3d-overlay-card" + (isError ? " error" : "");
        overlayCard.innerHTML = "";
        if (!isError) {
            const sp = document.createElement("span");
            sp.className = "m3d-spinner";
            overlayCard.appendChild(sp);
        }
        const span = document.createElement("span");
        span.textContent = text;
        overlayCard.appendChild(span);
    }

    let settings = await api.getAllSettings();
    let shadingMode = ["shaded", "wireframe", "normals"].includes(settings.shading) ? settings.shading : "shaded";
    let showGrid = settings.showGrid !== false;
    let showAxes = !!settings.showAxes;
    let autoRotate = !!settings.autoRotate;
    let upAxisSetting = ["auto", "Y-up", "Z-up"].includes(settings.upAxis) ? settings.upAxis : "auto";

    let disposed = false;
    let rafId = 0;
    let resizeObs = null;
    let renderer = null;
    let scene = null;
    let camera = null;
    let controls = null;
    let pmrem = null;
    let envRT = null;
    let modelGroup = null;
    let gridHelper = null;
    let axesHelper = null;
    let mixer = null;
    let currentAction = null;
    let animClips = [];
    let animPlaying = true;
    let blobUrls = [];
    let originalMaterials = new Map();
    let normalMaterial = null;
    let lastLoadedKind = "";
    let fitRadius = 1;
    let fitCenter = null;

    let mods;
    try {
        mods = await loadThreeModules();
    } catch (err) {
        setOverlay(`Failed to load Three.js from jsDelivr CDN.\nCheck network connectivity.\n\n${err && err.message ? err.message : err}`, true);
        return () => {};
    }
    if (disposed) return () => {};

    const { THREE, OrbitControls, STLLoader, GLTFLoader, RoomEnvironment } = mods;

    function isLightTheme() {
        return document.documentElement.classList.contains("theme-light");
    }

    function applySceneTheme() {
        if (!scene) return;
        // Three-way: the WebGL clear colour is baked into the framebuffer, so
        // the CSS tokens cannot reach it — without the medium arm the 3D
        // viewport keeps dark theme's navy 0x14171f inside brown chrome.
        // 0x4e453d sits just under --bg-main (#554b41), so the canvas reads as
        // a recessed viewport rather than a raised card, and model silhouettes
        // keep their edge against the surrounding chrome.
        const cls = document.documentElement.classList;
        const bg = cls.contains("theme-medium")
            ? 0x4e453d
            : (isLightTheme() ? 0xf1f5f9 : 0x14171f);
        scene.background = new THREE.Color(bg);
        if (gridHelper) rebuildHelpers();
    }

    // Initialize WebGL renderer & scene
    try {
        renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    } catch (err) {
        setOverlay(`WebGL is unavailable in this browser context.\n${err && err.message ? err.message : err}`, true);
        return () => {};
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    canvasHost.appendChild(renderer.domElement);

    scene = new THREE.Scene();
    pmrem = new THREE.PMREMGenerator(renderer);
    envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = envRT.texture;

    const hemi = new THREE.HemisphereLight(0xffffff, 0x334155, 0.9);
    scene.add(hemi);
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.4);
    keyLight.position.set(5, 10, 7);
    scene.add(keyLight);
    const fillLight = new THREE.DirectionalLight(0x93c5fd, 0.55);
    fillLight.position.set(-6, 4, -5);
    scene.add(fillLight);

    camera = new THREE.PerspectiveCamera(45, 1, 0.01, 10000);
    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.autoRotate = autoRotate;
    controls.autoRotateSpeed = 1.4;

    fitCenter = new THREE.Vector3(0, 0, 0);
    normalMaterial = new THREE.MeshNormalMaterial({ flatShading: false });

    function updateDocActions() {
        api.setActions([
            { id: "reset_view", label: "Reset", icon: "center_focus_strong", title: "Reset camera framing" },
            { id: "toggle_wireframe", label: "Wireframe", icon: "grid_4x4", title: "Toggle wireframe shading", active: shadingMode === "wireframe" },
            { id: "toggle_normals", label: "Normals", icon: "palette", title: "Toggle surface normals shading", active: shadingMode === "normals" },
            { id: "toggle_grid", label: "Grid", icon: "grid_on", title: "Toggle ground grid", active: showGrid },
            { id: "toggle_rotate", label: "Spin", icon: "360", title: "Toggle auto-rotate", active: autoRotate }
        ]);
    }

    function disposeObjectTree(obj) {
        if (!obj) return;
        obj.traverse((child) => {
            if (child.geometry) child.geometry.dispose();
            const mats = Array.isArray(child.material) ? child.material : (child.material ? [child.material] : []);
            for (const m of mats) {
                if (!m || m === normalMaterial) continue;
                for (const val of Object.values(m)) {
                    if (val && typeof val === "object" && val.isTexture) val.dispose();
                }
                m.dispose();
            }
        });
    }

    function revokeBlobs() {
        for (const url of blobUrls) {
            try { URL.revokeObjectURL(url); } catch (_) {}
        }
        blobUrls = [];
    }

    function rebuildHelpers() {
        if (gridHelper) {
            scene.remove(gridHelper);
            disposeObjectTree(gridHelper);
            gridHelper = null;
        }
        if (axesHelper) {
            scene.remove(axesHelper);
            disposeObjectTree(axesHelper);
            axesHelper = null;
        }
        const size = Math.max(2, Math.pow(10, Math.ceil(Math.log10(Math.max(0.2, fitRadius * 3)))));
        const light = isLightTheme();
        gridHelper = new THREE.GridHelper(size, 20, light ? 0x94a3b8 : 0x475569, light ? 0xcbd5e1 : 0x262c38);
        gridHelper.visible = showGrid;
        scene.add(gridHelper);

        axesHelper = new THREE.AxesHelper(Math.max(0.5, fitRadius * 1.4));
        axesHelper.visible = showAxes;
        scene.add(axesHelper);
    }

    function applyShadingMode() {
        if (!modelGroup) return;
        modelGroup.traverse((child) => {
            if (!child.isMesh) return;
            const orig = originalMaterials.get(child);
            if (!orig) return;
            if (shadingMode === "normals") {
                child.material = normalMaterial;
            } else {
                child.material = orig;
                const mats = Array.isArray(orig) ? orig : [orig];
                for (const m of mats) {
                    if (m && "wireframe" in m) m.wireframe = (shadingMode === "wireframe");
                }
            }
        });
    }

    function frameCamera() {
        const radius = Math.max(0.001, fitRadius);
        const fovRad = (camera.fov * Math.PI) / 180;
        const dist = (radius / Math.sin(fovRad / 2)) * 1.18;
        camera.near = Math.max(0.0005, dist / 2000);
        camera.far = Math.max(1000, dist * 50);
        camera.updateProjectionMatrix();
        camera.position.set(
            fitCenter.x + dist * 0.65,
            fitCenter.y + dist * 0.48,
            fitCenter.z + dist * 0.72
        );
        controls.target.copy(fitCenter);
        controls.maxDistance = dist * 12;
        controls.minDistance = radius * 0.08;
        controls.update();
    }

    function applyUpAxisAndPlace(rootObj, formatKind) {
        const useZUp = upAxisSetting === "Z-up" || (upAxisSetting === "auto" && formatKind.startsWith("STL"));
        rootObj.rotation.set(useZUp ? -Math.PI / 2 : 0, 0, 0);
        rootObj.position.set(0, 0, 0);
        rootObj.updateMatrixWorld(true);

        const box = new THREE.Box3().setFromObject(rootObj);
        if (box.isEmpty()) {
            fitRadius = 1;
            fitCenter.set(0, 0, 0);
            return { size: new THREE.Vector3(0, 0, 0) };
        }
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());
        // Center on XZ and rest bottom flush on Y = 0
        rootObj.position.set(-center.x, -box.min.y, -center.z);
        rootObj.updateMatrixWorld(true);

        const placedBox = new THREE.Box3().setFromObject(rootObj);
        const sphere = placedBox.getBoundingSphere(new THREE.Sphere());
        fitRadius = Math.max(0.001, sphere.radius);
        fitCenter.copy(sphere.center);
        return { size };
    }

    function computeStats(rootObj) {
        let meshes = 0, triangles = 0, vertices = 0;
        rootObj.traverse((child) => {
            if (!child.isMesh || !child.geometry) return;
            meshes++;
            const geom = child.geometry;
            const pos = geom.attributes?.position;
            if (pos) vertices += pos.count;
            if (geom.index) triangles += Math.floor(geom.index.count / 3);
            else if (pos) triangles += Math.floor(pos.count / 3);
        });
        return { meshes, triangles, vertices };
    }

    function renderStatsHud(formatLabel, stats, size, extraNote = "") {
        statsEl.innerHTML = "";
        const badge = document.createElement("span");
        badge.className = "m3d-badge";
        badge.textContent = formatLabel;
        statsEl.appendChild(badge);

        const parts = [
            `${formatNum(stats.triangles)} tris`,
            `${formatNum(stats.vertices)} verts`,
            `${stats.meshes} mesh${stats.meshes === 1 ? "" : "es"}`,
            `${formatDim(size.x)} × ${formatDim(size.y)} × ${formatDim(size.z)}`
        ];
        if (extraNote) parts.push(extraNote);

        parts.forEach((p, idx) => {
            if (idx > 0) {
                const sep = document.createElement("span");
                sep.className = "m3d-stat-dim";
                sep.textContent = "·";
                statsEl.appendChild(sep);
            }
            const item = document.createElement("span");
            item.textContent = p;
            statsEl.appendChild(item);
        });
        statsEl.style.display = "flex";
    }

    function setupAnimations(rootObj, animations) {
        if (mixer) { mixer.stopAllAction(); mixer = null; }
        currentAction = null;
        animClips = Array.isArray(animations) ? animations : [];
        animSelectEl.innerHTML = "";

        if (!animClips.length) {
            animBarEl.classList.remove("visible");
            return;
        }
        mixer = new THREE.AnimationMixer(rootObj);
        animClips.forEach((clip, idx) => {
            const opt = document.createElement("option");
            opt.value = String(idx);
            opt.textContent = clip.name || `Animation ${idx + 1}`;
            animSelectEl.appendChild(opt);
        });
        animPlaying = true;
        animToggleBtn.textContent = "Pause";
        currentAction = mixer.clipAction(animClips[0]);
        currentAction.play();
        animBarEl.classList.add("visible");
    }

    function clearModel() {
        if (mixer) { mixer.stopAllAction(); mixer = null; }
        currentAction = null;
        animClips = [];
        animBarEl.classList.remove("visible");
        if (modelGroup) {
            // Restore original materials before disposing so we dispose them cleanly
            for (const [mesh, orig] of originalMaterials.entries()) {
                mesh.material = orig;
            }
            scene.remove(modelGroup);
            disposeObjectTree(modelGroup);
            modelGroup = null;
        }
        originalMaterials.clear();
        revokeBlobs();
    }

    async function loadGltfJsonWithSiblings(jsonText) {
        const parsed = JSON.parse(jsonText);
        const relUris = new Set();
        const collect = (arr) => {
            if (!Array.isArray(arr)) return;
            for (const item of arr) {
                const uri = item && typeof item.uri === "string" ? item.uri.trim() : "";
                if (!uri || /^data:/i.test(uri) || /^https?:\/\//i.test(uri)) continue;
                relUris.add(uri);
            }
        };
        collect(parsed.buffers);
        collect(parsed.images);

        const urlMap = new Map();
        let missingCount = 0;
        for (const uri of relUris) {
            try {
                const decodedUri = decodeURIComponent(uri);
                const bytes = await api.readRelatedBytes(decodedUri);
                const blobUrl = URL.createObjectURL(new Blob([bytes], { type: guessMimeForUri(decodedUri) }));
                blobUrls.push(blobUrl);
                urlMap.set(uri, blobUrl);
                urlMap.set(decodedUri, blobUrl);
            } catch (_) {
                missingCount++;
            }
        }

        const manager = new THREE.LoadingManager();
        manager.setURLModifier((url) => {
            if (urlMap.has(url)) return urlMap.get(url);
            const stripped = url.replace(/^\.\//, "");
            if (urlMap.has(stripped)) return urlMap.get(stripped);
            return url;
        });

        const loader = new GLTFLoader(manager);
        const gltf = await new Promise((resolve, reject) => {
            loader.parse(jsonText, "", resolve, reject);
        });
        return { gltf, missingCount };
    }

    async function loadModel() {
        setOverlay(`Loading ${api.file.name}…`);
        clearModel();

        let bytes;
        try {
            bytes = await api.readBytes();
        } catch (err) {
            setOverlay(`Could not read ${api.file.name}:\n${err && err.message ? err.message : err}`, true);
            return;
        }
        if (disposed) return;

        const ext = (api.file.ext || "").toLowerCase();
        try {
            let loadedRoot = null;
            let formatLabel = "";
            let animations = [];
            let extraNote = "";

            if (ext === ".stl") {
                const ascii = isAsciiStl(bytes);
                formatLabel = ascii ? "STL ASCII" : "STL Binary";
                const stlLoader = new STLLoader();
                const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                const geom = stlLoader.parse(buf);
                geom.computeVertexNormals();
                const mat = new THREE.MeshStandardMaterial({
                    color: 0x94a3b8,
                    metalness: 0.18,
                    roughness: 0.42,
                    side: THREE.DoubleSide
                });
                const mesh = new THREE.Mesh(geom, mat);
                loadedRoot = new THREE.Group();
                loadedRoot.add(mesh);
            } else if (ext === ".glb" || ext === ".glbf" || isGlbMagic(bytes)) {
                if (isGlbMagic(bytes)) {
                    formatLabel = "GLB";
                    const gltfLoader = new GLTFLoader();
                    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                    const gltf = await new Promise((resolve, reject) => {
                        gltfLoader.parse(buf, "", resolve, reject);
                    });
                    loadedRoot = gltf.scene || gltf.scenes?.[0] || new THREE.Group();
                    animations = gltf.animations || [];
                } else {
                    formatLabel = "glTF";
                    const jsonText = new TextDecoder("utf-8").decode(bytes);
                    const { gltf, missingCount } = await loadGltfJsonWithSiblings(jsonText);
                    loadedRoot = gltf.scene || gltf.scenes?.[0] || new THREE.Group();
                    animations = gltf.animations || [];
                    if (missingCount > 0) extraNote = `${missingCount} missing asset(s)`;
                }
            } else if (ext === ".gltf") {
                formatLabel = "glTF";
                const jsonText = new TextDecoder("utf-8").decode(bytes);
                const { gltf, missingCount } = await loadGltfJsonWithSiblings(jsonText);
                loadedRoot = gltf.scene || gltf.scenes?.[0] || new THREE.Group();
                animations = gltf.animations || [];
                if (missingCount > 0) extraNote = `${missingCount} missing asset(s)`;
            } else {
                throw new Error(`Unsupported 3D format: ${ext || "(unknown)"}`);
            }

            if (disposed) { disposeObjectTree(loadedRoot); return; }

            modelGroup = loadedRoot;
            lastLoadedKind = formatLabel;

            modelGroup.traverse((child) => {
                if (child.isMesh) {
                    originalMaterials.set(child, child.material);
                }
            });

            const { size } = applyUpAxisAndPlace(modelGroup, formatLabel);
            scene.add(modelGroup);
            applyShadingMode();
            rebuildHelpers();
            frameCamera();
            setupAnimations(modelGroup, animations);

            const stats = computeStats(modelGroup);
            renderStatsHud(formatLabel, stats, size, extraNote);
            setOverlay(null);
        } catch (err) {
            setOverlay(`Failed to parse 3D model (${api.file.name}):\n${err && err.message ? err.message : err}`, true);
        }
    }

    function resize() {
        if (!renderer || !camera) return;
        const w = Math.max(1, canvasHost.clientWidth);
        const h = Math.max(1, canvasHost.clientHeight);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h, false);
    }

    resizeObs = new ResizeObserver(() => resize());
    resizeObs.observe(canvasHost);
    resize();

    renderer.domElement.addEventListener("dblclick", () => frameCamera());

    animToggleBtn.addEventListener("click", () => {
        if (!currentAction) return;
        animPlaying = !animPlaying;
        currentAction.paused = !animPlaying;
        animToggleBtn.textContent = animPlaying ? "Pause" : "Play";
    });
    animSelectEl.addEventListener("change", () => {
        if (!mixer) return;
        const idx = parseInt(animSelectEl.value, 10);
        const clip = animClips[idx];
        if (!clip) return;
        if (currentAction) currentAction.stop();
        currentAction = mixer.clipAction(clip);
        currentAction.play();
        currentAction.paused = !animPlaying;
    });

    api.onAction(({ id }) => {
        if (id === "reset_view") {
            frameCamera();
        } else if (id === "toggle_wireframe") {
            shadingMode = shadingMode === "wireframe" ? "shaded" : "wireframe";
            applyShadingMode();
            updateDocActions();
        } else if (id === "toggle_normals") {
            shadingMode = shadingMode === "normals" ? "shaded" : "normals";
            applyShadingMode();
            updateDocActions();
        } else if (id === "toggle_grid") {
            showGrid = !showGrid;
            if (gridHelper) gridHelper.visible = showGrid;
            updateDocActions();
        } else if (id === "toggle_rotate") {
            autoRotate = !autoRotate;
            controls.autoRotate = autoRotate;
            updateDocActions();
        }
    });

    api.onSettingsChanged(({ settings: next }) => {
        settings = next || {};
        shadingMode = ["shaded", "wireframe", "normals"].includes(settings.shading) ? settings.shading : "shaded";
        showGrid = settings.showGrid !== false;
        showAxes = !!settings.showAxes;
        autoRotate = !!settings.autoRotate;
        const nextUp = ["auto", "Y-up", "Z-up"].includes(settings.upAxis) ? settings.upAxis : "auto";
        const upChanged = nextUp !== upAxisSetting;
        upAxisSetting = nextUp;

        controls.autoRotate = autoRotate;
        if (gridHelper) gridHelper.visible = showGrid;
        if (axesHelper) axesHelper.visible = showAxes;
        applyShadingMode();
        if (upChanged && modelGroup) {
            const { size } = applyUpAxisAndPlace(modelGroup, lastLoadedKind);
            rebuildHelpers();
            frameCamera();
            renderStatsHud(lastLoadedKind, computeStats(modelGroup), size);
        }
        updateDocActions();
    });

    api.onThemeChanged(() => applySceneTheme());
    api.onFileChanged(() => loadModel());

    applySceneTheme();
    updateDocActions();
    await loadModel();

    const clock = new THREE.Clock();
    function animate() {
        if (disposed) return;
        rafId = requestAnimationFrame(animate);
        const dt = clock.getDelta();
        if (mixer && animPlaying) mixer.update(dt);
        controls.update();
        renderer.render(scene, camera);
    }
    animate();

    return () => {
        disposed = true;
        if (rafId) cancelAnimationFrame(rafId);
        if (resizeObs) resizeObs.disconnect();
        clearModel();
        if (gridHelper) disposeObjectTree(gridHelper);
        if (axesHelper) disposeObjectTree(axesHelper);
        if (normalMaterial) normalMaterial.dispose();
        if (envRT) envRT.dispose();
        if (pmrem) pmrem.dispose();
        if (controls) controls.dispose();
        if (renderer) {
            renderer.dispose();
            if (renderer.domElement && renderer.domElement.parentNode) {
                renderer.domElement.parentNode.removeChild(renderer.domElement);
            }
        }
    };
}