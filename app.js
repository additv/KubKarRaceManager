import { clearLatestReplay, loadLatestReplay, saveLatestReplay } from "./replay-store.js";

const STORAGE_KEY = "kubkar-race-control-state-v2";
const BROADCAST_CHANNEL = "kubkar-race-control-broadcast-v1";
const LANE_COUNT = 4;
const STAGE_ROUNDS = 4;
const FINALIST_COUNT = 8;
const POINTS_BY_POSITION = [4, 3, 2, 1];
const BYE_PARTICIPANT_PREFIX = "__bye__";
const NORMAL_REPLAY_RATE = 1;
const SLOW_MOTION_REPLAY_RATE = 0.2;

const initialState = () => ({
  participants: [],
  tournament: null,
  history: [],
  ui: {
    activeTab: "registration",
    showCameraSettings: true,
  },
  settings: {
    shuffleOnGenerate: false,
  },
  presentation: {
    mode: "live",
    resultHeatId: null,
  },
  webcam: {
    bandY: 0.74,
    bandHeight: 0.12,
    bandWidth: 1,
    trackGap: 0,
    reverseLaneOrder: false,
    threshold: 18,
    autoRecord: true,
  },
});

let state = loadState();
const broadcastChannel =
  typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(BROADCAST_CHANNEL) : null;

const runtime = {
  stream: null,
  rafId: null,
  sampleCanvas: document.createElement("canvas"),
  sampleContext: null,
  rerunConfirm: {
    heatId: null,
    returnFocus: null,
  },
  replay: {
    mediaRecorder: null,
    heatId: null,
    chunks: [],
    latestHeatId: null,
    latestPayload: null,
    replayUrl: null,
    finalizing: false,
    startedAtMs: null,
    pendingWindow: null,
  },
  resultDraft: {
    heatId: null,
    finishOrder: [],
    didNotFinish: [],
    sequence: [],
  },
  detector: {
    armed: false,
    armedHeatId: null,
    baseline: null,
    hotFrames: Array(LANE_COUNT).fill(0),
    triggerTimes: Array(LANE_COUNT).fill(null),
    firstTriggerAt: null,
    lastScores: Array(LANE_COUNT).fill(0),
    finished: false,
  },
  spectatorWindow: null,
  spectatorSyncInterval: null,
};

runtime.sampleContext = runtime.sampleCanvas.getContext("2d", { willReadFrequently: true });

const elements = {
  heroStats: document.querySelector("#hero-stats"),
  participantForm: document.querySelector("#participant-form"),
  participantName: document.querySelector("#participant-name"),
  participantCar: document.querySelector("#participant-car"),
  bulkForm: document.querySelector("#bulk-form"),
  bulkInput: document.querySelector("#bulk-input"),
  participantList: document.querySelector("#participant-list"),
  generateEvent: document.querySelector("#generate-event"),
  shuffleOrder: document.querySelector("#shuffle-order"),
  raceControlTab: document.querySelector("#tab-race-control"),
  registrationTab: document.querySelector("#tab-registration"),
  raceControlView: document.querySelector("#race-control-view"),
  registrationView: document.querySelector("#registration-view"),
  openSpectator: document.querySelector("#open-spectator"),
  resetEvent: document.querySelector("#reset-event"),
  currentHeatCard: document.querySelector("#current-heat-card"),
  advanceSpectator: document.querySelector("#advance-spectator"),
  undoButton: document.querySelector("#undo-button"),
  rerunButton: document.querySelector("#rerun-button"),
  rerunConfirmModal: document.querySelector("#rerun-confirm-modal"),
  rerunConfirmMessage: document.querySelector("#rerun-confirm-message"),
  rerunConfirmCancel: document.querySelector("#rerun-confirm-cancel"),
  rerunConfirmSubmit: document.querySelector("#rerun-confirm-submit"),
  roundsBoard: document.querySelector("#rounds-board"),
  cameraStatus: document.querySelector("#camera-status"),
  raceReadyBanner: document.querySelector("#race-ready-banner"),
  detectorReadout: document.querySelector("#detector-readout"),
  laneScores: document.querySelector("#lane-scores"),
  video: document.querySelector("#camera-feed"),
  overlay: document.querySelector("#overlay-canvas"),
  startCamera: document.querySelector("#start-camera"),
  armDetector: document.querySelector("#arm-detector"),
  toggleCameraSettings: document.querySelector("#toggle-camera-settings"),
  cameraSettings: document.querySelector("#camera-settings"),
  bandY: document.querySelector("#band-y"),
  bandHeight: document.querySelector("#band-height"),
  bandWidth: document.querySelector("#band-width"),
  trackGap: document.querySelector("#track-gap"),
  reverseLaneOrder: document.querySelector("#reverse-lane-order"),
  threshold: document.querySelector("#threshold"),
  autoRecord: document.querySelector("#auto-record"),
};

bindEvents();
bindChannelEvents();
syncControlsFromState();
recomputeTournamentState();
render();
startProcessingLoop();
void startCamera();
void hydrateLatestReplay();

function bindEvents() {
  elements.participantForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = elements.participantName.value.trim();
    const carName = elements.participantCar.value.trim();

    if (!name) {
      return;
    }

    mutateState("Added participant", () => {
      state.participants.push({
        id: createId(),
        name,
        carName,
      });
      state.tournament = null;
      state.presentation.mode = "live";
      state.presentation.resultHeatId = null;
    });
    clearReplayStorage();

    elements.participantForm.reset();
    elements.participantName.focus();
  });

  elements.bulkForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const rows = elements.bulkInput.value
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    if (!rows.length) {
      return;
    }

    mutateState("Imported participants", () => {
      rows.forEach((row) => {
        const [namePart, ...carParts] = row.split(",");
        const name = namePart?.trim();
        const carName = carParts.join(",").trim();

        if (!name) {
          return;
        }

        state.participants.push({
          id: createId(),
          name,
          carName,
        });
      });
      state.tournament = null;
      state.presentation.mode = "live";
      state.presentation.resultHeatId = null;
    });
    clearReplayStorage();

    elements.bulkForm.reset();
  });

  elements.participantList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-participant]");
    if (!button) {
      return;
    }

    const participantId = button.dataset.removeParticipant;
    mutateState("Removed participant", () => {
      state.participants = state.participants.filter((participant) => participant.id !== participantId);
      state.tournament = null;
      state.presentation.mode = "live";
      state.presentation.resultHeatId = null;
    });
    clearReplayStorage();
  });

  elements.generateEvent.addEventListener("click", () => {
    const validationError = validateParticipantCount(state.participants.length);
    if (validationError) {
      window.alert(validationError);
      return;
    }

    mutateState("Generated tournament schedule", () => {
      state.settings.shuffleOnGenerate = elements.shuffleOrder.checked;
      state.tournament = buildTournament(state.participants, state.settings.shuffleOnGenerate);
      state.ui.activeTab = "race-control";
      state.presentation.mode = "live";
      state.presentation.resultHeatId = null;
    });
    clearReplayStorage();
  });

  elements.raceControlTab?.addEventListener("click", () => {
    if (state.ui.activeTab === "race-control") {
      return;
    }

    state.ui.activeTab = "race-control";
    persistState();
    render();
  });

  elements.registrationTab?.addEventListener("click", () => {
    if (state.ui.activeTab === "registration") {
      return;
    }

    state.ui.activeTab = "registration";
    persistState();
    render();
  });

  elements.openSpectator?.addEventListener("click", openSpectatorScreen);

  elements.resetEvent.addEventListener("click", () => {
    const confirmed = window.confirm("Reset the full event and remove participants, schedule, and history?");
    if (!confirmed) {
      return;
    }

    state = initialState();
    state.ui.activeTab = "registration";
    resetDetector("Event reset.");
    clearDraft();
    persistState();
    clearReplayStorage();
    syncControlsFromState();
    render();
  });

  elements.advanceSpectator?.addEventListener("click", () => {
    if (state.presentation.mode !== "result") {
      return;
    }

    mutateState("Advanced spectator to next heat", () => {
      state.presentation.mode = "live";
      state.presentation.resultHeatId = null;
    });
  });

  elements.undoButton.addEventListener("click", undoLastChange);
  elements.rerunButton?.addEventListener("click", () => {
    const heatId = elements.rerunButton?.dataset.clearHeat;
    if (!heatId) {
      return;
    }

    openRerunConfirm(heatId);
  });
  elements.rerunConfirmCancel?.addEventListener("click", () => closeRerunConfirm());
  elements.rerunConfirmSubmit?.addEventListener("click", confirmRerunHeat);
  elements.rerunConfirmModal?.addEventListener("click", (event) => {
    if (event.target === elements.rerunConfirmModal) {
      closeRerunConfirm();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && elements.rerunConfirmModal && !elements.rerunConfirmModal.hidden) {
      event.preventDefault();
      closeRerunConfirm();
    }
  });

  elements.currentHeatCard.addEventListener("click", (event) => {
    const addPlacement = event.target.closest("[data-add-placement]");
    if (addPlacement) {
      addPlacementToDraft(addPlacement.dataset.heatId, Number(addPlacement.dataset.addPlacement));
      return;
    }

    const toggleDidNotFinish = event.target.closest("[data-toggle-dnf]");
    if (toggleDidNotFinish) {
      toggleDidNotFinishInDraft(
        toggleDidNotFinish.dataset.heatId,
        Number(toggleDidNotFinish.dataset.toggleDnf),
      );
      return;
    }

    if (event.target.closest("[data-clear-draft]")) {
      clearDraft();
      render();
      return;
    }

    if (event.target.closest("[data-back-draft]")) {
      removeLastDraftPlacement();
      render();
      return;
    }

    const commitDraft = event.target.closest("[data-commit-draft]");
    if (commitDraft) {
      commitDraftResult(commitDraft.dataset.commitDraft);
      return;
    }

    const clearHeatButton = event.target.closest("[data-clear-heat]");
    if (clearHeatButton) {
      clearHeatResult(clearHeatButton.dataset.clearHeat, true);
    }
  });

  elements.roundsBoard.addEventListener("click", (event) => {
    const clearButton = event.target.closest("[data-clear-heat]");
    if (!clearButton) {
      return;
    }

    clearHeatResult(clearButton.dataset.clearHeat, true);
  });

  elements.startCamera.addEventListener("click", toggleCamera);
  elements.armDetector.addEventListener("click", armDetector);
  elements.toggleCameraSettings?.addEventListener("click", () => {
    state.ui.showCameraSettings = !state.ui.showCameraSettings;
    persistState();
    renderCameraSettings();
  });

  elements.bandY.addEventListener("input", () => {
    state.webcam.bandY = Number(elements.bandY.value);
    persistState();
    renderDetectorReadout();
  });

  elements.bandHeight.addEventListener("input", () => {
    state.webcam.bandHeight = Number(elements.bandHeight.value);
    persistState();
    renderDetectorReadout();
  });

  elements.bandWidth.addEventListener("input", () => {
    state.webcam.bandWidth = Number(elements.bandWidth.value);
    persistState();
    renderDetectorReadout();
  });

  elements.trackGap.addEventListener("input", () => {
    state.webcam.trackGap = Number(elements.trackGap.value);
    persistState();
    renderDetectorReadout();
  });

  elements.reverseLaneOrder.addEventListener("change", () => {
    state.webcam.reverseLaneOrder = elements.reverseLaneOrder.checked;
    persistState();
    renderDetectorReadout();
  });

  elements.threshold.addEventListener("input", () => {
    state.webcam.threshold = Number(elements.threshold.value);
    persistState();
    renderDetectorReadout();
  });

  elements.autoRecord.addEventListener("change", () => {
    state.webcam.autoRecord = elements.autoRecord.checked;
    persistState();
    renderDetectorReadout();
  });
}

