(function () {
  "use strict";

  const STORAGE_KEYS = {
    settings: "consegne_pwa_settings_v1",
    preset: "consegne_pwa_preset_v2",
    geocodeCache: "consegne_pwa_geocache_v1"
  };

  let stopsState = [];
  let stopCounter = 1;

  const els = {
    statusBox: document.getElementById("statusBox"),
    settingsPanel: document.getElementById("settingsPanel"),
    btnToggleSettings: document.getElementById("btnToggleSettings"),
    btnSaveSettings: document.getElementById("btnSaveSettings"),
    cfgUrl: document.getElementById("cfgUrl"),
    cfgToken: document.getElementById("cfgToken"),
    startInput: document.getElementById("startInput"),
    departureTimeInput: document.getElementById("departureTimeInput"),
    endInput: document.getElementById("endInput"),
    endMaxTimeInput: document.getElementById("endMaxTimeInput"),
    stopsContainer: document.getElementById("stopsContainer"),
    btnAddStop: document.getElementById("btnAddStop"),
    btnSavePreset: document.getElementById("btnSavePreset"),
    btnLoadPreset: document.getElementById("btnLoadPreset"),
    btnSolve: document.getElementById("btnSolve"),
    resultSection: document.getElementById("resultSection"),
    resultSummary: document.getElementById("resultSummary"),
    diagnosticsBox: document.getElementById("diagnosticsBox"),
    resultSteps: document.getElementById("resultSteps"),
    mapsLinksBox: document.getElementById("mapsLinksBox")
  };

  // ---------------------------------------------------------------------------
  // Suggerimenti indirizzi (datalist #savedAddressesList deve esistere nell'HTML)
  // ---------------------------------------------------------------------------

  function collectSavedAddresses() {
    const suggestions = new Set();

    // 1. Indirizzi già geocodificati e salvati in localStorage
    const cache = getLocalGeocodeCache();
    Object.keys(cache).forEach(function (key) {
      const entry = cache[key];
      if (entry && entry.formattedAddress) {
        suggestions.add(entry.formattedAddress);
      } else if (key) {
        suggestions.add(key);
      }
    });

    // 2. Indirizzi presenti nel modello salvato
    try {
      const rawPreset = localStorage.getItem(STORAGE_KEYS.preset);
      if (rawPreset) {
        const preset = JSON.parse(rawPreset);
        if (preset.start && String(preset.start).trim()) {
          suggestions.add(String(preset.start).trim());
        }
        if (preset.end && String(preset.end).trim()) {
          suggestions.add(String(preset.end).trim());
        }
        if (Array.isArray(preset.stops)) {
          preset.stops.forEach(function (st) {
            if (st && st.address && String(st.address).trim()) {
              suggestions.add(String(st.address).trim());
            }
          });
        }
      }
    } catch (_) {
      // Ignora errori di parsing sul modello
    }

    return Array.from(suggestions);
  }

  function refreshAddressSuggestions() {
    const listEl = document.getElementById("savedAddressesList");
    if (!listEl) return;

    const addresses = collectSavedAddresses();
    listEl.innerHTML = addresses
      .map(function (addr) {
        return '<option value="' + escapeHtml(addr) + '"></option>';
      })
      .join("");
  }

  // ---------------------------------------------------------------------------
  // Init & eventi
  // ---------------------------------------------------------------------------

  function init() {
    loadSettingsIntoForm();

    els.startInput.setAttribute("list", "savedAddressesList");
    els.endInput.setAttribute("list", "savedAddressesList");
    refreshAddressSuggestions();

    registerServiceWorker();
    bindEvents();

    if (!loadPreset(true)) {
      addStop({ name: "Tappa 1" });
      addStop({ name: "Tappa 2" });
    }
  }

  function bindEvents() {
    els.btnToggleSettings.addEventListener("click", function () {
      els.settingsPanel.classList.toggle("hidden");
    });

    els.btnSaveSettings.addEventListener("click", function () {
      const url = els.cfgUrl.value.trim();
      const token = els.cfgToken.value.trim();
      localStorage.setItem(STORAGE_KEYS.settings, JSON.stringify({ url: url, token: token }));
      els.settingsPanel.classList.add("hidden");
      setStatus("Impostazioni salvate sul dispositivo.");
    });

    els.btnAddStop.addEventListener("click", function () {
      addStop({});
    });

    els.btnSavePreset.addEventListener("click", function () {
      savePreset();
      refreshAddressSuggestions();
      setStatus("Modello di tappe salvato in locale.");
    });

    els.btnLoadPreset.addEventListener("click", function () {
      if (!loadPreset(false)) {
        setStatus("Nessun modello salvato in precedenza.");
      }
    });

    els.btnSolve.addEventListener("click", handleSolveClick);
  }

  function getSettings() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEYS.settings) || "{}");
    } catch (_) {
      return {};
    }
  }

  function loadSettingsIntoForm() {
    const s = getSettings();
    if (s.url) els.cfgUrl.value = s.url;
    if (s.token) els.cfgToken.value = s.token;
  }

  // ---------------------------------------------------------------------------
  // Gestione tappe
  // ---------------------------------------------------------------------------

  function addStop(initial) {
    const id = "stop_" + (stopCounter++);
    stopsState.push({
      id: id,
      name: initial.name || "Tappa " + (stopsState.length + 1),
      address: initial.address || "",
      dwellMin: initial.dwellMin !== undefined && initial.dwellMin !== null ? String(initial.dwellMin) : "",
      minArrivalTime: initial.minArrivalTime || "",
      maxArrivalTime: initial.maxArrivalTime || "",
      beforeId: initial.beforeId || ""
    });
    renderStops();
  }

  function removeStop(id) {
    stopsState = stopsState
      .filter(function (s) { return s.id !== id; })
      .map(function (s) {
        return Object.assign({}, s, { beforeId: s.beforeId === id ? "" : s.beforeId });
      });
    renderStops();
  }

  function renderStops() {
    els.stopsContainer.innerHTML = "";

    stopsState.forEach(function (stop, idx) {
      const card = document.createElement("div");
      card.className = "stop-item";

      const header = document.createElement("div");
      header.className = "stop-header";
      header.innerHTML = '<span class="badge">#' + (idx + 1) + '</span>';

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "danger";
      delBtn.textContent = "Rimuovi";
      delBtn.addEventListener("click", function () {
        removeStop(stop.id);
      });
      header.appendChild(delBtn);

      const row1 = document.createElement("div");
      row1.className = "row";

      const nameLbl = createField("Etichetta", "text", stop.name, "Es. Cliente Rossi", function (val) {
        stop.name = val;
        refreshBeforeSelects();
      });

      const addrLbl = createField("Indirizzo o lat,lng", "text", stop.address, "Es. Corso Francia 100, Torino", function (val) {
        stop.address = val;
      });
      addrLbl.querySelector("input").setAttribute("list", "savedAddressesList");

      row1.appendChild(nameLbl);
      row1.appendChild(addrLbl);

      const row2 = document.createElement("div");
      row2.className = "row";

      const dwellLbl = createField("Sosta (min, opz.)", "number", stop.dwellMin, "0", function (val) {
        stop.dwellMin = val;
      });
      dwellLbl.querySelector("input").min = "0";

      const minLbl = createField("Dopo le (opz.)", "time", stop.minArrivalTime, "", function (val) {
        stop.minArrivalTime = val;
      });

      const maxLbl = createField("Entro le (opz.)", "time", stop.maxArrivalTime, "", function (val) {
        stop.maxArrivalTime = val;
      });

      const beforeWrap = document.createElement("label");
      beforeWrap.textContent = "Deve venire prima di... (opz.)";
      const select = document.createElement("select");
      select.dataset.stopId = stop.id;
      select.addEventListener("change", function (e) {
        stop.beforeId = e.target.value;
      });
      beforeWrap.appendChild(select);

      row2.appendChild(dwellLbl);
      row2.appendChild(minLbl);
      row2.appendChild(maxLbl);
      row2.appendChild(beforeWrap);

      card.appendChild(header);
      card.appendChild(row1);
      card.appendChild(row2);
      els.stopsContainer.appendChild(card);
    });

    refreshBeforeSelects();
  }

  function createField(labelText, type, value, placeholder, onInput) {
    const lbl = document.createElement("label");
    lbl.textContent = labelText;
    const inp = document.createElement("input");
    inp.type = type;
    inp.value = value;
    if (placeholder) inp.placeholder = placeholder;
    inp.addEventListener("input", function (e) {
      onInput(e.target.value);
    });
    lbl.appendChild(inp);
    return lbl;
  }

  function refreshBeforeSelects() {
    const selects = els.stopsContainer.querySelectorAll("select[data-stop-id]");
    selects.forEach(function (sel) {
      const currentId = sel.dataset.stopId;
      const currentStop = stopsState.find(function (s) { return s.id === currentId; });
      const selectedVal = currentStop ? currentStop.beforeId : "";

      sel.innerHTML = '<option value="">— Nessun vincolo —</option>';
      stopsState.forEach(function (other) {
        if (other.id === currentId) return;
        const opt = document.createElement("option");
        opt.value = other.id;
        opt.textContent = other.name || other.id;
        if (other.id === selectedVal) opt.selected = true;
        sel.appendChild(opt);
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Modello (preset)
  // ---------------------------------------------------------------------------

  function savePreset() {
    const payload = {
      start: els.startInput.value,
      departureTime: els.departureTimeInput.value,
      end: els.endInput.value,
      endMaxTime: els.endMaxTimeInput.value,
      stops: stopsState
    };
    localStorage.setItem(STORAGE_KEYS.preset, JSON.stringify(payload));
  }

  function loadPreset(silent) {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.preset);
      if (!raw) return false;
      const data = JSON.parse(raw);
      if (typeof data.start === "string") els.startInput.value = data.start;
      if (typeof data.departureTime === "string") els.departureTimeInput.value = data.departureTime;
      if (typeof data.end === "string") els.endInput.value = data.end;
      if (typeof data.endMaxTime === "string") els.endMaxTimeInput.value = data.endMaxTime;
      if (Array.isArray(data.stops) && data.stops.length > 0) {
        stopsState = data.stops;
        stopCounter = stopsState.reduce(function (m, s) {
          const n = parseInt(String(s.id).replace("stop_", ""), 10);
          return Number.isNaN(n) ? m : Math.max(m, n);
        }, 0) + 1;
        renderStops();
      }
      if (!silent) setStatus("Modello caricato.");
      return true;
    } catch (_) {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Backend e geocodifica
  // ---------------------------------------------------------------------------

  async function postBackend(url, payload) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain;charset=utf-8"
      },
      body: JSON.stringify(payload)
    });

    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      throw new Error("Risposta non JSON dal backend: " + text.slice(0, 200));
    }

    if (json.error) {
      throw new Error(json.error);
    }
    return json;
  }

  function parseLatLng(input) {
    const match = String(input || "").trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (!match) return null;
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    return { lat: lat, lng: lng };
  }

  function getLocalGeocodeCache() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEYS.geocodeCache) || "{}");
    } catch (_) {
      return {};
    }
  }

  function saveLocalGeocodeCache(cacheObj) {
    try {
      localStorage.setItem(STORAGE_KEYS.geocodeCache, JSON.stringify(cacheObj));
      refreshAddressSuggestions();
    } catch (_) {
      // Ignora errori di quota localStorage
    }
  }

  async function resolveLocation(rawInput, label, backendUrl, token) {
    const trimmed = String(rawInput || "").trim();
    if (!trimmed) {
      throw new Error("Inserisci un indirizzo o coordinate per '" + label + "'.");
    }

    const directCoords = parseLatLng(trimmed);
    if (directCoords) {
      return {
        name: label || trimmed,
        lat: directCoords.lat,
        lng: directCoords.lng
      };
    }

    const normKey = trimmed.toLowerCase();
    const localCache = getLocalGeocodeCache();
    if (localCache[normKey]) {
      return {
        name: label || localCache[normKey].formattedAddress || trimmed,
        lat: localCache[normKey].lat,
        lng: localCache[normKey].lng
      };
    }

    const resp = await postBackend(backendUrl, {
      token: token,
      action: "geocode",
      address: trimmed
    });

    if (!resp.location || typeof resp.location.lat !== "number" || typeof resp.location.lng !== "number") {
      throw new Error("Geocodifica non riuscita per '" + trimmed + "'.");
    }

    localCache[normKey] = resp.location;
    // Salva anche con la chiave dell'indirizzo formattato, così il suggerimento
    // selezionato dall'utente trova la cache e non rifà una geocodifica a pagamento.
    if (resp.location.formattedAddress) {
      localCache[String(resp.location.formattedAddress).trim().toLowerCase()] = resp.location;
    }
    saveLocalGeocodeCache(localCache);

    return {
      name: label || resp.location.formattedAddress || trimmed,
      lat: resp.location.lat,
      lng: resp.location.lng
    };
  }

  // ---------------------------------------------------------------------------
  // Utilità orari
  // ---------------------------------------------------------------------------

  function hhmmToSec(hhmm) {
    if (!hhmm || typeof hhmm !== "string" || !hhmm.trim()) return null;
    const parts = hhmm.trim().split(":");
    if (parts.length !== 2) return null;
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    if (Number.isNaN(h) || Number.isNaN(m)) return null;
    return h * 3600 + m * 60;
  }

  function parseOptionalDwellSec(rawVal) {
    if (rawVal === undefined || rawVal === null || String(rawVal).trim() === "") return 0;
    const num = Number(rawVal);
    return Number.isNaN(num) ? 0 : Math.max(0, num) * 60;
  }

  function buildDepartureIso(hhmm) {
    const sec = hhmmToSec(hhmm) ?? (8 * 3600 + 30 * 60);
    const now = new Date();
    const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
    target.setSeconds(sec);
    if (target.getTime() <= Date.now()) {
      target.setDate(target.getDate() + 1);
    }
    return target.toISOString();
  }

  // ---------------------------------------------------------------------------
  // Calcolo percorso
  // ---------------------------------------------------------------------------

  async function handleSolveClick() {
    const settings = getSettings();
    const backendUrl = (settings.url || "").trim();
    const token = (settings.token || "").trim();

    if (!backendUrl || !token) {
      els.settingsPanel.classList.remove("hidden");
      setStatus("Inserisci prima l'URL /exec del backend e il token in Impostazioni.");
      return;
    }

    if (stopsState.length === 0) {
      setStatus("Aggiungi almeno una tappa intermedia.");
      return;
    }

    els.btnSolve.disabled = true;
    try {
      setStatus("Geocodifica indirizzi in corso...");
      const startLoc = await resolveLocation(els.startInput.value, "Partenza", backendUrl, token);

      const resolvedStops = [];
      for (let i = 0; i < stopsState.length; i++) {
        const s = stopsState[i];
        setStatus("Geocodifica tappa " + (i + 1) + " di " + stopsState.length + "...");
        const loc = await resolveLocation(s.address, s.name || ("Tappa " + (i + 1)), backendUrl, token);
        resolvedStops.push({
          id: s.id,
          name: loc.name,
          lat: loc.lat,
          lng: loc.lng,
          dwellSec: parseOptionalDwellSec(s.dwellMin),
          minArrivalSec: hhmmToSec(s.minArrivalTime),
          maxArrivalSec: hhmmToSec(s.maxArrivalTime),
          beforeId: s.beforeId || ""
        });
      }

      let endLoc = null;
      if (els.endInput.value.trim()) {
        setStatus("Geocodifica destinazione finale...");
        const eLoc = await resolveLocation(els.endInput.value, "Arrivo finale", backendUrl, token);
        endLoc = {
          id: "__end__",
          name: eLoc.name,
          lat: eLoc.lat,
          lng: eLoc.lng,
          maxArrivalSec: hhmmToSec(els.endMaxTimeInput.value)
        };
      }

      const matrixNodes = [{ lat: startLoc.lat, lng: startLoc.lng }];
      const startNode = Object.assign({}, startLoc, {
        id: "__start__",
        matrixIndex: 0
      });

      resolvedStops.forEach(function (st, idx) {
        st.matrixIndex = idx + 1;
        matrixNodes.push({ lat: st.lat, lng: st.lng });
      });

      if (endLoc) {
        endLoc.matrixIndex = matrixNodes.length;
        matrixNodes.push({ lat: endLoc.lat, lng: endLoc.lng });
      }

      setStatus("Calcolo matrice tempi e distanze tramite backend...");
      const departureIso = buildDepartureIso(els.departureTimeInput.value);
      const matrixResp = await postBackend(backendUrl, {
        token: token,
        action: "matrix",
        departureTime: departureIso,
        points: matrixNodes
      });

      setStatus("Ottimizzazione sequenza nel browser...");
      const departureSec = hhmmToSec(els.departureTimeInput.value) ?? (8 * 3600 + 30 * 60);
      const solution = window.RouteSolver.solveRoute({
        start: startNode,
        end: endLoc,
        stops: resolvedStops,
        matrix: matrixResp.matrix,
        departureSec: departureSec
      });

      renderSolution(solution);
      setStatus(solution.feasible ? "Percorso calcolato con successo." : "Percorso calcolato con avvisi sui vincoli.");
    } catch (err) {
      setStatus("Errore: " + (err && err.message ? err.message : String(err)));
    } finally {
      els.btnSolve.disabled = false;
    }
  }

  function renderSolution(sol) {
    const fmtTime = window.RouteSolver.formatSecToHHMM;
    const fmtDur = window.RouteSolver.formatDurationHuman;

    els.resultSection.classList.remove("hidden");
    const km = ((sol.totalDistanceMeters || 0) / 1000).toFixed(1);
    els.resultSummary.textContent =
      "Metodo: " + sol.method +
      " | Tempo guida totale: " + fmtDur(sol.totalDurationSec || 0) +
      " | Distanza: " + km + " km";

    if (sol.diagnostics && sol.diagnostics.length > 0) {
      els.diagnosticsBox.classList.remove("hidden");
      els.diagnosticsBox.innerHTML =
        "<strong>Vincoli / criticità rilevati:</strong><ul class='diag-list'>" +
        sol.diagnostics.map(function (d) { return "<li>" + escapeHtml(d) + "</li>"; }).join("") +
        "</ul>";
    } else {
      els.diagnosticsBox.classList.add("hidden");
      els.diagnosticsBox.innerHTML = "";
    }

    els.resultSteps.innerHTML = "";
    (sol.items || []).forEach(function (it, idx) {
      const div = document.createElement("div");
      div.className = "result-step" + (it.onTime === false ? " late" : "");

      let slackText = "";
      if (typeof it.slackSec === "number") {
        if (it.slackSec >= 0) {
          slackText = " | Margine: +" + fmtDur(it.slackSec);
        } else {
          slackText = " | Ritardo: -" + fmtDur(Math.abs(it.slackSec));
        }
      }

      let waitText = "";
      if (typeof it.waitedSec === "number" && it.waitedSec > 0) {
        waitText = " | Attesa: " + fmtDur(it.waitedSec) + " (inizio sosta " + fmtTime(it.arrivalSec + it.waitedSec) + ")";
      }

      const legText = idx === 0
        ? "Partenza"
        : "Tratta: " + fmtDur(it.legDurationSec || 0) + " (" + (((it.legDistanceMeters || 0) / 1000).toFixed(1)) + " km)";

      div.innerHTML =
        "<strong>" + (idx + 1) + ". " + escapeHtml(it.name) + "</strong><br>" +
        "<span class='muted'>Arrivo: <strong>" + fmtTime(it.arrivalSec) + "</strong> | " + legText + waitText + slackText + "</span>";

      els.resultSteps.appendChild(div);
    });

    els.mapsLinksBox.innerHTML = "";
    (sol.googleMapsUrls || []).forEach(function (url, idx) {
      const a = document.createElement("a");
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.className = "primary";
      a.style.cssText = "display:inline-block;text-decoration:none;padding:9px 12px;border-radius:8px;font-weight:600;";
      a.textContent = sol.googleMapsUrls.length > 1
        ? "Apri in Google Maps (Parte " + (idx + 1) + ")"
        : "Apri in Google Maps";
      els.mapsLinksBox.appendChild(a);
    });
  }

  function setStatus(msg) {
    els.statusBox.textContent = msg;
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function registerServiceWorker() {
    if ("serviceWorker" in navigator) {
      window.addEventListener("load", function () {
        navigator.serviceWorker.register("./sw.js").catch(function () {
          // Ignora errori di registrazione in contesti non sicuri o offline iniziale
        });
      });
    }
  }

  init();
})();