'use strict'
/*
 * Sortier-Sync: gleicht die Reihenfolge aus dem Plugin "Flexplorer" zwischen Geräten ab.
 *
 * Jedes Gerät schreibt nur seine EIGENE Datei <Git-Ordner>/.sortierung/<gerät>.json, deshalb
 * kann Git hier nie einen Konflikt melden. Gelesen werden die Dateien aller Geräte; pro Ordner
 * gilt der Eintrag mit dem neuesten Zeitstempel.
 */
const { Notice, Platform, Plugin, PluginSettingTab, Setting, TFolder } = require('obsidian')

const SYNC_DIR = '.sortierung'
const FORMAT = 1
const POLL_MS = Platform.isMobile ? 5000 : 3000

// macOS, iOS und Windows können Umlaute verschieden kodieren
const nfc = s => s.normalize('NFC')
const join = (a, b) => (a ? `${a}/${b}` : b)
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])

/**
 * Lässt sich `cur` allein durch neue, gelöschte oder umbenannte Dateien aus `prev` erklären?
 * Flexplorer setzt Neues automatisch ganz nach oben (oder unten). Nur was sich so NICHT erklären
 * lässt, hat ein Mensch sortiert. Sonst würde ein Gerät mit altem Stand beim Abholen neuer
 * Notizen seine veraltete Reihenfolge als neueste Änderung verbreiten.
 */
function isAutomatic(prev, cur, placement) {
	const inPrev = new Set(prev)
	const inCur = new Set(cur)
	const kept = prev.filter(n => inCur.has(n))
	const added = cur.length - cur.filter(n => inPrev.has(n)).length
	const rest = placement === 'bottom' ? cur.slice(0, cur.length - added) : cur.slice(added)
	return sameList(rest, kept)
}

/** Übernimmt `wanted`; lokale Namen, die dort fehlen, bleiben oben (bzw. unten). */
function mergeOrder(wanted, local, placement) {
	const localByNfc = new Map(local.map(n => [nfc(n), n]))
	const known = new Set(wanted.map(nfc))
	const main = [...new Set(wanted.map(n => localByNfc.get(nfc(n)) ?? n))]
	const extra = local.filter(n => !known.has(nfc(n)))
	return placement === 'bottom' ? [...main, ...extra] : [...extra, ...main]
}

const isNewer = (a, b) => !b || a.t > b.t || (a.t === b.t && a.device > b.device)

/** Neuester Eintrag je Ordner über alle Gerätedateien. */
function pickWinners(files) {
	const winners = new Map()
	for (const [device, data] of files) {
		for (const [rel, e] of Object.entries(data.folders)) {
			const entry = { ...e, device }
			if (isNewer(entry, winners.get(rel))) winners.set(rel, entry)
		}
	}
	return winners
}

function parseFile(text) {
	const data = JSON.parse(text)
	if (data?.format !== FORMAT || typeof data.folders !== 'object' || !data.folders) throw new Error('Format')
	for (const e of Object.values(data.folders)) {
		if (typeof e?.t !== 'number' || !Array.isArray(e.order)) throw new Error('Eintrag')
	}
	return data
}

/** Eine Zeile je Ordner, damit Git kleine Änderungen auch klein speichert. */
function formatFile(folders) {
	const lines = Object.keys(folders).sort().map(k => `${JSON.stringify(k)}: ${JSON.stringify(folders[k])}`)
	return `{\n"format": ${FORMAT},\n"folders": {\n${lines.join(',\n')}\n}\n}\n`
}

