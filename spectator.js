import { loadLatestReplay } from "./replay-store.js";

const STORAGE_KEY = "kubkar-race-control-state-v2";
const BROADCAST_CHANNEL = "kubkar-race-control-broadcast-v1";
const FINALIST_COUNT = 8;

const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(BROADCAST_CHANNEL) : null;

const elements = {
  spectatorStatus: document.querySelector("#spectator-status"),
  currentHeat: document.querySelector("#current-heat"),
  nextHeat: document.querySelector("#next-heat"),
  standingsTitle: document.querySelector("#standings-title"),
  stageSummary: document.querySelector("#stage-summary"),
  standingsBoard: document.querySelector("#standings-board"),
  replayTitle: document.querySelector("#replay-title"),
  replayMeta: document.querySelector("#replay-meta"),
  replayShell: document.querySelector("#replay-shell"),
};

const runtime = {
  replayUrl: null,
};

render();
hydrateReplay();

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

function render() {
  const state = loadState();
  const currentHeat = getCurrentHeat(state);
  const nextHeat = getNextHeat(state);
  const activeStage = getActiveStage(state);
  const championId = getChampionId(state);

  if (!state?.tournament) {
    elements.spectatorStatus.textContent = "Waiting for race control";
    elements.currentHeat.innerHTML = '<div class="empty-copy">Generate the tournament on the operator screen.</div>';
    elements.nextHeat.innerHTML = '<div class="empty-copy">The next matchup will appear here.</div>';
    elements.standingsTitle.textContent = "Standings";
    elements.stageSummary.textContent = "";
    elements.standingsBoard.className = "standings-board empty-copy";
    elements.standingsBoard.textContent = "Standings will appear here once the tournament has been generated.";
    return;
  }

  elements.spectatorStatus.textContent = championId
    ? `Champion: ${describeParticipant(state, championId)}`
    : currentHeat
      ? `Live: ${labelHeat(currentHeat)}`
      : "Awaiting next result";

  renderHeatCard(elements.currentHeat, state, currentHeat, "Waiting for the next heat.");
  renderHeatCard(elements.nextHeat, state, nextHeat, "The next matchup will appear here after this heat.");

  if (!activeStage) {
    elements.standingsTitle.textContent = "Standings";
    elements.stageSummary.textContent = "";
    elements.standingsBoard.className = "standings-board empty-copy";
    elements.standingsBoard.textContent = "Standings unavailable.";
    return;
  }

  const completed = activeStage.heats.filter(isHeatComplete).length;
  elements.standingsTitle.textContent = `${activeStage.label} Standings`;
  elements.stageSummary.textContent = `${completed}/${activeStage.heats.length} heats complete`;
  renderStandings(state, activeStage);
}

function renderHeatCard(element, state, heat, emptyText) {
  if (!heat) {
    element.innerHTML = `<div class="empty-copy">${escapeHtml(emptyText)}</div>`;
    return;
  }

  element.innerHTML = `
    <div class="heat-title">${escapeHtml(labelHeat(heat))}</div>
    <div class="lane-grid">
      ${heat.laneAssignments
        .map((entry) => {
          const participant = getParticipantById(state, entry.participantId);
          return `
            <div class="lane-row">
              <div class="lane-pill lane-${entry.lane}">Lane ${entry.lane}</div>
              <div class="lane-copy">
                <strong>${escapeHtml(participant?.name || "Unknown racer")}</strong>
                <span>${escapeHtml(participant?.carName || "No car name")}</span>
              </div>
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderStandings(state, stage) {
  if (!stage.standings?.length) {
    elements.standingsBoard.className = "standings-board empty-copy";
    elements.standingsBoard.textContent = "Waiting for the first recorded heat.";
    return;
  }

  elements.standingsBoard.className = "standings-board";
  elements.standingsBoard.innerHTML = `
    <div class="standings-head">
      <span>Rank</span>
      <span>Racer</span>
      <span>Pts</span>
      <span>1sts</span>
      <span>Heats</span>
    </div>
    ${stage.standings
      .slice(0, Math.min(10, stage.standings.length))
      .map((row) => {
        const participant = getParticipantById(state, row.participantId);
        const rowClass = [
          "standing-row",
          row.rank === 1 ? "top" : "",
          stage.key === "preliminary" && row.rank === FINALIST_COUNT ? "cutoff" : "",
        ]
          .filter(Boolean)
          .join(" ");

        return `
          <div class="${rowClass}">
            <div class="rank-badge">#${row.rank}</div>
            <div class="standing-name">
              <strong>${escapeHtml(participant?.name || "Unknown racer")}</strong>
              <span>${escapeHtml(participant?.carName || "No car name")}</span>
            </div>
            <div class="stat-number">${row.points}</div>
            <div class="stat-number">${row.firsts}</div>
            <div class="stat-number">${row.heats}</div>
          </div>
        `;
      })
      .join("")}
  `;
}

async function hydrateReplay() {
  const replay = await loadLatestReplay().catch(() => null);
  if (runtime.replayUrl) {
    URL.revokeObjectURL(runtime.replayUrl);
    runtime.replayUrl = null;
  }

  if (!replay?.blob) {
    elements.replayTitle.textContent = "Latest Heat";
    elements.replayMeta.textContent = "";
    elements.replayShell.className = "replay-shell empty-copy";
    elements.replayShell.textContent = "A replay clip will appear here after the first recorded heat with an active camera feed.";
    return;
  }

  runtime.replayUrl = URL.createObjectURL(replay.blob);
  elements.replayTitle.textContent = replay.heatLabel || "Latest Heat";
  elements.replayMeta.textContent = replay.savedAt
    ? new Date(replay.savedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })
    : "";
  elements.replayShell.className = "replay-shell";
  elements.replayShell.innerHTML = `
    <video class="replay-video" src="${runtime.replayUrl}" autoplay muted playsinline controls></video>
    <div class="replay-summary">
      <strong>${escapeHtml(replay.heatLabel || "Latest Heat")}</strong>
      <span>${escapeHtml(replay.finishSummary || "Replay captured")}</span>
    </div>
  `;

  const video = elements.replayShell.querySelector("video");
  configureReplayWindow(video, replay.clipStartSec, replay.clipEndSec);
}

function configureReplayWindow(video, clipStartSec, clipEndSec) {
  if (!video) {
    return;
  }

  const safeStart = Math.max(0, Number(clipStartSec) || 0);
  const safeEnd = Number.isFinite(clipEndSec) ? Number(clipEndSec) : null;

  const jumpToWindowStart = () => {
    if (safeStart > 0 && Math.abs(video.currentTime - safeStart) > 0.2) {
      video.currentTime = safeStart;
    }
  };

  video.addEventListener("loadedmetadata", () => {
    jumpToWindowStart();
    void video.play().catch(() => {});
  });

  video.addEventListener("timeupdate", () => {
    if (safeEnd !== null && video.currentTime >= safeEnd) {
      video.currentTime = safeStart;
      void video.play().catch(() => {});
    }
  });

  video.addEventListener("ended", () => {
    video.currentTime = safeStart;
    void video.play().catch(() => {});
  });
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
  return Boolean(heat?.finishOrder?.length && heat.finishOrder.length === heat.laneAssignments.length);
}

function labelHeat(heat) {
  return `${heat.stageLabel} · Round ${heat.roundNumber}, Heat ${heat.heatNumber}`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
