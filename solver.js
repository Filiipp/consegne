(function (global) {
  "use strict";

  const EXACT_INTERMEDIATE_LIMIT = 9; // Soglia tappe intermedie per ricerca esatta con potatura
  const TWO_OPT_ITERATIONS = 250;

  /**
   * Risolve il percorso da `start` passando per `stops` fino a `end` (opzionale).
   *
   * @param {Object} params
   * @param {Object} params.start - { id, name, lat, lng, dwellSec? }
   * @param {Object|null} params.end - { id, name, lat, lng, dwellSec?, maxArrivalSec? } o null
   * @param {Array<Object>} params.stops - [{ id, name, lat, lng, dwellSec, maxArrivalSec, beforeId }]
   *   Nota: ogni stop ha un indice `matrixIndex` nella matrice `matrix.durations` (0 = start, 1..k = stops, k+1 = end se presente).
   * @param {Object} params.matrix - { durations: number[][], distances: number[][] } (secondi e metri)
   * @param {number} params.departureSec - secondi dalla mezzanotte locale (es. 8:30 -> 30600)
   * @param {number} [params.exactLimit=9] - numero max di tappe intermedie per ricerca esatta
   * @returns {Object} esito, sequenza, orari, margini, diagnosi e link Google Maps
   */
  function solveRoute(params) {
    const start = params.start;
    const end = params.end || null;
    const stops = Array.isArray(params.stops) ? params.stops.slice() : [];
    const durations = params.matrix && params.matrix.durations;
    const distances = params.matrix && params.matrix.distances;
    const departureSec = Number(params.departureSec) || 0;
    const exactLimit = typeof params.exactLimit === "number" ? params.exactLimit : EXACT_INTERMEDIATE_LIMIT;

    if (!start || typeof start.matrixIndex !== "number") {
      throw new Error("Punto di partenza non valido o privo di matrixIndex.");
    }
    if (!Array.isArray(durations) || !durations.length) {
      throw new Error("Matrice dei tempi mancante o non valida.");
    }

    const indexById = new Map();
    indexById.set(start.id, 0);
    stops.forEach(function (s, idx) {
      indexById.set(s.id, idx);
    });

    const predecessorMap = buildPredecessorMap(stops, indexById);

    // 1. Controllo preventivo su vincoli strutturalmente impossibili
    const staticIssues = detectStaticIncompatibilities(start, end, stops, durations, departureSec, predecessorMap);
    if (staticIssues.length > 0) {
      const fallback = buildBestEffortSchedule(start, end, stops, durations, distances, departureSec, predecessorMap);
      return {
        feasible: false,
        method: "none",
        diagnostics: staticIssues,
        totalDurationSec: fallback.totalDurationSec,
        totalDistanceMeters: fallback.totalDistanceMeters,
        items: fallback.items,
        googleMapsUrls: buildGoogleMapsUrls(start, fallback.orderedStops, end)
      };
    }

    // 2. Scelta algoritmo: esatto con potatura vs inserimento + 2-opt
    let bestSolution = null;
    let methodUsed = "";

    if (stops.length <= exactLimit) {
      methodUsed = "exact-branch-and-bound";
      bestSolution = solveExactBranchAndBound(start, end, stops, durations, distances, departureSec, predecessorMap);
    } else {
      methodUsed = "insertion-2opt";
      bestSolution = solveInsertionAndTwoOpt(start, end, stops, durations, distances, departureSec, predecessorMap);
    }

    // 3. Se nessun ordine rispetta i vincoli dinamici (tempi/precedenze), genera diagnosi mirata
    if (!bestSolution) {
      const bestAttempt = findLeastViolatingOrder(start, end, stops, durations, distances, departureSec, predecessorMap);
      const diagnostics = diagnoseOrderViolations(bestAttempt.orderedStops, start, end, durations, departureSec, predecessorMap);

      return {
        feasible: false,
        method: methodUsed + " (vincoli non soddisfatti)",
        diagnostics: diagnostics.length ? diagnostics : [
          "Nessuna sequenza rispetta simultaneamente orari massimi di arrivo e vincoli di precedenza."
        ],
        totalDurationSec: bestAttempt.totalDurationSec,
        totalDistanceMeters: bestAttempt.totalDistanceMeters,
        items: bestAttempt.items,
        googleMapsUrls: buildGoogleMapsUrls(start, bestAttempt.orderedStops, end)
      };
    }

    return {
      feasible: true,
      method: methodUsed,
      diagnostics: [],
      totalDurationSec: bestSolution.totalDurationSec,
      totalDistanceMeters: bestSolution.totalDistanceMeters,
      items: bestSolution.items,
      googleMapsUrls: buildGoogleMapsUrls(start, bestSolution.orderedStops, end)
    };
  }

  /**
   * Mappa stopId -> array di stopId che devono venire PRIMA di stopId.
   * Se A ha `beforeId: B`, allora B deve venire prima di A (B -> A).
   */
  function buildPredecessorMap(stops, indexById) {
    const preds = new Map();
    stops.forEach(function (s) {
      preds.set(s.id, []);
    });
    stops.forEach(function (s) {
      if (s.beforeId && indexById.has(s.beforeId) && s.beforeId !== s.id) {
        preds.get(s.id).push(s.beforeId);
      }
    });
    return preds;
  }

  /**
   * Verifica vincoli statici: cicli di precedenza, archi mancanti o ritardi già certi da `start`.
   */
  function detectStaticIncompatibilities(start, end, stops, durations, departureSec, predecessorMap) {
    const issues = [];

    // Controllo cicli nelle precedenze
    const cycle = findPrecedenceCycle(stops, predecessorMap);
    if (cycle) {
      issues.push("Ciclo nei vincoli di precedenza: " + cycle.join(" -> "));
    }

    // Controllo raggiungibilità e orario massimo già dal punto di partenza
    const startDwell = Number(start.dwellSec) || 0;
    const readyAtStart = departureSec + startDwell;

    stops.forEach(function (s) {
      const travelSec = getTravelSec(durations, start.matrixIndex, s.matrixIndex);
      if (travelSec === null) {
        issues.push("Nessun percorso stradale trovato dalla partenza a '" + (s.name || s.id) + "'.");
        return;
      }
      if (typeof s.maxArrivalSec === "number" && !Number.isNaN(s.maxArrivalSec)) {
        const earliestDirectArrival = readyAtStart + travelSec;
        if (earliestDirectArrival > s.maxArrivalSec) {
          issues.push(
            "Tappa '" + (s.name || s.id) + "' non raggiungibile in tempo anche partendo subito: " +
            "arrivo minimo " + formatSecToHHMM(earliestDirectArrival) +
            ", limite " + formatSecToHHMM(s.maxArrivalSec) + "."
          );
        }
      }
    });

    if (end) {
      const endTravelFromStart = getTravelSec(durations, start.matrixIndex, end.matrixIndex);
      if (endTravelFromStart === null) {
        issues.push("Nessun percorso stradale trovato dalla partenza alla destinazione finale '" + (end.name || "Arrivo") + "'.");
      } else if (typeof end.maxArrivalSec === "number" && !Number.isNaN(end.maxArrivalSec)) {
        const earliestEnd = readyAtStart + endTravelFromStart;
        if (earliestEnd > end.maxArrivalSec) {
          issues.push(
            "Destinazione finale non raggiungibile entro " + formatSecToHHMM(end.maxArrivalSec) +
            " (arrivo minimo diretto " + formatSecToHHMM(earliestEnd) + ")."
          );
        }
      }
    }

    return issues;
  }

  function findPrecedenceCycle(stops, predecessorMap) {
    const visiting = new Set();
    const visited = new Set();
    const stack = [];
    const nameById = new Map(stops.map(function (s) { return [s.id, s.name || s.id]; }));

    function dfs(id) {
      visiting.add(id);
      stack.push(nameById.get(id) || id);

      const deps = predecessorMap.get(id) || [];
      for (let i = 0; i < deps.length; i++) {
        const dep = deps[i];
        if (visiting.has(dep)) {
          stack.push(nameById.get(dep) || dep);
          return stack.slice(stack.indexOf(nameById.get(dep) || dep));
        }
        if (!visited.has(dep)) {
          const found = dfs(dep);
          if (found) return found;
        }
      }

      stack.pop();
      visiting.delete(id);
      visited.add(id);
      return null;
    }

    for (let i = 0; i < stops.length; i++) {
      const id = stops[i].id;
      if (!visited.has(id)) {
        const c = dfs(id);
        if (c) return c;
      }
    }
    return null;
  }

  /**
   * Ricerca esaustiva con potatura (branch-and-bound) sull'ordine delle tappe intermedie.
   */
  function solveExactBranchAndBound(start, end, stops, durations, distances, departureSec, predecessorMap) {
    const n = stops.length;
    const used = new Array(n).fill(false);
    const visitedIds = new Set();
    const currentOrder = [];

    let bestOrder = null;
    let bestTravelSec = Infinity;

    const startDwell = Number(start.dwellSec) || 0;
    const initialDepartSec = departureSec + startDwell;

    function backtrack(currMatrixIdx, currTimeSec, accTravelSec) {
      // Potatura sul costo parziale di viaggio
      if (accTravelSec >= bestTravelSec) {
        return;
      }

      if (currentOrder.length === n) {
        let totalTravel = accTravelSec;
        let finalTime = currTimeSec;

        if (end) {
          const legToEnd = getTravelSec(durations, currMatrixIdx, end.matrixIndex);
          if (legToEnd === null) return;
          finalTime += legToEnd;
          totalTravel += legToEnd;
          if (typeof end.maxArrivalSec === "number" && !Number.isNaN(end.maxArrivalSec) && finalTime > end.maxArrivalSec) {
            return;
          }
        }

        if (totalTravel < bestTravelSec) {
          bestTravelSec = totalTravel;
          bestOrder = currentOrder.slice();
        }
        return;
      }

      for (let i = 0; i < n; i++) {
        if (used[i]) continue;
        const candidate = stops[i];

        // 1. Verifica precedenze: tutti i predecessori devono essere già visitati
        const reqs = predecessorMap.get(candidate.id) || [];
        let prereqsOk = true;
        for (let r = 0; r < reqs.length; r++) {
          if (!visitedIds.has(reqs[r])) {
            prereqsOk = false;
            break;
          }
        }
        if (!prereqsOk) continue;

        // 2. Verifica arco e finestra oraria massima
        const legSec = getTravelSec(durations, currMatrixIdx, candidate.matrixIndex);
        if (legSec === null) continue;

        const nextTravel = accTravelSec + legSec;
        if (nextTravel >= bestTravelSec) continue;

        const arrivalSec = currTimeSec + legSec;
        if (typeof candidate.maxArrivalSec === "number" && !Number.isNaN(candidate.maxArrivalSec)) {
          if (arrivalSec > candidate.maxArrivalSec) continue;
        }

        // 3. Se c'è una destinazione finale con vincolo orario, verifica che resti tempo per arrivarci
        const dwellSec = Number(candidate.dwellSec) || 0;
        const departCandidateSec = arrivalSec + dwellSec;
        if (end && typeof end.maxArrivalSec === "number" && !Number.isNaN(end.maxArrivalSec)) {
          const legEnd = getTravelSec(durations, candidate.matrixIndex, end.matrixIndex);
          if (legEnd === null || departCandidateSec + legEnd > end.maxArrivalSec) {
            continue;
          }
        }

        used[i] = true;
        visitedIds.add(candidate.id);
        currentOrder.push(candidate);

        backtrack(candidate.matrixIndex, departCandidateSec, nextTravel);

        currentOrder.pop();
        visitedIds.delete(candidate.id);
        used[i] = false;
      }
    }

    backtrack(start.matrixIndex, initialDepartSec, 0);

    if (!bestOrder) return null;
    return evaluateSchedule(start, end, bestOrder, durations, distances, departureSec);
  }

  /**
   * Euristica di inserimento migliore + 2-opt per insiemi più grandi di tappe.
   */
  function solveInsertionAndTwoOpt(start, end, stops, durations, distances, departureSec, predecessorMap) {
    // Ordina inizialmente per scadenza più stretta, poi per vincoli di precedenza
    const remaining = stops.slice().sort(function (a, b) {
      const deadlineA = typeof a.maxArrivalSec === "number" ? a.maxArrivalSec : Infinity;
      const deadlineB = typeof b.maxArrivalSec === "number" ? b.maxArrivalSec : Infinity;
      return deadlineA - deadlineB;
    });

    let route = [];
    const placedIds = new Set();

    while (remaining.length > 0) {
      let bestCandidateIdx = -1;
      let bestInsertPos = -1;
      let bestScore = Infinity;

      for (let i = 0; i < remaining.length; i++) {
        const cand = remaining[i];

        // Verifica che i predecessori di `cand` siano già in `route`
        const preds = predecessorMap.get(cand.id) || [];
        const allPredsPlaced = preds.every(function (pid) {
          return placedIds.has(pid) || !predecessorMap.has(pid);
        });
        if (!allPredsPlaced) continue;

        // Determina la posizione minima consentita dai predecessori già presenti
        let minPos = 0;
        for (let p = 0; p < route.length; p++) {
          const placedPreds = predecessorMap.get(route[p].id) || [];
          if (placedPreds.indexOf(cand.id) !== -1) {
            // `cand` deve venire prima di route[p]
            minPos = Math.min(minPos, p);
          }
        }

        for (let pos = minPos; pos <= route.length; pos++) {
          const trial = route.slice(0, pos).concat([cand], route.slice(pos));
          const evalRes = evaluateSchedule(start, end, trial, durations, distances, departureSec);
          if (evalRes.isFeasible) {
            if (evalRes.totalDurationSec < bestScore) {
              bestScore = evalRes.totalDurationSec;
              bestCandidateIdx = i;
              bestInsertPos = pos;
            }
          }
        }
      }

      if (bestCandidateIdx === -1) {
        return null;
      }

      const chosen = remaining.splice(bestCandidateIdx, 1)[0];
      route.splice(bestInsertPos, 0, chosen);
      placedIds.add(chosen.id);
    }

    // Miglioramento locale 2-opt preservando fattibilità e precedenze
    let currentEval = evaluateSchedule(start, end, route, durations, distances, departureSec);
    if (!currentEval.isFeasible) return null;

    for (let iter = 0; iter < TWO_OPT_ITERATIONS; iter++) {
      let improved = false;
      for (let i = 0; i < route.length - 1; i++) {
        for (let j = i + 1; j < route.length; j++) {
          const candidateRoute = route.slice();
          const reversed = candidateRoute.slice(i, j + 1).reverse();
          candidateRoute.splice.apply(candidateRoute, [i, j - i + 1].concat(reversed));

          const candidateEval = evaluateSchedule(start, end, candidateRoute, durations, distances, departureSec);
          if (candidateEval.isFeasible && candidateEval.totalDurationSec < currentEval.totalDurationSec) {
            route = candidateRoute;
            currentEval = candidateEval;
            improved = true;
          }
        }
      }
      if (!improved) break;
    }

    return currentEval;
  }

  /**
   * Calcola orari di arrivo/partenza, margini e verifica se tutti i vincoli sono rispettati.
   */
  function evaluateSchedule(start, end, orderedStops, durations, distances, departureSec) {
    let currTime = departureSec + (Number(start.dwellSec) || 0);
    let prevMatrixIdx = start.matrixIndex;
    let totalDurationSec = 0;
    let totalDistanceMeters = 0;
    let isFeasible = true;

    const visitedSoFar = new Set();
    const items = [];

    items.push({
      role: "start",
      id: start.id,
      name: start.name || "Partenza",
      lat: start.lat,
      lng: start.lng,
      legDurationSec: 0,
      legDistanceMeters: 0,
      arrivalSec: departureSec,
      departureSec: currTime,
      maxArrivalSec: null,
      slackSec: null,
      onTime: true
    });

    for (let i = 0; i < orderedStops.length; i++) {
      const stop = orderedStops[i];

      // Precedenza
      const preds = [];
      if (stop.beforeId) {
        // `stop` deve venire prima di `stop.beforeId`: verifica che `stop.beforeId` non sia già stato visitato
        if (visitedSoFar.has(stop.beforeId)) {
          isFeasible = false;
        }
      }
      orderedStops.forEach(function (other) {
        if (other.beforeId === stop.id && !visitedSoFar.has(other.id)) {
          isFeasible = false;
          preds.push(other.id);
        }
      });

      const legSec = getTravelSec(durations, prevMatrixIdx, stop.matrixIndex);
      const legDist = getDistanceMeters(distances, prevMatrixIdx, stop.matrixIndex);

      if (legSec === null) {
        isFeasible = false;
        items.push({
          role: "stop",
          id: stop.id,
          name: stop.name || stop.id,
          lat: stop.lat,
          lng: stop.lng,
          legDurationSec: null,
          legDistanceMeters: null,
          arrivalSec: null,
          departureSec: null,
          maxArrivalSec: typeof stop.maxArrivalSec === "number" ? stop.maxArrivalSec : null,
          slackSec: null,
          onTime: false,
          unreachable: true
        });
        continue;
      }

      const arrivalSec = currTime + legSec;
      const dwellSec = Number(stop.dwellSec) || 0;
      const departStopSec = arrivalSec + dwellSec;

      totalDurationSec += legSec;
      totalDistanceMeters += legDist;

      let slackSec = null;
      let onTime = true;
      if (typeof stop.maxArrivalSec === "number" && !Number.isNaN(stop.maxArrivalSec)) {
        slackSec = stop.maxArrivalSec - arrivalSec;
        if (arrivalSec > stop.maxArrivalSec) {
          onTime = false;
          isFeasible = false;
        }
      }

      items.push({
        role: "stop",
        id: stop.id,
        name: stop.name || stop.id,
        lat: stop.lat,
        lng: stop.lng,
        legDurationSec: legSec,
        legDistanceMeters: legDist,
        arrivalSec: arrivalSec,
        departureSec: departStopSec,
        maxArrivalSec: typeof stop.maxArrivalSec === "number" ? stop.maxArrivalSec : null,
        slackSec: slackSec,
        onTime: onTime
      });

      currTime = departStopSec;
      prevMatrixIdx = stop.matrixIndex;
      visitedSoFar.add(stop.id);
    }

    if (end) {
      const legEndSec = getTravelSec(durations, prevMatrixIdx, end.matrixIndex);
      const legEndDist = getDistanceMeters(distances, prevMatrixIdx, end.matrixIndex);

      if (legEndSec === null) {
        isFeasible = false;
        items.push({
          role: "end",
          id: end.id,
          name: end.name || "Arrivo",
          lat: end.lat,
          lng: end.lng,
          legDurationSec: null,
          legDistanceMeters: null,
          arrivalSec: null,
          departureSec: null,
          maxArrivalSec: typeof end.maxArrivalSec === "number" ? end.maxArrivalSec : null,
          slackSec: null,
          onTime: false,
          unreachable: true
        });
      } else {
        const endArrival = currTime + legEndSec;
        totalDurationSec += legEndSec;
        totalDistanceMeters += legEndDist;

        let endSlack = null;
        let endOnTime = true;
        if (typeof end.maxArrivalSec === "number" && !Number.isNaN(end.maxArrivalSec)) {
          endSlack = end.maxArrivalSec - endArrival;
          if (endArrival > end.maxArrivalSec) {
            endOnTime = false;
            isFeasible = false;
          }
        }

        items.push({
          role: "end",
          id: end.id,
          name: end.name || "Arrivo",
          lat: end.lat,
          lng: end.lng,
          legDurationSec: legEndSec,
          legDistanceMeters: legEndDist,
          arrivalSec: endArrival,
          departureSec: endArrival + (Number(end.dwellSec) || 0),
          maxArrivalSec: typeof end.maxArrivalSec === "number" ? end.maxArrivalSec : null,
          slackSec: endSlack,
          onTime: endOnTime
        });
      }
    }

    return {
      isFeasible: isFeasible,
      orderedStops: orderedStops,
      totalDurationSec: totalDurationSec,
      totalDistanceMeters: totalDistanceMeters,
      items: items
    };
  }

  /**
   * Cerca l'ordine che minimizza le violazioni (ritardi e precedenze) quando nessun percorso è 100% fattibile.
   */
  function findLeastViolatingOrder(start, end, stops, durations, distances, departureSec, predecessorMap) {
    // Ordine topologico approssimato + scadenza
    const ordered = topologicalSortWithFallback(stops, predecessorMap);
    let bestEval = evaluateSchedule(start, end, ordered, durations, distances, departureSec);
    let bestPenalty = computePenalty(bestEval, stops, predecessorMap);

    // Piccola ricerca locale per ridurre ulteriormente la penalità
    const current = ordered.slice();
    for (let i = 0; i < current.length - 1; i++) {
      for (let j = i + 1; j < current.length; j++) {
        const next = current.slice();
        const tmp = next[i];
        next[i] = next[j];
        next[j] = tmp;

        const ev = evaluateSchedule(start, end, next, durations, distances, departureSec);
        const pen = computePenalty(ev, stops, predecessorMap);
        if (pen < bestPenalty) {
          bestPenalty = pen;
          bestEval = ev;
          current.splice(0, current.length, ...next);
        }
      }
    }

    return bestEval;
  }

  function buildBestEffortSchedule(start, end, stops, durations, distances, departureSec, predecessorMap) {
    const ordered = topologicalSortWithFallback(stops, predecessorMap);
    return evaluateSchedule(start, end, ordered, durations, distances, departureSec);
  }

  function topologicalSortWithFallback(stops, predecessorMap) {
    const remaining = stops.slice().sort(function (a, b) {
      const da = typeof a.maxArrivalSec === "number" ? a.maxArrivalSec : Infinity;
      const db = typeof b.maxArrivalSec === "number" ? b.maxArrivalSec : Infinity;
      return da - db;
    });
    const result = [];
    const placed = new Set();

    let guard = 0;
    while (remaining.length > 0 && guard++ < stops.length * stops.length + 10) {
      let pickedIdx = -1;
      for (let i = 0; i < remaining.length; i++) {
        const cand = remaining[i];
        const preds = predecessorMap.get(cand.id) || [];
        const ready = preds.every(function (pid) {
          return placed.has(pid) || !predecessorMap.has(pid);
        });
        if (ready) {
          pickedIdx = i;
          break;
        }
      }
      if (pickedIdx === -1) {
        // Rompe eventuale ciclo prendendo il primo elemento rimasto
        pickedIdx = 0;
      }
      const item = remaining.splice(pickedIdx, 1)[0];
      result.push(item);
      placed.add(item.id);
    }
    return result;
  }

  function computePenalty(evalResult, stops, predecessorMap) {
    let penalty = 0;
    const positionById = new Map();
    evalResult.orderedStops.forEach(function (s, idx) {
      positionById.set(s.id, idx);
    });

    evalResult.items.forEach(function (it) {
      if (it.unreachable) penalty += 1e7;
      if (typeof it.slackSec === "number" && it.slackSec < 0) {
        penalty += Math.abs(it.slackSec) * 10;
      }
    });

    stops.forEach(function (s) {
      const preds = predecessorMap.get(s.id) || [];
      const sPos = positionById.get(s.id);
      preds.forEach(function (pid) {
        const pPos = positionById.get(pid);
        if (typeof pPos === "number" && typeof sPos === "number" && pPos > sPos) {
          penalty += 100000;
        }
      });
    });

    return penalty;
  }

  /**
   * Genera messaggi leggibili sui vincoli che non risultano compatibili.
   */
  function diagnoseOrderViolations(orderedStops, start, end, durations, departureSec, predecessorMap) {
    const messages = [];
    const posMap = new Map();
    const nameMap = new Map();

    orderedStops.forEach(function (s, idx) {
      posMap.set(s.id, idx);
      nameMap.set(s.id, s.name || s.id);
    });

    orderedStops.forEach(function (s) {
      const preds = predecessorMap.get(s.id) || [];
      preds.forEach(function (pid) {
        if (posMap.has(pid) && posMap.get(pid) > posMap.get(s.id)) {
          messages.push(
            "Vincolo di precedenza in conflitto: '" + (nameMap.get(pid) || pid) +
            "' deve venire prima di '" + (nameMap.get(s.id) || s.id) + "'."
          );
        }
      });
    });

    const ev = evaluateSchedule(start, end, orderedStops, durations, [], departureSec);
    ev.items.forEach(function (it) {
      if (it.role === "start") return;
      if (it.unreachable) {
        messages.push("Tratta non calcolata o non raggiungibile per '" + it.name + "'.");
      } else if (typeof it.slackSec === "number" && it.slackSec < 0) {
        messages.push(
          "Ritardo stimato su '" + it.name + "': arrivo " + formatSecToHHMM(it.arrivalSec) +
          " contro limite " + formatSecToHHMM(it.maxArrivalSec) +
          " (sforamento di " + formatDurationHuman(Math.abs(it.slackSec)) + ")."
        );
      }
    });

    return messages;
  }

  /**
   * Costruisce uno o più link Google Maps (spezzando a blocchi di max 8 tappe intermedie per URL).
   */
  function buildGoogleMapsUrls(start, orderedStops, end) {
    const allStops = orderedStops.slice();
    if (!allStops.length && !end) return [];

    const CHUNK_WAYPOINTS = 8; // Margine sicuro sotto il limite pratico dei waypoint nell'URL Maps
    const urls = [];

    if (allStops.length <= CHUNK_WAYPOINTS) {
      const finalDest = end || allStops[allStops.length - 1];
      const mids = end ? allStops : allStops.slice(0, -1);
      urls.push(formatMapsUrl(start, mids, finalDest));
      return urls;
    }

    // Spezza i waypoint intermedi in più link collegati
    let currentOrigin = start;
    for (let i = 0; i < allStops.length; i += CHUNK_WAYPOINTS) {
      const chunk = allStops.slice(i, i + CHUNK_WAYPOINTS);
      const isLastChunk = i + CHUNK_WAYPOINTS >= allStops.length;
      const chunkDest = isLastChunk && end ? end : chunk[chunk.length - 1];
      const chunkMids = isLastChunk && end ? chunk : chunk.slice(0, -1);

      urls.push(formatMapsUrl(currentOrigin, chunkMids, chunkDest));
      currentOrigin = chunkDest;
    }

    return urls;
  }

  function formatMapsUrl(origin, waypoints, destination) {
    const fmt = function (pt) {
      if (typeof pt.lat === "number" && typeof pt.lng === "number") {
        return pt.lat + "," + pt.lng;
      }
      return encodeURIComponent(pt.name || "");
    };

    const params = [
      "api=1",
      "travelmode=driving",
      "origin=" + fmt(origin),
      "destination=" + fmt(destination)
    ];

    if (waypoints && waypoints.length > 0) {
      const wpStr = waypoints.map(fmt).join("|");
      params.push("waypoints=" + wpStr);
    }

    return "https://www.google.com/maps/dir/?" + params.join("&");
  }

  function getTravelSec(durations, fromIdx, toIdx) {
    if (!durations[fromIdx]) return null;
    const val = durations[fromIdx][toIdx];
    return typeof val === "number" && !Number.isNaN(val) ? val : null;
  }

  function getDistanceMeters(distances, fromIdx, toIdx) {
    if (!Array.isArray(distances) || !distances[fromIdx]) return 0;
    const val = distances[fromIdx][toIdx];
    return typeof val === "number" && !Number.isNaN(val) ? val : 0;
  }

  function formatSecToHHMM(sec) {
    if (typeof sec !== "number" || Number.isNaN(sec)) return "--:--";
    const normalized = ((Math.floor(sec) % 86400) + 86400) % 86400;
    const hh = String(Math.floor(normalized / 3600)).padStart(2, "0");
    const mm = String(Math.floor((normalized % 3600) / 60)).padStart(2, "0");
    return hh + ":" + mm;
  }

  function formatDurationHuman(sec) {
    const mins = Math.round(Math.max(0, sec) / 60);
    if (mins < 60) return mins + " min";
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? h + " h " + m + " min" : h + " h";
  }

  global.RouteSolver = {
    solveRoute: solveRoute,
    formatSecToHHMM: formatSecToHHMM,
    formatDurationHuman: formatDurationHuman
  };
})(typeof window !== "undefined" ? window : globalThis);