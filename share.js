"use strict";

// The files of this page are cached separately. If the browser mixes old and new ones, stop cleanly.
const pageVersion = "2026-12-22.1";
{
    const required = ["route-help", "reveal-now", "version", "browser"];
    if (window.ShareCore?.version !== pageVersion || !required.every(id => document.getElementById(id))) {
        const status = document.getElementById("status");
        if (status) status.textContent = "Part of this page is out of date in this browser. Reload it, or close the tab and open it again.";
        document.querySelector("#create button[type=submit]")?.setAttribute("disabled", "");
        throw new Error("The files of the sharer page are from different versions.");
    }
}

const element = id => document.getElementById(id);
const core = window.ShareCore;
const keyStore = "screen-mirror-share-key";
const revealStore = "screen-mirror-share-reveal";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const initialStats = ["resolution", "bitrate", "frames", "codec", "route", "address"];

let room;
let generation = 0;
let peer;
let channel;
let sender;
let revision = null;
let localOffer = null;
let offerSent = false;
let answered = false;
let approved = false;
let requestId = null;
let deciding = false;
let quality = "balanced";
let source = "pattern";
let screen = null;
let patternStream;
let patternTrack;
let patternTimer;
let patternStart = 0;
let previousReport;
let geometry = "";
let framesSent = 0;
let hidden = null;
let microphone = null;
let answeredAt = 0;
let routeHinted = false;
let applying = Promise.resolve();
let addressHidden = false;
let waitingMessage = "Enter this code on the viewer.";
let capturing = false;
let captureRun = 0;
let captureTimer = null;

function readStore(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

function writeStore(key, value) {
    try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, JSON.stringify(value));
    } catch {}
}

function say(message) {
    if (element("status").textContent !== message) element("status").textContent = message;
}

function note(message) {
    const item = document.createElement("li");
    item.textContent = new Date().toLocaleTimeString([], { hour12: false }) + " " + message;
    const log = element("log");
    log.prepend(item);
    while (log.children.length > 40) log.lastChild.remove();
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

const roomAPI = (path = "", method, body) => api("/v1/rooms/" + room.id + path, method, body, room.token);

function render() {
    const active = Boolean(room);
    element("setup").hidden = active;
    element("session").hidden = !active;
    if (!active) return;
    element("request").hidden = !requestId;
    element("approve").disabled = element("decline").disabled = deciding;
    const ready = Boolean(peer && answered);
    element("share").hidden = Boolean(screen);
    element("share").disabled = !ready || !canShare() || capturing;
    element("stop").hidden = !screen;
    element("code").textContent = room.code;
    element("support").hidden = canShare();
    element("route-help").hidden = !(addressHidden && !microphone && canReveal());
}

function canReveal() {
    return Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function");
}

function canShare() {
    return Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === "function");
}

function updateExpiry() {
    if (!room) return;
    const left = room.codeExpires - Date.now();
    element("expiry").textContent = approved ? "Viewer approved." :
        left > 0 ? "Code valid for " + Math.floor(left / 60000) + ":" + String(Math.floor(left / 1000) % 60).padStart(2, "0") :
        "This code has expired. End the session and create a new one.";
}

function drawPattern(elapsed) {
    const canvas = element("pattern");
    const context = canvas.getContext("2d");
    const { width, height } = canvas;
    context.fillStyle = "#0d1319";
    context.fillRect(0, 0, width, height);
    context.textBaseline = "top";
    context.fillStyle = "#89ebc9";
    context.font = "600 30px system-ui, sans-serif";
    context.fillText("Screen Mirror Anywhere", 32, 28);
    context.fillStyle = "#eaf3f4";
    context.font = "700 96px ui-monospace, Menlo, monospace";
    context.fillText(core.formatElapsed(elapsed), 32, 118);
    context.fillStyle = "#19232d";
    context.fillRect(32, 276, width - 64, 16);
    context.fillStyle = "#89ebc9";
    context.fillRect(32 + (elapsed * 200) % (width - 144), 276, 80, 16);
}

function startPattern() {
    patternStart = performance.now();
    const canvas = element("pattern");
    if (typeof canvas.captureStream !== "function") throw new Error("This browser cannot send video.");
    drawPattern(0);
    patternStream = canvas.captureStream(12);
    patternTrack = patternStream.getVideoTracks()[0];
    patternTimer = setInterval(() => { if (!screen) drawPattern((performance.now() - patternStart) / 1000); }, 84);
}

