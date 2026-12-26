'use strict'
/*
 * Sortier-Sync: gleicht die Reihenfolge aus "Flexplorer" und die Icons aus "Iconize" zwischen
 * Geräten ab.
 *
 * Jedes Gerät schreibt nur seine EIGENE Datei <Git-Ordner>/.sortierung/<gerät>.json, deshalb
 * kann Git hier nie einen Konflikt melden. Gelesen werden die Dateien aller Geräte; pro Ordner
 * (Reihenfolge) und pro Pfad (Icon) gilt der Eintrag mit dem neuesten Zeitstempel.
 */
const { Notice, Platform, Plugin, PluginSettingTab, Setting, TFolder } = require('obsidian')

const SYNC_DIR = '.sortierung'
const FORMAT = 1
// Icons, die schon vor dem ersten Abgleich da waren: werden geteilt, verlieren aber gegen jede
// echte Änderung
const SEED_T = 1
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

/** Neuester Eintrag je Pfad über alle Gerätedateien; `section` ist 'folders' oder 'icons'. */
function pickWinners(files, section) {
	const winners = new Map()
	for (const [device, data] of files) {
		for (const [rel, e] of Object.entries(data[section])) {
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
	data.icons ??= {} // Dateien von Version 1.0.0 kennen noch keine Icons
	for (const e of Object.values(data.icons)) {
		if (typeof e?.t !== 'number' || !(e.icon === null || isIconName(e.icon))) throw new Error('Icon')
	}
	return data
}

// Iconize setzt den Namen notfalls als HTML ein, deshalb hier keine HTML-Zeichen zulassen
const isIconName = s => typeof s === 'string' && /^[^<>&"']{1,100}$/.test(s)

/** Iconize speichert entweder nur den Namen oder { iconName, iconColor }. */
function readIcon(value) {
	const icon = typeof value === 'object' ? value?.iconName : value
	if (!isIconName(icon)) return null
	const color = typeof value === 'object' && isIconName(value.iconColor) ? value.iconColor : null
	return { icon, color }
}

const sameIcon = (a, b) => a?.icon === b?.icon && (a?.color ?? null) === (b?.color ?? null)

/** Eine Zeile je Eintrag, damit Git kleine Änderungen auch klein speichert. */
function formatFile({ folders, icons }) {
	const section = o => Object.keys(o).sort().map(k => `${JSON.stringify(k)}: ${JSON.stringify(o[k])}`).join(',\n')
	return `{\n"format": ${FORMAT},\n"folders": {\n${section(folders)}\n},\n"icons": {\n${section(icons)}\n}\n}\n`
}

class SortierSync extends Plugin {
	async onload() {
		this.base = null
		this.files = new Map() // Gerät -> { mtime, size, data }
		this.snapshots = new Map() // Ordnerpfad -> zuletzt gesehener Stand
		this.applied = new Map() // Ordnerpfad -> Kennung des übernommenen Eintrags
		this.renamed = new Set()
		this.flexplorer = null
		this.iconize = null
		this.iconStart = true
		this.iconSnapshots = new Map() // Pfad -> zuletzt gesehenes Icon
		this.iconApplied = new Map() // Pfad -> Kennung des übernommenen Eintrags
		this.deleted = new Set()
		this.unsaved = false
		this.running = null
		this.status = 'Startet …'
		this.lastChange = null
		this.device = this.loadDeviceId()

		this.addSettingTab(new SyncSettingTab(this.app, this))
		this.addCommand({ id: 'jetzt-abgleichen', name: 'Reihenfolge und Icons jetzt abgleichen', callback: () => void this.tick() })

		this.app.workspace.onLayoutReady(() => {
			this.registerEvent(this.app.vault.on('rename', (item, oldPath) => {
				if (!(item instanceof TFolder)) return
				if (this.snapshots.delete(oldPath)) this.renamed.add(item.path)
			}))
			this.registerEvent(this.app.vault.on('delete', item => this.deleted.add(item.path)))
			this.registerInterval(window.setInterval(() => {
				if (!document.hidden) void this.tick()
			}, POLL_MS))
			void this.tick() // sofort: sonst gilt, was in den ersten Sekunden umsortiert wird, als alter Stand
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

	/** Liefert { fp, text }; fp ist null, wenn die Reihenfolge nicht abgeglichen werden kann. */
	getFlexplorer() {
		const fp = this.app.plugins.plugins.flexplorer
		if (!fp) return { fp: null, text: 'Reihenfolge: Flexplorer ist nicht eingeschaltet.' }
		if (!fp.settings?.items || typeof fp.saveSettings !== 'function' || typeof fp.sortExplorer !== 'function') {
			return { fp: null, text: 'Reihenfolge: Diese Flexplorer-Version wird nicht unterstützt.' }
		}
		if (fp !== this.flexplorer) {
			// neu gestartet oder neu installiert: das ist keine Umsortierung durch den Nutzer
			this.flexplorer = fp
			this.snapshots.clear()
			this.applied.clear()
		}
		return { fp, text: 'Reihenfolge: aktiv.' }
	}

	/** Liefert { iz, text }; iz ist null, wenn Icons nicht abgeglichen werden können. */
	getIconize() {
		const iz = this.app.plugins.plugins['obsidian-icon-folder']
		if (!iz) return { iz: null, text: 'Icons: Iconize ist nicht eingeschaltet.' }
		if (typeof iz.getData !== 'function' || typeof iz.saveIconFolderData !== 'function' || !iz.api?.util?.dom?.createIconNode) {
			return { iz: null, text: 'Icons: Diese Iconize-Version wird nicht unterstützt.' }
		}
		if (!iz.getData()?.settings) return { iz: null, text: 'Icons: Iconize lädt noch.' }
		if (iz !== this.iconize) {
			this.iconize = iz
			this.iconStart = true
			this.iconSnapshots.clear()
			this.iconApplied.clear()
		}
		return { iz, text: 'Icons: aktiv.' }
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

	winners(section) {
		return pickWinners([...this.files].map(([device, f]) => [device, f.data]), section)
	}

	async sync() {
		const { fp, text: orderText } = this.getFlexplorer()
		const { iz, text: iconText } = this.getIconize()
		if (!(await this.findBase())) return
		await this.readFiles()

		// ab hier ohne await bis zum Speichern, damit sich nichts zwischendurch ändert
		const orders = this.winners('folders')
		const icons = this.winners('icons')
		let changed = this.unsaved
		let ordersChanged = false
		let iconsChanged = false
		if (fp) {
			this.recordLocalChanges(fp, orders)
			ordersChanged = this.applyWinners(fp, orders)
		}
		if (iz) {
			this.recordLocalIcons(iz, icons)
			iconsChanged = this.applyIcons(iz, icons)
			this.showIcons(iz)
		}
		this.deleted.clear()
		changed ||= this.unsaved || ordersChanged || iconsChanged

		if (this.unsaved) await this.writeOwnFile(orders, icons)
		if (ordersChanged) {
			await fp.saveSettings()
			try { fp.sortExplorer() } catch { /* Dateiliste ist gerade nicht geöffnet */ }
		}
		if (iconsChanged) await iz.saveIconFolderData()
		if (changed) this.lastChange = new Date()
		this.status = `${orderText} ${iconText}`
			+ (orders.size || icons.size ? '' : ' Es gibt noch keinen gemeinsamen Stand.')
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

	/** Sofort merken, damit eine Änderung auch einen Schreibfehler übersteht. */
	remember(section, rel, entry) {
		if (!this.files.has(this.device)) {
			this.files.set(this.device, { data: { format: FORMAT, folders: {}, icons: {} } })
		}
		this.files.get(this.device).data[section][rel] = entry
		this.unsaved = true
	}

	recordLocalChanges(fp, winners) {
		const placement = fp.settings.newItemPlacement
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
			if (byUser) this.record(path, rel, cur, winners)
		}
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
		this.remember('folders', rel, entry)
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

	recordIcon(path, rel, icon, winners, t = Math.max(Date.now(), (winners.get(rel)?.t ?? 0) + 1)) {
		const entry = { t, icon: icon?.icon ?? null }
		if (icon?.color) entry.color = icon.color
		winners.set(rel, { ...entry, device: this.device })
		this.remember('icons', rel, entry)
		this.iconApplied.set(path, `${t}|${this.device}`)
	}

	/** Icons aus Iconize, deren Datei oder Ordner im Git-Ordner liegt und noch existiert. */
	localIcons(iz) {
		const found = new Map()
		for (const [path, value] of Object.entries(iz.getData())) {
			if (path === 'settings' || path === 'migrated') continue
			const icon = readIcon(value)
			const rel = this.toRel(path)
			if (icon && rel !== null && this.app.vault.getAbstractFileByPath(path)) found.set(path, { rel, icon })
		}
		return found
	}

	recordLocalIcons(iz, winners) {
		const first = this.iconStart
		this.iconStart = false
		const local = this.localIcons(iz)
		for (const [path, { rel, icon }] of local) {
			if (first) {
				// beim Start zählt der gemeinsame Stand; nur bisher Unbekanntes wird beigesteuert
				if (!winners.has(rel)) this.recordIcon(path, rel, icon, winners, SEED_T)
			} else if (!sameIcon(this.iconSnapshots.get(path), icon)) {
				this.recordIcon(path, rel, icon, winners)
			}
			this.iconSnapshots.set(path, icon)
		}
		for (const path of [...this.iconSnapshots.keys()]) {
			if (local.has(path)) continue
			this.iconSnapshots.delete(path)
			if (this.app.vault.getAbstractFileByPath(path) && !this.deleted.has(path)) {
				this.recordIcon(path, this.toRel(path), null, winners)
			} else {
				// Iconize vergisst das Icon, wenn die Datei verschwindet. Kommt sie wieder (etwa weil
				// Git sie ersetzt hat), soll auch das Icon wiederkommen.
				this.iconApplied.delete(path)
			}
		}
	}

	applyIcons(iz, winners) {
		const data = iz.getData()
		let changed = false
		for (const { path } of this.app.vault.getAllLoadedFiles()) {
			const rel = this.toRel(path)
			const w = rel === null ? null : winners.get(rel)
			if (!w) continue
			const key = `${w.t}|${w.device}`
			if (this.iconApplied.get(path) === key) continue
			this.iconApplied.set(path, key)

			const wanted = w.icon ? { icon: w.icon, color: w.color ?? null } : null
			if (sameIcon(wanted, readIcon(data[path]))) continue
			if (wanted) {
				data[path] = wanted.color ? { iconName: wanted.icon, iconColor: wanted.color } : wanted.icon
				this.iconSnapshots.set(path, wanted)
			} else {
				delete data[path]
				this.iconSnapshots.delete(path)
			}
			for (const el of this.rowsOf(path)) iz.api.removeIconInNode(el) // showIcons zeichnet neu
			changed = true
		}
		return changed
	}

	/** Zeilen dieses Pfads in allen geöffneten Dateilisten. */
	rowsOf(path) {
		return this.app.workspace.getLeavesOfType('file-explorer')
			.map(leaf => leaf.view?.fileItems?.[path]?.selfEl)
			.filter(Boolean)
	}

	/** Zeichnet fehlende Icons; Iconize selbst tut das nur beim Start und beim Auswählen. */
	showIcons(iz) {
		for (const [path, icon] of this.iconSnapshots) {
			for (const el of this.rowsOf(path)) {
				if (el.querySelector('.iconize-icon')?.getAttribute('title') === icon.icon) continue
				if (!this.canShow(iz, icon.icon)) continue
				iz.api.removeIconInNode(el)
				iz.api.util.dom.createIconNode(iz, path, icon.icon, { container: el, color: icon.color ?? undefined })
			}
		}
	}

	/** Emojis gehen immer, andere Icons nur, wenn ihr Icon-Paket auf diesem Gerät geladen ist. */
	canShow(iz, name) {
		if (!/^\w+$/.test(name)) return true
		try { return !!iz.api.getIconByName(name) } catch { return false }
	}

	async writeOwnFile(orders, icons) {
		const adapter = this.app.vault.adapter
		const own = winners => Object.fromEntries([...winners]
			.filter(([, w]) => w.device === this.device)
			.map(([rel, { device, ...entry }]) => [rel, entry]))
		const data = { format: FORMAT, folders: own(orders), icons: own(icons) }
		const path = `${this.dir}/${this.device}.json`
		if (!(await adapter.exists(this.dir))) await adapter.mkdir(this.dir)
		await adapter.write(path, formatFile(data))
		this.unsaved = false
		const stat = await adapter.stat(path)
		this.files.set(this.device, { mtime: stat.mtime, size: stat.size, data })
	}

	/** Macht Reihenfolge und Icons dieses Geräts zum gemeinsamen Stand aller Geräte. */
	async publishAll() {
		await this.tick()
		if (this.base === null) { new Notice(`Sortier-Sync: ${this.status}`); return }
		const { fp } = this.getFlexplorer()
		const { iz } = this.getIconize()
		const orders = this.winners('folders')
		const icons = this.winners('icons')
		let folderCount = 0
		let iconCount = 0

		for (const [path, settings] of Object.entries(fp?.settings.items ?? {})) {
			const rel = this.toRel(path)
			if (!settings.customOrder || rel === null) continue
			const state = this.stateOf(fp, path)
			this.record(path, rel, state, orders)
			this.snapshots.set(path, state)
			folderCount++
		}
		if (iz) {
			for (const [path, { rel, icon }] of this.localIcons(iz)) {
				this.recordIcon(path, rel, icon, icons)
				this.iconSnapshots.set(path, icon)
				iconCount++
			}
		}
		await this.writeOwnFile(orders, icons)
		this.lastChange = new Date()
		new Notice(`Sortier-Sync: Reihenfolge von ${folderCount} Ordnern und ${iconCount} Icons gespeichert.`)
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
			.setName('Reihenfolge und Icons dieses Geräts für alle übernehmen')
			.setDesc('Überschreibt Reihenfolge und Icons auf allen anderen Geräten mit denen von diesem Gerät. '
				+ 'Nur einmal zum Start nötig, auf dem Gerät mit dem richtigen Stand.')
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
module.exports.logic = { isAutomatic, mergeOrder, pickWinners, parseFile, formatFile, readIcon }
