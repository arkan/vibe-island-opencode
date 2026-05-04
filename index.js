// vibe-island-opencode — forwards OpenCode session events to Vibe Island
// Vibe Island: https://vibeisland.app — macOS notch-based AI session monitor
// Supports TCP (SSH remote) and Unix socket (local), with fallback chain.
//
// Configuration via environment variables:
//   VIBE_ISLAND_HOST  — TCP host (default: 127.0.0.1)
//   VIBE_ISLAND_PORT  — TCP port (default: 17891)
//   VIBE_ISLAND_TIMEOUT — connection timeout ms (default: 3000)
import { connect } from "net";
import { homedir } from "os";

// --- Connection targets ---
const TCP_HOST = process.env.VIBE_ISLAND_HOST || "127.0.0.1";
const TCP_PORT = parseInt(process.env.VIBE_ISLAND_PORT || "17891", 10);

const UNIX_SOCKET = homedir() + "/.vibe-island/run/vibe-island.sock";
const FALLBACK_SOCKET =
  process.platform === "win32"
    ? "\\\\.\\pipe\\vibe-island"
    : "/tmp/vibe-island.sock";

// Endpoint list: TCP first (for remote SSH), then Unix (for local), then fallback
const ENDPOINTS = [];
ENDPOINTS.push({ type: "tcp", host: TCP_HOST, port: TCP_PORT });
ENDPOINTS.push({ type: "unix", path: UNIX_SOCKET });
if (process.platform !== "win32") {
  ENDPOINTS.push({ type: "unix", path: FALLBACK_SOCKET });
}

const TIMEOUT_MS = process.env.VIBE_ISLAND_TIMEOUT
  ? parseInt(process.env.VIBE_ISLAND_TIMEOUT, 10)
  : 3000;
const BLOCKING_TIMEOUT_MS = 300_000; // 5 min for permission/question replies

// --- Connection helpers ---

/** Connect to a single endpoint, returning a duplex socket or null */
function connectTo(endpoint) {
  return new Promise((resolve) => {
    try {
      let sock;
      if (endpoint.type === "tcp") {
        sock = connect({ host: endpoint.host, port: endpoint.port });
      } else {
        sock = connect({ path: endpoint.path });
      }
      sock.on("connect", () => resolve(sock));
      sock.on("error", () => resolve(null));
      sock.setTimeout(TIMEOUT_MS, () => {
        sock.destroy();
        resolve(null);
      });
    } catch {
      resolve(null);
    }
  });
}

/** Connect to the first available endpoint in the chain */
async function getSocket() {
  for (const ep of ENDPOINTS) {
    const sock = await connectTo(ep);
    if (sock) return sock;
  }
  return null;
}

/** Fire-and-forget: send JSON to the first available endpoint */
async function sendToSocket(json) {
  const sock = await getSocket();
  if (!sock) return false;
  try {
    sock.write(JSON.stringify(json));
    sock.end();
    return true;
  } catch {
    sock.destroy();
    return false;
  }
}

/**
 * Blocking send: send JSON and wait for a response.
 * Used for permission requests and questions.
 */
function sendAndWaitResponse(json, timeoutMs = BLOCKING_TIMEOUT_MS) {
  return new Promise(async (resolve) => {
    const sock = await getSocket();
    if (!sock) return resolve(null);

    let buf = "";
    sock.on("data", (data) => {
      buf += data.toString();
    });
    sock.on("end", () => {
      try {
        resolve(JSON.parse(buf));
      } catch {
        resolve(null);
      }
    });
    sock.on("error", () => resolve(null));
    sock.setTimeout(timeoutMs, () => {
      sock.destroy();
      resolve(null);
    });

    try {
      sock.write(JSON.stringify(json));
    } catch {
      sock.destroy();
      resolve(null);
    }
  });
}

// --- Plugin entry point ---

