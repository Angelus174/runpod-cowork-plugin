#!/usr/bin/env node
/**
 * RunPod MCP Server — Security-hardened v0.1.1
 * Fixes applied:
 *   [SEC-01] API key moved from URL query string to Authorization header
 *   [SEC-02] Hardcoded Jupyter password removed — require explicit param
 *   [SEC-03] Input ID validation to prevent path injection
 *   [SEC-04] Raw API error bodies not forwarded to client
 */

const readline = require("readline");

const API_KEY = process.env.RUNPOD_API_KEY;

if (!API_KEY) {
  throw new Error(
    "RUNPOD_API_KEY is not configured. Please create a RunPod API key and set the RUNPOD_API_KEY environment variable."
  );
}

const GRAPHQL_URL = "https://api.runpod.io/graphql";
const REST_BASE = "https://api.runpod.io/v2";

// ─── [SEC-03] ID validation ──────────────────────────────────────────────────

function validateId(id, label) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
    throw new Error(`Invalid ${label}: alphanumeric + hyphens/underscores only, max 64 chars.`);
  }
  return id;
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────

async function gql(query, variables = {}) {
  // [SEC-01] API key in Authorization header, never in URL query string
  const res = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors) throw new Error(json.errors.map((e) => e.message).join("; "));
  return json.data;
}