function stopPattern() {
    clearInterval(patternTimer);
    patternTrack?.stop();
    patternStream = patternTrack = patternTimer = null;
}

const currentTrack = () => screen ? screen.track : patternTrack;
const currentStream = () => screen ? screen.stream : patternStream;

function send(value) {
    if (channel?.readyState === "open") channel.send(value);
}

function setSource(value) {
    source = value;
    send(value);
}

// Chrome rejects setParameters when another update ran since getParameters, so updates run one at a time.
function applyQuality() {
    applying = applying.then(updateEncoding, updateEncoding);
    return applying;
}

async function updateEncoding() {
    if (!sender) return;
    const settings = currentTrack()?.getSettings?.() || {};
    geometry = settings.width + "x" + settings.height;
    const parameters = sender.getParameters();
    if (!parameters.encodings || !parameters.encodings.length) parameters.encodings = [{}];
    Object.assign(parameters.encodings[0], core.encodingFor(quality, settings.width, settings.height));
    try {
        await sender.setParameters(parameters);
    } catch (error) {
        note("Could not apply quality: " + error.message);
    }
}

function createPeer() {
    const pc = new RTCPeerConnection({ iceServers: [] });
    const transceiver = pc.addTransceiver(currentTrack(), { direction: "sendonly", streams: [currentStream()] });
    sender = transceiver.sender;
    if (typeof transceiver.setCodecPreferences === "function" && window.RTCRtpSender?.getCapabilities) {
        try {
            transceiver.setCodecPreferences(core.sortCodecs(RTCRtpSender.getCapabilities("video").codecs));
        } catch (error) {
            note("Codec preference not applied: " + error.message);
        }
    }
    channel = pc.createDataChannel("controls");
    channel.onopen = () => send(source);
    channel.onmessage = message => {
        const value = core.parseQuality(message.data);
        if (!value) return;
        quality = value;
        element("quality").textContent = value;
        note("Viewer chose " + value + " quality");
        void applyQuality();
    };
    pc.oniceconnectionstatechange = pc.onconnectionstatechange = () => updateConnection(pc);
    void applyQuality();
    return pc;
}

function closePeer() {
    if (channel) channel.onopen = channel.onmessage = null;
    channel = null;
    if (peer) {
        peer.oniceconnectionstatechange = peer.onconnectionstatechange = null;
        peer.close();
    }
    peer = sender = null;
    localOffer = null;
    offerSent = answered = false;
    answeredAt = 0;
    previousReport = null;
    initialStats.forEach(id => { element(id).textContent = "—"; });
}

function stateOf(pc) {
    return pc.connectionState === "failed" ? "failed" : pc.iceConnectionState;
}

function routeAdvice(prefix) {
    return prefix + (addressHidden && !microphone ?
        " Your network address is hidden: use the real address button below, then select Reconnect on the viewer." :
        " Check that both devices are on the same Wi-Fi, then select Reconnect on the viewer.");
}

