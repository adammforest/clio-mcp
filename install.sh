#!/usr/bin/env bash
#
# Scale LLP Clio connector installer for macOS.
# Installs or updates the Clio MCP server, wires it into Claude Desktop,
# and is safe to re-run.
#
# Attorneys run this with:
#   curl -fsSL https://raw.githubusercontent.com/adammforest/clio-mcp/main/install.sh | bash
#
# After the script finishes, the attorney quits and reopens Claude Desktop,
# then returns to their Claude chat to do the Clio OAuth sign-in.

set -euo pipefail

# ========== Configuration ==========
SCALE_FORK_URL="https://github.com/adammforest/clio-mcp.git"
INSTALL_DIR="$HOME/scale/clio-mcp"
CLAUDE_CONFIG_DIR="$HOME/Library/Application Support/Claude"
CLAUDE_CONFIG="$CLAUDE_CONFIG_DIR/claude_desktop_config.json"
NODE_MAJOR_MIN=20

# ========== Output helpers ==========
BOLD=$'\033[1m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; RED=$'\033[31m'; RESET=$'\033[0m'
say()  { printf "\n%s%s%s\n" "$BOLD" "$*" "$RESET"; }
ok()   { printf "%s✓%s %s\n" "$GREEN" "$RESET" "$*"; }
warn() { printf "%s!%s %s\n" "$YELLOW" "$RESET" "$*"; }
die()  { printf "\n%s✗%s %s\n" "$RED" "$RESET" "$*" >&2; exit 1; }

# ========== Preflight ==========
[[ "$(uname)" == "Darwin" ]] || \
  die "This installer only runs on macOS. For Windows or Linux, contact Adam Forest."

[[ -d "$CLAUDE_CONFIG_DIR" ]] || \
  die "Claude Desktop isn't installed. Download it from https://claude.ai/download, then re-run this installer."

say "Scale LLP Clio Connector Installer"
echo "Installing to: $INSTALL_DIR"

# ========== Homebrew ==========
if ! command -v brew >/dev/null 2>&1; then
  say "Installing Homebrew (needed for Node.js) — will prompt for your Mac password"
  NONINTERACTIVE=1 /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  # Put brew on PATH for this shell
  if   [[ -x /opt/homebrew/bin/brew ]]; then eval "$(/opt/homebrew/bin/brew shellenv)"
  elif [[ -x /usr/local/bin/brew   ]]; then eval "$(/usr/local/bin/brew shellenv)"
  else die "Homebrew installed but can't find the 'brew' command. Open a new Terminal and re-run this installer."
  fi
  ok "Homebrew installed."
else
  ok "Homebrew already present."
fi

# ========== Node ==========
need_node=1
if command -v node >/dev/null 2>&1; then
  node_major=$(node --version | sed 's/^v\([0-9]*\).*/\1/')
  if [[ "$node_major" -ge "$NODE_MAJOR_MIN" ]]; then
    ok "Node $node_major already present."
    need_node=0
  else
    warn "Node $node_major found; upgrading to Node $NODE_MAJOR_MIN."
  fi
fi
if [[ "$need_node" -eq 1 ]]; then
  say "Installing Node $NODE_MAJOR_MIN"
  brew install "node@$NODE_MAJOR_MIN"
  brew link --force --overwrite "node@$NODE_MAJOR_MIN"
  ok "Node $NODE_MAJOR_MIN installed."
fi

# ========== git ==========
if ! command -v git >/dev/null 2>&1; then
  say "Installing Xcode Command Line Tools (for git)"
  xcode-select --install 2>/dev/null || true
  die "A system dialog should have opened to install the Command Line Tools. Finish that install, then re-run this installer."
fi
ok "git present."

# ========== Clone or update the fork ==========
if [[ -d "$INSTALL_DIR/.git" ]]; then
  say "Updating existing Scale clio-mcp install"
  (cd "$INSTALL_DIR" && git fetch origin && git pull --ff-only origin main)
  ok "Updated to latest Scale main."
else
  say "Cloning Scale's clio-mcp fork"
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone "$SCALE_FORK_URL" "$INSTALL_DIR"
  ok "Cloned."
fi

# ========== Install dependencies + build ==========
say "Installing Node dependencies and building"
(
  cd "$INSTALL_DIR"
  npm install --silent
  # Build step is optional — some clio-mcp forks compile TypeScript, some don't
  if npm run --silent 2>/dev/null | grep -q '^  build$'; then
    npm run build --silent
  fi
)
ok "Dependencies installed."

# ========== Locate the entry point ==========
ENTRY_POINT=""
for candidate in "dist/index.js" "build/index.js" "src/index.js" "index.js"; do
  if [[ -f "$INSTALL_DIR/$candidate" ]]; then
    ENTRY_POINT="$INSTALL_DIR/$candidate"
    break
  fi
done
[[ -n "$ENTRY_POINT" ]] || \
  die "Could not find the clio-mcp entry point under $INSTALL_DIR. Contact Adam Forest."
ok "Entry point: ${ENTRY_POINT#$HOME/}"

# ========== Wire into Claude Desktop config (preserving other servers) ==========
say "Adding Scale Clio to Claude Desktop config"

# Back up any existing config
if [[ -f "$CLAUDE_CONFIG" ]]; then
  backup="$CLAUDE_CONFIG.backup.$(date +%Y%m%d%H%M%S)"
  cp "$CLAUDE_CONFIG" "$backup"
  ok "Backed up existing config to: ${backup#$HOME/}"
fi

CLAUDE_CONFIG_PATH="$CLAUDE_CONFIG" ENTRY_POINT_PATH="$ENTRY_POINT" python3 <<'PYEOF'
import json, os, pathlib, sys

cfg_path = pathlib.Path(os.environ["CLAUDE_CONFIG_PATH"])
entry    = os.environ["ENTRY_POINT_PATH"]

cfg = {}
if cfg_path.exists() and cfg_path.stat().st_size > 0:
    try:
        cfg = json.loads(cfg_path.read_text())
    except json.JSONDecodeError:
        print("Existing config was not valid JSON; writing fresh (your backup is safe).", file=sys.stderr)
        cfg = {}

cfg.setdefault("mcpServers", {})
cfg["mcpServers"]["clio"] = {
    "command": "node",
    "args": [entry]
}

cfg_path.write_text(json.dumps(cfg, indent=2) + "\n")
PYEOF
ok "Config wired."

# ========== Record version marker ==========
(cd "$INSTALL_DIR" && git rev-parse HEAD > .scale-version)

# ========== Done ==========
cat <<EOF

${GREEN}${BOLD}✅ Install complete.${RESET}

${BOLD}Next steps:${RESET}
  1. Fully quit Claude Desktop (press ⌘+Q inside the app — closing the window isn't enough)
  2. Reopen Claude Desktop
  3. Go back to your chat with Claude and say "done" or "verify"
     Claude will open a Clio sign-in page in your browser so you can sign in with your own account.

EOF
