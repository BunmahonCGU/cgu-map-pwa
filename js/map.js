console.log("map.js loaded");
// ------------------------------------------------------------
// Bunmahon CGU Access Map – Full Feature Version (FINAL)
// ------------------------------------------------------------ //

document.addEventListener("DOMContentLoaded", () => { initMap(); });

let tracking = true;
let lastLocation = null;
// 📍 chip state (V2.31/V2.33). Kept up here, not inside initMap(), because
// the chip code near the end of this file reads it.
let gpsDenied = false;  // V2.31: the browser refused location permission
let lastGPSFirstAt = 0;           // when this session's first position arrived
let lastLocationAccepted = 0;     // last location update the Worker accepted
let shareTurnedOnAt = 0;          // when Share My Location was last switched on
let lastLocationAt = 0; // when lastLocation was last updated (ms)
let map;
const APP_VERSION = "V2.34";

// The live site (GitHub Pages) talks to the live Worker. The V2 test site
// is served by its own Worker (wrangler.jsonc), so it talks to itself.
const LIVE_WORKER = "https://shiny-math-8471.bunmahoncgu.workers.dev";
const WORKER_BASE = location.hostname === "bunmahoncgu.github.io" ? LIVE_WORKER : location.origin;

// True while an admin is replaying archived history on this device: live
// polling stops, and nothing can be posted (see js/replay.js).
let replayMode = false;

// ===============================
// DEVICE SIGN-IN
// ===============================
// Every Worker call carries this device's token. A device gets one by
// scanning (or typing) an enrolment code made by an admin, or by
// entering the admin PIN. It's kept in localStorage, so app updates
// don't sign anyone out; the Worker extends it 90 days from each use.
let deviceToken = localStorage.getItem("deviceToken");

function apiFetch(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (deviceToken) headers.Authorization = "Bearer " + deviceToken;
  return fetch(WORKER_BASE + path, { ...options, headers }).then(res => {
    if (res.status === 401) showSignIn();
    return res;
  });
}

// The app never sends the admin PIN itself, only this hash of it.
async function hashPin(pin) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("cgu-map-pin:" + pin.trim()));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

// Updates in these categories are hidden from the non-verbose list and
// don't play the alert sound.
const NOISY_CATEGORIES = ["Team", "Zone", "Cleared"];

// ===============================
// SCREEN WAKE LOCK (keeps location updates flowing while sharing)
// ===============================
// Runs both the native Wake Lock API AND a silent looping video at the
// same time — not an either/or. iOS can report navigator.wakeLock as
// supported yet still not reliably prevent auto-lock in a home-screen-
// installed PWA, so the video runs as a belt-and-braces fallback rather
// than only when the native API is detected as absent.
let wakeLock = null;
let noSleepVideo = null;

function getNoSleepVideo() {
  if (!noSleepVideo) {
    noSleepVideo = document.getElementById("nosleep-video");
    if (noSleepVideo) {
      // A short muted video's loop attribute isn't reliable on iOS;
      // jump back before it ends instead so it keeps "playing" forever.
      noSleepVideo.addEventListener("timeupdate", () => {
        if (noSleepVideo.currentTime > 0.5) {
          noSleepVideo.currentTime = Math.random();
        }
      });
    }
  }
  return noSleepVideo;
}

function updateWakeLockStatus(text, color) {
  const el = document.getElementById("wakelock-status");
  if (el) {
    el.textContent = text;
    el.style.color = color;
  }
}

// V2.34: the message shows "staying awake" straight away and turns red
// only if both ways of keeping the screen on actually fail. iPhone
// home-screen apps can keep the screen on without ever answering the
// request, so no answer is not treated as failure. The two are tried
// side by side so one that never answers doesn't hold up the other.
async function requestWakeLock() {
  updateWakeLockStatus("Screen: staying awake", "green");

  const native = ("wakeLock" in navigator)
    ? navigator.wakeLock.request("screen").then(lock => {
        wakeLock = lock;
        lock.addEventListener("release", () => console.log("Wake Lock released"));
        console.log("Wake Lock acquired");
        // Share switched off while this was waiting: let go again.
        if (localStorage.getItem("shareLocation") !== "true") releaseWakeLock();
        return true;
      }, err => {
        console.warn("Wake Lock request failed:", err);
        return false;
      })
    : Promise.resolve(false);

  const video = getNoSleepVideo();
  const videoPlay = video
    ? video.play().then(() => true, err => {
        console.warn("NoSleep video play failed:", err);
        return false;
      })
    : Promise.resolve(false);

  const [nativeOk, videoOk] = await Promise.all([native, videoPlay]);
  if (localStorage.getItem("shareLocation") !== "true") {
    if (videoOk && video) video.pause();
    return;
  }
  if (!nativeOk && !videoOk) {
    updateWakeLockStatus("Screen: could not stay awake", "red");
  }
}

async function releaseWakeLock() {
  updateWakeLockStatus("", ""); // V2.33: clear at once, before anything is awaited
  if (wakeLock) {
    try {
      await wakeLock.release();
    } catch (err) {
      // already released
    }
    wakeLock = null;
  }
  const video = getNoSleepVideo();
  if (video) {
    video.pause();
  }
  updateWakeLockStatus("", "");
}

// Browsers auto-release the lock once the tab is hidden/backgrounded;
// re-acquire it when the tab becomes visible again, if still sharing.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && localStorage.getItem("shareLocation") === "true") {
    requestWakeLock();
  }
});

// ===============================
// USER ID (persistent anonymous)
// ===============================
// crypto.randomUUID() needs Safari 15.4+/iOS 15.4+; fall back to
// crypto.getRandomValues() (much broader support), and finally to
// Math.random() so an unsupported browser never fails to load the app.
function generateUUID() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0"));
    return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}`;
  }
  // Last-resort fallback: not cryptographically strong, but keeps the
  // app usable on a browser/context with neither API available.
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

let userId = localStorage.getItem('userId');
if(!userId) {
  userId = generateUUID();
  localStorage.setItem('userId', userId);
}

// Fixed, well-separated colors for the standard teams (hashing the names
// put 7 of the 8 in near-identical greens). None is red, which is kept
// for Sighting pins; names stay readable in black on all of them.
const teamColors = {
    Alpha: "#4da3ff",   // blue
    Bravo: "#ffa53d",   // orange
    Charlie: "#5cd65c", // green
    Delta: "#b388ff",   // purple
    Echo: "#ffe14d",    // yellow
    Foxtrot: "#ff8fd8", // pink
    Golf: "#3fe0d0",    // teal
    Hotel: "#c8a27a"    // tan
};

function getTeamColor(team) {
    if (!team) return "#ffffff"; // white for no-team

    // Any other team name falls back to a hashed hue.
    if (!teamColors[team]) {
        // Deterministic hash of the team name -> hue, so every device shows
        // the same team the same color without needing to sync anything
        // (this used to be Math.random(), so two phones could show "Bravo"
        // in two different colors).
        let hash = 0;
        for (let i = 0; i < team.length; i++) {
            hash = (hash * 31 + team.charCodeAt(i)) >>> 0;
        }
        let hue = hash % 360;
        // Bright red is reserved for Sighting pins, so no team gets a red.
        if (hue < 25 || hue > 335) hue = (hue + 180) % 360;
        teamColors[team] = `hsl(${hue}, 70%, 80%)`;
    }

    return teamColors[team];
}

const liveUserIcon = L.divIcon({
    className: "live-user-icon",
    html: `
        <div class="live-user-wrapper">
            <div class="live-user-dot"></div>
            <div class="live-user-name"></div>
            <div class="live-user-time"></div>
        </div>
    `,
    iconSize: [80, 40],     // ⭐ REQUIRED for OMS
    iconAnchor: [40, 20]    // ⭐ REQUIRED for OMS
});

const userIcon = L.divIcon({
  className: "user-location-icon",
  iconSize: [28, 28], // size of the dot
  iconAnchor: [14, 14] // center the dot on the location
});
const blankIcon = L.icon({
    iconUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2gYf8AAAAASUVORK5CYII=",
    iconSize: [40, 40],
    iconAnchor: [20, 20]
});



// Disable Leaflet HTML sanitization so <img> tags are not stripped
L.Popup.prototype.options.sanitize = false;

// Leaflet's map keyboard shortcuts listen on the whole page once the map
// has been tapped, and treat "6" (as well as - + =) as zoom keys, so
// those key presses never reached a text box (V2.19). Ignore any key
// pressed while typing in a field.
(function () {
  const leafletKeyDown = L.Map.Keyboard.prototype._onKeyDown;
  L.Map.Keyboard.prototype._onKeyDown = function (e) {
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    return leafletKeyDown.call(this, e);
  };
})();

// Safely escape user-controlled text (displayName, alert message/category)
// before inserting it via innerHTML.
function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str == null ? "" : String(str);
  return div.innerHTML;
}

// Compact "time since" label for Cleared pins, e.g. "45m" or "2h15m".
// Recomputed fresh every time the Cleared layer rebuilds (every refresh),
// so it stays live without any extra polling of its own.
function formatElapsedTime(fromTimestamp, now = Date.now()) {
  const ms = now - new Date(fromTimestamp).getTime();
  const totalMinutes = Math.max(0, Math.floor(ms / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h${minutes}m` : `${minutes}m`;
}

// Extract label safely (iconUrl → label → name)
function getFeatureLabel(feature) {
  const props = feature.properties || {};
  if (props._umap_options && props._umap_options.iconUrl) {
    return props._umap_options.iconUrl;
  }
  if (props.label) return props.label;
  return props.name || "";
}

// Extract prefix safely: leading letters only (e.g. WAP4a → WAP)
function getFeaturePrefixFromName(name) {
  const match = (name || "").match(/^[A-Za-z]+/);
  return match ? match[0] : "";
}
// *** FIX: Block the next synthetic click after submit ***
function blockNextMapClick() {
  const blocker = e => {
    L.DomEvent.stopPropagation(e);
    map.off("click", blocker);
  };
  map.on("click", blocker);
}

