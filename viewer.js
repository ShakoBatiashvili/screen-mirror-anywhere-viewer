"use strict";

const element = id => document.getElementById(id);
const join = element("join");
const pairing = element("pairing");
const player = element("player");
const stage = element("stage");
const video = element("video");
const quality = element("quality");
const status = element("status");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const initialStats = ["resolution", "bitrate", "frames", "codec", "route"];
const preferencesKey = "screen-mirror-hosted-preferences";
const roomKey = "screen-mirror-hosted-room";
let room;
let peer;
let channel;
let generation = 0;
let revision = 0;
let activated = false;
let source = "";
let viewState = readStore(localStorage, preferencesKey) || {};
let bytesSince;
let previousReport;

function readStore(storage, key) {
    try { return JSON.parse(storage.getItem(key)); } catch { return null; }
}

function writeStore(storage, key, value) {
    try {
        if (value === null) storage.removeItem(key);
        else storage.setItem(key, JSON.stringify(value));
    } catch {}
}

function say(message) {
    if (status.textContent !== message) status.textContent = message;
}

function applyPreferences() {
    const fill = viewState.fit === "fill";
    const rotation = [0, 90, 180, 270].includes(viewState.rotation) ? viewState.rotation : 0;
    const sideways = rotation % 180 !== 0;
    video.style.objectFit = fill ? "cover" : "contain";
    video.style.width = sideways ? stage.clientHeight + "px" : "100%";
    video.style.height = sideways ? stage.clientWidth + "px" : "100%";
    video.style.transform = "translate(-50%, -50%) rotate(" + rotation + "deg)";
    element("fit").setAttribute("aria-pressed", !fill);
    element("fill").setAttribute("aria-pressed", fill);
    const showStats = viewState.stats === true;
    element("stats").hidden = !showStats;
    element("show-stats").setAttribute("aria-expanded", showStats);
    quality.value = viewState.quality === "lower" ? "lower" : "balanced";
}

function updateView(change) {
    viewState = Object.assign(viewState, change);
    writeStore(localStorage, preferencesKey, viewState);
    applyPreferences();
}

function sendQuality() {
    if (channel?.readyState === "open") channel.send(quality.value);
}

async function api(path, method = "GET", body, token) {
    const base = window.screenMirrorPairingService;
    if (!base) throw new Error("The HTTPS pairing service has not been configured.");
    const headers = {};
    if (token) headers.Authorization = "Bearer " + token;
    if (body) headers["Content-Type"] = "application/json";
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8500);
    try {
        const response = await fetch(base + path, {
            method, headers, body: body && JSON.stringify(body), cache: "no-store",
            credentials: "omit", redirect: "error", signal: controller.signal
        });
        const value = await response.json();
        if (!response.ok) {
            const error = new Error(value.error || "Pairing failed (HTTP " + response.status + ").");
            error.status = response.status;
            throw error;
        }
        return value;
    } finally {
        clearTimeout(timeout);
    }
}

function roomAPI(path = "", method, body) {
    return api("/v1/rooms/" + room.id + path, method, body, room.token);
}

function closePeer() {
    if (channel) channel.onmessage = channel.onopen = channel.onclose = null;
    channel = null;
    if (peer) {
        peer.onconnectionstatechange = peer.oniceconnectionstatechange = peer.ontrack = peer.ondatachannel = null;
        peer.close();
    }
    peer = null;
    video.srcObject = null;
    video.style.visibility = "hidden";
    element("play").hidden = true;
    source = "";
    previousReport = null;
    bytesSince = undefined;
    initialStats.forEach(id => { element(id).textContent = "—"; });
}

function disconnect(message = "Enter the six-digit code.") {
    generation++;
    closePeer();
    room = null;
    revision = 0;
    activated = false;
    writeStore(sessionStorage, roomKey, null);
    if (document.fullscreenElement === player) document.exitFullscreen().catch(() => {});
    player.classList.remove("is-expanded");
    updateFullscreen();
    player.hidden = true;
    pairing.hidden = false;
    join.hidden = false;
    join.querySelector("button").disabled = false;
    element("cancel").hidden = true;
    say(message);
}

function leave(opened) {
    return api("/v1/rooms/" + opened.id + "/leave", "POST", {}, opened.token).catch(() => {});
}

function disconnectViewer() {
    if (room) void leave(room);
    disconnect();
}

function showPlayer() {
    pairing.hidden = true;
    player.hidden = false;
    applyPreferences();
}

function stateOf(pc) {
    return pc.connectionState === "failed" ? "failed" : pc.iceConnectionState;
}

function updatePlaybackStatus(pc) {
    if (peer !== pc) return;
    const state = stateOf(pc);
    video.style.visibility = ["connected", "completed"].includes(state) ? "visible" : "hidden";
    switch (state) {
    case "failed": say("Direct connection failed. Check the shared Wi-Fi or hotspot, then select Reconnect."); break;
    case "disconnected": say("Direct connection interrupted. Select Reconnect if it does not recover."); break;
    case "connected":
    case "completed":
        if (!video.videoWidth) say("Direct connection established. Waiting for decoded video…");
        else if (source === "pattern") say("Playing the connection test.");
        else if (source === "screen") say("Mirroring the shared screen.");
        else say("Video playing over a direct connection.");
        break;
    default: say("Checking direct Wi-Fi connectivity…");
    }
}