class SortierSync extends Plugin {
	async onload() {
		this.base = null
		this.files = new Map() // Gerät -> { mtime, size, data }
		this.snapshots = new Map() // Ordnerpfad -> zuletzt gesehener Stand
		this.applied = new Map() // Ordnerpfad -> Kennung des übernommenen Eintrags
		this.renamed = new Set()
		this.flexplorer = null
		this.unsaved = false
		this.running = null
		this.status = 'Startet …'
		this.lastChange = null
		this.device = this.loadDeviceId()

		this.addSettingTab(new SyncSettingTab(this.app, this))
		this.addCommand({ id: 'jetzt-abgleichen', name: 'Reihenfolge jetzt abgleichen', callback: () => void this.tick() })

		this.app.workspace.onLayoutReady(() => {
			this.registerEvent(this.app.vault.on('rename', (item, oldPath) => {
				if (!(item instanceof TFolder)) return
				if (this.snapshots.delete(oldPath)) this.renamed.add(item.path)
			}))
			this.registerInterval(window.setInterval(() => {
				if (!document.hidden) void this.tick()
			}, POLL_MS))
			// beim Verlassen der App sichern, beim Zurückkehren abholen
			this.registerDomEvent(document, 'visibilitychange', () => void this.tick())
		})
	}

	loadDeviceId() {
		const saved = this.app.loadLocalStorage('sortier-sync-device')
		if (saved) return saved
		const kind = Platform.isIosApp ? (Platform.isTablet ? 'ipad' : 'iphone')
			: Platform.isAndroidApp ? 'android'
			: Platform.isMacOS ? 'mac'
			: Platform.isWin ? 'windows' : 'geraet'
		const id = `${kind}-${Math.random().toString(16).slice(2, 8).padEnd(6, '0')}`
		this.app.saveLocalStorage('sortier-sync-device', id)
		return id
	}

	get dir() { return join(this.base, SYNC_DIR) }

	getFlexplorer() {
		const fp = this.app.plugins.plugins.flexplorer
		if (!fp) { this.status = 'Flexplorer ist nicht eingeschaltet.'; return null }
		if (!fp.settings?.items || typeof fp.saveSettings !== 'function' || typeof fp.sortExplorer !== 'function') {
			this.status = 'Diese Flexplorer-Version wird nicht unterstützt. Es wird nichts abgeglichen.'
			return null
		}
		if (fp !== this.flexplorer) {
			// neu gestartet oder neu installiert: das ist keine Umsortierung durch den Nutzer
			this.flexplorer = fp
			this.snapshots.clear()
			this.applied.clear()
		}
		return fp
	}

	/** Sucht den Ordner, den Git abgleicht: die Vault-Wurzel oder ein Ordner direkt darunter. */
	async findBase() {
		if (this.base !== null) return true
		const adapter = this.app.vault.adapter
		const candidates = ['', ...this.app.vault.getRoot().children.filter(c => c instanceof TFolder).map(c => c.path)]
		for (const marker of [SYNC_DIR, '.git']) {
			for (const c of candidates) {
				if (await adapter.exists(join(c, marker))) { this.base = c; return true }
			}
		}
		this.status = 'Kein Git-Ordner im Vault gefunden.'
		return false
	}

	/** Pfad im Vault -> Pfad im Git-Ordner; null, wenn er außerhalb liegt. */
	toRel(path) {
		if (!this.base) return path === '/' ? '.' : nfc(path)
		if (path === this.base) return '.'
		return path.startsWith(this.base + '/') ? nfc(path.slice(this.base.length + 1)) : null
	}

	tick() {
		this.running ??= this.sync()
			.catch(e => {
				console.error('Sortier-Sync:', e)
				this.status = `Fehler: ${e.message}`
			})
			.finally(() => { this.running = null })
		return this.running
	}

	async sync() {
		const fp = this.getFlexplorer()
		if (!fp || !(await this.findBase())) return
		await this.readFiles()

		// ab hier ohne await bis zum Speichern, damit sich die Reihenfolge nicht zwischendurch ändert
		const winners = pickWinners([...this.files].map(([device, f]) => [device, f.data]))
		const recorded = this.recordLocalChanges(fp, winners)
		const changed = this.applyWinners(fp, winners)

		if (this.unsaved) await this.writeOwnFile(winners)
		if (changed) {
			await fp.saveSettings()
			try { fp.sortExplorer() } catch { /* Dateiliste ist gerade nicht geöffnet */ }
		}
		if (recorded || changed) this.lastChange = new Date()
		this.status = winners.size ? 'Aktiv.' : 'Aktiv, aber es gibt noch keine gemeinsame Reihenfolge.'
	}

