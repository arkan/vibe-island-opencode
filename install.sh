#!/usr/bin/env bash
# Vibe Island — OpenCode Plugin Installer
# Installs the plugin on any machine (local or remote VPS).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/arkan/vibe-island-opencode/main/install.sh | bash
#   npm install -g vibe-island-opencode && vibe-island-opencode-install
#   bash install.sh
#
set -euo pipefail

PLUGINS_DIR="${HOME}/.config/opencode/plugins"
OPCODE_CONFIG="${HOME}/.config/opencode/opencode.json"
PLUGIN_FILE="${PLUGINS_DIR}/vibe-island-opencode.js"
PLUGIN_REF="file://${PLUGIN_FILE}"
TCP_HOST="${VIBE_ISLAND_HOST:-127.0.0.1}"
TCP_PORT="${VIBE_ISLAND_PORT:-17891}"

echo "==> Installing vibe-island-opencode plugin..."

# Find the plugin source: prefer local file, then npm global, then bundled
PLUGIN_SRC=""
if [ -f "${PWD}/index.js" ]; then
  PLUGIN_SRC="${PWD}/index.js"
elif command -v npm &>/dev/null && npm root -g &>/dev/null; then
  NPM_ROOT=$(npm root -g)
  if [ -f "${NPM_ROOT}/vibe-island-opencode/index.js" ]; then
    PLUGIN_SRC="${NPM_ROOT}/vibe-island-opencode/index.js"
  fi
fi

mkdir -p "${PLUGINS_DIR}"

if [ -n "${PLUGIN_SRC}" ]; then
  cp "${PLUGIN_SRC}" "${PLUGIN_FILE}"
else
  # Fallback: download from GitHub
  echo "   Downloading plugin from GitHub..."
  curl -fsSL -o "${PLUGIN_FILE}" \
    "https://raw.githubusercontent.com/arkan/vibe-island-opencode/main/index.js" || {
    echo "   ERROR: Cannot download plugin. Install manually:"
    echo "   git clone https://github.com/arkan/vibe-island-opencode.git /tmp/vi-oc"
    echo "   cp /tmp/vi-oc/index.js ${PLUGIN_FILE}"
    exit 1
  }
fi

chmod 644 "${PLUGIN_FILE}"
echo "   ✓ Plugin written to ${PLUGIN_FILE}"

# Register plugin in opencode.json
if [ -f "${OPCODE_CONFIG}" ]; then
  if command -v jq &>/dev/null; then
    if jq -e --arg ref "${PLUGIN_REF}" '.plugin | index($ref)' "${OPCODE_CONFIG}" >/dev/null 2>&1; then
      echo "   ✓ Plugin already registered in opencode.json"
    else
      TMP=$(mktemp)
      jq --arg ref "${PLUGIN_REF}" '.plugin += [$ref]' "${OPCODE_CONFIG}" > "${TMP}"
      mv "${TMP}" "${OPCODE_CONFIG}"
      echo "   ✓ Plugin reference added to opencode.json"
    fi
  else
    echo "   ⚠ jq not found — add manually to opencode.json:"
    echo "     \"plugin\": [..., \"${PLUGIN_REF}\"]"
  fi
else
  cat > "${OPCODE_CONFIG}" << EOF
{
  "\$schema": "https://opencode.ai/config.json",
  "plugin": [
    "${PLUGIN_REF}"
  ]
}
EOF
  echo "   ✓ Created opencode.json with plugin reference"
fi

echo ""
echo "==> Installation complete!"
echo ""
echo "   Vibe Island endpoint: ${TCP_HOST}:${TCP_PORT}"
echo ""
echo "   Override via env vars:"
echo "     VIBE_ISLAND_HOST  — TCP host (default: 127.0.0.1)"
echo "     VIBE_ISLAND_PORT  — TCP port (default: 17891)"
echo "     VIBE_ISLAND_TIMEOUT — connection timeout ms (default: 3000)"
echo ""
echo "   Restart OpenCode to load the plugin."