async function play() {
    try {
        await video.play();
        element("play").hidden = true;
    } catch {
        if (video.srcObject) element("play").hidden = false;
    }
}

function attach(pc) {
    const stateChanged = () => updatePlaybackStatus(pc);
    pc.oniceconnectionstatechange = stateChanged;
    pc.onconnectionstatechange = stateChanged;
    pc.ontrack = event => {
        if (peer !== pc || event.track.kind !== "video") return;
        video.srcObject = event.streams[0] || new MediaStream([event.track]);
        void play();
    };
    pc.ondatachannel = event => {
        if (peer !== pc || event.channel.label !== "controls") return;
        channel = event.channel;
        channel.onopen = sendQuality;
        channel.onmessage = message => {
            if (message.data === "ended") {
                disconnect("The sharing device ended the session.");
            } else if (message.data === "screen" || message.data === "pattern") {
                source = message.data;
                updatePlaybackStatus(pc);
            }
        };
        if (channel.readyState === "open") sendQuality();
    };
}

function waitForICE(pc) {
    return new Promise(resolve => {
        if (pc.iceGatheringState === "complete") return resolve();
        const done = () => {
            clearTimeout(timeout);
            pc.removeEventListener("icegatheringstatechange", changed);
            resolve();
        };
        const changed = () => { if (pc.iceGatheringState === "complete") done(); };
        const timeout = setTimeout(done, 10000);
        pc.addEventListener("icegatheringstatechange", changed);
    });
}

async function collectStats(pc) {
    if (pc !== peer || !pc.getStats) return;
    const report = await pc.getStats();
    if (pc !== peer) return;
    const entries = Array.from(report.values());
    const inbound = entries.find(value => value.type === "inbound-rtp" && (value.kind || value.mediaType) === "video");
    const transport = entries.find(value => value.type === "transport" && value.selectedCandidatePairId);
    const pair = transport ? report.get(transport.selectedCandidatePairId) :
        entries.find(value => value.type === "candidate-pair" && value.selected);
    const types = pair && [report.get(pair.localCandidateId)?.candidateType, report.get(pair.remoteCandidateId)?.candidateType];
    if (types?.includes("relay")) {
        disconnect("The connection reported a relay and was closed.");
        return;
    }
    const active = ["connected", "completed"].includes(stateOf(pc));
    const direct = active && types && types.every(type => type === "host" || type === "prflx");
    element("route").textContent = direct ? "Direct · " + types.join(" / ") :
        active ? "Connected · candidate pair unavailable" : stateOf(pc);
    if (!inbound) return;
    const width = inbound.frameWidth || video.videoWidth;
    const height = inbound.frameHeight || video.videoHeight;
    element("resolution").textContent = width ? width + " × " + height : "—";
    element("frames").textContent = inbound.framesDecoded === undefined ? "—" : inbound.framesDecoded.toLocaleString();
    const codec = report.get(inbound.codecId);
    element("codec").textContent = codec?.mimeType || "—";
    if (previousReport && previousReport.id === inbound.id) {
        const delta = inbound.timestamp - previousReport.timestamp;
        const bytes = inbound.bytesReceived - previousReport.bytesReceived;
        element("bitrate").textContent = delta > 0 && bytes >= 0 ? Math.round(bytes * 8 / delta) + " kb/s" : "—";
    }
    previousReport = inbound;
    if (active && !video.videoWidth && inbound.bytesReceived > 0 && !bytesSince) {
        bytesSince = Date.now();
    }
    if (bytesSince && !video.videoWidth && Date.now() - bytesSince > 8000) {
        say("Video packets arrived but no frames decoded. Try Reconnect or Lower bandwidth.");
    }
}