	async readFiles() {
		const adapter = this.app.vault.adapter
		const listed = (await adapter.exists(this.dir)) ? (await adapter.list(this.dir)).files : []
		const seen = new Set()
		for (const path of listed) {
			const match = /([^/]+)\.json$/.exec(path)
			if (!match) continue
			const device = match[1]
			if (device === this.device && this.unsaved) continue
			seen.add(device)
			const stat = await adapter.stat(path)
			const old = this.files.get(device)
			if (!stat || (old && old.mtime === stat.mtime && old.size === stat.size)) continue
			try {
				this.files.set(device, { mtime: stat.mtime, size: stat.size, data: parseFile(await adapter.read(path)) })
			} catch {
				// halb geschrieben oder beschädigt: alten Stand behalten, beim nächsten Mal neu lesen
				console.warn('Sortier-Sync: nicht lesbar, wird erneut versucht:', path)
			}
		}
		for (const device of this.files.keys()) {
			if (!seen.has(device) && !(device === this.device && this.unsaved)) this.files.delete(device)
		}
	}

	stateOf(fp, path) {
		const s = fp.settings.items[path] ?? {}
		return { order: [...(s.customOrder ?? [])], sort: s.sortOrder ?? null, foldersFirst: s.foldersFirst ?? null }
	}

	recordLocalChanges(fp, winners) {
		const placement = fp.settings.newItemPlacement
		let recorded = false
		for (const [path, settings] of Object.entries(fp.settings.items)) {
			if (!settings.customOrder) continue
			const rel = this.toRel(path)
			if (rel === null) continue

			const cur = this.stateOf(fp, path)
			const prev = this.snapshots.get(path)
			this.snapshots.set(path, cur)

			const byUser = prev
				? cur.sort !== prev.sort || cur.foldersFirst !== prev.foldersFirst
					|| !isAutomatic(prev.order, cur.order, placement)
				: this.renamed.has(path)
			this.renamed.delete(path)
			if (!byUser) continue

			this.record(path, rel, cur, winners)
			recorded = true
		}
		return recorded
	}

	record(path, rel, state, winners) {
		const folder = this.app.vault.getAbstractFileByPath(path)
		const existing = new Set((folder?.children ?? []).map(c => c.name))
		const entry = {
			// immer neuer als der bisherige Stand, auch wenn eine Geräteuhr falsch geht
			t: Math.max(Date.now(), (winners.get(rel)?.t ?? 0) + 1),
			order: state.order.filter(n => existing.has(n)).map(nfc),
		}
		if (state.sort) entry.sort = state.sort
		if (state.foldersFirst !== null) entry.foldersFirst = state.foldersFirst
		winners.set(rel, { ...entry, device: this.device })
		// sofort merken, damit die Änderung auch einen Schreibfehler übersteht
		if (!this.files.has(this.device)) this.files.set(this.device, { data: { format: FORMAT, folders: {} } })
		this.files.get(this.device).data.folders[rel] = entry
		this.unsaved = true
		this.applied.set(path, `${entry.t}|${this.device}`)
	}