function syncControlsFromState() {
  elements.shuffleOrder.checked = state.settings.shuffleOnGenerate;
  elements.bandY.value = String(state.webcam.bandY);
  elements.bandHeight.value = String(state.webcam.bandHeight);
  elements.bandWidth.value = String(state.webcam.bandWidth);
  elements.trackGap.value = String(state.webcam.trackGap || 0);
  elements.reverseLaneOrder.checked = Boolean(state.webcam.reverseLaneOrder);
  elements.threshold.value = String(state.webcam.threshold);
  elements.autoRecord.checked = state.webcam.autoRecord;
}

function loadState() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return initialState();
    }

    const parsed = JSON.parse(raw);
    const defaultTab = parsed.tournament ? "race-control" : "registration";
    return {
      ...initialState(),
      ...parsed,
      ui: { activeTab: defaultTab, ...(parsed.ui || {}) },
      settings: { ...initialState().settings, ...(parsed.settings || {}) },
      presentation: { ...initialState().presentation, ...(parsed.presentation || {}) },
      webcam: { ...initialState().webcam, ...(parsed.webcam || {}) },
      tournament: parsed.tournament || null,
      history: Array.isArray(parsed.history) ? parsed.history : [],
    };
  } catch {
    return initialState();
  }
}

function persistState() {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  broadcastChannel?.postMessage({ type: "state-updated", at: Date.now() });
}

function mutateState(label, updater) {
  state.history.push({
    label,
    snapshot: JSON.stringify({
      participants: state.participants,
      tournament: state.tournament,
      ui: state.ui,
      settings: state.settings,
      presentation: state.presentation,
      webcam: state.webcam,
    }),
  });

  if (state.history.length > 40) {
    state.history = state.history.slice(-40);
  }

  updater();
  resetDetector();
  clearDraft();
  recomputeTournamentState();
  persistState();
  render();
}

function undoLastChange() {
  const previous = state.history.pop();
  if (!previous) {
    return;
  }

  const restored = JSON.parse(previous.snapshot);
  state.participants = restored.participants || [];
  state.tournament = restored.tournament || null;
  state.ui = { ...state.ui, ...(restored.ui || {}) };
  state.settings = { ...state.settings, ...(restored.settings || {}) };
  state.presentation = { ...state.presentation, ...(restored.presentation || {}) };
  state.webcam = { ...state.webcam, ...(restored.webcam || {}) };
  clearDraft();
  resetDetector("Last change undone.");
  syncControlsFromState();
  recomputeTournamentState();
  persistState();
  clearReplayStorage();
  render();
}

function openSpectatorScreen() {
  runtime.spectatorWindow = window.open("./spectator.html", "kubkar-spectator");
  startSpectatorSync();
}

function bindChannelEvents() {
  broadcastChannel?.addEventListener("message", (event) => {
    if (event.data?.type === "replay-updated" || event.data?.type === "replay-cleared") {
      void hydrateLatestReplay();
    }
  });
}

function clearReplayStorage() {
  setLatestReplayPayload(null);
  runtime.replay.pendingWindow = null;
  clearLatestReplay().catch(() => {});
  broadcastChannel?.postMessage({ type: "replay-cleared", at: Date.now() });
}

function setLatestReplayPayload(payload) {
  if (runtime.replay.replayUrl) {
    URL.revokeObjectURL(runtime.replay.replayUrl);
    runtime.replay.replayUrl = null;
  }

  runtime.replay.latestPayload = payload || null;
  runtime.replay.latestHeatId = payload?.heatId || null;
  if (payload?.blob) {
    runtime.replay.replayUrl = URL.createObjectURL(payload.blob);
  }
}

async function hydrateLatestReplay() {
  const replay = await loadLatestReplay().catch(() => null);
  setLatestReplayPayload(replay);
  render();
}

function createId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }

  return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function validateParticipantCount(count) {
  if (count < FINALIST_COUNT) {
    return `Add at least ${FINALIST_COUNT} racers before generating this tournament format.`;
  }

  return null;
}

function buildTournament(participants, shouldShuffle) {
  const registrationOrder = participants.map((participant) => participant.id);
  const scheduleOrder = shouldShuffle ? shuffleArray(registrationOrder) : registrationOrder;

  return {
    format: "points-qualifier-v1",
    registrationOrder,
    stages: {
      preliminary: buildStage("preliminary", "Preliminary", scheduleOrder),
      final: {
        key: "final",
        label: "Final",
        racerIds: [],
        heats: [],
        standings: [],
        completed: false,
        status: "locked",
      },
    },
  };
}

function buildStage(stageKey, label, participantIds) {
  const heatAssignments = createStageAssignments(participantIds);
  const heats = [];

  heatAssignments.forEach((roundHeats, roundIndex) => {
    roundHeats.forEach((laneAssignments, heatIndex) => {
      heats.push({
        id: `${stageKey}-round-${roundIndex + 1}-heat-${heatIndex + 1}`,
        stageKey,
        stageLabel: label,
        roundNumber: roundIndex + 1,
        heatNumber: heatIndex + 1,
        laneAssignments: laneAssignments
          .map((participantId, laneIndex) =>
            isByeParticipant(participantId)
              ? null
              : {
                  lane: laneIndex + 1,
                  participantId,
                },
          )
          .filter(Boolean),
        finishOrder: [],
        didNotFinish: [],
        resultMode: null,
        completedAt: null,
      });
    });
  });

  return {
    key: stageKey,
    label,
    racerIds: [...participantIds],
    heats,
    standings: [],
    completed: false,
    status: "ready",
  };
}

function createStageAssignments(participantIds) {
  const paddedParticipantIds = padParticipantIds(participantIds);
  const bucketSize = paddedParticipantIds.length / LANE_COUNT;
  const bucketsByRound = Array.from({ length: STAGE_ROUNDS }, () =>
    Array.from({ length: LANE_COUNT }, () => []),
  );

  paddedParticipantIds.forEach((participantId, seedIndex) => {
    for (let roundIndex = 0; roundIndex < STAGE_ROUNDS; roundIndex += 1) {
      const laneIndex = (seedIndex + roundIndex) % LANE_COUNT;
      bucketsByRound[roundIndex][laneIndex].push(participantId);
    }
  });

  let bestPlan = assemblePlan(
    bucketsByRound,
    bucketsByRound.map((roundBuckets, roundIndex) =>
      createRoundPermutations(roundBuckets, roundIndex, false),
    ),
  );
  let bestScore = scorePlan(bestPlan);
  const attempts = Math.max(120, bucketSize * 80);

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const permutations = bucketsByRound.map((roundBuckets, roundIndex) =>
      createRoundPermutations(roundBuckets, roundIndex, true),
    );

    const candidate = assemblePlan(bucketsByRound, permutations);
    const score = scorePlan(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestPlan = candidate;
    }
  }

  return bestPlan;
}

function assemblePlan(bucketsByRound, permutations) {
  return bucketsByRound.map((roundBuckets, roundIndex) => {
    const heatCount = roundBuckets[0].length;
    return Array.from({ length: heatCount }, (_, heatIndex) =>
      Array.from({ length: LANE_COUNT }, (_, laneIndex) => {
        const bucket = roundBuckets[laneIndex];
        const position = permutations[roundIndex][laneIndex][heatIndex];
        return bucket[position];
      }),
    );
  });
}

