import logoUrl from "./logo.png";
import { loadLatestReplay } from "./replay-store.js";

const STORAGE_KEY = "kubkar-race-control-state-v2";
const BROADCAST_CHANNEL = "kubkar-race-control-broadcast-v1";
const FINALIST_COUNT = 8;
const NORMAL_REPLAY_RATE = 1;
const SLOW_MOTION_REPLAY_RATE = 0.2;

const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(BROADCAST_CHANNEL) : null;

const elements = {
  spectatorStatus: document.querySelector("#spectator-status"),
  cameraIndicator: document.querySelector("#camera-indicator"),
  viewRoot: document.querySelector("#view-root"),
  liveBackground: document.querySelector("#live-background"),
};

const runtime = {
  replayUrl: null,
  latestReplay: null,
  backgroundStream: null,
  usingSharedStream: false,
  currentSharedStream: null,
  standingsScrollRaf: null,
  standingsSetupRaf: null,
  standingsScrollPauseUntil: 0,
  standingsScrollElement: null,
  standingsTrackElement: null,
  standingsResizeObserver: null,
};

function setCameraIndicator(text) {
  if (elements.cameraIndicator) {
    elements.cameraIndicator.textContent = text;
  }
}

window.__kubkarSetLiveStream = async (stream) => {
  if (runtime.currentSharedStream === stream) {
    return;
  }

  runtime.currentSharedStream = stream || null;
  runtime.usingSharedStream = Boolean(stream);
  runtime.backgroundStream = stream || null;
  elements.liveBackground.srcObject = stream || null;

  if (stream) {
    setCameraIndicator("Shared track cam live");
    await elements.liveBackground.play().catch(() => {});
    return;
  }

  if (window.opener) {
    setCameraIndicator("Waiting for shared track cam");
  } else {
    setCameraIndicator("Track cam unavailable");
  }
};

render();
hydrateReplay();
startBackgroundVideo();

window.addEventListener("resize", queueStandingsAutoScrollSetup);

window.addEventListener("storage", (event) => {
  if (event.key === STORAGE_KEY) {
    render();
  }
});

channel?.addEventListener("message", (event) => {
  if (event.data?.type === "state-updated") {
    render();
    return;
  }

  if (event.data?.type === "replay-updated" || event.data?.type === "replay-cleared") {
    hydrateReplay();
  }
});

function loadState() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function startBackgroundVideo() {
  if (window.opener) {
    setCameraIndicator("Waiting for shared track cam");
    return;
  }

  if (!navigator.mediaDevices?.getUserMedia) {
    setCameraIndicator("Track cam unsupported");
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: "environment",
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });

    runtime.backgroundStream = stream;
    elements.liveBackground.srcObject = stream;
    await elements.liveBackground.play();
    setCameraIndicator("Track cam live");
  } catch {
    setCameraIndicator("Track cam unavailable");
  }
}

async function hydrateReplay() {
  const replay = await loadLatestReplay().catch(() => null);

  if (runtime.replayUrl) {
    URL.revokeObjectURL(runtime.replayUrl);
    runtime.replayUrl = null;
  }

  runtime.latestReplay = replay;
  if (replay?.blob) {
    runtime.replayUrl = URL.createObjectURL(replay.blob);
  }

  render();
}

function render() {
  const state = loadState();
  const snapshot = buildSnapshot(state);
  const isResultMode = snapshot.presentation.mode === "result" && Boolean(snapshot.resultHeat);

  elements.liveBackground.classList.toggle("is-hidden", isResultMode && Boolean(runtime.replayUrl));
  renderRibbon(snapshot, isResultMode);
  renderView(snapshot, isResultMode);
  queueStandingsAutoScrollSetup();
}

function buildSnapshot(state) {
  const currentHeat = getCurrentHeat(state);
  const nextHeat = getNextHeat(state);
  const activeStage = getActiveStage(state);
  const championId = getChampionId(state);
  const presentation = {
    mode: state?.presentation?.mode || "live",
    resultHeatId: state?.presentation?.resultHeatId || null,
  };
  const resultHeat = presentation.resultHeatId ? getHeatById(state, presentation.resultHeatId) : null;
  const placementHeat = resultHeat || getLatestCompletedHeat(state);
  const placements = placementHeat ? getPlacingsForHeat(state, placementHeat) : [];
  const placementMap = new Map(placements.map((entry) => [entry.participantId, entry]));
  const standings = activeStage?.standings || [];

  return {
    state,
    currentHeat,
    nextHeat,
    activeStage,
    championId,
    presentation,
    resultHeat,
    placementHeat,
    placements,
    placementMap,
    standings,
  };
}