// ------------------------------------------------------------
// uMap-style popup formatter (FINAL)
// ------------------------------------------------------------
function formatUmapPopup(raw) {
  if (!raw) return "";
  raw = raw.replace(/^"(.*)"$/s, "$1");
  let out = raw;

  // --- 0) Extract iframes so they don't get <br/> inserted ---
  const iframes = [];
  out = out.replace(/<iframe[\s\S]*?<\/iframe>/gi, (match) => {
    const token = `__IFRAME_${iframes.length}__`;
    iframes.push(match);
    return token;
  });

  // --- 1) uMap {{image}} syntax ---
  out = out.replace(
    /\{\{\s*(https?:\/\/[^}\s]+)\s*\}\}/gi,
    '<img src="$1" style="max-width:100%; margin-top:6px;"/>'
  );

  // --- 2) Remove Markdown image syntax ---
  out = out.replace(/!\[[^\]]*\]\([^)]+\)/g, "");

  // --- 3) Remove escaped <img> ---
  out = out.replace(/&lt;img[^&]*&gt;/gi, "");

  // --- 4) Convert line breaks ---
  out = out.replace(/\n/g, "<br/>");
  out = out.replace(/##/g, "<br/>");

  // --- 5) Bold ---
  out = out.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");

  // --- 6) Auto‑link remaining URLs ---
  out = out.replace(
    /(?<!["'=])(https?:\/\/[^\s<]+)/g,
    '<a href="$1" target="_blank">$1</a>'
  );

  // --- 7) Restore iframe blocks (clean, untouched) ---
  iframes.forEach((iframe, i) => {
    out = out.replace(`__IFRAME_${i}__`, iframe);
  });

  return out;
}

// ------------------------------------------------------------
// SVG Icon Factory (40×40, minified SVG strings)
// ------------------------------------------------------------
function makeSvgIcon(shape, color, label, options) {
  let svg = "";
  const fontSize = (options && options.fontSize) || 12;
  const textColor = (options && options.textColor) || "white";
  // A thick white stroke drawn UNDER the text fill (paint-order) acts as a
  // halo, keeping the label legible over the pin's own border regardless
  // of where the text happens to fall — used for longer labels like the
  // Cleared pins' elapsed-time text.
  const textHaloAttrs = (options && options.halo)
    ? ' stroke="white" stroke-width="3" paint-order="stroke" stroke-linejoin="round"'
    : '';
  const textAttrs = 'font-size="' + fontSize + '" fill="' + textColor + '"' + textHaloAttrs;

  if (shape === "circle-pin") {
    svg =
      '<svg width="40" height="40" viewBox="0 0 40 40">' +
      '<path d="M20 3 C11 3 5 9 5 17 C5 27 20 38 20 38 C20 38 35 27 35 17 C35 9 29 3 20 3 Z" fill="' +
      color +
      '" stroke="black" stroke-width="2"/>' +
      '<text x="20" y="17" text-anchor="middle" ' + textAttrs + ' font-family="sans-serif">' +
      label +
      "</text></svg>";
  }

  if (shape === "square-pin") {
    svg =
      '<svg width="40" height="40" viewBox="0 0 40 40">' +
      '<path d="M10 5 H30 V17 C30 27 20 38 20 38 C20 38 10 27 10 17 Z" fill="' +
      color +
      '" stroke="black" stroke-width="2"/>' +
      '<text x="20" y="15" text-anchor="middle" ' + textAttrs + ' font-family="sans-serif">' +
      label +
      "</text></svg>";
  }

  if (shape === "defib-pin") {
    svg =
      '<svg width="40" height="40" viewBox="0 0 40 40">' +
      '<path d="M20 3 C11 3 5 9 5 17 C5 27 20 38 20 38 C20 38 35 27 35 17 C35 9 29 3 20 3 Z" fill="' +
      color +
      '" stroke="black" stroke-width="2"/>' +
      '<path d="M12 22l4-6 2 4 2-3 6 5" stroke="white" stroke-width="2" fill="none"/>' +
      '<text x="20" y="17" text-anchor="middle" ' + textAttrs + ' font-family="sans-serif">' +
      label +
      "</text></svg>";
  }

  if (shape === "monument") {
    svg =
      '<svg width="40" height="40" viewBox="0 0 40 40">' +
      '<path d="M14 32h12v-3H14zm3-6h6V10h-6z" fill="' +
      color +
      '" stroke="black" stroke-width="2"/>' +
      "</svg>";
  }

  return L.divIcon({
    html: svg,
    className: "",
    iconSize: [40, 40],
    iconAnchor: [20, 38],
    popupAnchor: [0, -38]
  });
}

// ------------------------------------------------------------
// Fix error on admin button
// ------------------------------------------------------------
const adminBtn = document.getElementById("adminButton");
if (adminBtn) {
  adminBtn.onclick = () => {
    document.getElementById("adminPanel").classList.toggle("open");
  };
}

// ------------------------------------------------------------
// Icon definitions by prefix
// ------------------------------------------------------------
const iconMap = {
  CWA: { shape: "monument", color: "white" },
  LA: { shape: "circle-pin", color: "orange" },
  D: { shape: "defib-pin", color: "red" },
  WAP: { shape: "circle-pin", color: "blue" },
  WJ: { shape: "square-pin", color: "blue" },
  EAP: { shape: "circle-pin", color: "pink" },
  EJ: { shape: "square-pin", color: "pink" }
};

const geojsonOptions = {
  style: feature => {
    const name = feature.properties.name || "";
    const prefix = getFeaturePrefixFromName(name);

    if (feature.geometry.type === "LineString") {
      if (prefix === "WR") return { color: "blue", weight: 4 };
      if (prefix === "ER") return { color: "pink", weight: 4 };
      if (prefix === "LR") return { color: "orange", weight: 4 };
      if (prefix === "CAP") return { color: "white", weight: 4 };
    }
    return {};
  },

  pointToLayer: (feature, latlng) => {
    if (feature.geometry.type !== "Point") return;
    const props = feature.properties || {};
    const name = props.name || "";
    const prefix = getFeaturePrefixFromName(name);
    const label = getFeatureLabel(feature);
    const iconDef = iconMap[prefix] || { shape: "circle-pin", color: "blue" };
    const icon = makeSvgIcon(iconDef.shape, iconDef.color, label);
    const [lng, lat] = feature.geometry.coordinates;
    const marker = L.marker([lat, lng], { icon });
    if (layerGroups[prefix]) {
      layerGroups[prefix].addLayer(marker);
    }
    return marker;
  },

  onEachFeature: (feature, layer) => {
    // ⬅️ back to prefix-based grouping for lines
    if (feature.geometry && feature.geometry.type === "LineString") {
      const name = (feature.properties && feature.properties.name) || "";
      const prefix = getFeaturePrefixFromName(name);
      if (layerGroups[prefix]) {
        layerGroups[prefix].addLayer(layer);
      }
    }

    // ---------- POPUP LOGIC ----------
    if (feature.properties) {
      const props = feature.properties;
      const raw =
        props.description ||
        props.popupContent ||
        (props._umap_options && props._umap_options.description) ||
        (props._umap_options && props._umap_options.popupContent) ||
        "";
      //console.log("RAW POPUP INPUT >>>", JSON.stringify(raw));

      let popup = formatUmapPopup(raw);

      if (feature.geometry && feature.geometry.type === "Point") {
        const [lon, lat] = feature.geometry.coordinates;
        popup = popup
          .replaceAll("{lat}", lat)
          .replaceAll("{lng}", lon)
          .replaceAll("{lon}", lon);
      }

      if (feature.geometry.type === "LineString") {
        if (/\{(measure|length|distance)\}/i.test(popup)) {
          const coords = feature.geometry.coordinates;
          if (Array.isArray(coords) && coords.length > 1) {
            const latlngs = coords.map(c => L.latLng(c[1], c[0]));
            const R = 6371000;

            function segmentDistance(a, b) {
              const rad = Math.PI / 180;
              const dLat = (b.lat - a.lat) * rad;
              const dLon = (b.lng - a.lng) * rad;
              const lat1 = a.lat * rad;
              const lat2 = b.lat * rad;
              const sinDLat = Math.sin(dLat / 2);
              const sinDLon = Math.sin(dLon / 2);
              const h =
                sinDLat * sinDLat +
                Math.cos(lat1) * Math.cos(lat2) * sinDLon * sinDLon;
              return 2 * R * Math.asin(Math.sqrt(h));
            }

            let lengthMeters = 0;
            for (let i = 0; i < latlngs.length - 1; i++) {
              lengthMeters += segmentDistance(latlngs[i], latlngs[i + 1]);
            }
            const lengthRounded = Math.round(lengthMeters);
            popup = popup.replace(
              /\{(measure|length|distance)\}/gi,
              lengthRounded + " m"
            );
          }
        }
      }

      if (feature.geometry.type === "Polygon" && /\{area\}/i.test(popup)) {
        const rings = feature.geometry.coordinates[0];
        if (Array.isArray(rings) && rings.length > 2) {
          const R = 6371000;
          function toRad(d) {
            return (d * Math.PI) / 180;
          }
          let area = 0;
          for (let i = 0; i < rings.length - 1; i++) {
            const [lon1, lat1] = rings[i];
            const [lon2, lat2] = rings[i + 1];
            area +=
              toRad(lon2 - lon1) *
              (2 + Math.sin(toRad(lat1)) + Math.sin(toRad(lat2)));
          }
          area = Math.abs((area * R * R) / 2);
          const areaRounded = Math.round(area);
          popup = popup.replace(/\{area\}/gi, areaRounded + " m²");
        }
      }

      if (
        popup.includes("{Elevation}") ||
        popup.includes("{elevation}") ||
        popup.includes("{ele}")
      ) {
        let elevation = null;
        if (feature.geometry && feature.geometry.type === "Point") {
          const coords = feature.geometry.coordinates;
          if (coords.length >= 3 && typeof coords[2] === "number") {
            elevation = coords[2];
          }
        }
        if (elevation === null && typeof props.ele === "number")
          elevation = props.ele;
        if (elevation === null && typeof props.elevation === "number")
          elevation = props.elevation;

        const elevationText = elevation !== null ? elevation + " m" : "N/A";
        popup = popup
          .replaceAll("{Elevation}", elevationText)
          .replaceAll("{elevation}", elevationText)
          .replaceAll("{ele}", elevationText);
      }

      //console.log("FINAL POPUP  >>>", popup);
      layer.bindPopup(popup, { maxWidth: 400, className: "custom-popup" });
    }
  }
};



// ------------------------------------------------------------
// Layer groups (toggleable)
// ------------------------------------------------------------
const layerGroups = {
  CWA: L.layerGroup(),
  CAP: L.layerGroup(),
  LR: L.layerGroup(),
  LA: L.layerGroup(),
  D: L.layerGroup(),
  WR: L.layerGroup(),
  WJ: L.layerGroup(),
  WAP: L.layerGroup(),
  ER: L.layerGroup(),
  EJ: L.layerGroup(),
  EAP: L.layerGroup()
};

// ===============================
// LIVE USER LOCATIONS LAYER
// ===============================
layerGroups["LIVE_USERS"] = L.layerGroup();

// ===============================
// CLEARED LOCATIONS LAYER
// ===============================
layerGroups["CLEARED"] = L.layerGroup();

// ===============================
// SIGHTINGS LAYER (bright red pins; red is kept off team colors)
// ===============================
const SIGHTING_COLOR = "#ff0000";
layerGroups["SIGHTINGS"] = L.layerGroup();

// ===============================
// ADVISORIES LAYER (V2.17): black pins, off by default
// ===============================
const ADVISORY_COLOR = "#111111";
layerGroups["ADVISORIES"] = L.layerGroup();

// ===============================
// MARKED ZONES LAYER (shaded areas, colored by the poster's team)
// ===============================
layerGroups["ZONES"] = L.layerGroup();


// ------------------------------------------------------------
// Enable GPS tracking
// ------------------------------------------------------------
let userMarker = null;
let accuracyCircle = null;
let followMode = true;



// ------------------------------------------------------------
// Load uMap JSON (local PWA copy)
// ------------------------------------------------------------
async function loadUmapFile(url) {
  const response = await fetch(url);
  const umap = await response.json();

  // Flatten all features from all layers
  let allFeatures = umap.layers.flatMap(layer => layer.features);

  // Remove uMap's top panel (the fake feature that contains W1 W2 W3…)
  allFeatures = allFeatures.filter(f => {
    const desc = f.properties?.description || "";
    // The panel always contains MANY abbreviations in one blob
    return !desc.match(/W1\b/) && !desc.match(/W2\b/);
  });

  return { type: "FeatureCollection", features: allFeatures };
}
// *** FIX: Override Leaflet's mobile blur behaviour ***
function forceControlsVisible() {
  const controls = document.querySelectorAll(".leaflet-control");

  controls.forEach(c => {
    c.style.display = "block";
    c.style.opacity = "1";
    c.style.visibility = "visible";

    // Remove Leaflet's hidden/fade classes
    c.classList.remove("leaflet-control-hidden");
    c.classList.remove("leaflet-fade-anim");
    c.classList.remove("leaflet-touching");
  });

  // Also force the control container visible
  if (map && map._controlContainer) {
    map._controlContainer.style.display = "block";
    map._controlContainer.style.opacity = "1";
    map._controlContainer.style.visibility = "visible";
  }
}
// *** FIX: Reset Leaflet's internal touch state ***
function resetLeafletTouchState() {
  if (map && map._touching) {
    map._touching = false;
  }

  // Force controls to re‑layout
  const controls = document.querySelectorAll(".leaflet-control");
  controls.forEach(c => {
    c.style.transform = "none";
    c.style.left = "";
    c.style.right = "";
    c.style.top = "";
    c.style.bottom = "";
    c.classList.remove("leaflet-touching");
    c.classList.remove("leaflet-fade-anim");
  });

  if (map._controlContainer) {
    map._controlContainer.style.transform = "none";
  }
}
// *** FIX: Reset Leaflet's map container transform ***
function resetMapTransform() {
  if (!map || !map._container) return;

  const container = map._container;

  // Reset any transform Leaflet applied
  container.style.transform = "none";

  // Also reset the control container transform
  if (map._controlContainer) {
    map._controlContainer.style.transform = "none";
  }
}
function forceEnableLeafletGestures() {
  if (!map) return;

  // Re-enable all gesture handlers
  map.touchZoom.enable();
  map.scrollWheelZoom.enable();
  map.boxZoom.enable();
  map.keyboard.enable();
  map.dragging.enable();

  // iOS Safari sometimes needs this twice
  setTimeout(() => {
    map.touchZoom.enable();
    map.dragging.enable();
  }, 50);
}

// *** FIX: Reset Leaflet's internal pan/zoom gesture state ***
function resetLeafletGestureState() {
  if (!map) return;

  // Reset pan state
  map._moved = false;
  map._moving = false;
  map._startPos = null;
  map._newPos = null;

  // Reset zoom state
  map._animatingZoom = false;
  map._zooming = false;
  map._startZoom = null;
  map._centerOffset = null;

  // Reset pan animation if present
  if (map._panAnim && map._panAnim._inProgress) {
    map._panAnim.stop();
  }

  // Reset transforms
  if (map._container) {
    map._container.style.transform = "none";
  }
  if (map._controlContainer) {
    map._controlContainer.style.transform = "none";
  }

  // Force controls visible and aligned
  const controls = document.querySelectorAll(".leaflet-control");
  controls.forEach(c => {
    c.style.transform = "none";
    c.style.left = "";
    c.style.right = "";
    c.style.top = "";
    c.style.bottom = "";
    c.style.opacity = "1";
    c.style.visibility = "visible";
    c.style.display = "block";
    c.classList.remove("leaflet-touching");
    c.classList.remove("leaflet-fade-anim");
    c.classList.remove("leaflet-control-hidden");
  });
}

// ------------------------------------------------------------
// Map initialisation
// ------------------------------------------------------------
async function initMap() {
  // --------------------------------------------------------
  // 1. Create map + initial view
  // --------------------------------------------------------

  // Ensure map container is not transformed before Leaflet initializes
  resetMapTransform();
  
  map = L.map("map").setView([52.1031, -7.3498], 12);
    // Add base map tiles

  // CC-BY 4.0 requires attribution — the worker's /reverse-geocode
  // townland lookup uses Tailte Eireann's open townland boundary data,
  // even though it never appears as a visible map layer itself.
  map.attributionControl.addAttribution('Townland data © Tailte Éireann');

  // Spiderfier for overlapping markers

const oms = new OverlappingMarkerSpiderfier(map, {
    keepSpiderfied: true,
    nearbyDistance: 20   // pixels before spiderfy triggers
});

// Optional highlight effect
oms.addListener('spiderfy', function(markers) {
    markers.forEach(m => m.setOpacity(0.9));
});
oms.addListener('unspiderfy', function(markers) {
    markers.forEach(m => m.setOpacity(1));
});


 L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}", {
  maxZoom: 19,
  attribution: "Tiles © Esri"
}).addTo(map);
  // Fix invisible map on load
  setTimeout(() => map.invalidateSize(), 250);  
  window.addEventListener("load", () => map.invalidateSize());
  document.addEventListener("visibilitychange", () => map.invalidateSize());

  // --------------------------------------------------------
  // 2. Load uMap file
  // --------------------------------------------------------
  const geojson = await loadUmapFile("data/bunmahon-latest.umap");

  // --------------------------------------------------------
  // 3. Build GeoJSON layer (populates layerGroups)
  // --------------------------------------------------------
  window.umapLayer = L.geoJSON(geojson, geojsonOptions);
  // NOTE: Do NOT addTo(map) — layers start OFF

  // --------------------------------------------------------
  // 4. Build grouped, human‑readable layer control
  // --------------------------------------------------------
  const layerDisplayNames = {
    "Cliff Walks": ["CWA", "CAP"],
    "Lake Access": ["LA", "LR"],
    Defibrillator: ["D"],
    "West Roads": ["WR", "WJ"],
    "West Access Points": ["WAP"],
    "East Roads": ["ER", "EJ"],
    "East Access Points": ["EAP"]
  };

  
  const overlays = {};
  for (const [displayName, codes] of Object.entries(layerDisplayNames)) {
    const group = L.layerGroup();
    codes.forEach(code => {
      if (layerGroups[code]) {
        group.addLayer(layerGroups[code]);
      }
    });
    overlays[displayName] = group;
  }

  // --------------------------------------------------------
  // 5. Menu bar: Locations / Display / Tools (markup in index.html)
  // --------------------------------------------------------
  const locationsMenu = document.getElementById("menu-locations");
  for (const [displayName, group] of Object.entries(overlays)) {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.addEventListener("change", () => {
      if (box.checked) map.addLayer(group);
      else map.removeLayer(group);
    });
    label.append(box, displayName);
    locationsMenu.appendChild(label);
  }

  // ------------------------------------------------------------
  // 6. Display menu toggles
  // ------------------------------------------------------------
  const shareOptIn = document.getElementById("shareLocationOptIn");
  shareOptIn.checked = localStorage.getItem("shareLocation") === "true";
  if (shareOptIn.checked) {
    requestWakeLock();
  }
  shareOptIn.addEventListener("change", () => {
    localStorage.setItem("shareLocation", shareOptIn.checked ? "true" : "false");
    if (shareOptIn.checked) {
      requestWakeLock();
    } else {
      releaseWakeLock();
    }
    shareTurnedOnAt = Date.now(); // V2.32: give the first send time before warning
    // V2.33: send the last known position straight away rather than at the next 15 s tick.
    if (shareOptIn.checked && lastLat !== null) sendLocationUpdate(lastLat, lastLng);
    renderShareChip();
  });

  // Each "Show ..." box adds or removes one map layer. All start ticked
  // each time the app opens (V2.14) except Show Advisories (V2.17).
  [
    ["liveUsersToggle", "LIVE_USERS", true],
    ["showClearedToggle", "CLEARED", true],
    ["showSightingsToggle", "SIGHTINGS", true],
    ["showAdvisoriesToggle", "ADVISORIES", false],
    ["showZonesToggle", "ZONES", true],
  ].forEach(([id, layerKey, startOn]) => {
    const toggle = document.getElementById(id);
    toggle.checked = startOn;
    if (startOn) map.addLayer(layerGroups[layerKey]);
    toggle.addEventListener("change", () => {
      if (toggle.checked) map.addLayer(layerGroups[layerKey]);
      else map.removeLayer(layerGroups[layerKey]);
    });
  });

  document.getElementById("alerts-toggle").addEventListener("change", (e) => {
    const panel = document.getElementById("alerts-panel");
    panel.classList.toggle("hidden", !e.target.checked);
    if (!panel.classList.contains("hidden")) {
      closeMenus(); // the panel opens where the menu was
      // Verbose is meant to reset every time the panel is reopened,
      // not persist across a close/reopen — only while it stays open.
      const verboseToggle = document.getElementById("alerts-verbose-toggle");
      if (verboseToggle) {
        verboseToggle.checked = false;
      }
      refreshAlerts();
    }
  });

  document.getElementById("alerts-verbose-toggle").addEventListener("change", () => {
    refreshAlerts();
  });

  // The updates box stays open until its own Close button (or the Show
  // Updates box) closes it.
  document.getElementById("alerts-close").addEventListener("click", () => {
    document.getElementById("alerts-panel").classList.add("hidden");
    document.getElementById("alerts-toggle").checked = false;
  });

  // ------------------------------------------------------------
  // 7. GPS button handler (waits for DOM insertion)
  // ------------------------------------------------------------
  function attachGpsButtonHandler() {
    const locateBtn = document.querySelector('.gps-button');
    if (!locateBtn) {
      requestAnimationFrame(attachGpsButtonHandler);
      return;
    }

    // V2.31: 📍 only re-centres (and restarts GPS if it had stopped). It
    // used to toggle tracking too, so a tap to find yourself on the map
    // quietly stopped your location being sent until the next tap.
    locateBtn.addEventListener('click', () => {
      if (!tracking) {
        tracking = true;
        map.locate({
          watch: true,
          enableHighAccuracy: true,
          maximumAge: 1000,
          timeout: 10000
        });
      }
      followMode = true;
      if (lastLocation) {
        map.setView(lastLocation, map.getZoom());
      }
      locateBtn.classList.add('locate-active');
    });
  }
  attachGpsButtonHandler();

  // ------------------------------------------------------------
  // 8. GPS locationfound handler
  // ------------------------------------------------------------
  map.on("locationfound", (e) => {
    lastLocation = e.latlng;
    lastLocationAt = Date.now();
    if (!tracking) return;

    // User marker
    if (!userMarker) {
      userMarker = L.marker(e.latlng, { icon: userIcon }).addTo(map);
    } else {
      userMarker.setLatLng(e.latlng);
    }

    // Accuracy circle
    if (!accuracyCircle) {
      accuracyCircle = L.circle(e.latlng, {
        radius: e.accuracy,
        color: "#136AEC",
        fillColor: "#136AEC",
        fillOpacity: 0.15,
        weight: 2
      }).addTo(map);
    } else {
      accuracyCircle.setLatLng(e.latlng);
      accuracyCircle.setRadius(e.accuracy);
    }

    // ===============================
    // LOCATION PUBLISHING (also feeds the desktop heartbeat below)
    // ===============================
    lastGPS = Date.now();
    if (!lastGPSFirstAt) lastGPSFirstAt = lastGPS; // 📍 chip
    lastLat = e.latlng.lat;
    lastLng = e.latlng.lng;
    // GPS can fire every second or two on a moving phone; cap sends so
    // each device posts at most once per LOCATION_SEND_INTERVAL.
    if (lastGPS - lastLocationSent >= LOCATION_SEND_INTERVAL) {
      sendLocationUpdate(lastLat, lastLng);
    }


    // Follow mode
    if (followMode) {
      map.setView(e.latlng, map.getZoom());
    }
  });

  // ------------------------------------------------------------
  // 9. Stop following if user manually pans
  // ------------------------------------------------------------
  map.on("dragstart", () => {
    followMode = false;
  });

  // ------------------------------------------------------------
  // 10. Base layers (OSM + Satellite)
  // ------------------------------------------------------------
  //const osm = L.tileLayer('//{s}.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png', {
 //   maxZoom: 20,
 //   attribution: '© OpenStreetMap contributors'
 // }).addTo(map);

  const osm = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 17,
    attribution: 'Tiles © Esri'
});



  const sat = L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    {
      maxZoom: 20,
      attribution: 'Tiles © Esri'
    }
  );

  map.on("zoomend", () => {
    const z = map.getZoom();
    if (z >= 16) {
      if (!map.hasLayer(sat)) {
        map.removeLayer(osm);
        map.addLayer(sat);
      }
    } else {
      if (!map.hasLayer(osm)) {
        map.removeLayer(sat);
        map.addLayer(osm);
      }
    }
  });

  // ------------------------------------------------------------
  // 11. Refresh uMap layer
  // ------------------------------------------------------------
  async function refreshUmapLayer() {
  for (const key in layerGroups) {
    if (key === "LIVE_USERS") continue;   // do not wipe live user markers
    layerGroups[key].clearLayers();
        }
    if (window.umapLayer) {
      map.removeLayer(window.umapLayer);
        }
    const newData = await loadUmapFile("data/bunmahon-latest.umap?cachebust=" + Date.now());
    window.umapLayer = L.geoJSON(newData, geojsonOptions);

      // Re-add LIVE_USERS layer if toggle is on
    const liveUsersToggle = document.getElementById("liveUsersToggle");
    if (liveUsersToggle && liveUsersToggle.checked) {
        map.addLayer(layerGroups["LIVE_USERS"]);
    }
}

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", e => {
      if (e.data?.type === "umap-updated") {
        refreshUmapLayer();
      }
    });
  }

  // ------------------------------------------------------------
  // 12. Alerts refresh (the Refresh Map Data button went in V2.14: the
  // map file loads fresh on every start and updates poll every 15 s)
  // ------------------------------------------------------------
  refreshAlerts();
  setInterval(refreshAlerts, 15000);

  // ------------------------------------------------------------
  // 13. Enable GPS tracking
  // ------------------------------------------------------------
  map.locate({
    watch: true,
    enableHighAccuracy: true,
    maximumAge: 1000,
    timeout: 10000
  });
  // V2.31: remember a refused location permission for the 📍 warning chip.
  map.on("locationerror", e => { if (e.code === 1) gpsDenied = true; });
  map.on("locationfound", () => { gpsDenied = false; });

  // ------------------------------------------------------------
  // 14. Add GPS button (bottom-right)
  // ------------------------------------------------------------
  const gpsButton = L.control({ position: "bottomright" });
  gpsButton.onAdd = function () {
    const div = L.DomUtil.create("div", "gps-button");
    div.innerHTML = "📍";
    div.style.cursor = "pointer";
    div.style.fontSize = "28px";
    div.style.background = "white";
    div.style.padding = "6px 10px";
    div.style.borderRadius = "6px";
    div.style.boxShadow = "0 1px 4px rgba(0,0,0,0.4)";
    div.onclick = () => {
      followMode = true;
      map.locate({ setView: true, maxZoom: 17 });
    };
    return div;
  };
  gpsButton.addTo(map);

  // ------------------------------------------------------------
  // 15. Long-press map to mark a location Cleared
  // ------------------------------------------------------------
  setupLongPressClear();

  // Mark Zone drawing preview layer — created at top level (map doesn't
  // exist yet then), attached here now that it does.
  zonePreviewLayer.addTo(map);

  // Enable swipe-down-to-close for popups
  map.on("popupopen", function (e) {
    const popupEl = e.popup._container;
    const contentEl = popupEl.querySelector(".leaflet-popup-content");

    // Add grab handle if missing
    if (!popupEl.querySelector(".popup-grab")) {
      popupEl.insertAdjacentHTML("afterbegin", "<div class='popup-grab'></div>");
    }

    // Photo links in Sighting/Cleared popups open the in-app viewer.
    popupEl.querySelectorAll(".photo-link").forEach(link => {
      if (link._wired) return;
      link._wired = true;
      link.addEventListener("click", ev => {
        ev.preventDefault();
        ev.stopPropagation();
        openPhotoViewer(link.getAttribute("data-photo"));
      });
    });

    // Wire the "Delete Zone" button, if this popup has one. Must be a
    // direct listener on the button itself, not a document-level
    // delegated one — Leaflet calls L.DomEvent.disableClickPropagation()
    // on every popup container, which stops clicks from ever bubbling
    // out to a listener on document.
    const zoneDeleteBtn = popupEl.querySelector(".zone-delete-btn");
    if (zoneDeleteBtn && !zoneDeleteBtn._wired) {
      zoneDeleteBtn._wired = true;
      zoneDeleteBtn.addEventListener("click", ev => {
        ev.stopPropagation();
        const id = zoneDeleteBtn.getAttribute("data-zone-id");
        if (!id) return;
        if (!confirm("Delete this zone for everyone?")) return;
        deleteZone(id);
      });
    }

    // Wire the "Edit Zone" button the same way — direct listener, same
    // reason as above. The full record lives on the layer itself
    // (e.pop up._source._zoneData), not a data-* attribute, since it
    // needs to carry team/message/points, not just an id.
    const zoneEditBtn = popupEl.querySelector(".zone-edit-btn");
    if (zoneEditBtn && !zoneEditBtn._wired) {
      zoneEditBtn._wired = true;
      zoneEditBtn.addEventListener("click", ev => {
        ev.stopPropagation();
        const zoneData = e.popup._source && e.popup._source._zoneData;
        if (!zoneData) return;
        map.closePopup();
        requireAdmin("Admin PIN to edit zones", () => startZoneEdit(zoneData));
      });
    }

    // -------------------------------
    // Swipe‑down‑to‑close (only when at top)
    // -------------------------------
    let startY = null;
    let isDragging = false;

    popupEl.addEventListener("touchstart", function (ev) {
      startY = ev.touches[0].clientY;
      isDragging = true;
    });

    popupEl.addEventListener("touchmove", function (ev) {
      if (!isDragging) return;
      const currentY = ev.touches[0].clientY;
      const diff = currentY - startY;

      // Only close if user is at top of scroll
      const atTop = contentEl.scrollTop === 0;
      if (diff > 40 && atTop) {
        map.closePopup();
        isDragging = false;
      }
    });

    popupEl.addEventListener("touchend", function () {
      isDragging = false;
    });

    // -------------------------------
    // Tap‑outside‑to‑close (document‑scoped)
    // -------------------------------
    function handleOutsideTap(ev) {
      if (!popupEl.contains(ev.target)) {
        map.closePopup();
        document.removeEventListener("touchstart", handleOutsideTap);
        document.removeEventListener("mousedown", handleOutsideTap);
      }
    }

    document.addEventListener("touchstart", handleOutsideTap);
    document.addEventListener("mousedown", handleOutsideTap);
  });

  // *** FIX: Disable Leaflet's default blur behaviour ***