function scorePlan(plan) {
  const pairCounts = new Map();
  const heatCounts = new Map();
  const byeExposure = new Map();
  const realParticipants = new Set();
  let score = 0;

  plan.forEach((roundHeats) => {
    const heatSizes = roundHeats.map((heat) => heat.filter((participantId) => !isByeParticipant(participantId)).length);
    const largestHeat = Math.max(...heatSizes);
    const smallestHeat = Math.min(...heatSizes);

    score += (largestHeat - smallestHeat) * 150;

    roundHeats.forEach((heat) => {
      const realHeat = heat.filter((participantId) => !isByeParticipant(participantId));
      const byeCount = heat.length - realHeat.length;

      realHeat.forEach((participantId) => {
        realParticipants.add(participantId);
        byeExposure.set(participantId, (byeExposure.get(participantId) || 0) + byeCount);
      });

      if (realHeat.length < 2) {
        score += (2 - realHeat.length) * 1200;
      }

      const heatKey = [...realHeat].sort().join("|");
      heatCounts.set(heatKey, (heatCounts.get(heatKey) || 0) + 1);

      for (let left = 0; left < realHeat.length; left += 1) {
        for (let right = left + 1; right < realHeat.length; right += 1) {
          const pairKey = [realHeat[left], realHeat[right]].sort().join("|");
          pairCounts.set(pairKey, (pairCounts.get(pairKey) || 0) + 1);
        }
      }
    });
  });

  pairCounts.forEach((count) => {
    if (count > 1) {
      score += (count - 1) * (count - 1) * 12;
    }
  });

  heatCounts.forEach((count) => {
    if (count > 1) {
      score += (count - 1) * 40;
    }
  });

  const exposureValues = [...realParticipants].map((participantId) => byeExposure.get(participantId) || 0);
  const averageExposure =
    exposureValues.reduce((total, exposure) => total + exposure, 0) / (exposureValues.length || 1);

  exposureValues.forEach((exposure) => {
    score += Math.pow(exposure - averageExposure, 2) * 8;
  });

  return score;
}

function padParticipantIds(participantIds) {
  const byeCount = (LANE_COUNT - (participantIds.length % LANE_COUNT || LANE_COUNT)) % LANE_COUNT;
  if (!byeCount) {
    return [...participantIds];
  }

  return [
    ...participantIds,
    ...Array.from({ length: byeCount }, (_, index) => `${BYE_PARTICIPANT_PREFIX}${index + 1}`),
  ];
}

function isByeParticipant(participantId) {
  return typeof participantId === "string" && participantId.startsWith(BYE_PARTICIPANT_PREFIX);
}

function createRoundPermutations(roundBuckets, roundIndex, shouldShuffle) {
  const heatCount = roundBuckets[0].length;
  const permutations = roundBuckets.map((bucket) => {
    const indices = Array.from({ length: bucket.length }, (_, index) => index);
    return shouldShuffle ? shuffleArray(indices) : indices;
  });

  const byeAssignments = roundBuckets
    .map((bucket, laneIndex) => ({
      laneIndex,
      bucketIndex: bucket.findIndex((participantId) => isByeParticipant(participantId)),
    }))
    .filter((entry) => entry.bucketIndex !== -1);

  if (!byeAssignments.length) {
    return permutations;
  }

  const targetHeats = shouldShuffle
    ? shuffleArray(Array.from({ length: heatCount }, (_, index) => index)).slice(0, byeAssignments.length)
    : byeAssignments.map((_, index) => (roundIndex + index) % heatCount);

  byeAssignments.forEach((assignment, index) => {
    moveItemToPosition(permutations[assignment.laneIndex], assignment.bucketIndex, targetHeats[index]);
  });

  return permutations;
}

function moveItemToPosition(items, item, targetIndex) {
  const currentIndex = items.indexOf(item);
  if (currentIndex === -1 || currentIndex === targetIndex) {
    return;
  }

  [items[currentIndex], items[targetIndex]] = [items[targetIndex], items[currentIndex]];
}

function shuffleArray(items) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[swapIndex]] = [copy[swapIndex], copy[index]];
  }
  return copy;
}

function recomputeTournamentState() {
  if (!state.tournament) {
    return;
  }

  normalizeTournamentHeatResults(state.tournament);

  const prelim = state.tournament.stages.preliminary;
  const finalStage = state.tournament.stages.final;

  prelim.standings = computeStageStandings(
    prelim,
    state.tournament.registrationOrder || prelim.racerIds,
  );
  prelim.completed = prelim.heats.every(isHeatComplete);
  prelim.status = prelim.completed ? "complete" : "running";

  if (!prelim.completed) {
    finalStage.racerIds = [];
    finalStage.heats = [];
    finalStage.standings = [];
    finalStage.completed = false;
    finalStage.status = "locked";
    return;
  }

  const finalists = prelim.standings.slice(0, FINALIST_COUNT).map((row) => row.participantId);

  if (finalists.length < FINALIST_COUNT) {
    finalStage.racerIds = [];
    finalStage.heats = [];
    finalStage.standings = [];
    finalStage.completed = false;
    finalStage.status = "needs-eight";
    return;
  }

  const finalistsChanged = JSON.stringify(finalStage.racerIds) !== JSON.stringify(finalists);
  if (finalistsChanged || !finalStage.heats.length) {
    const rebuilt = buildStage("final", "Final", finalists);
    finalStage.racerIds = rebuilt.racerIds;
    finalStage.heats = rebuilt.heats;
    finalStage.standings = [];
    finalStage.completed = false;
    finalStage.status = "running";
  }

  finalStage.standings = computeStageStandings(finalStage, finalists);
  finalStage.completed = finalStage.heats.every(isHeatComplete);
  finalStage.status = finalStage.completed ? "complete" : "running";
}

function computeStageStandings(stage, seedOrder) {
  const seedMap = new Map(seedOrder.map((participantId, index) => [participantId, index]));
  const rows = stage.racerIds.map((participantId) => ({
    participantId,
    points: 0,
    heats: 0,
    firsts: 0,
    seconds: 0,
    thirds: 0,
    fourths: 0,
    dnfs: 0,
  }));
  const rowMap = new Map(rows.map((row) => [row.participantId, row]));

  stage.heats.forEach((heat) => {
    if (!isHeatComplete(heat)) {
      return;
    }

    heat.finishOrder.forEach((lane, positionIndex) => {
      const participantId = getLaneAssignment(heat, lane)?.participantId;
      const row = rowMap.get(participantId);
      if (!row) {
        return;
      }

      row.points += POINTS_BY_POSITION[positionIndex] || 0;
      row.heats += 1;

      if (positionIndex === 0) {
        row.firsts += 1;
      } else if (positionIndex === 1) {
        row.seconds += 1;
      } else if (positionIndex === 2) {
        row.thirds += 1;
      } else if (positionIndex === 3) {
        row.fourths += 1;
      }
    });

    getDidNotFinishLanes(heat).forEach((lane) => {
      const participantId = getLaneAssignment(heat, lane)?.participantId;
      const row = rowMap.get(participantId);
      if (!row) {
        return;
      }

      row.heats += 1;
      row.dnfs += 1;
    });
  });

  rows.sort((left, right) => {
    return (
      right.points - left.points ||
      right.firsts - left.firsts ||
      right.seconds - left.seconds ||
      right.thirds - left.thirds ||
      left.dnfs - right.dnfs ||
      left.fourths - right.fourths ||
      (seedMap.get(left.participantId) || 0) - (seedMap.get(right.participantId) || 0)
    );
  });

  return rows.map((row, index) => ({
    ...row,
    rank: index + 1,
  }));
}

function isHeatComplete(heat) {
  return hasValidHeatResult(heat, heat?.finishOrder || [], getDidNotFinishLanes(heat));
}