function renderRibbon(snapshot, isResultMode) {
  if (!snapshot.state?.tournament) {
    elements.spectatorStatus.textContent = "Waiting for race control";
    return;
  }

  if (snapshot.championId) {
    elements.spectatorStatus.textContent = `Champion: ${describeParticipant(snapshot.state, snapshot.championId)}`;
    return;
  }

  if (isResultMode && snapshot.resultHeat) {
    elements.spectatorStatus.textContent = `Result: ${labelHeat(snapshot.resultHeat)}`;
    return;
  }

  elements.spectatorStatus.textContent = snapshot.currentHeat
    ? `Live: ${labelHeat(snapshot.currentHeat)}`
    : "Waiting for next heat";
}

function renderView(snapshot, isResultMode) {
  if (!snapshot.state?.tournament) {
    elements.viewRoot.innerHTML = `
      <section class="broadcast-view">
        <div class="layout-grid">
          <article class="glass-panel">
            <p class="panel-kicker">Awaiting Event Setup</p>
            <h2>Generate the tournament on the operator screen.</h2>
          </article>
        </div>
      </section>
    `;
    return;
  }

  elements.viewRoot.innerHTML = isResultMode
    ? renderResultLayout(snapshot)
    : renderLiveLayout(snapshot);

  const replayVideo = elements.viewRoot.querySelector("[data-replay-video]");
  if (replayVideo && runtime.replayUrl) {
    configureReplayWindow(replayVideo, runtime.latestReplay?.clipStartSec, runtime.latestReplay?.clipEndSec);
  }
}

function renderLiveLayout(snapshot) {
  return `
    <section class="broadcast-view">
      <div class="layout-grid">
        <section class="column">
          <article class="glass-panel current-panel">
            <div class="panel-header">
              <div>
                <p class="panel-kicker">Current Racers</p>
              </div>
            </div>
            <div class="lane-list">
              ${snapshot.currentHeat ? renderLaneRows(snapshot.currentHeat, snapshot.state, false) : '<div class="empty-copy">Heat assignments will appear here.</div>'}
            </div>
          </article>
        </section>

        <section class="column">
          <article class="glass-panel standings-panel">
            <div class="panel-header">
              <div>
                <img class="panel-logo" src="${logoUrl}" alt="Kub Kar Race" />
                <p class="panel-kicker">${escapeHtml(snapshot.activeStage?.label || "Current")} Standings</p>
                <h3>${escapeHtml(getStageProgress(snapshot.activeStage))}</h3>
              </div>
            </div>
            <div class="standings-scroll" data-standings-scroll>
              <div class="standings-track" data-standings-track>
                <div class="ranking-list" data-ranking-list>
                  ${snapshot.standings.length ? renderRankingRows(snapshot.state, snapshot.standings, null) : '<div class="empty-copy">Standings will appear after the first heat.</div>'}
                </div>
              </div>
            </div>
          </article>

          <article class="glass-panel compact next-panel">
            <div class="panel-header">
              <div>
                <p class="panel-kicker">Next Racers</p>
              </div>
            </div>
            <div class="next-list">
              ${snapshot.nextHeat ? renderLaneRows(snapshot.nextHeat, snapshot.state, true) : '<div class="empty-copy">No next heat assigned yet.</div>'}
            </div>
          </article>
        </section>
      </div>
    </section>
  `;
}