map.off("blur"); // remove Leaflet's internal blur handler

map.on("blur", () => {
  forceControlsVisible();
});

// ===============================
// LIVE USER POLLING
// ===============================
let liveUserMarkers  = {};

// Builds the icon with name/color/time baked in, rather than patching
// marker._icon's DOM after the fact — that internal node doesn't exist
// until Leaflet actually renders the marker (i.e. once its layer group
// is on the map), which isn't guaranteed at update time.
function buildLiveUserIcon(displayName, team, formattedTime) {
    const color = getTeamColor(team);
    return L.divIcon({
        className: "live-user-icon",
        html: `
            <div class="live-user-wrapper" style="background-color:${color} !important;">
                <div class="live-user-dot" style="background-color:${color};"></div>
                <div class="live-user-name">${displayName}</div>
                <div class="live-user-time">${formattedTime}</div>
            </div>
        `,
        iconSize: [80, 40],
        iconAnchor: [40, 20]
    });
}

async function refreshLiveUsers() {
    if (replayMode) return;
    try {
        const res = await apiFetch("/location/all");
        const { users, serverNow } = await res.json();
        // V2.31: timestamps are the server's, so compare with its clock.
        renderLiveUsers(users, serverNow || Date.now());
    } catch (err) {
        console.warn("Live user refresh failed:", err);
    }
}