	applyWinners(fp, winners) {
		const placement = fp.settings.newItemPlacement
		let changed = false
		const folders = [this.app.vault.getRoot(), ...this.app.vault.getAllLoadedFiles()].filter(f => f instanceof TFolder)
		for (const { path } of folders) {
			const rel = this.toRel(path)
			const w = rel === null ? null : winners.get(rel)
			if (!w) continue
			const key = `${w.t}|${w.device}`
			if (this.applied.get(path) === key) continue
			this.applied.set(path, key)

			const cur = this.stateOf(fp, path)
			const order = mergeOrder(w.order, cur.order, placement)
			const sort = w.sort ?? null
			const foldersFirst = w.foldersFirst ?? null
			if (!sameList(order, cur.order) || sort !== cur.sort || foldersFirst !== cur.foldersFirst) {
				const target = (fp.settings.items[path] ??= {})
				target.customOrder = order
				if (sort) target.sortOrder = sort
				else delete target.sortOrder
				if (foldersFirst !== null) target.foldersFirst = foldersFirst
				else delete target.foldersFirst
				changed = true
			}
			this.snapshots.set(path, { order, sort, foldersFirst })
		}
		return changed
	}

	async writeOwnFile(winners) {
		const adapter = this.app.vault.adapter
		const folders = {}
		for (const [rel, { device, ...entry }] of winners) if (device === this.device) folders[rel] = entry
		const path = `${this.dir}/${this.device}.json`
		if (!(await adapter.exists(this.dir))) await adapter.mkdir(this.dir)
		await adapter.write(path, formatFile(folders))
		this.unsaved = false
		const stat = await adapter.stat(path)
		this.files.set(this.device, { mtime: stat.mtime, size: stat.size, data: { format: FORMAT, folders } })
	}

	/** Macht die Reihenfolge dieses Geräts zum gemeinsamen Stand aller Geräte. */
	async publishAll() {
		await this.tick()
		const fp = this.getFlexplorer()
		if (!fp || this.base === null) { new Notice(`Sortier-Sync: ${this.status}`); return 0 }
		const winners = pickWinners([...this.files].map(([device, f]) => [device, f.data]))
		let count = 0
		for (const [path, settings] of Object.entries(fp.settings.items)) {
			const rel = this.toRel(path)
			if (!settings.customOrder || rel === null) continue
			const state = this.stateOf(fp, path)
			this.record(path, rel, state, winners)
			this.snapshots.set(path, state)
			count++
		}
		await this.writeOwnFile(winners)
		this.lastChange = new Date()
		this.status = 'Aktiv.'
		new Notice(`Sortier-Sync: Reihenfolge von ${count} Ordnern gespeichert.`)
		return count
	}
}

class SyncSettingTab extends PluginSettingTab {
	constructor(app, plugin) {
		super(app, plugin)
		this.plugin = plugin
	}

	display() {
		const { containerEl, plugin } = this
		containerEl.empty()

		const others = [...plugin.files.keys()].filter(d => d !== plugin.device)
		new Setting(containerEl)
			.setName('Status')
			.setDesc([
				plugin.status,
				`Dieses Gerät: ${plugin.device}.`,
				`Andere Geräte mit eigenen Änderungen: ${others.join(', ') || 'keine'}.`,
				plugin.lastChange ? `Letzte Änderung: ${plugin.lastChange.toLocaleString()}.` : '',
			].join(' '))
			.addButton(b => b.setButtonText('Jetzt abgleichen').onClick(async () => {
				await plugin.tick()
				this.display()
			}))

		let armed = false
		new Setting(containerEl)
			.setName('Reihenfolge dieses Geräts für alle übernehmen')
			.setDesc('Überschreibt die Reihenfolge auf allen anderen Geräten mit der von diesem Gerät. '
				+ 'Nur einmal zum Start nötig, auf dem Gerät mit der richtigen Reihenfolge.')
			.addButton(b => b.setButtonText('Für alle übernehmen').onClick(async () => {
				if (!armed) {
					armed = true
					b.setButtonText('Wirklich für alle?')
					return
				}
				await plugin.publishAll()
				this.display()
			}))
	}
}

module.exports = SortierSync
module.exports.logic = { isAutomatic, mergeOrder, pickWinners, parseFile, formatFile }
