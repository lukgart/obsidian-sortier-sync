# Sortier-Sync

Kleines Obsidian-Plugin, das die eigene Datei-Reihenfolge aus [Flexplorer](https://github.com/kh4f/flexplorer) und die Icons aus [Iconize](https://github.com/FlorianWoelki/obsidian-iconize) zwischen mehreren Geräten abgleicht, wenn die Notizen über Git synchronisiert werden.

## So funktioniert es

- Jedes Gerät schreibt nur seine eigene Datei `.sortierung/<gerät>.json` in den Git-Ordner. Dadurch entstehen hier keine Git-Konflikte.
- Alle Geräte lesen alle Dateien. Pro Ordner (Reihenfolge) und pro Datei oder Ordner (Icon) gilt die neueste Änderung.
- Beim ersten Start gilt für Icons der gemeinsame Stand. Icons, die es nur auf einem Gerät gibt, kommen dazu.
- Neue, gelöschte oder umbenannte Dateien, die nur über Git ankommen, zählen nicht als Umsortieren.

Der Git-Ordner darf die Vault-Wurzel oder ein Ordner direkt darunter sein.

## Voraussetzungen

- Obsidian 1.13 oder neuer
- für die Reihenfolge: Flexplorer (getestet mit 5.3.0)
- für Icons: Iconize (getestet mit 2.14.7)
- ein Git-Abgleich, zum Beispiel mit Obsidian Git

## Installation

1. Flexplorer und/oder Iconize installieren und einschalten.
2. Die Erweiterung BRAT installieren und dort dieses Repo hinzufügen.
3. Nur auf dem Gerät mit dem richtigen Stand einmal: Einstellungen → Sortier-Sync → „Für alle übernehmen“.

## Grenzen

- Angepinnte und ausgeblendete Dateien werden nicht abgeglichen.
- Von Iconize werden nur Icons und Icon-Farben von Dateien und Ordnern abgeglichen, keine Einstellungen und Regeln.
- Zusätzliche Icon-Pakete müssen auf jedem Gerät installiert sein. Lucide und Emojis gehen ohne.
- Das Plugin nutzt interne Funktionen von Flexplorer und Iconize. Ändern sich diese, meldet Sortier-Sync das in seinen Einstellungen und gleicht nichts ab.
