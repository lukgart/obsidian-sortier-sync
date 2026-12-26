# Sortier-Sync

Kleines Obsidian-Plugin, das die eigene Datei-Reihenfolge aus [Flexplorer](https://github.com/kh4f/flexplorer) zwischen mehreren Geräten abgleicht, wenn die Notizen über Git synchronisiert werden.

## So funktioniert es

- Jedes Gerät schreibt nur seine eigene Datei `.sortierung/<gerät>.json` in den Git-Ordner. Dadurch entstehen hier keine Git-Konflikte.
- Alle Geräte lesen alle Dateien. Pro Ordner gilt die neueste Änderung.
- Neue, gelöschte oder umbenannte Dateien, die nur über Git ankommen, zählen nicht als Umsortieren.

Der Git-Ordner darf die Vault-Wurzel oder ein Ordner direkt darunter sein.

## Voraussetzungen

- Obsidian 1.13 oder neuer
- Flexplorer (getestet mit 5.3.0)
- ein Git-Abgleich, zum Beispiel mit Obsidian Git

## Installation

1. Flexplorer installieren und einschalten.
2. Die Erweiterung BRAT installieren und dort dieses Repo hinzufügen.
3. Nur auf dem Gerät mit der richtigen Reihenfolge einmal: Einstellungen → Sortier-Sync → „Für alle übernehmen“.

## Grenzen

- Angepinnte und ausgeblendete Dateien werden nicht abgeglichen.
- Das Plugin nutzt interne Funktionen von Flexplorer. Ändern sich diese, meldet Sortier-Sync das in seinen Einstellungen und gleicht nichts ab.