function normalizeTournamentHeatResults(tournament) {
  const stages = [tournament?.stages?.preliminary, tournament?.stages?.final].filter(Boolean);
  stages.forEach((stage) => {
    stage.heats?.forEach((heat) => {
      if (!Array.isArray(heat.finishOrder)) {
        heat.finishOrder = [];
      }

      if (!Array.isArray(heat.didNotFinish)) {
        heat.didNotFinish = [];
      }
    });
  });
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

function getHeatContextById(heatId) {
  if (!state.tournament) {
    return null;
  }

  for (const stage of [state.tournament.stages.preliminary, state.tournament.stages.final]) {
    const heat = stage.heats.find((candidate) => candidate.id === heatId);
    if (heat) {
      return { stage, heat };
    }
  }

  return null;
}

function getParticipantById(participantId) {
  return state.participants.find((participant) => participant.id === participantId) || null;
}

function getHeatById(heatId) {
  return getHeatContextById(heatId)?.heat || null;
}

function getCurrentHeat() {
  if (!state.tournament) {
    return null;
  }

  for (const stage of [state.tournament.stages.preliminary, state.tournament.stages.final]) {
    const nextHeat = stage.heats.find((heat) => !isHeatComplete(heat));
    if (nextHeat) {
      return nextHeat;
    }
  }

  return null;
}

function getLaneAssignment(heat, lane) {
  return heat?.laneAssignments.find((entry) => entry.lane === lane) || null;
}

function getChampion() {
  const finalStage = state.tournament?.stages.final;
  if (!finalStage?.completed || !finalStage.standings.length) {
    return null;
  }

  return finalStage.standings[0].participantId;
}

function ensureDraftForHeat(heatId) {
  if (runtime.resultDraft.heatId !== heatId) {
    runtime.resultDraft = {
      heatId,
      finishOrder: [],
      didNotFinish: [],
      sequence: [],
    };
  }

  return runtime.resultDraft;
}

function clearDraft() {
  runtime.resultDraft = {
    heatId: null,
    finishOrder: [],
    didNotFinish: [],
    sequence: [],
  };
}

function removeLaneFromDraft(draft, lane) {
  const finishIndex = draft.finishOrder.indexOf(lane);
  if (finishIndex !== -1) {
    draft.finishOrder.splice(finishIndex, 1);
  }

  const dnfIndex = draft.didNotFinish.indexOf(lane);
  if (dnfIndex !== -1) {
    draft.didNotFinish.splice(dnfIndex, 1);
  }

  draft.sequence = draft.sequence.filter((entry) => entry.lane !== lane);
}

function addPlacementToDraft(heatId, lane) {
  const context = getHeatContextById(heatId);
  if (!context || isHeatComplete(context.heat)) {
    return;
  }

  const draft = ensureDraftForHeat(heatId);
  if (draft.finishOrder.includes(lane)) {
    return;
  }

  removeLaneFromDraft(draft, lane);
  draft.finishOrder.push(lane);
  draft.sequence.push({ lane, kind: "finish" });
  render();
}

function toggleDidNotFinishInDraft(heatId, lane) {
  const context = getHeatContextById(heatId);
  if (!context || isHeatComplete(context.heat)) {
    return;
  }

  const draft = ensureDraftForHeat(heatId);
  if (draft.finishOrder.includes(lane)) {
    return;
  }

  const isMarkedDidNotFinish = draft.didNotFinish.includes(lane);
  removeLaneFromDraft(draft, lane);
  if (!isMarkedDidNotFinish) {
    draft.didNotFinish.push(lane);
    draft.sequence.push({ lane, kind: "dnf" });
  }
  render();
}

function removeLastDraftPlacement() {
  const lastAction = runtime.resultDraft.sequence.at(-1);
  if (!lastAction) {
    return;
  }

  runtime.resultDraft.sequence.pop();
  if (lastAction.kind === "finish") {
    const index = runtime.resultDraft.finishOrder.lastIndexOf(lastAction.lane);
    if (index !== -1) {
      runtime.resultDraft.finishOrder.splice(index, 1);
    }
    return;
  }

  const dnfIndex = runtime.resultDraft.didNotFinish.lastIndexOf(lastAction.lane);
  if (dnfIndex !== -1) {
    runtime.resultDraft.didNotFinish.splice(dnfIndex, 1);
  }
}

function commitDraftResult(heatId) {
  const context = getHeatContextById(heatId);
  if (!context) {
    return;
  }

  const draft = ensureDraftForHeat(heatId);
  if (!hasValidHeatResult(context.heat, draft.finishOrder, draft.didNotFinish)) {
    return;
  }

  recordHeatResult(heatId, draft.finishOrder, "manual", draft.didNotFinish);
}

function setDraftOrder(heatId, finishOrder, didNotFinish = []) {
  runtime.resultDraft = {
    heatId,
    finishOrder: [...finishOrder],
    didNotFinish: [...didNotFinish],
    sequence: [
      ...finishOrder.map((lane) => ({ lane, kind: "finish" })),
      ...didNotFinish.map((lane) => ({ lane, kind: "dnf" })),
    ],
  };
}

function getDetectedFinishOrder(heat) {
  const activeLanes = new Set(heat.laneAssignments.map((entry) => entry.lane));
  return runtime.detector.triggerTimes
    .map((time, index) => ({ lane: index + 1, time }))
    .filter((entry) => entry.time !== null && activeLanes.has(entry.lane))
    .sort((left, right) => left.time - right.time)
    .map((entry) => entry.lane);
}

function applyDetectedOrderToDraft(heat) {
  const detectedFinishOrder = getDetectedFinishOrder(heat);
  if (!detectedFinishOrder.length) {
    return detectedFinishOrder;
  }

  const activeLanes = new Set(heat.laneAssignments.map((entry) => entry.lane));
  const draft = ensureDraftForHeat(heat.id);
  const detectedLanes = new Set(detectedFinishOrder);
  const manualFinishOrder = draft.finishOrder.filter(
    (lane) => activeLanes.has(lane) && !detectedLanes.has(lane),
  );
  const didNotFinish = draft.didNotFinish.filter(
    (lane) => activeLanes.has(lane) && !detectedLanes.has(lane),
  );

  setDraftOrder(heat.id, [...detectedFinishOrder, ...manualFinishOrder], didNotFinish);
  return detectedFinishOrder;
}

function recordHeatResult(heatId, finishOrder, mode, didNotFinish = []) {
  const context = getHeatContextById(heatId);
  if (!context) {
    return;
  }

  if (!hasValidHeatResult(context.heat, finishOrder, didNotFinish)) {
    return;
  }

  const replayHeat = {
    ...context.heat,
    finishOrder: [...finishOrder],
    didNotFinish: [...didNotFinish],
    resultMode: mode,
  };
  finalizeReplayForHeat(heatId, replayHeat, getReplayWindowForHeat(heatId)).catch(() => {});

  mutateState(`Recorded result for ${labelHeat(context.heat)}`, () => {
    context.heat.finishOrder = [...finishOrder];
    context.heat.didNotFinish = [...didNotFinish];
    context.heat.resultMode = mode;
    context.heat.completedAt = new Date().toISOString();
    state.presentation.mode = "result";
    state.presentation.resultHeatId = heatId;
  });

  const summary = formatFinishOrder(context.heat);
  renderDetectorReadout(`${labelHeat(context.heat)} recorded: ${summary}.`);
}

function clearHeatResult(heatId, shouldTrackHistory = false) {
  const context = getHeatContextById(heatId);
  if (!context || !isHeatComplete(context.heat)) {
    return;
  }

  const action = () => {
    context.heat.finishOrder = [];
    context.heat.didNotFinish = [];
    context.heat.resultMode = null;
    context.heat.completedAt = null;
  };

  if (shouldTrackHistory) {
    mutateState(`Cleared result for ${labelHeat(context.heat)}`, () => {
      action();
      if (state.presentation.resultHeatId === heatId) {
        state.presentation.mode = "live";
        state.presentation.resultHeatId = null;
      }
    });
  } else {
    action();
    clearDraft();
    resetDetector();
    recomputeTournamentState();
    persistState();
    render();
  }

  if (runtime.replay.latestHeatId === heatId) {
    clearReplayStorage();
  }

  if (runtime.replay.pendingWindow?.heatId === heatId) {
    runtime.replay.pendingWindow = null;
  }

  renderDetectorReadout(`${labelHeat(context.heat)} reset and ready for a rerun.`);
}

function labelHeat(heat) {
  return `${heat.stageLabel} · Round ${heat.roundNumber}, Heat ${heat.heatNumber}`;
}

function formatFinishOrder(heat) {
  const placements = (heat.finishOrder || [])
    .map((lane, index) => {
      const participantId = getLaneAssignment(heat, lane)?.participantId;
      const participant = getParticipantById(participantId);
      return `${ordinal(index + 1)} ${participant?.name || `Lane ${lane}`}`;
    });
  const didNotFinish = getDidNotFinishLanes(heat).map((lane) => {
    const participantId = getLaneAssignment(heat, lane)?.participantId;
    const participant = getParticipantById(participantId);
    return `DNF ${participant?.name || `Lane ${lane}`}`;
  });

  return [...placements, ...didNotFinish].join(" · ");
}

function ordinal(position) {
  const labels = ["1st", "2nd", "3rd", "4th"];
  return labels[position - 1] || `${position}th`;
}

function render() {
  renderTabs();
  renderHeroStats();
  renderParticipants();
  renderCurrentHeat();
  syncRaceManagerReplayVideo();
  renderStages();
  renderCameraSettings();
  renderDetectorReadout();
  renderLaneScores();
  renderPresentationControls();
  updateCameraStatus();
  syncReplayCapture();
  syncSpectatorStream();
}

function renderCameraSettings() {
  if (!elements.cameraSettings || !elements.toggleCameraSettings) {
    return;
  }

  const isVisible = state.ui.showCameraSettings !== false;
  elements.cameraSettings.hidden = !isVisible;
  elements.toggleCameraSettings.textContent = isVisible ? "Hide Settings" : "Show Settings";
  elements.toggleCameraSettings.setAttribute("aria-expanded", String(isVisible));
}

function renderTabs() {
  const activeTab = state.ui.activeTab === "registration" ? "registration" : "race-control";
  const isRaceControl = activeTab === "race-control";

  elements.raceControlTab?.classList.toggle("is-active", isRaceControl);
  elements.registrationTab?.classList.toggle("is-active", !isRaceControl);
  elements.raceControlTab?.setAttribute("aria-selected", String(isRaceControl));
  elements.registrationTab?.setAttribute("aria-selected", String(!isRaceControl));

  if (elements.raceControlView) {
    elements.raceControlView.hidden = !isRaceControl;
  }

  if (elements.registrationView) {
    elements.registrationView.hidden = isRaceControl;
  }
}

function renderPresentationControls() {
  if (!elements.advanceSpectator) {
    return;
  }

  const showingResult = state.presentation.mode === "result" && Boolean(state.presentation.resultHeatId);
  elements.advanceSpectator.disabled = !showingResult;
  elements.advanceSpectator.textContent = showingResult ? "Next Heat" : "Spectator Live";
}

function renderHeroStats() {
  const prelim = state.tournament?.stages.preliminary;
  const finalStage = state.tournament?.stages.final;
  const prelimDone = prelim ? prelim.heats.filter(isHeatComplete).length : 0;
  const prelimTotal = prelim?.heats.length || 0;
  const finalDone = finalStage ? finalStage.heats.filter(isHeatComplete).length : 0;
  const finalTotal = finalStage?.heats.length || 0;
  const championId = getChampion();
  const currentHeat = getCurrentHeat();
  const showPreliminaryProgress = prelimTotal > 0 && prelimDone < prelimTotal;
  const progressLine =
    prelimTotal === 0
      ? "No heats generated"
      : showPreliminaryProgress
        ? `${prelimDone}/${prelimTotal} preliminary heats complete`
        : finalTotal
          ? `${finalDone}/${finalTotal} final heats complete`
          : "Final heats locked";
  const statusLine = championId
    ? `${describeParticipant(championId)} champion`
    : currentHeat
      ? labelHeat(currentHeat)
      : "Ready · awaiting setup";

  elements.heroStats.innerHTML = `
    <div class="hero-stats-grid">
      <div class="stat-card stat-card-line">
        <strong title="${escapeHtml(progressLine)}">${escapeHtml(progressLine)}</strong>
      </div>
      <div class="stat-card stat-card-line">
        <strong title="${escapeHtml(statusLine)}">${escapeHtml(statusLine)}</strong>
      </div>
    </div>
  `;
}

function renderParticipants() {
  if (!state.participants.length) {
    elements.participantList.className = "participant-list empty-state";
    elements.participantList.textContent = "Add racers to build the event.";
    return;
  }

  elements.participantList.className = "participant-list";
  elements.participantList.innerHTML = state.participants
    .map(
      (participant, index) => `
        <div class="participant-row">
          <div class="participant-badge">${index + 1}</div>
          <div class="participant-meta">
            <strong>${escapeHtml(participant.name)}</strong>
            <span>${escapeHtml(participant.carName || "No car name")}</span>
          </div>
          <button
            class="remove-button"
            title="Remove ${escapeHtml(participant.name)}"
            data-remove-participant="${participant.id}"
          >
            ×
          </button>
        </div>
      `,
    )
    .join("");
}

function renderCurrentHeat() {
  setCurrentHeatActions();
  const championId = getChampion();
  const resultHeat =
    state.presentation.mode === "result" && state.presentation.resultHeatId
      ? getHeatById(state.presentation.resultHeatId)
      : null;
  const currentHeat = getCurrentHeat();

  if (!state.tournament) {
    setCurrentHeatActions();
    elements.currentHeatCard.className = "current-heat-card empty-state";
    elements.currentHeatCard.textContent = "Generate the tournament schedule to start racing.";
    return;
  }

  if (championId) {
    setCurrentHeatActions();
    const champion = getParticipantById(championId);
    elements.currentHeatCard.className = "current-heat-card";
    elements.currentHeatCard.innerHTML = `
      <div class="current-heat-header">
        <div>
          <p class="panel-kicker">Champion</p>
          <h3>${escapeHtml(champion?.name || "Winner")}</h3>
          <p class="subtle">${escapeHtml(champion?.carName || "Final standings complete")}</p>
        </div>
        <div class="pill good">Event complete</div>
      </div>
      <div class="detector-readout">
        ${escapeHtml(champion?.name || "Winner")} topped the final-stage standings. Undo or rerun a heat if the finish order needs correction.
      </div>
    `;
    return;
  }

  if (resultHeat && isHeatComplete(resultHeat)) {
    setCurrentHeatActions({ rerunHeatId: resultHeat.id, showArmDetector: false });
    elements.currentHeatCard.className = "current-heat-card";
    elements.currentHeatCard.innerHTML = `
      <div class="current-heat-result">
        <div class="current-heat-header">
          <div>
            <p class="panel-kicker">Recorded Result</p>
            <h3>${labelHeat(resultHeat)}</h3>
          </div>
          <div class="pill good">${escapeHtml(resultHeat.resultMode || "recorded")}</div>
        </div>
        <div class="lane-list">
          ${renderCurrentHeatLaneEntries(resultHeat, {
            placementMap: new Map(resultHeat.finishOrder.map((lane, index) => [lane, index + 1])),
            didNotFinishSet: new Set(getDidNotFinishLanes(resultHeat)),
          })}
        </div>
      </div>
      ${renderRaceManagerReplay(resultHeat)}
      <div class="current-heat-subcard">
        <div class="compact-heat-header">
          <div>
            <p class="panel-kicker">Next Heat</p>
            <h4>${currentHeat ? labelHeat(currentHeat) : "No heat on deck"}</h4>
          </div>
          <div class="pill neutral">${currentHeat ? "Up next" : "Waiting"}</div>
        </div>
        ${
          currentHeat
            ? `
              <div class="lane-list compact-lane-list">
                ${renderCurrentHeatLaneEntries(currentHeat, { compact: true })}
              </div>
            `
            : '<div class="detector-readout compact-empty-copy">All available heats are complete.</div>'
        }
      </div>
    `;
    return;
  }

  if (!currentHeat) {
    setCurrentHeatActions();
    elements.currentHeatCard.className = "current-heat-card empty-state";
    elements.currentHeatCard.textContent = "All available heats are complete.";
    return;
  }

  const draft = ensureDraftForHeat(currentHeat.id);
  const placementMap = new Map(draft.finishOrder.map((lane, index) => [lane, index + 1]));
  const didNotFinishSet = new Set(draft.didNotFinish);
  const nextPlacement = draft.finishOrder.length + 1;
  const finishOrderSummary = renderFinishOrderSummary(currentHeat, draft.finishOrder, draft.didNotFinish);
  const canCommitDraft = hasValidHeatResult(currentHeat, draft.finishOrder, draft.didNotFinish);
  setCurrentHeatActions({ showArmDetector: true });

  elements.currentHeatCard.className = "current-heat-card";
  elements.currentHeatCard.innerHTML = `
    <div class="current-heat-header">
      <div>
        <p class="panel-kicker">Current Heat</p>
        <h3>${labelHeat(currentHeat)}</h3>
      </div>
    </div>
    <div class="lane-list">
      ${renderCurrentHeatLaneEntries(currentHeat, {
        heatId: currentHeat.id,
        nextPlacement,
        placementMap,
        didNotFinishSet,
        interactive: true,
      })}
    </div>
    <div class="placement-strip">${finishOrderSummary}</div>
    <div class="button-row">
      <button class="ghost-button" data-back-draft ${draft.sequence.length ? "" : "disabled"}>Back One</button>
      <button class="ghost-button" data-clear-draft ${draft.sequence.length ? "" : "disabled"}>Clear Order</button>
      <button class="primary-button" data-commit-draft="${currentHeat.id}" ${canCommitDraft ? "" : "disabled"}>
        Record Result
      </button>
    </div>
  `;
}

function syncRaceManagerReplayVideo() {
  const replayVideo = elements.currentHeatCard?.querySelector("[data-manager-replay-video]");
  if (!replayVideo) {
    return;
  }

  configureReplayWindow(
    replayVideo,
    runtime.replay.latestPayload?.clipStartSec,
    runtime.replay.latestPayload?.clipEndSec,
  );
}

function setCurrentHeatActions({ rerunHeatId = null, showArmDetector = false } = {}) {
  if (!rerunHeatId || (runtime.rerunConfirm.heatId && runtime.rerunConfirm.heatId !== rerunHeatId)) {
    closeRerunConfirm({ restoreFocus: false });
  }

  if (elements.rerunButton) {
    if (rerunHeatId) {
      elements.rerunButton.hidden = false;
      elements.rerunButton.disabled = false;
      elements.rerunButton.dataset.clearHeat = rerunHeatId;
    } else {
      elements.rerunButton.hidden = true;
      elements.rerunButton.disabled = true;
      delete elements.rerunButton.dataset.clearHeat;
    }
  }

  if (elements.armDetector) {
    elements.armDetector.hidden = !showArmDetector;
    elements.armDetector.disabled = !showArmDetector;
  }
}

function openRerunConfirm(heatId) {
  if (!elements.rerunConfirmModal || !elements.rerunConfirmSubmit || !elements.rerunConfirmMessage) {
    clearHeatResult(heatId, true);
    return;
  }

  const heat = getHeatById(heatId);
  runtime.rerunConfirm.heatId = heatId;
  runtime.rerunConfirm.returnFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const heatLabel = heat ? labelHeat(heat) : "this heat";
  elements.rerunConfirmMessage.textContent = `Clear recorded result for ${heatLabel}? This will reopen it for rerun.`;
  elements.rerunConfirmSubmit.dataset.heatId = heatId;
  elements.rerunConfirmModal.hidden = false;
  elements.rerunConfirmSubmit.focus();
}

function closeRerunConfirm({ restoreFocus = true } = {}) {
  if (!elements.rerunConfirmModal) {
    return;
  }

  const returnFocus = runtime.rerunConfirm.returnFocus;
  runtime.rerunConfirm.heatId = null;
  runtime.rerunConfirm.returnFocus = null;
  if (elements.rerunConfirmSubmit) {
    delete elements.rerunConfirmSubmit.dataset.heatId;
  }
  elements.rerunConfirmModal.hidden = true;

  if (restoreFocus && returnFocus instanceof HTMLElement && document.contains(returnFocus)) {
    returnFocus.focus();
  }
}

function confirmRerunHeat() {
  const heatId = runtime.rerunConfirm.heatId || elements.rerunConfirmSubmit?.dataset.heatId;
  if (!heatId) {
    closeRerunConfirm();
    return;
  }

  closeRerunConfirm({ restoreFocus: false });
  clearHeatResult(heatId, true);
}

function renderCurrentHeatLaneEntries(
  heat,
  {
    heatId = null,
    nextPlacement = null,
    placementMap = new Map(),
    didNotFinishSet = new Set(),
    interactive = false,
    compact = false,
  } = {},
) {
  return heat.laneAssignments
    .map((entry) => {
      const participant = getParticipantById(entry.participantId);
      const placement = placementMap.get(entry.lane);
      const isDidNotFinish = didNotFinishSet.has(entry.lane);

      return `
        <div class="lane-entry${compact ? " compact" : ""}">
          <div class="lane-marker lane-${entry.lane}">${entry.lane}</div>
          <div class="lane-entry-copy">
            <strong>${escapeHtml(participant?.name || `Lane ${entry.lane}`)}</strong>
            <span>${escapeHtml(participant?.carName || "No car name")}</span>
          </div>
          ${
            placement
              ? `<div class="pill good">${ordinal(placement)}</div>`
              : interactive
                ? `
                  <div class="lane-entry-actions">
                    <button
                      class="lane-action lane-${entry.lane}"
                      data-heat-id="${heatId}"
                      data-add-placement="${entry.lane}"
                    >
                      Mark ${ordinal(nextPlacement)}
                    </button>
                    <button
                      class="ghost-button lane-action-dnf${isDidNotFinish ? " is-active" : ""}"
                      data-heat-id="${heatId}"
                      data-toggle-dnf="${entry.lane}"
                    >
                      ${isDidNotFinish ? "Clear DNF" : "Mark DNF"}
                    </button>
                  </div>
                `
                : isDidNotFinish
                  ? `<div class="pill warn">DNF</div>`
                  : ""
          }
        </div>
      `;
    })
    .join("");
}

function renderFinishOrderSummary(heat, finishOrder = heat.finishOrder, didNotFinish = getDidNotFinishLanes(heat)) {
  const placementChips = finishOrder.map((lane, index) => {
    const participantId = getLaneAssignment(heat, lane)?.participantId;
    return `<span class="placement-chip">${ordinal(index + 1)} · ${escapeHtml(describeParticipant(participantId))}</span>`;
  });
  const didNotFinishChips = didNotFinish.map((lane) => {
    const participantId = getLaneAssignment(heat, lane)?.participantId;
    return `<span class="placement-chip dnf">DNF · ${escapeHtml(describeParticipant(participantId))}</span>`;
  });

  if (!placementChips.length && !didNotFinishChips.length) {
    return `<span class="subtle">Choose finish order and mark non-finishers as DNF.</span>`;
  }

  return [...placementChips, ...didNotFinishChips].join("");
}

function renderRaceManagerReplay(resultHeat) {
  const hasReplay = Boolean(
    runtime.replay.replayUrl &&
      runtime.replay.latestPayload?.heatId === resultHeat.id,
  );
  const replayInProgress =
    runtime.replay.finalizing &&
    runtime.replay.heatId === resultHeat.id;

  return `
    <div class="current-heat-subcard current-heat-replay">
      <div class="compact-heat-header">
        <div>
          <p class="panel-kicker">Replay</p>
          <h4>${hasReplay ? "Finish clip" : "Replay not ready"}</h4>
        </div>
        <div class="pill neutral">${hasReplay ? "Ready" : replayInProgress ? "Saving..." : "Unavailable"}</div>
      </div>
      ${
        hasReplay
          ? `<video class="manager-replay-video" src="${runtime.replay.replayUrl}" data-manager-replay-video autoplay muted playsinline controls></video>`
          : `<div class="detector-readout compact-empty-copy">${replayInProgress ? "Replay is still being prepared for this heat." : "No replay clip is available for this heat."}</div>`
      }
    </div>
  `;
}

function renderStages() {
  if (!state.tournament) {
    elements.roundsBoard.className = "rounds-board empty-state";
    elements.roundsBoard.textContent = "The preliminary and final schedules will appear here after generation.";
    return;
  }

  const currentHeat = getCurrentHeat();
  const stageMarkup = [state.tournament.stages.preliminary, state.tournament.stages.final]
    .map((stage) => renderStageSection(stage, currentHeat))
    .join("");

  elements.roundsBoard.className = "rounds-board";
  elements.roundsBoard.innerHTML = stageMarkup;
}

function renderStageSection(stage, currentHeat) {
  const completedCount = stage.heats.filter(isHeatComplete).length;
  const statusLabel =
    stage.status === "locked"
      ? "Waiting on preliminary results"
      : stage.status === "needs-eight"
        ? "Eight finalists required"
        : stage.completed
          ? "Complete"
          : "Running";

  const standingsMarkup = stage.standings.length
    ? `
      <div class="standings-card">
        <div class="stage-meta">
          <div class="pill ${stage.completed ? "good" : "neutral"}">${escapeHtml(statusLabel)}</div>
          <span>${completedCount}/${stage.heats.length} heats complete</span>
        </div>
        <div class="standings-table-wrap">
          <table class="standings-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Racer</th>
                <th>Pts</th>
                <th>1st</th>
                <th>2nd</th>
                <th>3rd</th>
                <th>DNF</th>
                <th>4th</th>
              </tr>
            </thead>
            <tbody>
              ${stage.standings
                .map((row) => {
                  const participant = getParticipantById(row.participantId);
                  return `
                    <tr class="${stage.key === "preliminary" && row.rank === FINALIST_COUNT ? "cutoff-row" : ""}">
                      <td>${row.rank}</td>
                      <td>${escapeHtml(participant?.name || "Unknown racer")}</td>
                      <td>${row.points}</td>
                      <td>${row.firsts}</td>
                      <td>${row.seconds}</td>
                      <td>${row.thirds}</td>
                      <td>${row.dnfs}</td>
                      <td>${row.fourths}</td>
                    </tr>
                  `;
                })
                .join("")}
            </tbody>
          </table>
        </div>
      </div>
    `
    : `
      <div class="standings-card empty-state">
        ${
          stage.key === "final"
            ? "Top 8 standings from the preliminary stage will populate the final schedule automatically."
            : "Standings will populate after the first heat is recorded."
        }
      </div>
    `;

  const roundGroups = stage.heats.length
    ? Array.from({ length: STAGE_ROUNDS }, (_, roundIndex) => {
        const heats = stage.heats.filter((heat) => heat.roundNumber === roundIndex + 1);
        return `
          <section class="round-group">
            <h4>Round ${roundIndex + 1}</h4>
            ${heats
              .map((heat) => {
                const classes = [
                  "heat-card",
                  currentHeat?.id === heat.id ? "current" : "",
                  isHeatComplete(heat) ? "completed" : "",
                ]
                  .filter(Boolean)
                  .join(" ");

                return `
                  <article class="${classes}">
                    <div class="heat-card-header">
                      <div>
                        <h3>${labelHeat(heat)}</h3>
                      </div>
                      <div class="pill ${isHeatComplete(heat) ? "good" : "neutral"}">
                        ${isHeatComplete(heat) ? escapeHtml(heat.resultMode || "recorded") : "pending"}
                      </div>
                    </div>
                    <div class="lane-list">
                      ${heat.laneAssignments
                        .map((entry) => {
                          const participant = getParticipantById(entry.participantId);
                          return `
                            <div class="heat-mini-lane">
                              <div class="lane-marker lane-${entry.lane}">${entry.lane}</div>
                              <span><strong>${escapeHtml(participant?.name || "Unknown racer")}</strong></span>
                            </div>
                          `;
                        })
                        .join("")}
                    </div>
                    <div class="heat-footer">
                      <span>${heat.completedAt ? formatTimestamp(heat.completedAt) : "No result recorded yet"}</span>
                      <span class="winner-line">${isHeatComplete(heat) ? escapeHtml(formatFinishOrder(heat)) : ""}</span>
                    </div>
                    <div class="button-row">
                      <button class="ghost-button" data-clear-heat="${heat.id}" ${isHeatComplete(heat) ? "" : "disabled"}>
                        Rerun
                      </button>
                    </div>
                  </article>
                `;
              })
              .join("")}
          </section>
        `;
      }).join("")
    : `
      <div class="standings-card empty-state">
        ${
          stage.key === "final"
            ? "The final schedule unlocks after all preliminary heats are complete and the top 8 are known."
            : "No heats generated."
        }
      </div>
    `;

  return `
    <section class="round-column stage-column">
      <div class="stage-header">
        <div>
          <p class="panel-kicker">${escapeHtml(stage.key === "preliminary" ? "Qualifier" : "Championship")}</p>
          <h3>${escapeHtml(stage.label)}</h3>
        </div>
        <div class="stage-meta">
          <span>${stage.racerIds.length ? `${stage.racerIds.length} racers` : "Locked"}</span>
        </div>
      </div>
      ${standingsMarkup}
      ${roundGroups}
    </section>
  `;
}

function describeParticipant(participantId) {
  const participant = getParticipantById(participantId);
  if (!participant) {
    return "Unknown racer";
  }

  return participant.carName ? `${participant.name} (${participant.carName})` : participant.name;
}

async function startCamera() {
  if (runtime.stream) {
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

    runtime.stream = stream;
    elements.video.srcObject = stream;
    await elements.video.play();
    resizeOverlay();
    syncReplayCapture();
    syncSpectatorStream();
    renderDetectorReadout("Camera live. Align the finish band and arm detection to capture full finish order.");
    updateCameraStatus();
  } catch (error) {
    renderDetectorReadout(`Camera access failed: ${error.message}`);
    updateCameraStatus("Camera error");
  }
}

function toggleCamera() {
  if (runtime.stream) {
    stopCamera();
    return;
  }

  void startCamera();
}

function stopCamera() {
  if (!runtime.stream) {
    return;
  }

  const stream = runtime.stream;
  runtime.stream = null;
  stopReplayCapture(false);
  stream.getTracks().forEach((track) => track.stop());
  elements.video.srcObject = null;
  resetDetector("Camera stopped.");
  updateCameraStatus();
  syncSpectatorStream();
}

function updateCameraStatus(forcedText) {
  const currentHeat = getCurrentHeat();
  const detectorReady =
    runtime.detector.armed && currentHeat && runtime.detector.armedHeatId === currentHeat.id;
  const needsRearm =
    runtime.detector.armed && runtime.detector.armedHeatId && currentHeat?.id !== runtime.detector.armedHeatId;

  const text =
    forcedText ||
    (detectorReady
      ? "Camera armed"
      : needsRearm
        ? "Re-arm required"
        : runtime.stream
          ? "Camera live"
          : "Camera offline");
  const tone = detectorReady ? "ready" : needsRearm ? "warn" : runtime.stream ? "good" : "neutral";

  elements.cameraStatus.textContent = text;
  elements.cameraStatus.className = `pill ${tone}`;
  if (elements.startCamera) {
    elements.startCamera.textContent = runtime.stream ? "Stop Camera" : "Start Camera";
  }

  if (elements.raceReadyBanner) {
    let bannerText = "Camera offline. Start the camera to prepare the next heat.";
    let bannerTone = "neutral";

    if (needsRearm && currentHeat) {
      bannerText = `${labelHeat(currentHeat)} is loaded. Re-arm the camera before the next race.`;
      bannerTone = "warn";
    } else if (detectorReady && currentHeat) {
      bannerText = `${labelHeat(currentHeat)} is armed. Ready to race.`;
      bannerTone = "ready";
    } else if (runtime.stream && currentHeat) {
      bannerText = `${labelHeat(currentHeat)} is staged. Arm auto detect when the racers are set.`;
      bannerTone = "neutral";
    } else if (runtime.stream) {
      bannerText = "Camera live. Load the next heat to arm finish detection.";
      bannerTone = "neutral";
    }

    elements.raceReadyBanner.textContent = bannerText;
    elements.raceReadyBanner.className = `readiness-banner ${bannerTone}`;
  }

  if (elements.armDetector) {
    elements.armDetector.textContent = detectorReady ? "Camera Armed" : "Ready...";
    elements.armDetector.classList.toggle("is-armed", Boolean(detectorReady));
  }
}

function startSpectatorSync() {
  if (runtime.spectatorSyncInterval) {
    window.clearInterval(runtime.spectatorSyncInterval);
  }

  runtime.spectatorSyncInterval = window.setInterval(syncSpectatorStream, 1000);
  syncSpectatorStream();
}

function syncSpectatorStream() {
  const spectatorWindow = runtime.spectatorWindow;
  if (!spectatorWindow || spectatorWindow.closed) {
    runtime.spectatorWindow = null;
    if (runtime.spectatorSyncInterval) {
      window.clearInterval(runtime.spectatorSyncInterval);
      runtime.spectatorSyncInterval = null;
    }
    return;
  }

  try {
    if (typeof spectatorWindow.__kubkarSetLiveStream === "function") {
      spectatorWindow.__kubkarSetLiveStream(runtime.stream);
    }
  } catch {
    // The spectator window may still be loading; the sync loop will retry.
  }
}

function pickReplayMimeType() {
  if (typeof MediaRecorder === "undefined") {
    return null;
  }

  const candidates = [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];

  return candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate)) || "";
}