function renderResultLayout(snapshot) {
  return `
    <section class="broadcast-view result-view">
      ${
        runtime.replayUrl
          ? `<video class="replay-background" src="${runtime.replayUrl}" data-replay-video autoplay muted playsinline></video>`
          : ""
      }
      <div class="result-overlay"></div>
      <div class="layout-grid">
        <section class="column">
          <article class="glass-panel current-panel">
            <div class="panel-header">
              <div>
                <p class="panel-kicker">Just Finished</p>
                <h2>${escapeHtml(snapshot.resultHeat ? labelHeat(snapshot.resultHeat) : "Latest Result")}</h2>
              </div>
            </div>
            <div class="lane-list">
              ${snapshot.resultHeat ? renderLaneRows(snapshot.resultHeat, snapshot.state, true, snapshot.placementMap) : '<div class="empty-copy">Result data unavailable.</div>'}
            </div>
          </article>
        </section>

        <section class="column">
          <article class="glass-panel standings-panel">
            <div class="panel-header">
              <div>
                <img class="panel-logo" src="${logoUrl}" alt="Kub Kar Race" />
                <p class="panel-kicker">${escapeHtml(snapshot.activeStage?.label || "Current")} Standings</p>
                <h3>${escapeHtml(snapshot.resultHeat ? labelHeat(snapshot.resultHeat) : "Official Result")}</h3>
              </div>
            </div>
            <div class="standings-scroll" data-standings-scroll>
              <div class="standings-track" data-standings-track>
                <div class="ranking-list" data-ranking-list>
                  ${snapshot.standings.length ? renderRankingRows(snapshot.state, snapshot.standings, snapshot.placementMap) : '<div class="empty-copy">Standings unavailable.</div>'}
                </div>
              </div>
            </div>
          </article>

          <article class="glass-panel compact next-panel">
            <div class="panel-header">
              <div>
                <p class="panel-kicker">Next Racers</p>
                <h3>${escapeHtml(snapshot.currentHeat ? labelHeat(snapshot.currentHeat) : "No heat on deck")}</h3>
              </div>
            </div>
            <div class="next-list">
              ${snapshot.currentHeat ? renderLaneRows(snapshot.currentHeat, snapshot.state, true) : '<div class="empty-copy">Waiting for operator to advance.</div>'}
            </div>
          </article>
        </section>
      </div>
    </section>
  `;
}

function renderLaneRows(heat, state, compact, placementMap = null) {
  return heat.laneAssignments
    .map((entry) => {
      const participant = getParticipantById(state, entry.participantId);
      const placement = placementMap?.get(entry.participantId) || null;
      const rowClass = compact ? "next-row" : "lane-row";
      return `
        <div class="${rowClass}${placement ? " has-placement" : ""}">
          <div class="lane-pill lane-${entry.lane}">Lane ${entry.lane}</div>
          <div class="name-copy">
            <strong>${escapeHtml(participant?.name || "Unknown racer")}</strong>
            <span>${escapeHtml(participant?.carName || "No car name")}</span>
          </div>
          ${placement ? `<div class="place-pill ${placeClass(placement.place)}">${escapeHtml(placement.place)}</div>` : ""}
        </div>
      `;
    })
    .join("");
}

function renderRankingRows(state, rows, placementMap) {
  return rows
    .map((row) => {
      const participant = getParticipantById(state, row.participantId);
      const placement = placementMap?.get(row.participantId) || null;
      return `
        <div class="ranking-row${placement ? " has-placement" : ""}">
          <div class="rank-pill">#${row.rank}</div>
          <div class="ranking-copy">
            <strong>${escapeHtml(participant?.name || "Unknown racer")}</strong>
            <span>${escapeHtml(participant?.carName || "No car name")}</span>
          </div>
          ${
            placement
              ? `<div class="place-pill ${placeClass(placement.place)}">${escapeHtml(placement.place)}</div>`
              : ``
          }
          <div class="score-pill">${row.points}pts</div>
        </div>
      `;
    })
    .join("");
}

function placeClass(place) {
  return {
    "1st": "first",
    "2nd": "second",
    "3rd": "third",
    "4th": "fourth",
    DNF: "dnf",
  }[place] || "";
}

