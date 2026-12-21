"use strict";

// Pure helpers for the browser sharer. Loaded as a classic script in the page
// (window.ShareCore) and imported by Node for tests (module.exports).
(function (root, factory) {
    const core = factory();
    if (typeof module === "object" && module.exports) module.exports = core;
    else root.ShareCore = core;
})(typeof self !== "undefined" ? self : globalThis, function () {
    // Same numbers as HostedQuality in Hosted/HostedPeer.swift.
    const qualities = {
        balanced: { frameRate: 15, bitrate: 1_600_000, shortEdge: 720 },
        lower: { frameRate: 12, bitrate: 500_000, shortEdge: 360 }
    };

    function parseQuality(value) {
        return typeof value === "string" && value.length <= 32 && Object.hasOwn(qualities, value) ? value : null;
    }

    function encodingFor(name, width, height) {
        const target = qualities[name] || qualities.balanced;
        const shortEdge = Math.min(width || 0, height || 0);
        const scale = shortEdge > target.shortEdge ? shortEdge / target.shortEdge : 1;
        return {
            maxBitrate: target.bitrate,
            maxFramerate: target.frameRate,
            scaleResolutionDownBy: Math.max(1, Math.round(scale * 100) / 100)
        };
    }

    // H.264 baseline first, then VP8, then everything else; repair codecs last.
    // Mirrors preferCodecs in Hosted/HostedPeer.swift.
    function codecRank(codec) {
        const mime = String(codec.mimeType || "").toLowerCase();
        if (mime === "video/h264" && /profile-level-id=42[ec]0/i.test(codec.sdpFmtpLine || "")) return 0;
        if (mime === "video/vp8") return 1;
        if (/^video\/(rtx|red|ulpfec|flexfec-03)$/.test(mime)) return 3;
        return 2;
    }

    function sortCodecs(codecs) {
        return codecs
            .map((codec, index) => [codec, index])
            .sort((a, b) => codecRank(a[0]) - codecRank(b[0]) || a[1] - b[1])
            .map(([codec]) => codec);
    }

    // The pairing Worker accepts only host candidates and descriptions up to 65,536 characters.
    // Returns null when the offer is acceptable, otherwise a reason code.
    function offerProblem(sdp) {
        if (typeof sdp !== "string" || !sdp.startsWith("v=0")) return "invalid";
        if (sdp.length > 65_536) return "too-large";
        const candidates = sdp.split(/\r?\n/).filter(line => line.startsWith("a=candidate:"));
        if (candidates.some(line => !/ typ host(?: |$)/.test(line))) return "non-host-candidate";
        if (!candidates.length) return "no-candidate";
        return null;
    }

    // Browsers replace local IPs in host candidates with random "<uuid>.local" names unless the page has
    // capture permission. Returns "hidden", "visible" (at least one real address) or "none".
    function addressVisibility(sdp) {
        const addresses = String(sdp).split(/\r?\n/)
            .filter(line => line.startsWith("a=candidate:"))
            .map(line => line.split(" ")[4] || "");
        if (!addresses.length) return "none";
        return addresses.some(address => !address.toLowerCase().endsWith(".local")) ? "visible" : "hidden";
    }

    function formatElapsed(seconds) {
        const tenths = Math.max(0, Math.floor(seconds * 10));
        const minutes = Math.floor(tenths / 600);
        const rest = Math.floor(tenths / 10) % 60;
        return String(minutes).padStart(2, "0") + ":" + String(rest).padStart(2, "0") + "." + (tenths % 10);
    }

    return { qualities, parseQuality, encodingFor, codecRank, sortCodecs, offerProblem, addressVisibility, formatElapsed };
});
