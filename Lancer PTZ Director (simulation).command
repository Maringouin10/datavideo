#!/bin/bash
# Comme « Lancer PTZ Director.command », mais avec des caméras simulées (pour essayer sans matériel).
cd "$(dirname "$0")" || exit 1
exec "./Lancer PTZ Director.command" --simulate