export default async ({ client, serverUrl }) => {
  const pid = process.pid;
  const serverPort = serverUrl ? parseInt(serverUrl.port) || 4096 : 4096;
  const internalFetch = client?._client?.getConfig?.()?.fetch || null;

  // Track which sessions are parent (root) sessions — sub-agent sessions
  // have p.info.parentID set and should not be forwarded to Vibe Island.
  const parentSessionIds = new Set();

  function base(sessionId, extra) {
    return {
      session_id: sessionId,
      _source: "opencode",
      _ppid: pid,
      _server_port: serverPort,
      ...extra,
    };
  }

  /** Returns true if the event's sessionID belongs to a tracked parent session. */
  function isParent(sessionID) {
    if (!sessionID) return false;
    return parentSessionIds.has(`opencode-${sessionID}`);
  }

  return {
    event: async ({ event }) => {
      const t = event.type;
      const p = event.properties || {};
      let mapped = null;

      // --- Session lifecycle ---
      if (t === "session.created" && p.info) {
        const sid = `opencode-${p.info.id}`;
        // Only parent sessions (no parentID) are relevant to Vibe Island
        if (p.info.parentID) return;
        parentSessionIds.add(sid);
        mapped = base(sid, {
          hook_event_name: "SessionStart",
          cwd: p.info.directory,
        });
      } else if (t === "session.deleted" && p.info) {
        const sid = `opencode-${p.info.id}`;
        // Only act on tracked parent sessions
        if (p.info.parentID) return;
        parentSessionIds.delete(sid);
        mapped = base(sid, {
          hook_event_name: "SessionEnd",
        });
      }
      // --- Tool execution ---
      else if (
        t === "message.part.updated" &&
        p.part?.type === "tool" &&
        p.part?.sessionID &&
        isParent(p.part.sessionID)
      ) {
        const st = p.part.state?.status;
        const toolName =
          (p.part.tool || "").charAt(0).toUpperCase() +
          (p.part.tool || "").slice(1);
        if (st === "running" || st === "pending") {
          mapped = base(`opencode-${p.part.sessionID}`, {
            hook_event_name: "PreToolUse",
            tool_name: toolName,
          });
        } else if (st === "completed" || st === "error") {
          mapped = base(`opencode-${p.part.sessionID}`, {
            hook_event_name: "PostToolUse",
            tool_name: toolName,
          });
        }
      }
      // --- Permission request (blocking — wait for Vibe Island reply) ---
      else if (t === "permission.asked" && p.id && p.sessionID && isParent(p.sessionID)) {
        const toolName =
          (p.permission || "").charAt(0).toUpperCase() +
          (p.permission || "").slice(1);
        mapped = base(`opencode-${p.sessionID}`, {
          hook_event_name: "PermissionRequest",
          tool_name: toolName,
          tool_input: { patterns: p.patterns || [] },
          _opencode_request_id: p.id,
        });

        const resp = await sendAndWaitResponse(mapped);
        if (resp?.hookSpecificOutput?.decision?.behavior) {
          const behavior = resp.hookSpecificOutput.decision.behavior;
          const reply =
            behavior === "allow"
              ? "once"
              : behavior === "always"
                ? "always"
                : "reject";
          if (internalFetch) {
            try {
              await internalFetch(
                new Request(
                  `http://localhost:${serverPort}/permission/${p.id}/reply`,
                  {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ reply }),
                  },
                ),
              );
            } catch {
              // Permission reply failed silently — opencode will handle timeout
            }
          }
        }
        return;
      }
      // --- Session status (idle / busy / retry) ---
      else if (t === "session.status" && p.sessionID && isParent(p.sessionID)) {
        const statusType = p.status?.type;
        if (statusType === "idle") {
          mapped = base(`opencode-${p.sessionID}`, {
            hook_event_name: "Stop",
          });
        } else if (statusType === "busy") {
          mapped = base(`opencode-${p.sessionID}`, {
            hook_event_name: "UserPromptSubmit",
          });
        } else if (statusType === "retry") {
          mapped = base(`opencode-${p.sessionID}`, {
            hook_event_name: "Notification",
            prompt: `[Retry ${p.status.attempt}] ${p.status.message}`,
          });
        }
      }
      // --- Session error (abort, auth, overflow) — force Stop ---
      else if (t === "session.error" && p.sessionID && isParent(p.sessionID)) {
        mapped = base(`opencode-${p.sessionID}`, {
          hook_event_name: "Stop",
        });
      }
      // --- Session idle (deprecated) ---
      else if (t === "session.idle" && p.sessionID && isParent(p.sessionID)) {
        mapped = base(`opencode-${p.sessionID}`, {
          hook_event_name: "Stop",
        });
      }
      // --- Text part updates (skip — too noisy) ---
      else if (t === "message.part.updated" && p.part?.type === "text") {
        return;
      }

      if (mapped) await sendToSocket(mapped);
    },
  };
};
