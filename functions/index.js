const { onRequest } = require("firebase-functions/v2/https");
const { logger } = require("firebase-functions");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { InstancesClient } = require("@google-cloud/compute");

initializeApp();

let instancesClient = null;
function getInstancesClient() {
  if (!instancesClient) {
    instancesClient = new InstancesClient();
  }
  return instancesClient;
}

/**
 * Load and validate runtime configuration from environment variables.
 */
function getConfig() {
  const project =
    process.env.VM_PROJECT ||
    process.env.GCLOUD_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.GCP_PROJECT ||
    "";
  const zone = process.env.GCP_ZONE || "";
  const instance = process.env.VM_INSTANCE || "";
  const allowedEmails = new Set(
    (process.env.ALLOWED_EMAILS || "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean)
  );

  return { project, zone, instance, allowedEmails };
}

/**
 * Verify Firebase ID token and enforce email allowlist.
 */
async function authenticateRequest(req, allowedEmails) {
  const authHeader = req.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return { ok: false, status: 401, error: "Missing Bearer token." };
  }

  const idToken = authHeader.slice("Bearer ".length).trim();
  if (!idToken) {
    return { ok: false, status: 401, error: "Empty Bearer token." };
  }

  let decoded;
  try {
    decoded = await getAuth().verifyIdToken(idToken);
  } catch (err) {
    logger.warn("Token verification failed", { message: err.message });
    return { ok: false, status: 401, error: "Invalid or expired ID token." };
  }

  const email = (decoded.email || "").toLowerCase();
  if (!decoded.email_verified || !email || !allowedEmails.has(email)) {
    logger.warn("Unauthorized VM control attempt", { email: email || "unknown" });
    return {
      ok: false,
      status: 403,
      error: "Account is not authorized to manage this VM.",
    };
  }

  return { ok: true, user: { uid: decoded.uid, email } };
}

/**
 * Extract the short resource name from a Compute Engine resource URL.
 */
function shortName(url) {
  if (!url || typeof url !== "string") return null;
  const parts = url.split("/");
  return parts[parts.length - 1] || null;
}

/**
 * Format Compute Engine instance metadata for the dashboard.
 */
function formatInstance(vm, zone) {
  const primaryNic = vm.networkInterfaces && vm.networkInterfaces[0];
  const accessConfig =
    primaryNic && primaryNic.accessConfigs && primaryNic.accessConfigs[0];

  return {
    name: vm.name,
    zone,
    status: vm.status,
    machineType: shortName(vm.machineType),
    internalIp: primaryNic ? primaryNic.networkIP || null : null,
    externalIp: accessConfig ? accessConfig.natIP || null : null,
    lastStartTimestamp: vm.lastStartTimestamp || null,
    lastStopTimestamp: vm.lastStopTimestamp || null,
  };
}

exports.vmControl = onRequest(
  { region: "us-central1", cors: false, memory: "512MiB" },
  async (req, res) => {
    res.set("Cache-Control", "no-store");

    const { project, zone, instance, allowedEmails } = getConfig();
    if (!project || !zone || !instance) {
      logger.error("Missing VM configuration", { project, zone, instance });
      res.status(500).json({
        error:
          "Server is missing VM_PROJECT, GCP_ZONE, or VM_INSTANCE configuration.",
      });
      return;
    }

    const authResult = await authenticateRequest(req, allowedEmails);
    if (!authResult.ok) {
      res.status(authResult.status).json({ error: authResult.error });
      return;
    }

    // Normalize path whether invoked via Hosting rewrite (/api/status) or directly (/status)
    const route = req.path.replace(/^\/api/, "") || "/";

    try {
      const client = getInstancesClient();

      if (req.method === "GET" && route === "/status") {
        const [vm] = await client.get({ project, zone, instance });
        res.status(200).json(formatInstance(vm, zone));
        return;
      }

      if (req.method === "POST" && (route === "/start" || route === "/stop")) {
        const action = route.slice(1);
        logger.info(`VM ${action} requested`, {
          actor: authResult.user.email,
          project,
          zone,
          instance,
        });

        const [operation] =
          action === "start"
            ? await client.start({ project, zone, instance })
            : await client.stop({ project, zone, instance });

        res.status(202).json({
          action,
          instance,
          zone,
          operation: operation.name || null,
          status: operation.status || "RUNNING",
        });
        return;
      }

      res.status(404).json({ error: "Not found." });
    } catch (err) {
      logger.error("Compute Engine API error", {
        route,
        method: req.method,
        message: err.message,
      });
      res.status(500).json({
        error: "Failed to communicate with Compute Engine API.",
      });
    }
  }
);