function syncReplayCapture() {
  if (!runtime.stream || typeof MediaRecorder === "undefined") {
    stopReplayCapture(false);
    return;
  }

  if (runtime.replay.finalizing) {
    return;
  }

  const currentHeat = getCurrentHeat();
  if (!currentHeat) {
    stopReplayCapture(false);
    return;
  }

  if (runtime.replay.heatId === currentHeat.id && runtime.replay.mediaRecorder?.state === "recording") {
    return;
  }

  if (runtime.replay.mediaRecorder) {
    stopReplayCapture(false);
  }

  const mimeType = pickReplayMimeType();
  if (mimeType === null) {
    return;
  }

  try {
    const recorder = mimeType
      ? new MediaRecorder(runtime.stream, { mimeType })
      : new MediaRecorder(runtime.stream);

    runtime.replay.heatId = currentHeat.id;
    runtime.replay.chunks = [];
    runtime.replay.startedAtMs = performance.now();
    runtime.replay.pendingWindow = null;
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        runtime.replay.chunks.push(event.data);
      }
    };
    recorder.onstop = () => {
      runtime.replay.mediaRecorder = null;
      runtime.replay.heatId = null;
      runtime.replay.chunks = [];
      runtime.replay.finalizing = false;
      runtime.replay.startedAtMs = null;
      syncReplayCapture();
    };
    recorder.start(250);
    runtime.replay.mediaRecorder = recorder;
  } catch {
    runtime.replay.mediaRecorder = null;
    runtime.replay.heatId = null;
    runtime.replay.chunks = [];
    runtime.replay.finalizing = false;
    runtime.replay.startedAtMs = null;
  }
}

