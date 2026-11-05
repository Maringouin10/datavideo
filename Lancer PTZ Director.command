#!/bin/bash
# Double-cliquez sur ce fichier dans le Finder pour lancer PTZ Director (macOS).
# La première fois, il installe ce qu'il faut (1–2 minutes), ensuite il démarre directement.
# Simulation sans caméras : lancez plutôt « Lancer PTZ Director (simulation).command ».

cd "$(dirname "$0")" || exit 1

# Node.js installé par l'installeur officiel, Homebrew ou nvm
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" 2>/dev/null | tail -1)/bin:$PATH"

if ! command -v npm >/dev/null 2>&1; then
  osascript -e 'display dialog "PTZ Director a besoin de Node.js.\n\nInstallez la version LTS depuis nodejs.org, puis double-cliquez à nouveau sur ce fichier." buttons {"Ouvrir nodejs.org"} default button 1 with icon caution' >/dev/null 2>&1
  open "https://nodejs.org/fr/download"
  exit 1
fi

if [ ! -x node_modules/electron/dist/Electron.app/Contents/MacOS/Electron ]; then
  echo "Première installation de PTZ Director (une seule fois)…"
  npm install --no-audit --no-fund || { echo "L'installation a échoué. Vérifiez votre connexion Internet."; read -r -p "Appuyez sur Entrée pour fermer…"; exit 1; }
fi

echo "Démarrage de PTZ Director… (vous pouvez fermer cette fenêtre une fois l'application ouverte)"
npm start -- "$@" >/dev/null 2>&1 &
disown
sleep 2
osascript -e 'tell application "Terminal" to close (every window whose name contains "PTZ Director")' >/dev/null 2>&1 &
exit 0