function setupStandingsAutoScroll() {
  if (runtime.standingsSetupRaf) {
    window.cancelAnimationFrame(runtime.standingsSetupRaf);
    runtime.standingsSetupRaf = null;
  }

  if (runtime.standingsScrollRaf) {
    window.cancelAnimationFrame(runtime.standingsScrollRaf);
    runtime.standingsScrollRaf = null;
  }

  if (runtime.standingsResizeObserver) {
    runtime.standingsResizeObserver.disconnect();
    runtime.standingsResizeObserver = null;
  }

  const scrollElement = elements.viewRoot.querySelector("[data-standings-scroll]");
  const trackElement = elements.viewRoot.querySelector("[data-standings-track]");
  const primaryList = elements.viewRoot.querySelector("[data-ranking-list]");
  runtime.standingsScrollElement = scrollElement;
  runtime.standingsTrackElement = trackElement;
  runtime.standingsScrollPauseUntil = 0;

  if (!scrollElement || !trackElement || !primaryList) {
    return;
  }

  trackElement.style.transform = "translateY(0)";
  trackElement
    .querySelectorAll(".ranking-list.duplicate, .standings-loop-gap")
    .forEach((node) => node.remove());

  const contentHeight = primaryList.scrollHeight;
  const viewportHeight = scrollElement.clientHeight;
  if (contentHeight <= viewportHeight + 4) {
    observeStandingsSize(scrollElement);
    return;
  }

  const loopGap = 12;
  const duplicateList = primaryList.cloneNode(true);
  duplicateList.classList.add("duplicate");
  duplicateList.setAttribute("aria-hidden", "true");

  const gapElement = document.createElement("div");
  gapElement.className = "standings-loop-gap";
  gapElement.style.height = `${loopGap}px`;

  trackElement.append(gapElement, duplicateList);

  const cycleDistance = contentHeight + loopGap;
  const speedPxPerSecond = 32;
  let offset = 0;
  let lastTimestamp = null;

  const tick = (timestamp) => {
    if (runtime.standingsScrollElement !== scrollElement || runtime.standingsTrackElement !== trackElement) {
      return;
    }

    if (runtime.standingsScrollPauseUntil && timestamp < runtime.standingsScrollPauseUntil) {
      runtime.standingsScrollRaf = window.requestAnimationFrame(tick);
      return;
    }

    if (lastTimestamp === null) {
      lastTimestamp = timestamp;
    }

    const deltaSeconds = (timestamp - lastTimestamp) / 1000;
    lastTimestamp = timestamp;
    offset += speedPxPerSecond * deltaSeconds;
    trackElement.style.transform = `translateY(${-offset}px)`;

    if (offset >= cycleDistance) {
      offset = 0;
      trackElement.style.transform = "translateY(0)";
      runtime.standingsScrollPauseUntil = timestamp + 1800;
    }

    runtime.standingsScrollRaf = window.requestAnimationFrame(tick);
  };

  runtime.standingsScrollPauseUntil = performance.now() + 1200;
  runtime.standingsScrollRaf = window.requestAnimationFrame(tick);
  observeStandingsSize(scrollElement);
}

function queueStandingsAutoScrollSetup() {
  if (runtime.standingsSetupRaf) {
    window.cancelAnimationFrame(runtime.standingsSetupRaf);
  }

  runtime.standingsSetupRaf = window.requestAnimationFrame(() => {
    runtime.standingsSetupRaf = window.requestAnimationFrame(() => {
      runtime.standingsSetupRaf = null;
      setupStandingsAutoScroll();
    });
  });
}

function observeStandingsSize(scrollElement) {
  if (typeof ResizeObserver === "undefined" || !scrollElement) {
    return;
  }

  const observedPanel = scrollElement.closest(".standings-panel");
  if (!observedPanel) {
    return;
  }

  runtime.standingsResizeObserver = new ResizeObserver(() => {
    if (runtime.standingsScrollElement === scrollElement) {
      queueStandingsAutoScrollSetup();
    }
  });

  runtime.standingsResizeObserver.observe(observedPanel);
  runtime.standingsResizeObserver.observe(scrollElement);
}

function configureReplayWindow(video, clipStartSec, clipEndSec) {
  const safeStart = Math.max(0, Number(clipStartSec) || 0);
  const numericEnd = Number(clipEndSec);
  const safeEnd =
    Number.isFinite(numericEnd) && numericEnd > safeStart + 0.05
      ? numericEnd
      : null;
  let playbackPhase = "normal";
  let isResetting = false;

  const setPlaybackRate = () => {
    video.playbackRate = playbackPhase === "normal"
      ? NORMAL_REPLAY_RATE
      : SLOW_MOTION_REPLAY_RATE;
  };

  const jumpToWindowStart = () => {
    if (Math.abs(video.currentTime - safeStart) > 0.2) {
      video.currentTime = safeStart;
    }
  };

  const restartWindow = () => {
    jumpToWindowStart();
    setPlaybackRate();
    void video.play().catch(() => {});
  };

  const advancePlaybackPhase = () => {
    if (isResetting) {
      return;
    }

    isResetting = true;
    playbackPhase = playbackPhase === "normal" ? "slow" : "normal";
    restartWindow();
    isResetting = false;
  };

  video.addEventListener("loadedmetadata", () => {
    playbackPhase = "normal";
    restartWindow();
  });

  video.addEventListener("timeupdate", () => {
    if (isResetting) {
      return;
    }

    if (safeEnd !== null && video.currentTime >= safeEnd) {
      advancePlaybackPhase();
    }
  });

  video.addEventListener("ended", () => {
    advancePlaybackPhase();
  });
}

