#!/usr/bin/env bash
# PTZ Director – installation / mise à jour sur Linux (Ubuntu, Debian, Mint…).
#
#   curl -fsSL https://raw.githubusercontent.com/Maringouin10/datavideo/main/install/install-linux.sh | bash
#
# Ce que fait le script (relançable sans risque : il sert aussi à mettre à jour) :
#   1. installe les bibliothèques système dont Electron a besoin (demande le mot de passe sudo) ;
#   2. installe Node.js dans ~/.local/share/ptz-director/node si Node 20+ n'est pas déjà là ;
#   3. télécharge le code depuis GitHub (pas besoin de git) dans ~/.local/share/ptz-director/app,
#      en gardant votre config.json (caméras, scènes) s'il existe déjà ;
#   4. npm install (Electron, ffmpeg pour la vidéo RTSP, détecteur de personnes) ;
#   5. crée la commande « ptz-director », une icône dans le menu des applications et sur le Bureau.
#
# Ubuntu Server (sans écran) : détecté tout seul, ou forcé avec PTZ_SERVER=1. L'application tourne alors
# sur un écran virtuel (Xvfb) comme service systemd (démarre au boot, redémarre si elle plante) ; on la
# pilote depuis l'iPad (http://<serveur>:9000/ipad), réglages complets compris (http://<serveur>:9000/app/),
# sans jeton (réseau réservé ; PTZ_TOKEN=1 pour en exiger un). Secours : vnc://<serveur>:5900.
#
# Variables optionnelles : PTZ_BRANCH (défaut main), PTZ_HOME (défaut ~/.local/share/ptz-director),
# PTZ_SERVER=1|0 (forcer le mode serveur ou bureau), PTZ_NO_LAUNCH=1 pour ne pas démarrer l'application à la fin.
set -euo pipefail

REPO="Maringouin10/datavideo"
BRANCH="${PTZ_BRANCH:-main}"
PTZ_HOME="${PTZ_HOME:-$HOME/.local/share/ptz-director}"
APP_DIR="$PTZ_HOME/app"
NODE_DIR="$PTZ_HOME/node"
BIN_DIR="$HOME/.local/bin"
NODE_MAJOR_MIN=20

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[!] %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m[x] %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = Linux ] || die "Ce script est pour Linux. Sur Windows, utilisez install-windows.ps1."
[ "$(id -u)" -ne 0 ] || die "Lancez ce script avec votre utilisateur normal, pas en root (il demandera sudo lui-même)."

case "$(uname -m)" in
  x86_64|amd64) NODE_ARCH=x64 ;;
  aarch64|arm64) NODE_ARCH=arm64 ;;
  *) die "Processeur non pris en charge : $(uname -m)" ;;
esac

SUDO=""
if command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi

# Serveur sans écran ? Pas d'affichage dans cette session ET (pas de bureau graphique installé, ou le système
# ne démarre pas en mode graphique). Un ordinateur de bureau joint par SSH reste en mode bureau.
SERVER="${PTZ_SERVER:-auto}"
if [ "$SERVER" = auto ]; then
  SERVER=0
  if [ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    if [ ! -e /etc/systemd/system/display-manager.service ] || [ "$(systemctl get-default 2>/dev/null || echo none)" != graphical.target ]; then SERVER=1; fi
  fi
fi
[ "$SERVER" = 1 ] && echo "Mode SERVEUR (sans écran) : service systemd + écran virtuel + accès réseau."

# ---------------------------------------------------------------- 1. paquets système
say "Bibliothèques système (Electron, téléchargement)"
if command -v apt-get >/dev/null 2>&1 && [ -n "$SUDO" ]; then
  $SUDO apt-get update -qq || warn "apt-get update a échoué, on continue"
  # premier nom qui existe (Ubuntu 24.04+ a renommé plusieurs bibliothèques avec le suffixe t64)
  pick() { for n in "$@"; do if apt-cache show "$n" >/dev/null 2>&1; then echo "$n"; return; fi; done; }
  pkgs=(curl ca-certificates tar xz-utils unzip libnss3 libdrm2 libgbm1 libxss1 libxtst6 libxrandr2
        libxcomposite1 libxdamage1 libpango-1.0-0 libnotify4 libsecret-1-0 xdg-utils)
  for alt in "libasound2t64 libasound2" "libgtk-3-0t64 libgtk-3-0" "libatk1.0-0t64 libatk1.0-0" \
             "libatk-bridge2.0-0t64 libatk-bridge2.0-0" "libcups2t64 libcups2"; do
    # shellcheck disable=SC2086
    p="$(pick $alt || true)"; if [ -n "$p" ]; then pkgs+=("$p"); fi
  done
  # serveur : écran virtuel, partage d'écran (VNC), polices (texte et émojis de l'interface)
  [ "$SERVER" = 1 ] && pkgs+=(xvfb x11vnc fonts-dejavu-core fonts-noto-color-emoji)
  $SUDO apt-get install -y -qq "${pkgs[@]}" || warn "Certains paquets n'ont pas pu être installés ; l'application peut quand même fonctionner."
elif command -v dnf >/dev/null 2>&1 && [ -n "$SUDO" ]; then
  $SUDO dnf install -y curl tar xz unzip nss atk at-spi2-atk cups-libs libdrm gtk3 mesa-libgbm libXScrnSaver \
    libXtst alsa-lib xdg-utils || warn "Certains paquets n'ont pas pu être installés."
else
  warn "Gestionnaire de paquets non reconnu (ou pas de sudo) : installez vous-même curl, tar et les bibliothèques GTK3/NSS si l'application ne démarre pas."
fi
command -v curl >/dev/null 2>&1 || die "curl est introuvable."

# ---------------------------------------------------------------- 2. Node.js
say "Node.js"
node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge "$NODE_MAJOR_MIN" ]; }
export PATH="$NODE_DIR/bin:$PATH"
if node_ok; then
  echo "Node $(node -v) trouvé : $(command -v node)"
else
  echo "Installation de Node.js (LTS) dans $NODE_DIR (aucun droit administrateur nécessaire)…"
  # index.tab : 1re colonne = version, 10e = nom de la LTS ("-" si ce n'est pas une LTS) ; la plus récente d'abord
  ver="$(curl -fsSL https://nodejs.org/dist/index.tab | awk -F'\t' 'NR>1 && $10!="-" {print $1; exit}' || true)"
  case "$ver" in v[0-9]*) ;; *) ver="v22.12.0" ;; esac
  tmp="$(mktemp -d)"
  curl -fL --progress-bar "https://nodejs.org/dist/$ver/node-$ver-linux-$NODE_ARCH.tar.xz" -o "$tmp/node.tar.xz"
  rm -rf "$NODE_DIR" && mkdir -p "$NODE_DIR"
  tar -xJf "$tmp/node.tar.xz" -C "$NODE_DIR" --strip-components=1
  rm -rf "$tmp"
  node_ok || die "Node.js n'a pas pu être installé."
  echo "Node $(node -v) installé."
fi

# ---------------------------------------------------------------- 3. code de l'application
say "Téléchargement de PTZ Director ($REPO, branche $BRANCH)"
mkdir -p "$PTZ_HOME"
tmp="$(mktemp -d)"
curl -fL --progress-bar "https://codeload.github.com/$REPO/tar.gz/refs/heads/$BRANCH" -o "$tmp/src.tar.gz"
mkdir "$tmp/src"
tar -xzf "$tmp/src.tar.gz" -C "$tmp/src" --strip-components=1
[ -f "$tmp/src/package.json" ] || die "L'archive téléchargée ne contient pas l'application."

if [ -d "$APP_DIR" ]; then
  # garder config.json (caméras, scènes) et node_modules (évite de tout retélécharger)
  [ -f "$APP_DIR/config.json" ] && cp "$APP_DIR/config.json" "$tmp/config.keep.json"
  [ -d "$APP_DIR/node_modules" ] && mv "$APP_DIR/node_modules" "$tmp/src/node_modules"
  [ -d "$APP_DIR/build/ai" ] && mkdir -p "$tmp/src/build" && mv "$APP_DIR/build/ai" "$tmp/src/build/ai"
  rm -rf "$APP_DIR"