function stopReplayCapture(keepFinalizing) {
  const recorder = runtime.replay.mediaRecorder;
  if (!recorder) {
    runtime.replay.finalizing = false;
    return;
  }

  runtime.replay.finalizing = keepFinalizing;
  if (recorder.state !== "inactive") {
    recorder.stop();
  }
}

function getReplayWindowForHeat(heatId) {
  if (runtime.replay.pendingWindow?.heatId === heatId) {
    return runtime.replay.pendingWindow;
  }

  if (
    runtime.replay.heatId === heatId &&
    runtime.replay.startedAtMs !== null &&
    runtime.detector.triggerTimes.some((value) => value !== null)
  ) {
    const triggerTimes = runtime.detector.triggerTimes.filter((value) => value !== null);
    const firstTriggerMs = Math.min(...triggerTimes);
    const lastTriggerMs = Math.max(...triggerTimes);
    const clipStartSec = Math.max(0, (firstTriggerMs - runtime.replay.startedAtMs - 500) / 1000);
    const clipEndSec = Math.max(clipStartSec + 0.5, (lastTriggerMs - runtime.replay.startedAtMs + 100) / 1000);
    return {
      heatId,
      clipStartSec,
      clipEndSec,
    };
  }

  return null;
}

async function finalizeReplayForHeat(heatId, heat, replayWindow) {
  if (!runtime.stream || runtime.replay.heatId !== heatId || !runtime.replay.mediaRecorder) {
    return;
  }

  const recorder = runtime.replay.mediaRecorder;
  const chunks = runtime.replay.chunks;
  const mimeType = recorder.mimeType || "video/webm";
  const targetElapsedMs =
    replayWindow?.clipEndSec && Number.isFinite(replayWindow.clipEndSec)
      ? replayWindow.clipEndSec * 1000
      : null;
  const currentElapsedMs =
    runtime.replay.startedAtMs !== null ? performance.now() - runtime.replay.startedAtMs : null;
  runtime.replay.finalizing = true;

  if (
    targetElapsedMs !== null &&
    currentElapsedMs !== null &&
    currentElapsedMs < targetElapsedMs
  ) {
    await new Promise((resolve) => {
      window.setTimeout(resolve, targetElapsedMs - currentElapsedMs);
    });
  }

  await new Promise((resolve) => {
    recorder.onstop = async () => {
      runtime.replay.mediaRecorder = null;
      runtime.replay.heatId = null;
      runtime.replay.finalizing = false;
      runtime.replay.chunks = [];
      runtime.replay.startedAtMs = null;

      const replayBlob = chunks.length ? new Blob(chunks, { type: mimeType }) : null;
      if (replayBlob && replayBlob.size > 0) {
        const replayPayload = {
          savedAt: new Date().toISOString(),
          heatId,
          heatLabel: labelHeat(heat),
          stageLabel: heat.stageLabel,
          finishSummary: formatFinishOrder(heat),
          clipStartSec: replayWindow?.clipStartSec ?? 0,
          clipEndSec: replayWindow?.clipEndSec ?? null,
          blob: replayBlob,
        };
        setLatestReplayPayload(replayPayload);
        await saveLatestReplay(replayPayload).catch(() => {});
        broadcastChannel?.postMessage({
          type: "replay-updated",
          at: Date.now(),
          heatId,
        });
      }

      if (runtime.replay.pendingWindow?.heatId === heatId) {
        runtime.replay.pendingWindow = null;
      }

      render();
      syncReplayCapture();
      resolve();
    };

    recorder.stop();
  });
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

function armDetector() {
  const currentHeat = getCurrentHeat();

  if (!runtime.stream) {
    renderDetectorReadout("Start the camera before arming auto detection.");
    return;
  }

  if (!currentHeat) {
    renderDetectorReadout("No race-ready heat is available.");
    return;
  }

  clearDraft();
  resetDetector(
    `Watching ${labelHeat(currentHeat)}. Camera armed and ready to race. Mark any non-finishers as DNF when recording.`,
  );
  runtime.detector.armed = true;
  runtime.detector.armedHeatId = currentHeat.id;
  renderLaneScores();
  updateCameraStatus();
}

function resetDetector(message) {
  runtime.detector.armed = false;
  runtime.detector.armedHeatId = null;
  runtime.detector.baseline = null;
  runtime.detector.hotFrames = Array(LANE_COUNT).fill(0);
  runtime.detector.triggerTimes = Array(LANE_COUNT).fill(null);
  runtime.detector.firstTriggerAt = null;
  runtime.detector.lastScores = Array(LANE_COUNT).fill(0);
  runtime.detector.finished = false;

  if (message) {
    elements.detectorReadout.textContent = message;
  }

  renderLaneScores();
  updateCameraStatus();
}

function renderDetectorReadout(message) {
  if (message) {
    elements.detectorReadout.textContent = message;
    return;
  }

  const parts = [
    `Finish line ${Math.round(state.webcam.bandY * 100)}% down frame`,
    `band height ${Math.round(state.webcam.bandHeight * 100)}%`,
    `band width ${Math.round(state.webcam.bandWidth * 100)}%`,
    `track gap ${Math.round((state.webcam.trackGap || 0) * 100)}%`,
    state.webcam.reverseLaneOrder ? "lane order reversed" : "lane order normal",
    `threshold ${state.webcam.threshold}`,
    state.webcam.autoRecord ? "auto-record on" : "auto-record off",
  ];

  elements.detectorReadout.textContent = parts.join(" · ");
}

function startProcessingLoop() {
  const tick = (now) => {
    drawOverlay();
    processVideoFrame(now);
    runtime.rafId = window.requestAnimationFrame(tick);
  };

  runtime.rafId = window.requestAnimationFrame(tick);
  window.addEventListener("resize", resizeOverlay);
  elements.video.addEventListener("loadedmetadata", resizeOverlay);
}

function resizeOverlay() {
  const width = elements.video.videoWidth || 1280;
  const height = elements.video.videoHeight || 720;
  elements.overlay.width = width;
  elements.overlay.height = height;
}

function drawOverlay() {
  const ctx = elements.overlay.getContext("2d");
  const width = elements.overlay.width;
  const height = elements.overlay.height;
  ctx.clearRect(0, 0, width, height);

  const band = getFinishBandRect(width, height, 10);
  const laneLayout = getBandLaneLayout(band.width);

  ctx.strokeStyle = "rgba(255,255,255,0.95)";
  ctx.lineWidth = 3;
  ctx.strokeRect(band.left, band.top, band.width, band.height);

  for (let visualLaneIndex = 0; visualLaneIndex < LANE_COUNT; visualLaneIndex += 1) {
    const laneIndex = mapVisualLaneIndex(visualLaneIndex);
    const laneNumber = laneIndex + 1;
    const laneRect = laneLayout.lanes[visualLaneIndex];
    const x = band.left + laneRect.left;
    ctx.strokeStyle = laneColor(laneNumber);
    ctx.lineWidth = 2;
    ctx.strokeRect(x, band.top, laneRect.width, band.height);

    ctx.fillStyle = "rgba(15, 23, 42, 0.62)";
    ctx.fillRect(x + 8, band.top + 8, 42, 28);
    ctx.fillStyle = "white";
    ctx.font = "bold 18px sans-serif";
    ctx.fillText(String(laneNumber), x + 22, band.top + 28);

    if (runtime.detector.triggerTimes[laneIndex]) {
      ctx.fillStyle = "rgba(19, 117, 71, 0.24)";
      ctx.fillRect(x, band.top, laneRect.width, band.height);
    }

    if (visualLaneIndex < LANE_COUNT - 1 && laneLayout.gap > 0) {
      ctx.fillStyle = "rgba(2, 6, 23, 0.3)";
      ctx.fillRect(x + laneRect.width, band.top, laneLayout.gap, band.height);
    }
  }
}

function processVideoFrame(now) {
  if (!runtime.stream || elements.video.readyState < 2) {
    return;
  }

  const sampleWidth = 240;
  const sampleHeight = 135;
  runtime.sampleCanvas.width = sampleWidth;
  runtime.sampleCanvas.height = sampleHeight;
  runtime.sampleContext.drawImage(elements.video, 0, 0, sampleWidth, sampleHeight);

  const band = getFinishBandRect(sampleWidth, sampleHeight, 6);
  const laneLayout = getBandLaneLayout(band.width);
  const image = runtime.sampleContext.getImageData(band.left, band.top, band.width, band.height);
  const { data } = image;
  const pixelCount = band.width * band.height;

  if (!runtime.detector.baseline || runtime.detector.baseline.length !== pixelCount) {
    runtime.detector.baseline = new Float32Array(pixelCount);
    for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
      const dataIndex = pixelIndex * 4;
      runtime.detector.baseline[pixelIndex] = grayscale(
        data[dataIndex],
        data[dataIndex + 1],
        data[dataIndex + 2],
      );
    }
    return;
  }

  const scores = Array(LANE_COUNT).fill(0);
  const counts = Array(LANE_COUNT).fill(0);
  const adaptAlpha = runtime.detector.armed && runtime.detector.firstTriggerAt ? 0.01 : 0.06;

  for (let y = 0; y < band.height; y += 2) {
    for (let x = 0; x < band.width; x += 2) {
      const pixelIndex = y * band.width + x;
      const dataIndex = pixelIndex * 4;
      const visualLaneIndex = laneIndexFromOffset(x + 0.5, laneLayout);
      const value = grayscale(data[dataIndex], data[dataIndex + 1], data[dataIndex + 2]);
      const baselineValue = runtime.detector.baseline[pixelIndex];
      const diff = Math.abs(value - baselineValue);

      if (visualLaneIndex !== -1) {
        const laneIndex = mapVisualLaneIndex(visualLaneIndex);
        scores[laneIndex] += diff;
        counts[laneIndex] += 1;
      }
      runtime.detector.baseline[pixelIndex] = baselineValue * (1 - adaptAlpha) + value * adaptAlpha;
    }
  }

  runtime.detector.lastScores = scores.map((score, laneIndex) =>
    counts[laneIndex] ? Number((score / counts[laneIndex]).toFixed(1)) : 0,
  );

  if (!runtime.detector.armed || runtime.detector.finished) {
    renderLaneScores();
    return;
  }

  const currentHeat = getCurrentHeat();
  if (!currentHeat || currentHeat.id !== runtime.detector.armedHeatId) {
    resetDetector("Heat changed before detection completed. Re-arm for the new current heat.");
    return;
  }

  let draftChanged = false;

  currentHeat.laneAssignments.forEach((entry) => {
    const laneIndex = entry.lane - 1;
    const score = runtime.detector.lastScores[laneIndex];

    if (score >= state.webcam.threshold) {
      runtime.detector.hotFrames[laneIndex] += 1;
    } else {
      runtime.detector.hotFrames[laneIndex] = Math.max(0, runtime.detector.hotFrames[laneIndex] - 1);
    }

    if (runtime.detector.hotFrames[laneIndex] >= 2 && !runtime.detector.triggerTimes[laneIndex]) {
      runtime.detector.triggerTimes[laneIndex] = now;
      draftChanged = true;
      if (!runtime.detector.firstTriggerAt) {
        runtime.detector.firstTriggerAt = now;
      }
    }
  });

  if (draftChanged) {
    applyDetectedOrderToDraft(currentHeat);
    renderCurrentHeat();
  }

  renderLaneScores();

  if (!runtime.detector.firstTriggerAt) {
    return;
  }

  const triggeredCount = currentHeat.laneAssignments.filter(
    (entry) => runtime.detector.triggerTimes[entry.lane - 1] !== null,
  ).length;
  const requiredCount = currentHeat.laneAssignments.length;
  const settleTimeReached = now - runtime.detector.firstTriggerAt > 180;
  const timeoutReached = now - runtime.detector.firstTriggerAt > 1800;

  if (!settleTimeReached) {
    return;
  }

  if (triggeredCount === requiredCount) {
    finalizeDetectedOrder(currentHeat);
    return;
  }

  if (timeoutReached) {
    runtime.replay.pendingWindow = getReplayWindowForHeat(currentHeat.id);
    const finishOrder = applyDetectedOrderToDraft(currentHeat);
    renderCurrentHeat();
    resetDetector(`Only ${triggeredCount} of ${requiredCount} lanes triggered. Kept detected places: ${formatLaneOrderForMessage(currentHeat, finishOrder)}. Mark the remaining racers or DNFs, then record ${labelHeat(currentHeat)}.`);
  }
}