function clearLiveUserMarkers() {
    for (const uid in liveUserMarkers) {
        oms.removeMarker(liveUserMarkers[uid]);
        layerGroups["LIVE_USERS"].removeLayer(liveUserMarkers[uid]);
        delete liveUserMarkers[uid];
    }
}

// These live inside initMap(); js/replay.js is outside it, so hand them over.
window.liveUsersApi = { renderLiveUsers, clearLiveUserMarkers, refreshLiveUsers };

// Draws the users' markers and panel list as of `now` (the real time, or
// the moment being replayed).
function renderLiveUsers(users, now) {

        // Remove stale markers (> 2 minutes)
        for (const uid in liveUserMarkers) {
            const user = users.find(u => u.userId === uid);

            if (!user || (now - user.timestamp) > 120000) {
                oms.removeMarker(liveUserMarkers[uid]);
                layerGroups["LIVE_USERS"].removeLayer(liveUserMarkers[uid]);
                delete liveUserMarkers[uid];
            }
        }

          for (const user of users) {
              const { userId, lat, lng, displayName, team } = user;

            // ----------------------------------------------------
              // HIDE USERS WITH NO NAME
              // ----------------------------------------------------
              if (!displayName || displayName.trim() === "") {          
                  // Remove existing marker if present
                  if (liveUserMarkers[userId]) {
                      oms.removeMarker(liveUserMarkers[userId]);
                      layerGroups["LIVE_USERS"].removeLayer(liveUserMarkers[userId]);
                      delete liveUserMarkers[userId];
                  }          
                  continue; // Skip rendering
              }

            const formattedTime = new Date(user.timestamp).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit"
            });
         
            // ----------------------------------------------------
            // NEW MARKER
            // ----------------------------------------------------
            if (!liveUserMarkers[userId]) {

                const marker = L.marker([lat, lng], {
                    icon: buildLiveUserIcon(displayName, team, formattedTime)
                }).addTo(layerGroups["LIVE_USERS"]);

                liveUserMarkers[userId] = marker;
                oms.addMarker(marker);

            // ----------------------------------------------------
            // UPDATE EXISTING MARKER
            // ----------------------------------------------------
            } else {

                const marker = liveUserMarkers[userId];
                marker.setLatLng([lat, lng]);
                marker.setIcon(buildLiveUserIcon(displayName, team, formattedTime));
            }
        
        }


        // ===============================
      // UPDATE USERS PANEL LIST
      // ===============================
      if (!users) return;
      const usersList = document.getElementById("users-list");
      usersList.innerHTML = ""; // clear old list

              const sortedUsers = users
          .filter(u => u.displayName && u.displayName.trim() !== "")
          .sort((a, b) => {
              const teamA = a.team || "";
              const teamB = b.team || "";
              if (teamA < teamB) return -1;
              if (teamA > teamB) return 1;
              return a.displayName.localeCompare(b.displayName);
          });

              sortedUsers
          .filter(u => u.displayName && u.displayName.trim() !== "")
          .forEach(user => {

          const { displayName, team, timestamp } = user;
      
          const li = document.createElement("li");
          li.className = "user-row";
            li.innerHTML = `
          <div class="user-name">${displayName}</div>
          <div class="user-team"${replayMode ? "" : ' title="Set team (admin)"'}>
              <span style="
                  display:inline-block;
                  width:12px;
                  height:12px;
                  border-radius:50%;
                  background:${getTeamColor(team)};
                  margin-right:6px;
              "></span>
              ${team || "(none)"}${replayMode ? "" : " ✎"}
          </div>
          <div class="user-time">${new Date(timestamp).toLocaleTimeString()}</div>
      `;

          // Tapping the team opens the admin "Set team" dialog (not in replay).
          if (!replayMode) {
              li.querySelector(".user-team").addEventListener("click", e => {
                  e.stopPropagation();
                  openTeamDialog(user);
              });
          }

          li.addEventListener("click", () => {
              const marker = liveUserMarkers[user.userId];
              if (marker) {
                  map.setView(marker.getLatLng(), 17, { animate: true });
              }
          });
      
          usersList.appendChild(li);
      });
}



setInterval(refreshLiveUsers, 10000);
console.log("map.js loaded");

// ---------------------------------------------------------
// SIMPLE LOCATION UPDATES — driven by Leaflet's own GPS watch
// (see "8. GPS locationfound handler" above); no separate
// navigator.geolocation.watchPosition() call.
// ---------------------------------------------------------

let lastGPS = 0;
let lastLat = null;
let lastLng = null;
let lastLocationSent = 0;

const LOCATION_SEND_INTERVAL = 15000;  // min gap between GPS-driven sends
const GPS_IDLE_THRESHOLD = 20000;      // no fix for this long -> heartbeat takes over

function sendLocationUpdate(lat, lng) {
  if (!tracking || localStorage.getItem("shareLocation") !== "true") return;

  console.log("sendLocationUpdate()", lat, lng);
  lastLocationSent = Date.now();

  // ===============================
  // SANITIZE TEAM VALUE (mobile fix)
  // ===============================
  let teamValue = localStorage.getItem("team");

  // Mobile Safari/Chrome sometimes returns literal "undefined"
  if (teamValue === undefined || teamValue === null || teamValue === "undefined") {
      teamValue = "";
  }

  apiFetch("/location/update", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      userId: userId,   // always the GUID
      displayName: localStorage.getItem("displayName") || null,
      team: teamValue,  // <-- ALWAYS a valid string now
      lat,
      lng,
      timestamp: Date.now(),
      token: localStorage.getItem("locationToken") || null
    })
  })
    .then(res => res.json().then(data => ({ status: res.status, data })))
    .then(({ status, data }) => {
      // Server mints a token on this userId's first-ever update; persist it
      // so every later update can prove it's the same device.
      if (data && data.token) {
        localStorage.setItem("locationToken", data.token);
      }
      if (data && data.status === "ok") lastLocationAccepted = Date.now(); // V2.32: 📍 chip
      // An admin set this phone's team from Live Users: take it on as
      // this phone's Profile team.
      if (data && data.status === "ok" && typeof data.team === "string" &&
          data.team !== (localStorage.getItem("team") || "")) {
        applyTeamFromAdmin(data.team);
      }
      if (data && data.status === "error") {
        console.error("Location update rejected:", data.error);
        // 403 means the server already has a different token on file for this
        // userId (e.g. this device's token was lost, or its very first mint
        // was never received). There's no way to recover the old token, so
        // re-register as a fresh device instead of retrying forever.
        if (status === 403) {
          console.warn("Resetting userId after rejected location token");
          localStorage.removeItem("locationToken");
          userId = generateUUID();
          localStorage.setItem("userId", userId);
        }
      }
    })
    .catch(err => console.error("Location update failed:", err));
}

function startLocationUpdates() {
  console.log("startLocationUpdates() called");

  // Desktop heartbeat (GPS idle)
  setInterval(() => {
    const now = Date.now();
  
    if (now - lastGPS > GPS_IDLE_THRESHOLD && lastLat !== null && lastLng !== null) {
      console.log("Desktop heartbeat (GPS idle)");
      sendLocationUpdate(lastLat, lastLng);   // <-- NO geolocation call
    }
  }, LOCATION_SEND_INTERVAL);
}



// Start updates immediately
startLocationUpdates();



  // ---------------------------------------------------------
  // PREVENT TOUCH EVENTS INSIDE PANELS FROM REACHING THE MAP
  // *** CONSOLIDATED FIX: event shield for admin/alerts/submit ***
  // ---------------------------------------------------------
  ["touchstart", "touchend", "touchmove", "click"].forEach(evt => {
    const stop = e => {
      e.stopPropagation();
    };
    const adminPanel = document.getElementById("admin-panel");
    const alertsPanel = document.getElementById("alerts-panel");
    const adminSubmit = document.getElementById("admin-submit");
    if (adminPanel) adminPanel.addEventListener(evt, stop, { passive: false });
    if (alertsPanel) alertsPanel.addEventListener(evt, stop, { passive: false });
    if (adminSubmit) adminSubmit.addEventListener(evt, stop, { passive: false });
  });
}

// ------------------------------------------------------------
// Initialise map
// ------------------------------------------------------------
// (initMap is called via DOMContentLoaded at the top)

// ------------------------------------------------------------
// Optional: Auto-download latest .umap file
// ------------------------------------------------------------
// async function autoDownloadUmap() {
//   const url = "https://umap.openstreetmap.fr/en/map/1393298/export/?format=umap";
//   const response = await fetch(url);
//   return await response.blob();
// }

// ------------------------------------------------------------
// Alerts: load alerts.json and show latest update
// ------------------------------------------------------------
async function loadAlerts() {
  try {
    //const url =
   //   "https://raw.githubusercontent.com/BunmahonCGU/cgu-map-pwa/main/data/alerts.json?cb=" +
   //   Date.now();
   // const res = await fetch(url, { cache: "no-store" });
const res = await apiFetch("/alerts?cb=" + Date.now(), { cache: "no-store" });

    if (!res.ok) {
      console.warn("Failed to load alerts.json:", res.status);
      return;
    }
    const json = await res.json();
    if (json.updates && json.updates.length > 0) {
      //showLatestAlert(json.updates[0]);
    }
  } catch (err) {
    console.error("Error loading alerts:", err);
  }
}

function showLatestAlert(alert) {
  if (!alert || !alert.message || !map) return;
  const html = `
    <div style="font-size:14px; line-height:1.4;">
      <strong>Latest Update:</strong><br>
      ${alert.message}<br>
      <small style="color:#666;">${new Date(alert.timestamp).toLocaleString()}</small>
    </div>
  `;
  L.popup()
    .setLatLng(map.getCenter())
    .setContent(html)
    .openOn(map);
}

// ===============================
// NEW ALERT SOUND
// ===============================
// In-memory watermark is the real source of truth (see refreshAlerts);
// seed it from localStorage best-effort so it survives page reloads too.
let lastSeenAlertTimestamp = null;
try {
  const storedLastSeen = localStorage.getItem("lastSeenAlertTimestamp");
  if (storedLastSeen !== null) lastSeenAlertTimestamp = Number(storedLastSeen);
} catch (err) {}

let audioCtx = null;
function getAudioContext() {
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    audioCtx = new AudioContextClass();
  }
  return audioCtx;
}

// Autoplay policies block audio until the page has seen a direct user
// gesture — unlock the context on the first click/tap/keypress so it's
// ready by the time a background-polled alert actually needs to play.
["click", "touchstart", "keydown"].forEach(evt => {
  document.addEventListener(evt, () => {
    const ctx = getAudioContext();
    if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
  }, { once: true, passive: true });
});

function playAlertSound() {
  const ctx = getAudioContext();
  if (!ctx) return;
  if (ctx.state === "suspended") {
    ctx.resume().catch(() => {});
  }
  try {
    const now = ctx.currentTime;
    [880, 1320].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + i * 0.15);
      gain.gain.exponentialRampToValueAtTime(0.3, now + i * 0.15 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.15 + 0.3);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.15);
      osc.stop(now + i * 0.15 + 0.3);
    });
  } catch (err) {
    console.warn("Could not play alert sound:", err);
  }
}