fi
mv "$tmp/src" "$APP_DIR"
if [ -f "$tmp/config.keep.json" ]; then
  cp "$tmp/config.keep.json" "$APP_DIR/config.json"
  echo "Votre config.json a été conservé."
fi
rm -rf "$tmp"
echo "Version : $(node -p "require('$APP_DIR/package.json').version")"

# ---------------------------------------------------------------- 4. dépendances
say "Installation des dépendances (1 à 3 minutes la première fois)"
cd "$APP_DIR"
npm install --no-audit --no-fund --loglevel=error

ELECTRON="$APP_DIR/node_modules/electron/dist/electron"
if [ ! -x "$ELECTRON" ]; then
  # plan B (proxy, réseau filtré…) : télécharger Electron nous-mêmes, comme le ferait son installeur
  ev="$(node -p "require('./node_modules/electron/package.json').version")"
  warn "Electron ne s'est pas installé tout seul ; téléchargement direct de la version $ev…"
  tmp="$(mktemp -d)"
  if curl -fL --progress-bar "https://github.com/electron/electron/releases/download/v$ev/electron-v$ev-linux-$NODE_ARCH.zip" -o "$tmp/e.zip"; then
    rm -rf node_modules/electron/dist && mkdir -p node_modules/electron/dist
    unzip -q "$tmp/e.zip" -d node_modules/electron/dist
    printf 'electron' > node_modules/electron/path.txt
  fi
  rm -rf "$tmp"
fi
[ -x "$ELECTRON" ] || die "Electron n'a pas été installé (vérifiez la connexion Internet puis relancez le script)."

# Bac à sable de Chromium : chrome-sandbox doit appartenir à root avec le bit setuid.
# Sinon (pas de sudo), on lance avec --no-sandbox (Ubuntu 24.04 bloque sinon le démarrage).
SANDBOX_FLAG=""
if [ -n "$SUDO" ] && $SUDO chown root:root "$APP_DIR/node_modules/electron/dist/chrome-sandbox" \
   && $SUDO chmod 4755 "$APP_DIR/node_modules/electron/dist/chrome-sandbox"; then
  :
else
  SANDBOX_FLAG="--no-sandbox"
fi

FF="$APP_DIR/node_modules/ffmpeg-static/ffmpeg"
if [ -x "$FF" ] || command -v ffmpeg >/dev/null 2>&1; then
  echo "ffmpeg : OK (vidéo RTSP disponible)"
else
  warn "ffmpeg introuvable : la vidéo en direct sera désactivée (sudo apt install ffmpeg pour l'ajouter)."
fi

if [ "$SERVER" = 1 ]; then
# ---------------------------------------------------------------- 5. SERVEUR : réseau, écran virtuel, service
say "Accès réseau (iPad) et service au démarrage"
# config.json : écouter sur le réseau, SANS jeton (réseau/VLAN réservé à la régie ; mettez PTZ_TOKEN=1
# pour en garder un) et tous les réglages ouverts au navigateur (l'iPad est le seul écran du serveur)
PORT="$(PTZ_TOKEN="${PTZ_TOKEN:-0}" node -e '
  const fs = require("fs"), f = process.argv[1];
  const c = JSON.parse(fs.readFileSync(f, "utf8"));
  c.server = c.server || {};
  if (!c.server.host || c.server.host === "127.0.0.1" || c.server.host === "localhost") c.server.host = "0.0.0.0";
  if (process.env.PTZ_TOKEN === "1") { if (!c.server.token) c.server.token = require("crypto").randomBytes(9).toString("base64url"); }
  else c.server.token = "";
  c.server.enabled = true;
  c.server.remoteSettings = true;
  fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n");
  process.stdout.write((c.server.port || 9000) + (c.server.token ? "?token=" + c.server.token : ""));
' "$APP_DIR/config.json")"
Q=""; case "$PORT" in *\?token=*) Q="?${PORT#*\?}"; PORT="${PORT%%\?*}";; esac