function getPlacingsForHeat(state, heat) {
  const finishOrder = Array.isArray(heat?.finishOrder) ? heat.finishOrder : [];
  const didNotFinish = getDidNotFinishLanes(heat);
  if (!finishOrder.length && !didNotFinish.length) {
    return [];
  }

  const placements = finishOrder.map((lane, index) => {
    const assignment = heat.laneAssignments.find((entry) => entry.lane === lane);
    const participant = getParticipantById(state, assignment?.participantId);
    return {
      participantId: assignment?.participantId || null,
      place: ordinal(index + 1),
      lane,
      name: participant?.name || "Unknown racer",
      carName: participant?.carName || "",
      points: [4, 3, 2, 1][index] || 0,
    };
  });

  const dnfPlacements = didNotFinish.map((lane) => {
    const assignment = heat.laneAssignments.find((entry) => entry.lane === lane);
    const participant = getParticipantById(state, assignment?.participantId);
    return {
      participantId: assignment?.participantId || null,
      place: "DNF",
      lane,
      name: participant?.name || "Unknown racer",
      carName: participant?.carName || "",
      points: 0,
    };
  });

  return [...placements, ...dnfPlacements];
}

function getActiveStage(state) {
  if (!state?.tournament) {
    return null;
  }

  const currentHeat = getCurrentHeat(state);
  if (!currentHeat) {
    return state.tournament.stages.final?.completed
      ? state.tournament.stages.final
      : state.tournament.stages.preliminary;
  }

  return currentHeat.stageKey === "final"
    ? state.tournament.stages.final
    : state.tournament.stages.preliminary;
}

function getCurrentHeat(state) {
  if (!state?.tournament) {
    return null;
  }

  for (const stage of [state.tournament.stages.preliminary, state.tournament.stages.final]) {
    const heat = stage.heats.find((candidate) => !isHeatComplete(candidate));
    if (heat) {
      return heat;
    }
  }

  return null;
}

function getNextHeat(state) {
  if (!state?.tournament) {
    return null;
  }

  const heats = [
    ...state.tournament.stages.preliminary.heats,
    ...state.tournament.stages.final.heats,
  ].filter((candidate) => !isHeatComplete(candidate));

  return heats[1] || null;
}

function getLatestCompletedHeat(state) {
  if (!state?.tournament) {
    return null;
  }

  return [
    ...state.tournament.stages.preliminary.heats,
    ...state.tournament.stages.final.heats,
  ]
    .filter(isHeatComplete)
    .sort((left, right) => new Date(right.completedAt || 0) - new Date(left.completedAt || 0))[0] || null;
}

function getHeatById(state, heatId) {
  if (!state?.tournament || !heatId) {
    return null;
  }

  return [
    ...state.tournament.stages.preliminary.heats,
    ...state.tournament.stages.final.heats,
  ].find((heat) => heat.id === heatId) || null;
}

function getChampionId(state) {
  const finalStage = state?.tournament?.stages?.final;
  if (!finalStage?.completed || !finalStage.standings?.length) {
    return null;
  }

  return finalStage.standings[0].participantId;
}

function getParticipantById(state, participantId) {
  return state?.participants?.find((participant) => participant.id === participantId) || null;
}

function describeParticipant(state, participantId) {
  const participant = getParticipantById(state, participantId);
  return participant ? participant.name : "Unknown racer";
}

function isHeatComplete(heat) {
  return hasValidHeatResult(heat, heat?.finishOrder || [], getDidNotFinishLanes(heat));
}

function getDidNotFinishLanes(heat) {
  return Array.isArray(heat?.didNotFinish) ? heat.didNotFinish : [];
}

function hasValidHeatResult(heat, finishOrder, didNotFinish = []) {
  const expectedLanes = heat?.laneAssignments?.map((entry) => entry.lane).sort((left, right) => left - right) || [];
  if (!expectedLanes.length) {
    return false;
  }

  const finishLanes = Array.isArray(finishOrder) ? finishOrder : [];
  const dnfLanes = Array.isArray(didNotFinish) ? didNotFinish : [];
  const submittedLanes = [...finishLanes, ...dnfLanes];
  const uniqueSubmitted = new Set(submittedLanes);
  if (uniqueSubmitted.size !== submittedLanes.length) {
    return false;
  }

  const expectedSet = new Set(expectedLanes);
  if (!submittedLanes.every((lane) => expectedSet.has(lane))) {
    return false;
  }

  return JSON.stringify([...submittedLanes].sort((left, right) => left - right)) === JSON.stringify(expectedLanes);
}

function getStageProgress(stage) {
  if (!stage?.heats?.length) {
    return "";
  }

  return `${stage.heats.filter(isHeatComplete).length}/${stage.heats.length} heats complete`;
}

function labelHeat(heat) {
  return `${heat.stageLabel} · Round ${heat.roundNumber}, Heat ${heat.heatNumber}`;
}

function ordinal(position) {
  const labels = ["1st", "2nd", "3rd", "4th"];
  return labels[position - 1] || `${position}th`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