// ===============================
// AUTO-POSTED ALERTS (Team changes, map long-press Cleared)
// ===============================
// Posts an alert authenticated via the per-device token rather than the
// admin PIN — these come from ordinary users doing ordinary things
// (switching teams, marking an area cleared), not an admin console entry.
async function postAutoAlert(category, message, extra) {
  if (replayMode) {
    alert("Not available during replay. Exit replay first.");
    return false;
  }
  try {
    const res = await apiFetch("/alerts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        category,
        message,
        user: category === "Team" ? "System" : (localStorage.getItem("displayName") || "Unknown"),
        team: localStorage.getItem("team") || "",
        userId,
        token: localStorage.getItem("locationToken") || null,
        ...(extra || {})
      })
    });
    const data = await res.json();
    if (data.token) {
      localStorage.setItem("locationToken", data.token);
    }
    if (data.status === "error") {
      console.error(`Failed to post ${category} alert:`, data.error);
      if (data.admin) {
        setAdminLeft(0);
        alert("Admin has ended on this device, so this wasn't posted. Unlock admin (Tools → Devices) and try again.");
      }
      return false;
    }
    refreshAlerts();
    return true;
  } catch (err) {
    console.error(`Failed to post ${category} alert:`, err);
    return false;
  }
}

function postTeamChangeAlert(oldTeam, newTeam) {
  if (oldTeam === newTeam) return;
  const name = localStorage.getItem("displayName") || "Someone";
  let message;
  if (!oldTeam && newTeam) {
    message = `${name} has joined ${newTeam}`;
  } else if (oldTeam && !newTeam) {
    message = `${name} has left ${oldTeam}`;
  } else {
    message = `${name} has moved from ${oldTeam} to ${newTeam}`;
  }
  postAutoAlert("Team", message);
}