# mot de passe du partage d'écran (gardé d'une installation à l'autre)
VNC_PASS_FILE="$PTZ_HOME/vnc-password.txt"
if [ ! -s "$VNC_PASS_FILE" ]; then
  head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 8 > "$VNC_PASS_FILE"
  chmod 600 "$VNC_PASS_FILE"
fi
VNC_PASS="$(cat "$VNC_PASS_FILE")"
if command -v x11vnc >/dev/null 2>&1; then
  x11vnc -storepasswd "$VNC_PASS" "$PTZ_HOME/vnc.passwd" >/dev/null 2>&1
  chmod 600 "$PTZ_HOME/vnc.passwd"
else
  warn "x11vnc absent : pas de partage d'écran (sudo apt install x11vnc puis relancez le script)."
fi

mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/ptz-director-server" <<SRV
#!/usr/bin/env bash
# PTZ Director sans écran : écran virtuel :99 + partage d'écran (port 5900) + l'application.
# Lancé par le service systemd « ptz-director » (sudo systemctl status ptz-director).
export DISPLAY=:99
Xvfb :99 -screen 0 1440x920x24 -nolisten tcp >/dev/null 2>&1 &   # écran = taille de la fenêtre de l'app
for _ in \$(seq 100); do [ -e /tmp/.X11-unix/X99 ] && break; sleep 0.1; done
if command -v x11vnc >/dev/null 2>&1 && [ -f "$PTZ_HOME/vnc.passwd" ]; then
  x11vnc -display :99 -rfbauth "$PTZ_HOME/vnc.passwd" -rfbport 5900 -forever -shared -noxdamage -quiet >/dev/null 2>&1 &
fi
exec "$ELECTRON" "$APP_DIR" $SANDBOX_FLAG "\$@"
SRV
chmod +x "$BIN_DIR/ptz-director-server"

cat > "$BIN_DIR/ptz-director-update" <<UPD
#!/usr/bin/env bash
# Réinstalle la dernière version depuis GitHub (config.json conservé) et redémarre le service
curl -fsSL https://raw.githubusercontent.com/$REPO/$BRANCH/install/install-linux.sh | PTZ_BRANCH=$BRANCH PTZ_SERVER=1 bash
UPD
chmod +x "$BIN_DIR/ptz-director-update"

HAS_SYSTEMD=0
if [ -n "$SUDO" ] && [ -d /run/systemd/system ]; then HAS_SYSTEMD=1; fi
if [ "$HAS_SYSTEMD" = 1 ]; then
  $SUDO tee /etc/systemd/system/ptz-director.service >/dev/null <<UNIT
[Unit]
Description=PTZ Director (caméras PTZ, page iPad)
After=network-online.target
Wants=network-online.target

[Service]
User=$(id -un)
Environment=HOME=$HOME
WorkingDirectory=$APP_DIR
ExecStart=$BIN_DIR/ptz-director-server
# quitte = redémarre (aussi après une mise à jour faite depuis l'application)
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable ptz-director >/dev/null 2>&1
  if [ "${PTZ_NO_LAUNCH:-0}" != 1 ]; then $SUDO systemctl restart ptz-director; fi
else
  warn "systemd introuvable : lancez l'application vous-même avec  $BIN_DIR/ptz-director-server"
fi

# pare-feu Ubuntu (ufw) actif : ouvrir la page iPad et le partage d'écran
if [ -n "$SUDO" ] && command -v ufw >/dev/null 2>&1 && $SUDO ufw status 2>/dev/null | grep -q "Status: active"; then
  $SUDO ufw allow "$PORT/tcp" >/dev/null && $SUDO ufw allow 5900/tcp >/dev/null && echo "Pare-feu : ports $PORT et 5900 ouverts."
fi