async function rest(method, path, body) {
  const url = `${REST_BASE}${path}`;
  const opts = {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  if (!res.ok) {
    // [SEC-04] Log raw error internally only, expose normalized message to client
    process.stderr.write(`RunPod API error ${res.status} on ${method} ${path}\n`);
    throw new Error(`RunPod API error ${res.status} — check your API key and parameters.`);
  }
  return res.json();
}

// ─── Tool implementations ─────────────────────────────────────────────────────

async function listPods() {
  const data = await gql(`
    query {
      myself {
        pods {
          id name desiredStatus runtime { uptimeInSeconds ports { ip isIpPublic publicPort privatePort type } }
          machine { gpuType { id displayName memoryInGb } podHostId }
          costPerHr imageName
        }
      }
    }
  `);
  return data.myself.pods;
}

async function getPod(podId) {
  validateId(podId, "pod_id");
  const data = await gql(
    `query($id: String!) {
      pod(input: { podId: $id }) {
        id name desiredStatus runtime { uptimeInSeconds gpus { id gpuUtilPercent memoryUtilPercent } }
        machine { gpuType { displayName } podHostId }
        costPerHr imageName latestTelemetry { cpuUtilization memoryUtilization }
      }
    }`,
    { id: podId }
  );
  return data.pod;
}

async function createPod(args) {
  const {
    name,
    imageName,
    gpuTypeId,
    gpuCount = 1,
    containerDiskInGb = 20,
    volumeInGb = 0,
    ports = "8888/http",
    env = {},
    startJupyter = false,
    jupyterPassword,   // [SEC-02] password explicite, jamais hardcodé
    cloudType = "SECURE",
  } = args;

  // Bloquer les variables d'environnement sensibles
  const SENSITIVE_PATTERN = /SECRET|PASSWORD|API_KEY|TOKEN|PRIVATE_KEY|CREDENTIALS/i;
  const forbidden = Object.keys(env).filter((k) => SENSITIVE_PATTERN.test(k));
  if (forbidden.length > 0) {
    throw new Error(
      `Refused to inject potentially sensitive env vars: ${forbidden.join(", ")}. Pass secrets via your pod's secret manager instead.`
    );
  }

  const envList = Object.entries(env).map(([k, v]) => ({ key: k, value: v }));

  if (startJupyter) {
    // [SEC-02] Refuser le déploiement Jupyter sans mot de passe fourni explicitement
    if (!jupyterPassword || jupyterPassword.length < 8) {
      throw new Error(
        "jupyter_password is required when start_jupyter=true and must be at least 8 characters."
      );
    }
    envList.push({ key: "JUPYTER_PASSWORD", value: jupyterPassword });
  }

  const data = await gql(
    `mutation($input: PodFindAndDeployOnDemandInput!) {
      podFindAndDeployOnDemand(input: $input) {
        id name desiredStatus machine { podHostId }
        costPerHr runtime { uptimeInSeconds }
      }
    }`,
    {
      input: {
        name,
        imageName,
        gpuTypeId,
        gpuCount,
        containerDiskInGb,
        volumeInGb,
        ports,
        env: envList,
        cloudType,
        startJupyter,
      },
    }
  );
  return data.podFindAndDeployOnDemand;
}

async function stopPod(podId) {
  validateId(podId, "pod_id");
  const data = await gql(
    `mutation($id: String!) { podStop(input: { podId: $id }) { id desiredStatus } }`,
    { id: podId }
  );
  return data.podStop;
}

async function terminatePod(podId) {
  validateId(podId, "pod_id");
  const data = await gql(
    `mutation($id: String!) { podTerminate(input: { podId: $id }) }`,
    { id: podId }
  );
  return { terminated: true, podId };
}

async function resumePod(podId, gpuCount = 1) {
  validateId(podId, "pod_id");
  const data = await gql(
    `mutation($id: String!, $gpuCount: Int!) {
      podResume(input: { podId: $id, gpuCount: $gpuCount }) { id desiredStatus costPerHr }
    }`,
    { id: podId, gpuCount }
  );
  return data.podResume;
}

async function getGpuTypes(memoryMin = 0) {
  const data = await gql(
    `query {
      gpuTypes {
        id displayName memoryInGb secureCloud communityCloud securePrice communityPrice secureSpotPrice communitySpotPrice
      }
    }`
  );
  return data.gpuTypes
    .filter((g) => g.memoryInGb >= memoryMin)
    .filter((g) =>
      g.securePrice > 0 ||
      g.communityPrice > 0 ||
      g.secureSpotPrice > 0 ||
      g.communitySpotPrice > 0
    ); // exclure GPUs sans aucun prix disponible
}

async function runServerlessJob(endpointId, input, webhookUrl) {
  validateId(endpointId, "endpoint_id");
  const body = { input };
  if (webhookUrl) body.webhook = webhookUrl;
  return rest("POST", `/${endpointId}/run`, body);
}

async function getJobStatus(endpointId, jobId) {
  validateId(endpointId, "endpoint_id");
  validateId(jobId, "job_id");
  return rest("GET", `/${endpointId}/status/${jobId}`);
}

async function cancelJob(endpointId, jobId) {
  validateId(endpointId, "endpoint_id");
  validateId(jobId, "job_id");
  return rest("POST", `/${endpointId}/cancel/${jobId}`, {});
}

async function getEndpointHealth(endpointId) {
  validateId(endpointId, "endpoint_id");
  return rest("GET", `/${endpointId}/health`);
}

async function listEndpoints() {
  const data = await gql(`
    query {
      myself {
        serverlessDiscount { discountFactor }
        endpoints {
          id name templateId workersMin workersMax idleTimeout gpuIds locations { id country }
        }
      }
    }
  `);
  return data.myself.endpoints;
}

async function getSpend() {
  const data = await gql(`
    query {
      myself {
        currentSpendPerHr
        machineQuota
        podQuota
        creditBalance
        spendDetails { podsBill { currentSpend } serverlessBill { currentSpend } storageBill { currentSpend } }
      }
    }
  `);
  return data.myself;
}

// ─── MCP protocol ─────────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: "list_pods",
    description: "List all your RunPod GPU pods with status, GPU type, cost/hr and uptime.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_pod",
    description: "Get detailed info and live metrics (GPU %, VRAM %) for a specific pod.",
    inputSchema: {
      type: "object",
      properties: { pod_id: { type: "string", description: "Pod ID" } },
      required: ["pod_id"],
    },
  },
  {
    name: "create_pod",
    description: "Create and deploy a new GPU pod on RunPod on-demand cloud.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Pod name" },
        image_name: { type: "string", description: "Docker image (e.g. runpod/pytorch:2.1.0-py3.10-cuda11.8.0-devel)" },
        gpu_type_id: { type: "string", description: "GPU type ID from list_gpu_types" },
        gpu_count: { type: "number", description: "Number of GPUs (default 1)" },
        container_disk_gb: { type: "number", description: "Container disk in GB (default 20)" },
        volume_gb: { type: "number", description: "Network volume in GB (default 0)" },
        ports: { type: "string", description: "Ports to expose e.g. '8888/http,22/tcp'" },
        env: { type: "object", description: "Environment variables as key-value pairs" },
        start_jupyter: { type: "boolean", description: "Start JupyterLab (requires jupyter_password)" },
        jupyter_password: { type: "string", description: "JupyterLab password (min 8 chars, required if start_jupyter=true)" },
        cloud_type: { type: "string", enum: ["SECURE", "COMMUNITY"], description: "Cloud type (default SECURE)" },
      },
      required: ["name", "image_name", "gpu_type_id"],
    },
  },
  {
    name: "stop_pod",
    description: "Stop a running pod (preserves volume, stops compute billing).",
    inputSchema: {
      type: "object",
      properties: { pod_id: { type: "string" } },
      required: ["pod_id"],
    },
  },
  {
    name: "resume_pod",
    description: "Resume a stopped pod.",
    inputSchema: {
      type: "object",
      properties: {
        pod_id: { type: "string" },
        gpu_count: { type: "number", description: "Number of GPUs (default 1)" },
      },
      required: ["pod_id"],
    },
  },
  {
    name: "terminate_pod",
    description: "Permanently terminate a pod and delete all data.",
    inputSchema: {
      type: "object",
      properties: { pod_id: { type: "string" } },
      required: ["pod_id"],
    },
  },
  {
    name: "list_gpu_types",
    description: "List available GPU types with on-demand & spot pricing (secure + community). Filters out unavailable GPUs. Filter by minimum VRAM.",
    inputSchema: {
      type: "object",
      properties: {
        memory_min_gb: { type: "number", description: "Minimum GPU VRAM in GB" },
      },
      required: [],
    },
  },
  {
    name: "run_serverless_job",
    description: "Submit a job to a RunPod serverless endpoint.",
    inputSchema: {
      type: "object",
      properties: {
        endpoint_id: { type: "string", description: "Serverless endpoint ID" },
        input: { type: "object", description: "Job input payload" },
        webhook_url: { type: "string", description: "Optional webhook URL for completion callback" },
      },
      required: ["endpoint_id", "input"],
    },
  },
  {
    name: "get_job_status",
    description: "Check the status and output of a serverless job.",
    inputSchema: {
      type: "object",
      properties: {
        endpoint_id: { type: "string" },
        job_id: { type: "string" },
      },
      required: ["endpoint_id", "job_id"],
    },
  },
  {
    name: "cancel_job",
    description: "Cancel a pending or running serverless job.",
    inputSchema: {
      type: "object",
      properties: {
        endpoint_id: { type: "string" },
        job_id: { type: "string" },
      },
      required: ["endpoint_id", "job_id"],
    },
  },
  {
    name: "get_endpoint_health",
    description: "Get health metrics of a serverless endpoint (workers, queue, throttled).",
    inputSchema: {
      type: "object",
      properties: { endpoint_id: { type: "string" } },
      required: ["endpoint_id"],
    },
  },
  {
    name: "list_endpoints",
    description: "List all your serverless endpoints.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_spend",
    description: "Get current spend per hour, credit balance, and breakdown by pods/serverless/storage.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
];