function finalizeDetectedOrder(heat) {
  const finishOrder = applyDetectedOrderToDraft(heat);

  runtime.detector.finished = true;
  runtime.replay.pendingWindow = getReplayWindowForHeat(heat.id);

  if (state.webcam.autoRecord) {
    recordHeatResult(heat.id, finishOrder, "camera");
    resetDetector(`${labelHeat(heat)} detected and auto-recorded: ${formatLaneOrderForMessage(heat, finishOrder)}.`);
    return;
  }

  setDraftOrder(heat.id, finishOrder);
  resetDetector(`${labelHeat(heat)} detected: ${formatLaneOrderForMessage(heat, finishOrder)}. Review and record when ready.`);
  renderCurrentHeat();
}

function formatLaneOrderForMessage(heat, finishOrder) {
  return finishOrder
    .map((lane, index) => {
      const participantId = getLaneAssignment(heat, lane)?.participantId;
      return `${ordinal(index + 1)} ${describeParticipant(participantId)}`;
    })
    .join(" · ");
}

function renderLaneScores() {
  const currentHeat = getCurrentHeat();

  elements.laneScores.innerHTML = Array.from({ length: LANE_COUNT }, (_, index) => {
    const lane = index + 1;
    const participantId = getLaneAssignment(currentHeat, lane)?.participantId || null;
    const label = participantId ? describeParticipant(participantId) : "No racer";
    const score = runtime.detector.lastScores[index] || 0;
    const stateLabel = runtime.detector.triggerTimes[index]
      ? "hit"
      : runtime.detector.armed
        ? "watching"
        : "idle";

    return `
      <div class="score-chip">
        <div class="lane-marker lane-${lane}">${lane}</div>
        <div>
          <strong>${escapeHtml(label)}</strong>
          <span>${participantId ? "Current heat" : "Open lane"}</span>
        </div>
        <div class="score-value">${score.toFixed(1)}</div>
        <div class="score-state">${stateLabel}</div>
      </div>
    `;
  }).join("");
}