// ===============================
// LONG-PRESS MAP TO MARK A LOCATION CLEARED
// ===============================
// No native "long press" event exists in the DOM — detected manually via
// a timer started on press, cancelled on release or on moving too far.
function setupLongPressClear() {
  const LONG_PRESS_MS = 550;
  const MOVE_CANCEL_PX = 12;
  let pressTimer = null;
  let startX = 0;
  let startY = 0;

  // Leaflet's own dragging is never touched/disabled — it stays fully live
  // the whole time. Leaflet fires its own "dragstart" the moment IT decides
  // real movement occurred, which is what actually cancels our timer; the
  // manual moved() check below is just a redundant safety net on top of
  // that, not the primary signal. (An earlier version disabled
  // map.dragging during the hold, which broke panning entirely — Leaflet's
  // drag handler attaches its own listeners at mousedown time, so
  // re-enabling it mid-gesture doesn't let it pick a drag back up.)
  function cancelPress() {
    clearTimeout(pressTimer);
    pressTimer = null;
  }

  function startPress(clientX, clientY) {
    // No long-press Cleared while picking an update's location (V2.18):
    // a slow tap there should just set the location.
    if (pickLocationHandler) return;
    startX = clientX;
    startY = clientY;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      pressTimer = null;
      const rect = map.getContainer().getBoundingClientRect();
      const latlng = map.containerPointToLatLng([clientX - rect.left, clientY - rect.top]);
      blockNextMapClick(); // swallow the click Leaflet fires on release
      handleLongPressClear(latlng.lat, latlng.lng);
    }, LONG_PRESS_MS);
  }

  function moved(clientX, clientY) {
    if (!pressTimer) return;
    const dx = clientX - startX;
    const dy = clientY - startY;
    if (Math.sqrt(dx * dx + dy * dy) > MOVE_CANCEL_PX) {
      cancelPress();
    }
  }

  map.on("dragstart", cancelPress);

  const container = map.getContainer();

  container.addEventListener("mousedown", e => {
    if (e.button !== 0) return;
    startPress(e.clientX, e.clientY);
  });
  container.addEventListener("mousemove", e => moved(e.clientX, e.clientY));
  container.addEventListener("mouseup", cancelPress);
  container.addEventListener("mouseleave", cancelPress);

  container.addEventListener("touchstart", e => {
    if (e.touches.length !== 1) {
      cancelPress();
      return;
    }
    startPress(e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: true });
  container.addEventListener("touchmove", e => {
    if (e.touches.length === 1) moved(e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: true });
  container.addEventListener("touchend", cancelPress);
  container.addEventListener("touchcancel", cancelPress);
}

async function handleLongPressClear(lat, lng) {
  const proceed = confirm("Do you want to Clear this location?");

  // confirm() blocks the JS thread while it's open, and the long-press
  // timer fires it mid-hold — the mouse button is very likely still
  // physically down at that moment. Browsers can fail to deliver the
  // eventual mouseup to Leaflet's own drag-tracking listeners in that
  // case, leaving map.dragging's internal state stuck as if a drag were
  // still in progress (symptom: the cursor keeps "panning" after
  // release). Disabling/re-enabling here forces Leaflet to fully reset
  // that state — safe here specifically because it runs strictly AFTER
  // the gesture has already concluded, unlike disabling it mid-hold
  // (which is what broke panning entirely the first time this was hit).
  map.dragging.disable();
  map.dragging.enable();

  if (!proceed) return;

  postAutoAlert("Cleared", await describePlace(lat, lng), { lat, lng });
}

// A place as words: nearby road / area plus townland when the Worker
// finds them, else the coordinates. Used by Cleared and by the Handover
// panel's casualty location note (V2.27).
async function describePlace(lat, lng) {
  let address = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  try {
    const res = await apiFetch(`/reverse-geocode?lat=${lat}&lng=${lng}`);
    const data = await res.json();
    if (data.status === "ok") {
      // Nominatim gives a nearby road / coarse Electoral Division; the
      // worker also checks the tapped point against real townland
      // boundaries (Tailte Eireann open data) for genuine local
      // precision. Combine both when present.
      const parts = [];
      if (data.address) parts.push(data.address);
      if (data.townland) parts.push(`townland: ${data.townland}`);
      if (parts.length) address = parts.join(" — ");
    }
  } catch (err) {
    console.warn("Reverse geocode failed, using coordinates instead:", err);
  }
  return address;
}

// ===============================
// MARK ZONE — tap 3+ points on the map, shade the shape they enclose in
// the poster's current team color. Shared to every device the same way
// Cleared/Team alerts are (posted via postAutoAlert, category "Zone").
// ===============================
let zoneDrawing = false;
let zonePoints = []; // array of [lat, lng]
let zoneClickHandler = null;
// NOT .addTo(map) here — `map` isn't assigned until initMap() runs on
// DOMContentLoaded, which is after this top-level script finishes. It's
// added to the map once from inside initMap() instead (see below).
const zonePreviewLayer = L.layerGroup();

const zoneDrawBanner = document.getElementById("zone-draw-banner");
const zoneDrawStatus = document.getElementById("zone-draw-status");
const zoneDrawFinishBtn = document.getElementById("zone-draw-finish");
const zoneDrawCancelBtn = document.getElementById("zone-draw-cancel");

// While drawing, the shape is always black with white-centred points so
// it shows up whatever the drawer's team (No Team is white). The
// finished zone takes the colour of the team picked at the end.
const ZONE_DRAW_COLOR = "#000000";

function redrawZonePreview() {
  zonePreviewLayer.clearLayers();
  const color = ZONE_DRAW_COLOR;
  if (zonePoints.length >= 2) {
    zonePreviewLayer.addLayer(
      L.polygon(zonePoints, { color, fillColor: color, fillOpacity: 0.15, weight: 3, dashArray: "6,6" })
    );
  }
  zonePoints.forEach(p => {
    zonePreviewLayer.addLayer(L.circleMarker(p, { radius: 6, color, fillColor: "#ffffff", fillOpacity: 1, weight: 3 }));
  });
}

function updateZoneDrawStatus() {
  const n = zonePoints.length;
  zoneDrawStatus.textContent = n < 3
    ? `Tap the map to add points (${n} placed, need 3+)`
    : `Tap the map to add points (${n} placed) — or tap Finish`;
  zoneDrawFinishBtn.disabled = n < 3;
  zoneDrawFinishBtn.style.opacity = n < 3 ? "0.5" : "1";
}

function startZoneDrawing() {
  if (zoneDrawing) return;
  if (replayMode) {
    alert("Not available during replay. Exit replay first.");
    return;
  }
  zoneDrawing = true;
  zonePoints = [];
  redrawZonePreview();
  updateZoneDrawStatus();
  zoneDrawBanner.classList.remove("hidden");
  setMapPicking(true);

  zoneClickHandler = mapEvent => {
    zonePoints.push([mapEvent.latlng.lat, mapEvent.latlng.lng]);
    redrawZonePreview();
    updateZoneDrawStatus();
  };
  map.on("click", zoneClickHandler);
}

// Stops listening for further vertex taps and hides the "tap to add
// points" banner, but leaves the preview shape on the map — used by
// finishZoneDrawing() so the drawn shape stays visible while the
// team-selection dialog below is open.
function stopZoneListening() {
  zoneDrawing = false;
  setMapPicking(false);
  if (zoneClickHandler) {
    map.off("click", zoneClickHandler);
    zoneClickHandler = null;
  }
  zoneDrawBanner.classList.add("hidden");
}

// Full abort — used by the drawing banner's own Cancel button, before a
// shape is even finished.
function cancelZoneDrawing() {
  stopZoneListening();
  zonePreviewLayer.clearLayers();
  const wasEditing = !!editingZone;
  clearZoneEditState();
  // The real zone was hidden (not deleted) while editing — bring it back
  // right away rather than waiting for the next 15s poll.
  if (wasEditing) refreshAlerts();
}

// ===============================
// EDIT ZONE ("full redraw") — reopens the same draw flow pre-filled
// with the zone's existing team/label. Saving posts the new shape
// first and only deletes the old record after that succeeds, so
// cancelling at any point always leaves the original zone untouched.
// ===============================
let editingZone = null; // { id, team, message } of the zone being replaced, or null
let editingZoneGhost = null; // faint outline of the old shape while redrawing

function clearZoneEditState() {
  editingZone = null;
  if (editingZoneGhost) {
    map.removeLayer(editingZoneGhost);
    editingZoneGhost = null;
  }
}

// While picking a location or drawing a zone, taps pass through zones
// and pins to the map itself (see #map.map-picking in index.html), so
// they don't open a zone's Edit/Delete popup by accident.
function setMapPicking(on) {
  map.getContainer().classList.toggle("map-picking", on);
  if (on) map.closePopup();
}

function startZoneEdit(zone) {
  // Guards against a second edit session starting mid-edit (e.g. if the
  // real zone's popup somehow reopens and Edit Zone gets tapped again) --
  // without this, a second ghost would overwrite the reference to the
  // first, orphaning it on the map permanently.
  if (editingZone) return;

  editingZone = { id: zone.id, team: zone.team || "", message: zone.message || "" };

  // Hide the real zone (not just overlay a ghost) while redrawing.
  // Leaflet layers bubble their own click events up to the map's click
  // listeners by default, so leaving it clickable meant a new vertex
  // landing inside the old shape would also reopen its popup mid-edit.
  // refreshAlerts() is taught to keep excluding this id for as long as
  // editingZone is set, so an automatic poll mid-edit can't undo this.
  layerGroups["ZONES"].eachLayer(layer => {
    if (layer._zoneData && layer._zoneData.id === zone.id) {
      layerGroups["ZONES"].removeLayer(layer);
    }
  });

  if (Array.isArray(zone.points) && zone.points.length >= 3) {
    editingZoneGhost = L.polygon(zone.points, {
      color: "#888", weight: 1, dashArray: "4,4", fillOpacity: 0, interactive: false
    }).addTo(map);
  }
  startZoneDrawing();
}

// Team-selection dialog shown after tapping Finish. The chosen team both
// labels the zone and drives its shading color (via getTeamColor()) once
// synced back from the server — replaces what used to be a plain
// prompt() for a free-text name.
const zoneFinishDialog = document.getElementById("zone-finish-dialog");
const zoneFinishHeading = document.getElementById("zone-finish-heading");
const zoneFinishTeam = document.getElementById("zone-finish-team");
const zoneFinishLabel = document.getElementById("zone-finish-label");
const zoneFinishConfirmBtn = document.getElementById("zone-finish-confirm");
const zoneFinishCancelBtn = document.getElementById("zone-finish-cancel");

function openZoneFinishDialog(points) {
  const centroidLat = points.reduce((sum, p) => sum + p[0], 0) / points.length;
  const centroidLng = points.reduce((sum, p) => sum + p[1], 0) / points.length;

  if (editingZone) {
    zoneFinishHeading.textContent = "Edit Zone";
    zoneFinishTeam.value = editingZone.team;
    zoneFinishLabel.value = editingZone.message;
    zoneFinishConfirmBtn.textContent = "Save Changes";
  } else {
    zoneFinishHeading.textContent = "Mark Zone";
    zoneFinishTeam.value = localStorage.getItem("team") || "";
    zoneFinishLabel.value = "";
    zoneFinishConfirmBtn.textContent = "Post Zone";
  }
  zoneFinishDialog.classList.remove("hidden");

  function cleanup() {
    zoneFinishDialog.classList.add("hidden");
    zonePreviewLayer.clearLayers();
    zoneFinishConfirmBtn.removeEventListener("click", onConfirm);
    zoneFinishCancelBtn.removeEventListener("click", onCancel);
  }

  async function onConfirm(e) {
    e.stopPropagation();
    const team = zoneFinishTeam.value;
    const label = zoneFinishLabel.value.trim();
    const message = label || `Zone marked (${points.length} points)`;
    const replacingId = editingZone ? editingZone.id : null;
    cleanup();
    clearZoneEditState();
    // Centroid so this reuses the alerts list's existing "tap to jump
    // there" / directions-link logic completely unchanged — it only ever
    // looks for a plain lat/lng on the record. `team` overrides the
    // poster's own current team (postAutoAlert spreads `extra` last).
    const ok = await postAutoAlert("Zone", message, { points, lat: centroidLat, lng: centroidLng, team });
    // Delete the old zone only AFTER the new one is confirmed posted —
    // if this ran the other way round, a failed post would silently
    // lose the original shape with nothing to show for it.
    if (ok && replacingId) {
      deleteZone(replacingId);
    } else if (!ok && replacingId) {
      // Post failed — the old zone was only hidden, not deleted, so
      // bring it back immediately rather than leaving it missing until
      // the next 15s poll.
      refreshAlerts();
    }
  }

  function onCancel(e) {
    e.stopPropagation();
    cleanup();
    const wasEditing = !!editingZone;
    clearZoneEditState();
    if (wasEditing) refreshAlerts();
  }

  zoneFinishConfirmBtn.addEventListener("click", onConfirm);
  zoneFinishCancelBtn.addEventListener("click", onCancel);
}

function finishZoneDrawing() {
  if (zonePoints.length < 3) return;
  const points = zonePoints.slice();
  stopZoneListening();
  openZoneFinishDialog(points);
}

zoneDrawFinishBtn.addEventListener("click", e => {
  e.stopPropagation();
  finishZoneDrawing();
});

zoneDrawCancelBtn.addEventListener("click", e => {
  e.stopPropagation();
  cancelZoneDrawing();
});

// ===============================
// DELETE ZONE — button injected into each zone's popup (see
// refreshAlerts() below). Delegated on document since Leaflet rebuilds
// popup content fresh each time, so a direct listener would never stick.
// ===============================
// Admin only since V2.14.
function deleteZone(id) {
  adminPost("Admin PIN to delete zones", "/alerts/delete", { id }, data => {
    if (data.status === "error") {
      console.error("Failed to delete zone:", data.error);
      alert("Failed to delete the zone: " + data.error);
      return;
    }
    map.closePopup();
    refreshAlerts();
  });
}
// (the button itself is wired up in the popupopen handler above, since
// this app's popups block click bubbling — see the comment there)

// ===============================
// DELETE ANY ALERT ROW (list icon) — always needs admin, unlike
// deleteZone() above, regardless of the alert's own category. Wired
// directly per-row in refreshAlerts(), since the alerts panel is plain
// DOM (not a Leaflet popup), so a direct listener sticks fine without
// needing the popupopen workaround.
// ===============================
function deleteAlertWithPin(id) {
  adminPost("Admin PIN to delete this update", "/alerts/delete", { id, pinOnly: true }, data => {
    if (data.status === "error") {
      alert("Failed to delete: " + data.error);
      return;
    }
    refreshAlerts();
  });
}

async function refreshAlerts() {
  if (replayMode) return;
  try {
    //const url = "data/alerts.json?cb=" + Date.now();
    //const url = "https://raw.githubusercontent.com/BunmahonCGU/cgu-map-pwa/main/data/alerts.json?cb=" + Date.now();
    const res = await apiFetch("/alerts?cb=" + Date.now(), { cache: "no-store" });
    if (!res.ok) return;
    const json = await res.json();
    const updates = json.updates || [];
    const now = Date.now();
    const cutoff = now - 24 * 60 * 60 * 1000;

    // newest first
    const recent = updates
      .filter(a => new Date(a.timestamp).getTime() >= cutoff)
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    // Play a sound only for alerts newer than the last one we've already
    // seen — establish the baseline silently on the very first check so
    // opening/reloading the app never triggers a sound by itself.
    //
    // The in-memory watermark is the source of truth for "already
    // notified this session" — some mobile browsers (private browsing,
    // storage restrictions) can silently fail to persist localStorage
    // writes, and if that write never sticks, the same "newest" alert
    // would otherwise re-trigger the sound on every single poll forever.
    // localStorage is only a best-effort way to remember across reloads.
    // Only updates shown in the non-verbose list make a sound. The first
    // check sets the baseline (0 when there's nothing yet), so the next
    // update to arrive sounds even if it's the first of the day.
    const notable = recent.filter(a => !NOISY_CATEGORIES.includes(a.category));
    const newestTimestamp = notable.length > 0 ? new Date(notable[0].timestamp).getTime() : 0;
    if (lastSeenAlertTimestamp === null) {
      lastSeenAlertTimestamp = newestTimestamp;
      try { localStorage.setItem("lastSeenAlertTimestamp", String(newestTimestamp)); } catch (err) {}
    } else if (newestTimestamp > lastSeenAlertTimestamp) {
      playAlertSound();
      lastSeenAlertTimestamp = newestTimestamp;
      try { localStorage.setItem("lastSeenAlertTimestamp", String(newestTimestamp)); } catch (err) {}
    }

    renderAlerts(updates, now);
  } catch (err) {
    console.error("Error loading alerts:", err);
  }
}

// Draws Cleared pins, zones and the updates list as of `now` (the real
// time, or the moment being replayed). readOnly drops the edit/delete
// buttons, so nothing in a replay can change live data.
function renderAlerts(updates, now, { readOnly = false } = {}) {
    const cutoff = now - 24 * 60 * 60 * 1000;
    const recent = updates
      .filter(a => new Date(a.timestamp).getTime() >= cutoff)
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    // ===============================
    // "Show Cleared" pins — rebuilt fresh each refresh, same as the list
    // below. Only entries with both a real location and a real name are
    // shown; team color mirrors the same getTeamColor() used for live users.
    // ===============================
    layerGroups["CLEARED"].clearLayers();
    recent
      .filter(a =>
        a.category === "Cleared" &&
        typeof a.lat === "number" &&
        typeof a.lng === "number" &&
        a.user && a.user !== "Unknown"
      )
      .forEach(a => {
        const color = getTeamColor(a.team);
        const elapsedLabel = formatElapsedTime(a.timestamp, now);
        const marker = L.marker([a.lat, a.lng], {
          icon: makeSvgIcon("circle-pin", color, elapsedLabel, { fontSize: 11, textColor: "black", halo: true })
        });
        marker.bindPopup(
          `<strong>Cleared by ${escapeHtml(a.user)}</strong><br>${escapeHtml(a.message)}${photoLinkHtml(a)}<br><small>${new Date(a.timestamp).toLocaleString()}</small>`,
          { className: "custom-popup" }
        );
        layerGroups["CLEARED"].addLayer(marker);
      });

    // ===============================
    // "Show Sightings" pins — same shape and elapsed-time label as Cleared,
    // in bright red.
    // ===============================
    layerGroups["SIGHTINGS"].clearLayers();
    recent
      .filter(a => a.category === "Sighting" && typeof a.lat === "number" && typeof a.lng === "number")
      .forEach(a => {
        const marker = L.marker([a.lat, a.lng], {
          icon: makeSvgIcon("circle-pin", SIGHTING_COLOR, formatElapsedTime(a.timestamp, now), { fontSize: 11, textColor: "black", halo: true }),
          zIndexOffset: 1000 // sightings sit on top of Cleared pins at the same spot
        });
        marker.bindPopup(
          `<strong>Sighting reported by ${escapeHtml(a.user || "Unknown")}</strong><br>${escapeHtml(a.message)}${photoLinkHtml(a)}<br><small>${new Date(a.timestamp).toLocaleString()}</small>`,
          { className: "custom-popup" }
        );
        layerGroups["SIGHTINGS"].addLayer(marker);
      });

    // ===============================
    // "Show Advisories" pins — same shape as Sightings, in black.
    // ===============================
    layerGroups["ADVISORIES"].clearLayers();
    recent
      .filter(a => a.category === "Advisory" && typeof a.lat === "number" && typeof a.lng === "number")
      .forEach(a => {
        const marker = L.marker([a.lat, a.lng], {
          icon: makeSvgIcon("circle-pin", ADVISORY_COLOR, formatElapsedTime(a.timestamp, now), { fontSize: 11, textColor: "white" }),
          zIndexOffset: 900
        });
        marker.bindPopup(
          `<strong>Advisory from ${escapeHtml(a.user || "Unknown")}</strong><br>${escapeHtml(a.message)}${photoLinkHtml(a)}<br><small>${new Date(a.timestamp).toLocaleString()}</small>`,
          { className: "custom-popup" }
        );
        layerGroups["ADVISORIES"].addLayer(marker);
      });

    // ===============================
    // "Show Zones" shaded areas — same rebuild-fresh-every-refresh pattern
    // as "Show Cleared" pins above; colored by the poster's team.
    // ===============================
    layerGroups["ZONES"].clearLayers();
    recent
      .filter(a => a.category === "Zone" && Array.isArray(a.points) && a.points.length >= 3)
      // Skip the zone currently being redrawn (see startZoneEdit) so an
      // automatic poll mid-edit can't re-add the very thing we hid.
      .filter(a => !editingZone || a.id !== editingZone.id)
      .forEach(a => {
        const color = getTeamColor(a.team);
        const polygon = L.polygon(a.points, { color, fillColor: color, fillOpacity: 0.35, weight: 2 });
        // Full record attached directly to the layer (not just a data-*
        // attribute) so the Edit button can seed a redraw with the
        // existing team/label/points without needing a separate lookup.
        polygon._zoneData = a;
        // Built when it opens, so Edit/Delete follow the admin state then.
        polygon.bindPopup(() =>
          `<strong>${a.team ? "Team " + escapeHtml(a.team) : "No Team"}</strong><br>` +
          `Marked by ${escapeHtml(a.user)}<br>${escapeHtml(a.message)}<br><small>${new Date(a.timestamp).toLocaleString()}</small>` +
          (readOnly || !isAdminNow() ? "" :
          `<br><button class="zone-edit-btn" style="margin-top:6px; background:#0078ff; color:white; border:none; padding:4px 10px; border-radius:4px; cursor:pointer;">✏️ Edit Zone</button> ` +
          `<button class="zone-delete-btn" data-zone-id="${escapeHtml(a.id || "")}" style="margin-top:6px; background:#c0392b; color:white; border:none; padding:4px 10px; border-radius:4px; cursor:pointer;">🗑 Delete Zone</button>`),
          { className: "custom-popup" }
        );
        layerGroups["ZONES"].addLayer(polygon);
      });

    // "Verbose" checkbox: off by default, hides Team/Zone/Cleared noise
    // from the list. Deliberately re-read fresh each refresh rather than
    // cached, and explicitly reset to unchecked whenever the panel is
    // reopened (see the alerts-toggle handler) — it's meant to reset
    // each time the panel is closed and reopened, not persist.
    const verboseToggle = document.getElementById("alerts-verbose-toggle");
    const isVerbose = !!(verboseToggle && verboseToggle.checked);
    const visibleAlerts = isVerbose
      ? recent
      : recent.filter(a => !NOISY_CATEGORIES.includes(a.category));

    const list = document.getElementById("alerts-list");
    list.innerHTML = "";
    visibleAlerts.forEach(a => {
      const li = document.createElement("li");
      li.className = "alert-row" + (a.category === "Sighting" ? " category-sighting" : "");

      // --- Format timestamp as hh:mm:ss ---
      const ts = new Date(a.timestamp);
      const hh = ts.getHours().toString().padStart(2, "0");
      const mm = ts.getMinutes().toString().padStart(2, "0");
      const ss = ts.getSeconds().toString().padStart(2, "0");
      const timeOnly = `${hh}:${mm}:${ss}`;
      const hasLocation = typeof a.lat === "number" && typeof a.lng === "number";

      const directionsLink = hasLocation
        ? `<a class="alert-directions" href="https://www.google.com/maps/dir/?api=1&destination=${a.lat},${a.lng}" target="_blank" rel="noopener" title="Get directions">🧭</a>`
        : `<div class="alert-directions"></div>`;

      // Pre-existing alerts posted before ids existed won't have one —
      // the button still renders (consistent with the Zone popup button)
      // but its click handler below no-ops when there's nothing to target.
      const deleteBtn = readOnly ? "" : `<button class="alert-delete-btn" title="Delete this alert (requires PIN)">🗑</button>`;

      li.innerHTML = `
        <div class="alert-time">${timeOnly}</div>
        <div class="alert-user">${escapeHtml(a.user)}</div>
        <div class="alert-category">${escapeHtml(a.category)}</div>
        <div class="alert-body">${escapeHtml(a.message)}${hasLocation ? " 📍" : ""}${photoLinkHtml(a)}</div>
        ${directionsLink}
        <div class="alert-delete">${deleteBtn}</div>
      `;

      if (hasLocation) {
        li.style.cursor = "pointer";
        li.addEventListener("click", () => {
          map.setView([a.lat, a.lng], 17, { animate: true });
        });
        li.querySelector(".alert-directions").addEventListener("click", e => {
          e.stopPropagation();
        });
      }

      const photoLink = li.querySelector(".photo-link");
      if (photoLink) {
        photoLink.addEventListener("click", e => {
          e.preventDefault();
          e.stopPropagation();
          openPhotoViewer(a.photo);
        });
      }

      if (!readOnly) {
        li.querySelector(".alert-delete-btn").addEventListener("click", e => {
          e.stopPropagation();
          if (!a.id) return;
          deleteAlertWithPin(a.id);
        });
      }

      list.appendChild(li);
    });
}

// ------------------------------------------------------------
// Admin panel → Cloudflare Worker → GitHub alerts.json
// ------------------------------------------------------------
// ------------------------------------------------------------
// MENU BAR — one dropdown open at a time; tapping elsewhere closes it
// ------------------------------------------------------------
function closeMenus() {
  document.querySelectorAll("#menu-bar .menu.open").forEach(m => m.classList.remove("open"));
}

function wireMenuBar() {
  const bar = document.getElementById("menu-bar");
  document.getElementById("app-version").textContent = APP_VERSION;
  // V2.31: TEST badge on any copy that isn't the live GitHub Pages site,
  // so testers can see which server (and device list) they're on.
  if (WORKER_BASE !== LIVE_WORKER) document.body.classList.add("test-site");
  bar.querySelectorAll(".menu").forEach(menu => {
    menu.querySelector(".menu-btn").addEventListener("click", () => {
      const wasOpen = menu.classList.contains("open");
      closeMenus();
      if (!wasOpen) {
        menu.classList.add("open");
        // V2.33: every list starts level with its button's left edge; if
        // that would run off the right of the screen, nudge it left to fit.
        const drop = menu.querySelector(".menu-drop");
        drop.style.left = "0px";
        const overflow = drop.getBoundingClientRect().right - (window.innerWidth - 8);
        if (overflow > 0) drop.style.left = -overflow + "px";
      }
    });
  });
  document.addEventListener("click", e => {
    if (!bar.contains(e.target)) closeMenus();
  });
}
wireMenuBar();

// ------------------------------------------------------------
// TOOLS MENU: Profile, Mark Zone, Users, Admin
// ------------------------------------------------------------
const profilePanel = document.getElementById("profile-panel");
document.getElementById("menu-profile").addEventListener("click", e => {
  e.stopPropagation();
  closeMenus();
  profilePanel.classList.toggle("hidden");
});
document.getElementById("profile-close").addEventListener("click", () => {
  profilePanel.classList.add("hidden");
});

const nameInput = document.getElementById("displayNameInput");
nameInput.value = localStorage.getItem("displayName") || "";
nameInput.addEventListener("input", () => {
  localStorage.setItem("displayName", nameInput.value.trim());
});
// Mobile-safe fallback
nameInput.addEventListener("blur", () => {
  localStorage.setItem("displayName", nameInput.value.trim());
});

const teamSelect = document.getElementById("teamSelect");
teamSelect.value = localStorage.getItem("team") || "";
teamSelect.addEventListener("change", () => {
  const oldTeam = localStorage.getItem("team") || "";
  const newTeam = teamSelect.value;
  localStorage.setItem("team", newTeam);
  postTeamChangeAlert(oldTeam, newTeam);
});

// The phone's side of an admin team change: saved like a Profile change,
// but the Team alert was already posted by the admin's device.
function applyTeamFromAdmin(newTeam) {
  localStorage.setItem("team", newTeam);
  teamSelect.value = newTeam;
  L.popup()
    .setLatLng(map.getCenter())
    .setContent(`Your team has been set to <strong>${escapeHtml(newTeam || "No Team")}</strong> by an admin.`)
    .openOn(map);
}

// ------------------------------------------------------------
// SET TEAM FROM LIVE USERS (admin) — the Worker updates the live record
// straight away and hands the new team to the phone on its next update.
// ------------------------------------------------------------
const teamDialog = document.getElementById("team-dialog");
const teamDialogSelect = document.getElementById("team-dialog-select");
teamDialogSelect.innerHTML = teamSelect.innerHTML;
let teamDialogUser = null;

function openTeamDialog(user) {
  teamDialogUser = user;
  document.getElementById("team-dialog-title").textContent = "Set team for " + user.displayName;
  teamDialogSelect.value = user.team || "";
  teamDialog.classList.remove("hidden");
}

document.getElementById("team-dialog-cancel").addEventListener("click", () => {
  teamDialog.classList.add("hidden");
  teamDialogUser = null;
});

teamDialog.addEventListener("submit", e => {
  e.preventDefault();
  const user = teamDialogUser;
  const team = teamDialogSelect.value;
  teamDialog.classList.add("hidden");
  teamDialogUser = null;
  if (!user || team === (user.team || "")) return;
  adminPost("Admin PIN to set teams", "/location/set-team", { userId: user.userId, team }, data => {
    if (data.status !== "ok") {
      alert(data.error || "Couldn't set the team");
      return;
    }
    const name = data.displayName || user.displayName;
    const oldTeam = data.oldTeam || "";
    let message;
    if (!oldTeam) message = `Admin added ${name} to ${team}`;
    else if (!team) message = `Admin removed ${name} from ${oldTeam}`;
    else message = `Admin moved ${name} from ${oldTeam} to ${team}`;
    postAutoAlert("Team", message, { team });
    window.liveUsersApi.refreshLiveUsers();
  });
});

document.getElementById("markZoneBtn").addEventListener("click", e => {
  e.stopPropagation();
  closeMenus();
  requireAdmin("Admin PIN to mark zones", startZoneDrawing);
});

const usersPanel = document.getElementById("users-panel");
document.getElementById("menu-users").addEventListener("click", e => {
  e.stopPropagation();
  closeMenus();
  usersPanel.classList.toggle("hidden");
});
document.getElementById("users-close").addEventListener("click", () => {
  usersPanel.classList.add("hidden");
});

// ------------------------------------------------------------
// POST UPDATE (no PIN: any signed-in device may post)
// ------------------------------------------------------------
// Categories, alphabetical (V2.18). Scenario and Description are only
// offered to admins. Options are rebuilt rather than hidden, since
// iPhones ignore hidden <option>s.
const UPDATE_CATEGORIES = [
  { value: "Advisory" },
  { value: "Cleared" },
  { value: "Description", adminOnly: true },
  { value: "Other" },
  { value: "Scenario", adminOnly: true },
  { value: "Sighting" }
];

function fillCategoryOptions() {
  const select = document.getElementById("admin-category");
  const current = select.value;
  const admin = isAdminNow();
  select.innerHTML = '<option value="">Select category...</option>';
  UPDATE_CATEGORIES
    .filter(c => admin || !c.adminOnly)
    .forEach(c => select.add(new Option(c.value, c.value)));
  select.value = [...select.options].some(o => o.value === current) ? current : "";
}

document.getElementById("menu-admin").addEventListener("click", e => {
  e.stopPropagation();
  closeMenus();
  fillCategoryOptions();
  document.getElementById("admin-panel").classList.remove("hidden");
});

// ------------------------------------------------------------
// PHOTOS (V2.14) — Take photo / Choose from device in Post Update. The
// phone shrinks the photo to 1280 px JPEG (about 150-300 KB, and that
// drops its GPS/EXIF data), uploads it to the Worker (kept 30 days),
// then posts the update with the photo's id. Until it's sent, the photo
// is kept on this phone (IndexedDB), so no signal doesn't lose it.
// ------------------------------------------------------------
const PHOTO_MAX_SIDE = 1280;
const PHOTO_QUALITY = 0.75;
let pendingPhoto = null; // { blob, id } — id once uploaded

function photoLinkHtml(a) {
  return a && a.photo
    ? ` <a href="#" class="photo-link" data-photo="${escapeHtml(a.photo)}">📷 Photo</a>`
    : "";
}

// Tiny IndexedDB store for the one photo waiting to be sent.
function photoDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("cgu-photos", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("pending");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function photoDbDo(mode, fn) {
  try {
    const db = await photoDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("pending", mode);
      const req = fn(tx.objectStore("pending"));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn("Photo store unavailable:", err);
    return null;
  }
}
const savePendingPhoto = p => photoDbDo("readwrite", st => st.put({ blob: p.blob, id: p.id || null }, "photo"));
const clearPendingPhoto = () => photoDbDo("readwrite", st => st.delete("photo"));
const loadPendingPhoto = () => photoDbDo("readonly", st => st.get("photo"));

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Couldn't read that photo")); };
    img.src = url;
  });
}