async function monitor(run) {
    let answer;
    let sent = false;
    let approved = false;
    while (run === generation && room) {
        if (Date.now() >= room.expires) return disconnect("Session expired. Create a new code on the sharing device.");
        try {
            const state = await roomAPI();
            if (run !== generation) return;
            if (state.status === "expired") return disconnect("Pairing expired. Create a new code on the sharing device.");
            if (state.status === "rejected") return disconnect("The sharing device declined this pairing.");
            if (state.status !== "approved") {
                say("Approve the viewer on the sharing device.");
            } else {
                if (!approved) {
                    approved = true;
                    activated = true;
                    showPlayer();
                    say("Approved. Waiting for the sharing device’s WebRTC offer…");
                }
                if (revision !== state.revision) {
                    closePeer();
                    answer = null;
                    sent = false;
                    revision = state.revision;
                }
                if (state.offer && !peer) {
                    if (typeof RTCPeerConnection !== "function") return disconnect("This browser does not support WebRTC.");
                    const pc = new RTCPeerConnection({ iceServers: [] });
                    peer = pc;
                    attach(pc);
                    try {
                        await pc.setRemoteDescription({ type: "offer", sdp: state.offer });
                        await pc.setLocalDescription(await pc.createAnswer());
                        await waitForICE(pc);
                        if (run !== generation || peer !== pc) return;
                        answer = pc.localDescription?.sdp;
                        if (!answer) throw new Error("The browser could not create an answer.");
                    } catch (error) {
                        if (run !== generation) return;
                        closePeer();
                        say("WebRTC negotiation failed. " + error.message + " Select Reconnect to retry.");
                        return;
                    }
                }
                if (answer && !sent) {
                    await roomAPI("/signal", "POST", { revision, type: "answer", sdp: answer });
                    if (run !== generation) return;
                    sent = true;
                    updatePlaybackStatus(peer);
                }
            }
        } catch (error) {
            if (run !== generation) return;
            if (error.status === 410 || error.status === 403) return disconnect(error.message);
            if (!peer || !["connected", "completed"].includes(stateOf(peer))) {
                say(error.status ? error.message : "Pairing service unreachable. Check internet access.");
            }
        }
        await sleep(sent ? 2200 : 850);
    }
}

join.addEventListener("submit", async event => {
    event.preventDefault();
    const run = ++generation;
    join.querySelector("button").disabled = true;
    element("cancel").hidden = false;
    say("Checking the code over HTTPS…");
    try {
        const opened = await api("/v1/join", "POST", { code: element("code").value });
        if (run !== generation) {
            await leave(opened);
            return;
        }
        room = opened;
        writeStore(sessionStorage, roomKey, room);
        join.hidden = true;
        await monitor(run);
    } catch (error) {
        if (run === generation) disconnect(error.message || "Could not reach the pairing service.");
    }
});

element("reconnect").addEventListener("click", async () => {
    if (!room) return;
    const button = element("reconnect");
    button.disabled = true;
    const run = ++generation;
    try {
        say("Requesting a new direct connection…");
        const latest = await roomAPI();
        if (run !== generation) return;
        await roomAPI("/reconnect", "POST", { revision: latest.revision });
        if (run !== generation) return;
        closePeer();
        revision = 0;
        button.disabled = false;
        void monitor(run);
    } catch (error) {
        if (run !== generation) return;
        if (error.status === 410 || error.status === 403) disconnect(error.message);
        else {
            say("Could not reconnect. " + error.message);
            if (peer) void monitor(run);
        }
    } finally {
        button.disabled = false;
    }
});

function updateFullscreen() {
    const active = document.fullscreenElement === player || player.classList.contains("is-expanded");
    element("fullscreen").setAttribute("aria-pressed", active);
    element("fullscreen").textContent = active ? "Exit fullscreen" : "Fullscreen";
    applyPreferences();
}

element("fullscreen").addEventListener("click", async () => {
    if (document.fullscreenElement === player) await document.exitFullscreen();
    else if (player.classList.contains("is-expanded")) player.classList.remove("is-expanded");
    else {
        try { await player.requestFullscreen(); }
        catch { player.classList.add("is-expanded"); }
    }
    updateFullscreen();
});
document.addEventListener("fullscreenchange", updateFullscreen);
window.addEventListener("resize", applyPreferences);
if (typeof ResizeObserver === "function") new ResizeObserver(applyPreferences).observe(stage);
video.addEventListener("loadeddata", () => { if (peer) updatePlaybackStatus(peer); });
video.addEventListener("playing", () => { if (peer) updatePlaybackStatus(peer); });
element("fit").addEventListener("click", () => updateView({ fit: "fit" }));
element("fill").addEventListener("click", () => updateView({ fit: "fill" }));
element("rotate").addEventListener("click", () => updateView({ rotation: ((viewState.rotation || 0) + 90) % 360 }));
element("show-stats").addEventListener("click", () => updateView({ stats: !viewState.stats }));
element("disconnect").addEventListener("click", disconnectViewer);
element("cancel").addEventListener("click", disconnectViewer);
element("play").addEventListener("click", play);
quality.addEventListener("change", () => {
    updateView({ quality: quality.value });
    sendQuality();
});
setInterval(() => { if (peer && activated) collectStats(peer).catch(() => {}); }, 1000);

applyPreferences();
if (!window.screenMirrorPairingService) {
    join.querySelector("button").disabled = true;
    say("The HTTPS pairing service is being set up.");
}
const saved = readStore(sessionStorage, roomKey);
if (saved && saved.expires > Date.now()) {
    room = saved;
    join.hidden = true;
    element("cancel").hidden = false;
    say("Restoring this viewer…");
    const run = ++generation;
    (async () => {
        try {
            const state = await roomAPI();
            if (run !== generation) return;
            if (state.status === "approved") await roomAPI("/reconnect", "POST", { revision: state.revision });
            if (run === generation) void monitor(run);
        } catch (error) {
            if (run === generation) disconnect(error.message);
        }
    })();
}