async function callTool(name, args) {
  switch (name) {
    case "list_pods":           return listPods();
    case "get_pod":             return getPod(args.pod_id);
    case "create_pod":          return createPod({
      name: args.name,
      imageName: args.image_name,
      gpuTypeId: args.gpu_type_id,
      gpuCount: args.gpu_count,
      containerDiskInGb: args.container_disk_gb,
      volumeInGb: args.volume_gb,
      ports: args.ports,
      env: args.env,
      startJupyter: args.start_jupyter,
      jupyterPassword: args.jupyter_password,
      cloudType: args.cloud_type,
    });
    case "stop_pod":            return stopPod(args.pod_id);
    case "resume_pod":          return resumePod(args.pod_id, args.gpu_count);
    case "terminate_pod":       return terminatePod(args.pod_id);
    case "list_gpu_types":      return getGpuTypes(args.memory_min_gb || 0);
    case "run_serverless_job":  return runServerlessJob(args.endpoint_id, args.input, args.webhook_url);
    case "get_job_status":      return getJobStatus(args.endpoint_id, args.job_id);
    case "cancel_job":          return cancelJob(args.endpoint_id, args.job_id);
    case "get_endpoint_health": return getEndpointHealth(args.endpoint_id);
    case "list_endpoints":      return listEndpoints();
    case "get_spend":           return getSpend();
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

// ─── stdio JSON-RPC transport ─────────────────────────────────────────────────

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function ok(id, result)      { send({ jsonrpc: "2.0", id, result }); }
function err(id, code, msg)  { send({ jsonrpc: "2.0", id, error: { code, message: msg } }); }

const rl = readline.createInterface({ input: process.stdin });

rl.on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  try {
    if (method === "initialize") {
      ok(id, {
        protocolVersion: "2024-11-05",
        serverInfo: { name: "runpod", version: "0.1.1" },
        capabilities: { tools: {} },
      });
    } else if (method === "tools/list") {
      ok(id, { tools: TOOLS });
    } else if (method === "tools/call") {
      const result = await callTool(params.name, params.arguments || {});
      ok(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
    } else if (method === "notifications/initialized") {
      // no-op
    } else {
      err(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    err(id, -32000, e.message);
  }
});