async function shrinkPhoto(file) {
  const img = await loadImage(file); // browsers apply the EXIF rotation here
  const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", PHOTO_QUALITY));
  if (!blob) throw new Error("Couldn't process that photo");
  return blob;
}

const photoPending = document.getElementById("photo-pending");
const photoPendingImg = document.getElementById("photo-pending-img");
const photoNote = document.getElementById("photo-note");

function showPendingPhoto(note) {
  if (photoPendingImg.src) URL.revokeObjectURL(photoPendingImg.src);
  if (!pendingPhoto) {
    photoPendingImg.removeAttribute("src");
    photoPending.classList.add("hidden");
    photoNote.textContent = "";
    return;
  }
  photoPendingImg.src = URL.createObjectURL(pendingPhoto.blob);
  photoNote.textContent = note || "";
  photoPending.classList.remove("hidden");
}

async function onPhotoPicked(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = ""; // lets the same photo be picked again
  if (!file) return;
  try {
    pendingPhoto = { blob: await shrinkPhoto(file), id: null };
    showPendingPhoto();
    savePendingPhoto(pendingPhoto);
  } catch (err) {
    alert(err.message || "Couldn't use that photo");
  }
}
document.getElementById("photo-camera").addEventListener("change", onPhotoPicked);
document.getElementById("photo-choose").addEventListener("change", onPhotoPicked);

document.getElementById("photo-pending-remove").addEventListener("click", e => {
  e.stopPropagation();
  pendingPhoto = null;
  showPendingPhoto();
  clearPendingPhoto();
});
document.getElementById("photo-pending-save").addEventListener("click", e => {
  e.stopPropagation();
  if (pendingPhoto) savePhotoToDevice(pendingPhoto.blob);
});

// A photo left unsent last time (no signal, app closed) comes back.
loadPendingPhoto().then(saved => {
  if (saved && saved.blob && !pendingPhoto) {
    pendingPhoto = { blob: saved.blob, id: saved.id || null };
    showPendingPhoto("Photo not sent yet: tap Submit Update when you have signal.");
  }
});

// Uploads the pending photo (once) and returns its id, or throws.
async function uploadPendingPhoto() {
  if (pendingPhoto.id) return pendingPhoto.id;
  const res = await apiFetch("/photos", {
    method: "POST",
    headers: { "Content-Type": "image/jpeg" },
    body: pendingPhoto.blob
  });
  const data = await res.json();
  if (data.status !== "ok") throw new Error(data.error || "Photo upload failed");
  pendingPhoto.id = data.id;
  savePendingPhoto(pendingPhoto);
  return data.id;
}

// iPhones save through the share sheet ("Save Image"); everything else
// downloads the file.
function savePhotoToDevice(blob) {
  const name = "cgu-photo-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-") + ".jpg";
  const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const file = typeof File === "function" ? new File([blob], name, { type: "image/jpeg" }) : null;
  if (isIos && file && navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file] }).catch(() => {});
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// Viewer: photos need the device token, so they're fetched, not linked.
const photoViewer = document.getElementById("photo-viewer");
const photoViewerImg = document.getElementById("photo-viewer-img");
const photoViewerStatus = document.getElementById("photo-viewer-status");
const photoViewerSave = document.getElementById("photo-viewer-save");
let photoViewerBlob = null;

async function openPhotoViewer(id) {
  if (!id) return;
  closeMenus();
  photoViewerBlob = null;
  if (photoViewerImg.src) URL.revokeObjectURL(photoViewerImg.src);
  photoViewerImg.removeAttribute("src");
  photoViewerSave.disabled = true;
  // Saving someone's posted photo is admin only (V2.16). A photo you're
  // still sending can always be saved from Post Update.
  photoViewerSave.classList.toggle("hidden", !isAdminNow());
  photoViewerStatus.textContent = "Loading photo…";
  photoViewer.classList.remove("hidden");
  try {
    const res = await apiFetch("/photos/" + encodeURIComponent(id));
    if (!res.ok) {
      let msg = "Couldn't load the photo";
      try { msg = (await res.json()).error || msg; } catch (err) {}
      photoViewerStatus.textContent = msg;
      return;
    }
    photoViewerBlob = await res.blob();
    photoViewerImg.src = URL.createObjectURL(photoViewerBlob);
    photoViewerStatus.textContent = "";
    photoViewerSave.disabled = false;
  } catch (err) {
    photoViewerStatus.textContent = "No signal: couldn't load the photo. Try again when you have signal.";
  }
}

photoViewerSave.addEventListener("click", e => {
  e.stopPropagation();
  if (photoViewerBlob && isAdminNow()) savePhotoToDevice(photoViewerBlob);
});
document.getElementById("photo-viewer-close").addEventListener("click", e => {
  e.stopPropagation();
  photoViewer.classList.add("hidden");
  if (photoViewerImg.src) URL.revokeObjectURL(photoViewerImg.src);
  photoViewerImg.removeAttribute("src");
  photoViewerBlob = null;
});
["click", "touchstart", "touchend"].forEach(evt =>
  photoViewer.addEventListener(evt, e => e.stopPropagation(), { passive: true })
);

// ------------------------------------------------------------
// ADMIN PIN DIALOG — askPin(title, onOk) hands onOk the PIN's hash.
// The Worker checks the hash, so a wrong PIN shows up as an error
// from whatever onOk calls.
// ------------------------------------------------------------
const pinDialog = document.getElementById("pin-dialog");
const pinInput = document.getElementById("pin-input");
let pinCallback = null;

function askPin(title, onOk) {
  closeMenus();
  pinCallback = onOk;
  document.getElementById("pin-title").textContent = title;
  pinInput.value = "";
  pinDialog.classList.remove("hidden");
  pinInput.focus();
}

pinDialog.addEventListener("submit", async e => {
  e.preventDefault();
  const pin = pinInput.value.trim();
  if (!pin) {
    pinInput.focus();
    return;
  }
  pinDialog.classList.add("hidden");
  pinInput.blur();
  const callback = pinCallback;
  pinCallback = null;
  if (callback) callback(await hashPin(pin));
});