IP="$(hostname -I 2>/dev/null | awk '{print $1}')"; IP="${IP:-<adresse-du-serveur>}"
say "Terminé !"
cat <<MSG
  $( [ "$HAS_SYSTEMD" = 1 ] && echo "PTZ Director tourne comme service (démarre tout seul au boot)" || echo "PTZ Director installé (sans systemd : lancez ptz-director-server)") – version $(node -p "require('$APP_DIR/package.json').version")

  iPad (Safari, puis Partager → Sur l'écran d'accueil) :
      http://$IP:$PORT/ipad$Q
  L'app complète dans le navigateur (vidéo, joystick, ⚙ Settings : caméras, RTSP, tracking, mises à jour) :
      http://$IP:$PORT/app/$Q        (ou sur l'iPad : maintenir ⚙ SETUP → ⚙ Réglages complets)
  Secours – la fenêtre de l'app sur l'écran virtuel, depuis un Mac :
      Finder → Aller → Se connecter au serveur…  vnc://$IP:5900   mot de passe : $VNC_PASS

  État / journal : sudo systemctl status ptz-director   ·   journalctl -u ptz-director -f
  Redémarrer     : sudo systemctl restart ptz-director
  Mettre à jour  : bouton « Update » dans l'app, ou la commande  ptz-director-update
  Configuration  : $APP_DIR/config.json (mot de passe écran : $VNC_PASS_FILE)
MSG
exit 0
fi

# ---------------------------------------------------------------- 5. lanceurs
say "Raccourcis"
mkdir -p "$BIN_DIR" "$HOME/.local/share/applications"
cat > "$BIN_DIR/ptz-director" <<LAUNCH
#!/usr/bin/env bash
# Lance PTZ Director. Options : --simulate (mode test sans caméras)
exec "$ELECTRON" "$APP_DIR" $SANDBOX_FLAG "\$@"
LAUNCH
chmod +x "$BIN_DIR/ptz-director"

cat > "$BIN_DIR/ptz-director-update" <<UPD
#!/usr/bin/env bash
# Réinstalle la dernière version depuis GitHub (config.json conservé)
curl -fsSL https://raw.githubusercontent.com/$REPO/$BRANCH/install/install-linux.sh | PTZ_BRANCH=$BRANCH bash
UPD
chmod +x "$BIN_DIR/ptz-director-update"

desktop_entry() {
  cat <<DESK
[Desktop Entry]
Type=Application
Name=$1
Comment=Contrôle des caméras PTZ Datavideo
Exec="$BIN_DIR/ptz-director" $2
Icon=$APP_DIR/build/icon.png
Terminal=false
Categories=AudioVideo;Video;
StartupWMClass=PTZ Director
DESK
}
desktop_entry "PTZ Director" "" > "$HOME/.local/share/applications/ptz-director.desktop"
desktop_entry "PTZ Director (simulation)" "--simulate" > "$HOME/.local/share/applications/ptz-director-simulation.desktop"

DESKTOP_DIR="$(xdg-user-dir DESKTOP 2>/dev/null || echo "$HOME/Desktop")"
if [ -d "$DESKTOP_DIR" ]; then
  cp "$HOME/.local/share/applications/ptz-director.desktop" "$DESKTOP_DIR/PTZ Director.desktop"
  chmod +x "$DESKTOP_DIR/PTZ Director.desktop"
  # GNOME (Ubuntu) : autoriser le lancement de l'icône du Bureau
  command -v gio >/dev/null 2>&1 && gio set "$DESKTOP_DIR/PTZ Director.desktop" metadata::trusted true 2>/dev/null || true
fi
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true

say "Terminé !"
cat <<MSG
  PTZ Director est installé dans : $APP_DIR
  Lancer         : menu Applications → « PTZ Director », l'icône du Bureau, ou la commande  ptz-director
  Mode test      : ptz-director --simulate
  Mettre à jour  : bouton « Update » dans l'application, ou la commande  ptz-director-update
  Configuration  : $APP_DIR/config.json
MSG
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) echo "  (la commande ptz-director sera disponible après une nouvelle session ; en attendant : $BIN_DIR/ptz-director)";; esac

if [ "${PTZ_NO_LAUNCH:-0}" != 1 ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
  echo; echo "Démarrage de PTZ Director…"
  nohup "$BIN_DIR/ptz-director" >/dev/null 2>&1 &
fi