function updateConnection(pc) {
    if (peer !== pc) return;
    const state = stateOf(pc);
    note("Connection: " + state);
    switch (state) {
    case "connected":
    case "completed":
        say(source === "screen" ? "Sharing your screen." : "Viewer connected directly. Select Share screen.");
        break;
    case "failed": say(routeAdvice("Direct route failed.")); break;
    case "disconnected": say("Direct connection interrupted."); break;
    }
    render();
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

async function makeOffer(pc) {
    await pc.setLocalDescription(await pc.createOffer());
    await waitForICE(pc);
    const sdp = pc.localDescription?.sdp;
    const problem = core.offerProblem(sdp);
    if (problem === "no-candidate") {
        throw new Error("No local WebRTC route. Check Local Network access and Wi-Fi.");
    }
    if (problem) throw new Error("The browser produced an offer the pairing service would reject (" + problem + ").");
    const visibility = core.addressVisibility(sdp);
    element("address").textContent = visibility === "visible" ? "Real address" : "Hidden (.local name)";
    addressHidden = visibility === "hidden";
    note("Local address " + (visibility === "visible" ? "visible" : "hidden by the browser"));
    if (addressHidden && microphone) note("Address is still hidden although microphone access was granted");
    render();
    return sdp;
}

async function negotiate(run, state) {
    if (!peer || revision !== state.revision) {
        closePeer();
        revision = state.revision;
        peer = createPeer();
        note("Created connection for revision " + revision);
        say("Finding a direct route…");
        render();
    }
    const pc = peer;
    if (!offerSent) {
        if (!localOffer) localOffer = await makeOffer(pc);
        if (run !== generation || peer !== pc) return;
        await roomAPI("/signal", "POST", { revision, type: "offer", sdp: localOffer });
        if (run !== generation || peer !== pc) return;
        offerSent = true;
        note("Offer sent");
    }
    if (state.answer && !answered) {
        await pc.setRemoteDescription({ type: "answer", sdp: state.answer });
        if (run !== generation || peer !== pc) return;
        answered = true;
        answeredAt = Date.now();
        routeHinted = false;
        note("Answer applied");
        render();
    }
}

async function monitor(run) {
    while (run === generation && room) {
        if (Date.now() >= room.expires) return finish("Session expired.");
        try {
            const state = await roomAPI();
            if (run !== generation) return;
            requestId = state.status === "pending" ? state.request || null : null;
            approved = state.status === "approved";
            updateExpiry();
            if (requestId && !deciding) say("A viewer is waiting for approval.");
            else if (state.status === "expired") say("Pairing expired. End the session and create a new code.");
            else if (state.status === "rejected") say("Viewer declined. Enter the code again to retry.");
            else if (state.status === "waiting" && !peer) say(waitingMessage);
            render();
            if (approved) await negotiate(run, state);
        } catch (error) {
            if (run !== generation) return;
            if (error.status === 410) return finish("Session ended or expired.");
            if (error.status === 403) return finish("Session access was denied.");
            note("Pairing: " + error.message);
            say(error.status ? error.message : "Pairing service unreachable. Check internet access.");
        }
        await sleep(answered ? 2000 : 1000);
    }
}

async function decide(approve) {
    if (!room || !requestId || deciding) return;
    deciding = true;
    say(approve ? "Approving viewer…" : "Declining viewer…");
    render();
    try {
        await roomAPI("/approve", "POST", { approve, request: requestId });
        requestId = null;
        say(approve ? "Viewer approved." : "Viewer declined.");
    } catch (error) {
        say(error.message);
    } finally {
        deciding = false;
        render();
    }
}

function stopCapture() {
    if (!screen) return;
    const finished = screen;
    screen = null;
    finished.track.onended = finished.track.onmute = finished.track.onunmute = null;
    finished.stream.getTracks().forEach(track => track.stop());
}

async function stopScreen(message) {
    if (!screen) return;
    stopCapture();
    if (sender && patternTrack) await sender.replaceTrack(patternTrack).catch(error => note("Could not resume the test pattern: " + error.message));
    setSource("pattern");
    void applyQuality();
    note("Screen sharing stopped");
    say(message || "Sharing stopped. Sending the connection test.");
    render();
}

function endCaptureWait() {
    clearTimeout(captureTimer);
    captureTimer = null;
    capturing = false;
}

// Some browsers list getDisplayMedia but never show a picker, so the call neither resolves nor rejects.
function watchPicker(run) {
    captureTimer = setTimeout(() => {
        if (run !== captureRun || !capturing) return;
        capturing = false;
        note("Screen picker: no answer after " + core.captureWaitMs / 1000 + " s");
        say("No screen picker appeared. This browser may not support sharing its screen. Open Diagnostics to see what it reports, or try again.");
        render();
    }, core.captureWaitMs);
}

async function shareScreen() {
    if (!peer || !answered || screen || capturing) return;
    const run = ++captureRun;
    capturing = true;
    watchPicker(run);
    say("Waiting for the screen picker…");
    render();
    let stream;
    try {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    } catch (error) {
        if (run !== captureRun) return;
        endCaptureWait();
        note("Screen capture: " + error.name + (error.message ? " (" + error.message + ")" : ""));
        say(core.captureFailure(error.name, error.message));
        render();
        return;
    }
    // A later attempt, or the end of the session, replaced this one while the picker was open.
    if (run !== captureRun || screen || !peer || !sender) {
        stream.getTracks().forEach(item => item.stop());
        return;
    }
    endCaptureWait();
    const track = stream.getVideoTracks()[0];
    if (!track) {
        stream.getTracks().forEach(item => item.stop());
        say("The browser did not provide a video track.");
        render();
        return;
    }
    if ("contentHint" in track) track.contentHint = "detail";
    const settings = track.getSettings?.() || {};
    note("Screen capture: " + (settings.width || "?") + "x" + (settings.height || "?") + ", " + track.readyState + (track.muted ? ", muted" : ""));
    track.onmute = () => note("Screen track muted");
    track.onunmute = () => note("Screen track unmuted");
    screen = { stream, track };
    track.onended = () => { void stopScreen("Screen sharing ended."); };
    try {
        await sender.replaceTrack(track);
    } catch (error) {
        stopCapture();
        say("Could not send the screen: " + error.message);
        render();
        return;
    }
    setSource("screen");
    void applyQuality();
    note("Screen sharing started");
    say("Sharing your screen.");
    render();
}

async function collectStats(pc) {
    if (pc !== peer || !sender) return;
    const report = await pc.getStats();
    if (pc !== peer) return;
    const entries = Array.from(report.values());
    const outbound = entries.find(value => value.type === "outbound-rtp" && (value.kind || value.mediaType) === "video");
    const transport = entries.find(value => value.type === "transport" && value.selectedCandidatePairId);
    const pair = transport ? report.get(transport.selectedCandidatePairId) :
        entries.find(value => value.type === "candidate-pair" && value.selected);
    const types = pair && [report.get(pair.localCandidateId)?.candidateType, report.get(pair.remoteCandidateId)?.candidateType];
    const active = ["connected", "completed"].includes(stateOf(pc));
    element("route").textContent = active && types?.every(Boolean) ? "Direct · " + types.join(" / ") :
        active ? "Connected · candidate pair unavailable" : stateOf(pc);
    if (!outbound) return;
    framesSent = outbound.framesSent ?? framesSent;
    element("frames").textContent = outbound.framesSent === undefined ? "—" : outbound.framesSent.toLocaleString();
    element("resolution").textContent = outbound.frameWidth ? outbound.frameWidth + " × " + outbound.frameHeight : "—";
    element("codec").textContent = report.get(outbound.codecId)?.mimeType || "—";
    if (previousReport && previousReport.id === outbound.id) {
        const delta = outbound.timestamp - previousReport.timestamp;
        const bytes = outbound.bytesSent - previousReport.bytesSent;
        element("bitrate").textContent = delta > 0 && bytes >= 0 ? Math.round(bytes * 8 / delta) + " kb/s" : "—";
    }
    previousReport = outbound;
    const settings = currentTrack()?.getSettings?.() || {};
    if (geometry !== settings.width + "x" + settings.height) void applyQuality();
}

async function finish(message) {
    generation++;
    captureRun++;
    endCaptureWait();
    const closed = room;
    if (channel?.readyState === "open") {
        send("ended");
        await sleep(150);
    }
    closePeer();
    stopCapture();
    stopPattern();
    releaseMicrophone();
    addressHidden = false;
    room = null;
    revision = null;
    approved = false;
    requestId = null;
    deciding = false;
    source = "pattern";
    element("create").querySelector("button[type=submit]").disabled = false;
    render();
    say(message || (readStore(keyStore) ? "Select Create code to start a new session." : "Enter your publisher key."));
    if (closed) await api("/v1/rooms/" + closed.id, "DELETE", undefined, closed.token).catch(() => {});
}

function releaseMicrophone() {
    microphone?.getTracks().forEach(track => track.stop());
    microphone = null;
}

// Browsers show real local addresses only to pages with capture permission. The track stays muted and unsent.
async function revealAddress() {
    try {
        microphone = await navigator.mediaDevices.getUserMedia({ audio: true });
        microphone.getAudioTracks().forEach(track => { track.enabled = false; });
        note("Microphone permission granted to reveal the local address");
        return true;
    } catch (error) {
        note("Microphone permission: " + error.name);
        return false;
    }
}

element("create").addEventListener("submit", async event => {
    event.preventDefault();
    const key = element("key").value.trim();
    if (!key || room) return;
    const run = ++generation;
    const button = element("create").querySelector("button[type=submit]");
    button.disabled = true;
    const revealWanted = element("reveal").checked;
    const revealed = revealWanted ? await revealAddress() : false;
    if (run !== generation) { releaseMicrophone(); return; }
    say("Creating a pairing code…");
    try {
        const opened = await api("/v1/sessions", "POST", undefined, key);
        if (run !== generation) {
            releaseMicrophone();
            await api("/v1/rooms/" + opened.id, "DELETE", undefined, opened.token).catch(() => {});
            return;
        }
        writeStore(keyStore, element("remember").checked ? key : null);
        writeStore(revealStore, microphone ? true : null);
        element("reveal").checked = Boolean(microphone);
        element("forget").hidden = !element("remember").checked;
        startPattern();
        room = opened;
        approved = false;
        updateExpiry();
        render();
        waitingMessage = revealWanted && !revealed ?
            "Enter this code on the viewer. Microphone access was not granted, so your network address stays hidden." :
            "Enter this code on the viewer.";
        say(waitingMessage);
        note("Session created");
        void monitor(run);
    } catch (error) {
        if (run !== generation) return;
        releaseMicrophone();
        button.disabled = false;
        if (error.status === 401 && readStore(keyStore) === key) {
            writeStore(keyStore, null);
            element("key").value = "";
            element("forget").hidden = true;
            say("The saved key was rejected. Enter the publisher key again.");
        } else {
            say(error.status === 401 ? "The publisher key was rejected." : error.message || "Could not reach the pairing service.");
        }
    }
});

element("reveal-now").addEventListener("click", async () => {
    if (!room || microphone) return;
    const button = element("reveal-now");
    button.disabled = true;
    say("Asking for microphone access to reveal your network address…");
    const granted = await revealAddress();
    button.disabled = false;
    if (!room) { releaseMicrophone(); return; }
    if (granted) {
        element("reveal").checked = true;
        writeStore(revealStore, true);
        say("Real network address enabled. On the viewer, select Reconnect.");
    } else {
        say("Microphone access was not granted, so the address stays hidden.");
    }
    render();
});

element("forget").addEventListener("click", () => {
    writeStore(keyStore, null);
    element("key").value = "";
    element("remember").checked = false;
    element("forget").hidden = true;
    say("Saved key removed from this device.");
});
element("approve").addEventListener("click", () => decide(true));
element("decline").addEventListener("click", () => decide(false));
element("share").addEventListener("click", shareScreen);
element("stop").addEventListener("click", () => stopScreen());
element("end").addEventListener("click", () => finish());

document.addEventListener("visibilitychange", async () => {
    if (!room) return;
    if (document.hidden) {
        hidden = { at: Date.now(), frames: framesSent };
        note("Page hidden");
        return;
    }
    const away = hidden;
    hidden = null;
    if (!away) return;
    const seconds = Math.round((Date.now() - away.at) / 1000);
    if (peer) await collectStats(peer).catch(() => {});
    note("Page visible after " + seconds + " s; frames sent while away: " + (framesSent - away.frames));
});

setInterval(() => {
    updateExpiry();
    if (!peer || !answered) return;
    collectStats(peer).catch(() => {});
    if (!routeHinted && answeredAt && Date.now() - answeredAt > 20000 && !["connected", "completed"].includes(stateOf(peer))) {
        routeHinted = true;
        note("No direct route after 20 s");
        say(routeAdvice("No direct route yet."));
        render();
    }
}, 1000);

if (!window.screenMirrorPairingService) {
    element("create").querySelector("button[type=submit]").disabled = true;
    say("The HTTPS pairing service is being set up.");
} else if (typeof RTCPeerConnection !== "function") {
    element("create").querySelector("button[type=submit]").disabled = true;
    say("This browser does not support WebRTC.");
}
const savedKey = readStore(keyStore);
if (typeof savedKey === "string" && savedKey) {
    element("key").value = savedKey;
    element("remember").checked = true;
    element("forget").hidden = false;
}
element("version").textContent = core.version;
element("browser").textContent = core.environmentSummary({
    userAgent: navigator.userAgent,
    secureContext: window.isSecureContext,
    getDisplayMedia: typeof navigator.mediaDevices?.getDisplayMedia,
    peerConnection: typeof window.RTCPeerConnection
});
if (readStore(revealStore) === true) element("reveal").checked = true;
render();
// A key saved on this device connects once per page load. Ending a session returns to the form instead.
const startButton = element("create").querySelector("button[type=submit]");
if (typeof savedKey === "string" && savedKey && !startButton.disabled) startButton.click();