document.getElementById("pin-cancel").addEventListener("click", () => {
  pinDialog.classList.add("hidden");
  pinInput.blur();
  pinCallback = null;
});

// ------------------------------------------------------------
// ADMIN — a device is admin either permanently (set in Tools → Devices,
// badge shows ∞) or for 10 minutes after a correct PIN. Admin shows
// Mark Zone, Users and Replay, and allows zone edits, deletes, Devices
// and team changes. The Worker keeps the real state; the menu bar badge
// shows what's left, and tapping a timed badge locks again at once.
// ------------------------------------------------------------
// ------------------------------------------------------------
// SHARE LOCATION PROMPT AND WARNING CHIP (V2.31)
// ------------------------------------------------------------
// Live Users only shows phones with Display → Share My Location on and a
// GPS fix. After sign-in the app asks once; the 📍 chip in the menu bar
// shows while this phone isn't sending its location.
const shareDialog = document.getElementById("share-dialog");
const shareChip = document.getElementById("share-chip");
// V2.32: a still phone gets no new GPS fixes (the heartbeat resends the
// last one), so "no fix lately" is not a problem. Warn only if there's
// been no position at all since the app opened, or sends are failing.
const SHARE_FIRST_FIX_MS = 30000; // no position at all this long after opening
const SHARE_SEND_FAIL_MS = 60000; // no accepted location send for this long
const appOpenedAt = Date.now();

function askToShareLocation() {
  if (localStorage.getItem("shareLocation") === "true") return;
  shareDialog.classList.remove("hidden");
}

document.getElementById("share-dialog-yes").addEventListener("click", () => {
  shareDialog.classList.add("hidden");
  const box = document.getElementById("shareLocationOptIn");
  box.checked = true;
  box.dispatchEvent(new Event("change")); // saves it and keeps the screen awake
});
document.getElementById("share-dialog-no").addEventListener("click", () => {
  shareDialog.classList.add("hidden");
});

function shareProblem() {
  if (localStorage.getItem("shareLocation") !== "true") return "off";
  if (gpsDenied) return "denied";
  const now = Date.now();
  if (!lastGPSFirstAt) return now - appOpenedAt > SHARE_FIRST_FIX_MS ? "nofix" : null;
  // Sends start once there's a position; give the first one time to land.
  const since = Math.max(lastLocationAccepted, appOpenedAt, lastGPSFirstAt, shareTurnedOnAt);
  if (tracking && now - since > SHARE_SEND_FAIL_MS) return "notsent";
  return null;
}

function renderShareChip() {
  const problem = replayMode ? null : shareProblem();
  shareChip.classList.toggle("hidden", !problem);
  shareChip.textContent = problem === "off" ? "📍 Off" : problem === "notsent" ? "📍 Not sent" : "📍 No GPS";
  shareChip.dataset.problem = problem || "";
}

shareChip.addEventListener("click", e => {
  e.stopPropagation();
  const problem = shareChip.dataset.problem;
  if (problem === "off") {
    shareDialog.classList.remove("hidden");
  } else if (problem === "denied") {
    alert("This phone is blocking location for the app, so you won't show in Active Users. " +
      "Allow location for this site (or the home-screen app) in your phone's settings, then reopen the app.");
  } else if (problem === "nofix") {
    alert("This phone hasn't found its location since the app opened, so you won't show in Active Users. " +
      "Check location is on for this phone and the app, and try going outside or near a window.");
  } else if (problem === "notsent") {
    alert("Your location hasn't reached the server for over a minute, so others may not see you in Active Users. " +
      "Check your signal or Wi-Fi; it will clear by itself once a send gets through.");
  }
});

setInterval(renderShareChip, 5000);
setTimeout(renderShareChip, 15000); // give GPS a moment before the first warning

const adminBadge = document.getElementById("admin-badge");
let adminUntil = 0;
let adminPermanent = false;
let adminBadgeTimer = null;

function isAdminNow() {
  return adminPermanent || adminUntil > Date.now() + 2000;
}

// msLeft comes from the Worker, so a wrong phone clock doesn't matter.
function setAdminLeft(msLeft, permanent = false) {
  adminPermanent = !!permanent;
  adminUntil = !adminPermanent && msLeft > 0 ? Date.now() + msLeft : 0;
  clearInterval(adminBadgeTimer);
  renderAdminBadge();
  if (adminUntil) adminBadgeTimer = setInterval(renderAdminBadge, 1000);
}

function renderAdminBadge() {
  if (adminPermanent) {
    adminBadge.textContent = "🔓 Admin ∞";
    adminBadge.title = "This device is a permanent admin (set in Tools → Devices).";
    adminBadge.classList.remove("hidden");
    document.body.classList.add("is-admin");
    return;
  }
  const left = adminUntil - Date.now();
  if (left <= 0) {
    adminUntil = 0;
    clearInterval(adminBadgeTimer);
    adminBadge.classList.add("hidden");
    document.body.classList.remove("is-admin");
    return;
  }
  const m = Math.floor(left / 60000);
  const s = String(Math.floor(left / 1000) % 60).padStart(2, "0");
  adminBadge.textContent = `🔓 Admin ${m}:${s}`;
  adminBadge.title = "Admin unlocked. Tap to lock now.";
  adminBadge.classList.remove("hidden");
  document.body.classList.add("is-admin");
}

adminBadge.addEventListener("click", e => {
  e.stopPropagation();
  if (adminPermanent) {
    alert("This device is a permanent admin. Change that in Tools → Devices.");
    return;
  }
  setAdminLeft(0);
  apiFetch("/auth/admin-lock", { method: "POST" }).catch(() => {});
});

async function refreshAdminStatus() {
  try {
    const res = await apiFetch("/auth/admin-status");
    const data = await res.json();
    if (data.status === "ok") setAdminLeft(data.left, data.permanent);
  } catch (err) {}
}

// Picks up admin being given or taken away while the app was in the
// background.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && deviceToken) refreshAdminStatus();
});

// Runs action() straight away while this device is admin, otherwise
// asks for the PIN first.
function requireAdmin(title, action) {
  if (isAdminNow()) {
    action();
    return;
  }
  askPin(title, async pinHash => {
    try {
      const res = await apiFetch("/auth/admin-unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinHash })
      });
      const data = await res.json();
      if (data.status !== "ok") {
        alert(data.error || "Invalid PIN");
        return;
      }
      setAdminLeft(data.left, data.permanent);
      action();
    } catch (err) {
      console.error("Admin unlock failed:", err);
      alert("Couldn't reach the server — check your connection and try again.");
    }
  });
}

// POSTs to an admin route and hands the reply to onData. If the Worker
// says the unlock has ended (locked elsewhere, or the device was
// terminated), it asks for the PIN and tries again.
function adminPost(title, path, body, onData) {
  requireAdmin(title, async () => {
    try {
      const res = await apiFetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {})
      });
      const data = await res.json();
      if (data.admin && data.status !== "ok") {
        setAdminLeft(0);
        adminPost(title, path, body, onData);
        return;
      }
      onData(data, res);
    } catch (err) {
      console.error("Admin request failed:", err);
      alert("Couldn't reach the server — check your connection and try again.");
    }
  });
}

// ------------------------------------------------------------
// CLOSE ADMIN PANEL (mobile‑safe)
// ------------------------------------------------------------
const adminPanel = document.getElementById("admin-panel");
const adminClose = document.getElementById("admin-close");

// Prevent Leaflet from hiding controls when tapping inside the panel
adminPanel.addEventListener(
  "touchstart",
  e => {
    e.stopPropagation();
  },
  { passive: false }
);

// ------------------------------------------------------------
// PICK ALERT LOCATION ON MAP
// ------------------------------------------------------------
let pendingAlertLocation = null;
let pickLocationHandler = null;

const pickLocationBtn = document.getElementById("admin-pick-location");
const locationStatus = document.getElementById("admin-location-status");
const pickLocationBanner = document.getElementById("pick-location-banner");
const pickLocationCancelBtn = document.getElementById("pick-location-cancel");

function cancelPickLocation() {
  if (pickLocationHandler) {
    map.off("click", pickLocationHandler);
    pickLocationHandler = null;
  }
  pickLocationBanner.classList.add("hidden");
  setMapPicking(false);
  adminPanel.classList.remove("hidden");
}

pickLocationBtn.addEventListener("click", e => {
  e.stopPropagation();
  // Same mobile-safe sequence adminSubmit uses before hiding this panel —
  // without it, Leaflet can fail to register the very next tap on the map
  // as a real click on some mobile browsers.
  resetMapTransform();
  resetLeafletTouchState();
  closeAdminPanel();
  pickLocationBanner.classList.remove("hidden");
  setMapPicking(true);

  pickLocationHandler = mapEvent => {
    pendingAlertLocation = { lat: mapEvent.latlng.lat, lng: mapEvent.latlng.lng };
    locationStatus.textContent =
      `Location set: ${pendingAlertLocation.lat.toFixed(5)}, ${pendingAlertLocation.lng.toFixed(5)} (tap to clear)`;
    pickLocationHandler = null;
    pickLocationBanner.classList.add("hidden");
    setMapPicking(false);
    adminPanel.classList.remove("hidden");
  };
  map.once("click", pickLocationHandler);
});

pickLocationCancelBtn.addEventListener("click", e => {
  e.stopPropagation();
  cancelPickLocation();
});

locationStatus.addEventListener("click", () => {
  if (pendingAlertLocation) {
    pendingAlertLocation = null;
    locationStatus.textContent = "No location set";
  }
});

// ------------------------------------------------------------
// CLOSE ADMIN PANEL (mobile + desktop safe)
// ------------------------------------------------------------
function closeAdminPanel() {
  adminPanel.classList.add("hidden");

  // Restore Leaflet controls AFTER the panel transition finishes
  setTimeout(() => {
    document.querySelectorAll(".leaflet-control").forEach(el => {
      el.style.display = "block";
      el.style.opacity = "1";
      el.style.visibility = "visible";
    });

    // Belt + braces: force Leaflet control container visible
    if (map && map._controlContainer) {
      map._controlContainer.style.display = "block";
    }

    // First redraw (after panel animation)
    map.invalidateSize({ animate: false });

    // Second redraw (after iOS viewport reset)
    setTimeout(() => {
      map.invalidateSize({ animate: false });
    }, 200);   // 200–300ms is ideal for iOS PWAs

  }, 150); // must be > CSS transition time
}


// Desktop click
adminClose.addEventListener("click", e => {
  L.DomEvent.stopPropagation(e);
  closeAdminPanel();
});

// Mobile touch
adminClose.addEventListener(
  "touchend",
  e => {
    e.stopPropagation(); // DO NOT call preventDefault here — it breaks click synthesis
    closeAdminPanel();
  },
  { passive: false }
);

// ------------------------------------------------------------
// SUBMIT ADMIN ALERT
// ------------------------------------------------------------
const adminSubmit = document.getElementById("admin-submit");

// 1. BLOCK touch events from reaching the map (but DO NOT preventDefault)
["touchstart", "touchmove", "touchend"].forEach(evt => {
  adminSubmit.addEventListener(
    evt,
    e => {
      e.stopPropagation(); // stops Leaflet from hiding controls
      // DO NOT call preventDefault here — it breaks onclick
    },
    { passive: false }
  );
});

// 2. NORMAL CLICK HANDLER (works on desktop + mobile)
adminSubmit.addEventListener("click", async e => {
  resetMapTransform();
  e.stopPropagation(); // safety
  // DO NOT call preventDefault here — it breaks async submit
  resetLeafletTouchState();

  blockNextMapClick();
  

  const category = document.getElementById("admin-category").value;
  const message = document.getElementById("admin-message").value.trim();

  if (!category || !message) {
    alert("Category and message required");
    return;
  }
  if (replayMode) {
    alert("Not available during replay. Exit replay first.");
    return;
  }

  let photo = null;
  if (pendingPhoto) {
    try {
      photo = await uploadPendingPhoto();
    } catch (err) {
      console.error("Photo upload failed:", err);
      const offline = err instanceof TypeError; // fetch's network failure
      showPendingPhoto(offline
        ? "No signal: the photo is kept on this phone. Tap Submit Update again when you have signal, or save it to the device."
        : "Photo not sent: " + err.message);
      alert(offline
        ? "No signal: the update wasn't sent. Your photo and message are kept here; try again when you have signal."
        : "The photo couldn't be sent: " + err.message);
      return;
    }
  }

  try {
    const res = await apiFetch("/alerts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        category,
        message,
        user: localStorage.getItem("displayName") || "Unknown",
        team: localStorage.getItem("team") || "",
        lat: pendingAlertLocation ? pendingAlertLocation.lat : null,
        lng: pendingAlertLocation ? pendingAlertLocation.lng : null,
        photo
      })
    });

    const data = await res.json();

    if (data.status !== "ok") {
      alert("Failed to post update: " + (data.error || "Unknown error"));
      return;
    }

    alert("Update posted");
    document.getElementById("admin-category").value = "";
    document.getElementById("admin-message").value = "";
    pendingAlertLocation = null;
    pendingPhoto = null;
    showPendingPhoto();
    clearPendingPhoto();
    locationStatus.textContent = "No location set";
    refreshAlerts();
    closeAdminPanel();

} catch (e) {
    console.error(e);
    alert("No signal: the update wasn't sent. Your message" + (pendingPhoto ? " and photo are" : " is") + " kept here; try again when you have signal.");
}

});