function grayscale(red, green, blue) {
  return red * 0.299 + green * 0.587 + blue * 0.114;
}

function getFinishBandRect(frameWidth, frameHeight, minBandHeight) {
  const bandWidth = Math.max(LANE_COUNT * 8, Math.floor(frameWidth * state.webcam.bandWidth));
  const bandHeight = Math.max(minBandHeight, Math.floor(frameHeight * state.webcam.bandHeight));
  const left = Math.max(0, Math.floor((frameWidth - bandWidth) / 2));
  const top = Math.floor(frameHeight * state.webcam.bandY);

  return {
    left,
    top: Math.max(0, Math.min(frameHeight - bandHeight, top)),
    width: Math.min(frameWidth, bandWidth),
    height: Math.min(frameHeight, bandHeight),
  };
}

function getBandLaneLayout(bandWidth) {
  const configuredGapRatio = Number(state.webcam.trackGap);
  const gapRatio = Number.isFinite(configuredGapRatio) ? clamp(configuredGapRatio, 0, 0.12) : 0;
  const maxGap = Math.max(0, (bandWidth - LANE_COUNT) / Math.max(1, LANE_COUNT - 1));
  const gap = Math.min(maxGap, bandWidth * gapRatio);
  const laneWidth = (bandWidth - gap * (LANE_COUNT - 1)) / LANE_COUNT;

  const lanes = Array.from({ length: LANE_COUNT }, (_, index) => {
    const left = index * (laneWidth + gap);
    return {
      left,
      width: laneWidth,
    };
  });

  return { lanes, gap, laneWidth };
}

function laneIndexFromOffset(offset, layout) {
  const stride = layout.laneWidth + layout.gap;
  if (stride <= 0) {
    return -1;
  }

  const index = Math.floor(offset / stride);
  if (index < 0 || index >= LANE_COUNT) {
    return -1;
  }

  const offsetWithinStride = offset - index * stride;
  return offsetWithinStride < layout.laneWidth ? index : -1;
}

function mapVisualLaneIndex(visualLaneIndex) {
  if (state.webcam.reverseLaneOrder) {
    return LANE_COUNT - 1 - visualLaneIndex;
  }
  return visualLaneIndex;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function formatTimestamp(value) {
  const date = new Date(value);
  return date.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

function laneColor(lane) {
  const colors = {
    1: "rgba(216, 76, 63, 0.95)",
    2: "rgba(228, 169, 43, 0.95)",
    3: "rgba(47, 143, 131, 0.95)",
    4: "rgba(55, 96, 191, 0.95)",
  };
  return colors[lane];
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
