import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";

const TRANSITIONAL_STATES = new Set([
  "PROVISIONING",
  "STAGING",
  "STOPPING",
  "SUSPENDING",
  "REPAIRING",
]);

const els = {
  signInBtn: document.getElementById("sign-in-btn"),
  signOutBtn: document.getElementById("sign-out-btn"),
  userEmail: document.getElementById("user-email"),
  loggedOutCard: document.getElementById("logged-out-card"),
  dashboardCard: document.getElementById("dashboard-card"),
  alertBanner: document.getElementById("alert-banner"),
  vmName: document.getElementById("vm-name"),
  vmMeta: document.getElementById("vm-meta"),
  vmStatusBadge: document.getElementById("vm-status-badge"),
  vmZone: document.getElementById("vm-zone"),
  vmMachineType: document.getElementById("vm-machine-type"),
  vmExternalIp: document.getElementById("vm-external-ip"),
  vmInternalIp: document.getElementById("vm-internal-ip"),
  vmLastStart: document.getElementById("vm-last-start"),
  vmLastStop: document.getElementById("vm-last-stop"),
  startBtn: document.getElementById("start-btn"),
  stopBtn: document.getElementById("stop-btn"),
  refreshBtn: document.getElementById("refresh-btn"),
};

let auth = null;
let currentUser = null;
let pollTimer = null;

function showAlert(message, type = "info") {
  els.alertBanner.textContent = message;
  els.alertBanner.className = `alert alert-${type}`;
}

function clearAlert() {
  els.alertBanner.textContent = "";
  els.alertBanner.className = "alert hidden";
}

function formatTimestamp(isoString) {
  if (!isoString) return "—";
  const date = new Date(isoString);
  return Number.isNaN(date.getTime()) ? isoString : date.toLocaleString();
}

function setStatusBadge(status) {
  const normalized = (status || "UNKNOWN").toUpperCase();
  els.vmStatusBadge.textContent = normalized;

  if (normalized === "RUNNING") {
    els.vmStatusBadge.className = "status-badge status-running";
  } else if (normalized === "TERMINATED" || normalized === "STOPPED") {
    els.vmStatusBadge.className = "status-badge status-terminated";
  } else if (TRANSITIONAL_STATES.has(normalized)) {
    els.vmStatusBadge.className = "status-badge status-transitional";
  } else {
    els.vmStatusBadge.className = "status-badge status-unknown";
  }
}

function updateButtons(status, busy = false) {
  const normalized = (status || "").toUpperCase();
  const isRunning = normalized === "RUNNING";
  const isStopped = normalized === "TERMINATED" || normalized === "STOPPED";

  els.startBtn.disabled = busy || !isStopped;
  els.stopBtn.disabled = busy || !isRunning;
  els.refreshBtn.disabled = busy;
}

function schedulePoll(status) {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (TRANSITIONAL_STATES.has((status || "").toUpperCase()) && currentUser) {
    pollTimer = setTimeout(() => fetchStatus({ silent: true }), 5000);
  }
}

async function apiFetch(path, options = {}) {
  if (!currentUser) {
    throw new Error("You must be signed in.");
  }
  const token = await currentUser.getIdToken();
  const response = await fetch(path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

function renderVm(vm) {
  els.vmName.textContent = vm.name || "Compute Engine VM";
  els.vmMeta.textContent = `Hosting kreier/status`;
  els.vmZone.textContent = vm.zone || "—";
  els.vmMachineType.textContent = vm.machineType || "—";
  els.vmInternalIp.textContent = vm.internalIp || "—";
  els.vmLastStart.textContent = formatTimestamp(vm.lastStartTimestamp);
  els.vmLastStop.textContent = formatTimestamp(vm.lastStopTimestamp);

  if (vm.externalIp) {
    els.vmExternalIp.innerHTML = "";
    const link = document.createElement("a");
    link.href = `http://${vm.externalIp}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = vm.externalIp;
    els.vmExternalIp.appendChild(link);
  } else {
    els.vmExternalIp.textContent = "—";
  }

  setStatusBadge(vm.status);
  updateButtons(vm.status, false);
  schedulePoll(vm.status);

  const normalized = (vm.status || "").toUpperCase();
  if (
    !TRANSITIONAL_STATES.has(normalized) &&
    els.alertBanner.classList.contains("alert-info")
  ) {
    clearAlert();
  }
}

async function fetchStatus({ silent = false } = {}) {
  if (!silent) {
    clearAlert();
    updateButtons(els.vmStatusBadge.textContent, true);
  }
  try {
    const vm = await apiFetch("/api/status");
    renderVm(vm);
  } catch (err) {
    updateButtons("", false);
    showAlert(err.message, "error");
  }
}

async function triggerAction(action) {
  if (
    action === "stop" &&
    !window.confirm("Shut down the e2-medium VM? Running containers (kreier/status) will stop.")
  ) {
    return;
  }

  clearAlert();
  updateButtons(els.vmStatusBadge.textContent, true);

  try {
    await apiFetch(`/api/${action}`, { method: "POST" });
    showAlert(
      action === "start"
        ? "Start request accepted. Polling VM status..."
        : "Shutdown request accepted. Polling VM status...",
      "info"
    );
    await fetchStatus({ silent: true });
  } catch (err) {
    updateButtons(els.vmStatusBadge.textContent, false);
    showAlert(err.message, "error");
  }
}

async function loadFirebaseConfig() {
  try {
    const res = await fetch("/__/firebase/init.json");
    if (res.ok) {
      return await res.json();
    }
  } catch {
    // Fall back to window.FIREBASE_CONFIG for local static testing
  }
  if (window.FIREBASE_CONFIG) {
    return window.FIREBASE_CONFIG;
  }
  throw new Error(
    "Firebase configuration not found. Deploy to Firebase Hosting or create public/firebase-config.js."
  );
}

async function init() {
  try {
    const config = await loadFirebaseConfig();
    const app = initializeApp(config);
    auth = getAuth(app);
  } catch (err) {
    showAlert(err.message, "error");
    els.signInBtn.disabled = true;
    return;
  }

  const provider = new GoogleAuthProvider();

  els.signInBtn.addEventListener("click", async () => {
    clearAlert();
    try {
      await signInWithPopup(auth, provider);
    } catch (err) {
      showAlert(err.message, "error");
    }
  });

  els.signOutBtn.addEventListener("click", async () => {
    clearAlert();
    if (pollTimer) clearTimeout(pollTimer);
    await signOut(auth);
  });

  els.refreshBtn.addEventListener("click", () => fetchStatus());
  els.startBtn.addEventListener("click", () => triggerAction("start"));
  els.stopBtn.addEventListener("click", () => triggerAction("stop"));

  onAuthStateChanged(auth, (user) => {
    currentUser = user;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }

    if (user) {
      els.userEmail.textContent = user.email || "";
      els.userEmail.classList.remove("hidden");
      els.signInBtn.classList.add("hidden");
      els.signOutBtn.classList.remove("hidden");
      els.loggedOutCard.classList.add("hidden");
      els.dashboardCard.classList.remove("hidden");
      fetchStatus();
    } else {
      els.userEmail.textContent = "";
      els.userEmail.classList.add("hidden");
      els.signInBtn.classList.remove("hidden");
      els.signOutBtn.classList.add("hidden");
      els.loggedOutCard.classList.remove("hidden");
      els.dashboardCard.classList.add("hidden");
      clearAlert();
    }
  });
}

init();
