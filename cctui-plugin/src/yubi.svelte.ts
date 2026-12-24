import type { ComposerBridge, PluginSession } from '../sdk/types.ts';
import { TabShare } from './capture.ts';
import { formatContextBlock } from './context.logic.ts';
import { messages as m } from './messages.ts';
import {
	authUrl,
	listPreviews,
	matchPreview,
	newest,
	type Preview,
	previewsDisabled,
} from './previews.ts';
import {
	isTrustedEvent,
	originOf,
	type ParentPayload,
	type Pin,
	parseChildMessage,
	type Selected,
	YUBI,
} from './protocol.ts';

export type PaneStatus = 'idle' | 'loading' | 'waiting' | 'connected';
export type BootStatus = 'idle' | 'pending' | 'timeout';
export type HmrStatus = 'connected' | 'lost' | null;
/** One thing the agent did in the framed app, newest first in the pane. */
export type Activity =
	| { key: number; kind: 'navigated'; text: string }
	| { key: number; kind: 'showed'; text: string; id: number };

export const START_PROMPT = 'start a yubisashi server now';
export const START_POLL_MS = 2_000;
export const START_TIMEOUT_MS = 180_000;
export const LOOK_ALLOWED_KEY = 'yubisashi:look-allowed';
export const LOOK_NOTICE_MS = 4_000;
export const ACTIVITY_MAX = 20;
/** Grid sizes the pane offers in ruler mode; 0 is no grid. */
export const GRID_SIZES = [0, 4, 8, 16] as const;

type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

const storage = (): Storage | null => {
	try {
		return typeof localStorage === 'undefined' ? null : localStorage;
	} catch {
		return null;
	}
};

/** The remembered consent; on until the user switched it off. */
export function readLookAllowed(store: Storage | null = storage()): boolean {
	try {
		return store?.getItem(LOOK_ALLOWED_KEY) !== 'false';
	} catch {
		return true;
	}
}

export function writeLookAllowed(allowed: boolean, store: Storage | null = storage()) {
	try {
		store?.setItem(LOOK_ALLOWED_KEY, String(allowed));
	} catch {}
}

export const lookNoticeText = (msg: { kind: string; selector?: string }) =>
	m.lookServed(msg.kind, msg.selector);

/** The path (with query and hash) a typed address means inside the framed app. Any origin
 *  is dropped so the frame stays on the preview; non-http schemes yield `null`. */
export function relativePath(input: string): string | null {
	const text = input.trim();
	if (!text) return '/';
	let url: URL;
	try {
		url = new URL(text, 'http://yubi.invalid');
	} catch {
		return null;
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
	return url.pathname + url.search + url.hash;
}

/** Whether opening the pane should ask the agent to start a server: only when the host can
 *  send, nothing is framed yet, this pane never asked, and no request is pending. */
export function shouldAutoStart(input: {
	previews: number;
	error: string;
	canSend: boolean;
	sent: boolean;
	boot: BootStatus;
	disabled: boolean;
}): boolean {
	return (
		input.canSend &&
		!input.error &&
		!input.disabled &&
		input.previews === 0 &&
		!input.sent &&
		input.boot !== 'pending'
	);
}

/** State of one yubisashi pane: the session's cctui previews, the framed one,
 *  the picker handshake, and the pins for every block dropped into the composer
 *  since the pane opened. */
export class YubiController {
	previews = $state<Preview[]>([]);
	selected = $state<Preview | null>(null);
	/** Iframe src: the preview's `/__cctui/auth` URL carrying a fresh ticket. */
	url = $state('');
	error = $state('');
	refreshing = $state(false);
	status = $state<PaneStatus>('idle');
	picking = $state(false);
	/** Ruler mode in the framed picker: sizes, distances, alignment guides. */
	ruler = $state(false);
	/** Grid drawn in ruler mode, in px; 0 is none. */
	grid = $state(0);
	route = $state('');
	pins = $state<Pin[]>([]);
	/** Bumped to remount the iframe (reload). */
	epoch = $state(0);
	/** Progress of the "start a server" request sent to the agent on open. */
	boot = $state<BootStatus>('idle');
	/** Previews are off server-side, so there is nothing to wait for. */
	disabled = $state(false);
	/** The user's consent to `yubi look`, remembered across panes. */
	lookAllowed = $state(readLookAllowed());
	/** Look requests served since the pane opened. */
	looks = $state(0);
	/** The last served look, shown briefly. */
	lookNotice = $state('');
	/** The dev server's hot-reload socket in the framed page, when it has one. */
	hmr = $state<HmrStatus>(null);
	/** What the agent did with `yubi go` and `yubi show`, newest first. */
	activity = $state<Activity[]>([]);
	/** The tab is being captured for the agent's screenshots. */
	sharing = $state(false);
	frame: HTMLIFrameElement | null = null;
	/** The element around the frame; unlike it, it stays when the frame is mounted anew. */
	box: HTMLElement | null = null;
	private share: TabShare | null = null;
	/** Bumped by every stop, so a grant that arrives after one is dropped. */
	private shareTurn = 0;
	private asking = false;
	private activityKey = 0;
	private noticeTimer: ReturnType<typeof setTimeout> | null = null;
	private sent = false;
	private pollTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly session: PluginSession;
	private readonly composer: ComposerBridge;

	constructor(session: PluginSession, composer: ComposerBridge) {
		this.session = session;
		this.composer = composer;
	}

	get origin(): string | null {
		return this.selected ? originOf(this.selected.url) : null;
	}

	get canSend(): boolean {
		return typeof this.composer.send === 'function';
	}

	/** Pane opened: frame what exists, else (once) ask the agent to start a server. */
	async open(wanted = '') {
		await this.refresh(wanted);
		const input = {
			previews: this.previews.length,
			error: this.error,
			canSend: this.canSend,
			sent: this.sent,
			boot: this.boot,
			disabled: this.disabled,
		};
		if (shouldAutoStart(input)) this.startServer();
	}

	/** Send the start prompt and poll for a preview until one appears or the timeout passes. */
	startServer() {
		if (!this.canSend || this.boot === 'pending' || this.disabled) return;
		this.composer.send?.(START_PROMPT);
		this.sent = true;
		this.boot = 'pending';
		this.error = '';
		const deadline = Date.now() + START_TIMEOUT_MS;
		const tick = async () => {
			this.pollTimer = null;
			if (this.boot !== 'pending') return;
			try {
				this.previews = await listPreviews(this.session.id);
			} catch (err) {
				this.previews = [];
				if (previewsDisabled(err)) {
					this.noteDisabled(err as Error);
					return;
				}
			}
			if (this.boot !== 'pending') return;
			const next = newest(this.previews);
			if (next) {
				this.boot = 'idle';
				await this.select(next.id);
				return;
			}
			if (Date.now() >= deadline) {
				this.boot = 'timeout';
				return;
			}
			this.pollTimer = setTimeout(tick, START_POLL_MS);
		};
		this.pollTimer = setTimeout(tick, START_POLL_MS);
	}

	/** Stop waiting and say why: previews are off for the whole instance. */
	private noteDisabled(err: Error) {
		this.disabled = true;
		this.error = err.message;
		this.boot = 'idle';
		if (this.pollTimer) clearTimeout(this.pollTimer);
		this.pollTimer = null;
	}

	/** Stop polling and sharing when the pane unmounts. */
	destroy() {
		this.stopShare();
		if (this.pollTimer) clearTimeout(this.pollTimer);
		this.pollTimer = null;
		if (this.noticeTimer) clearTimeout(this.noticeTimer);
		this.noticeTimer = null;
		if (this.boot === 'pending') this.boot = 'idle';
	}

	/** Reload the preview list; frame `wanted` (a `yubisashi:` URL) when listed, else keep the
	 *  current preview, else the newest. */
	async refresh(wanted = '') {
		this.refreshing = true;
		this.error = '';
		try {
			this.previews = await listPreviews(this.session.id);
		} catch (err) {
			this.error = (err as Error).message;
			this.disabled = previewsDisabled(err);
			this.refreshing = false;
			return;
		}
		this.disabled = false;
		this.refreshing = false;
		const byUrl = wanted ? matchPreview(this.previews, wanted) : null;
		const current = this.selected && this.previews.find((p) => p.id === this.selected?.id);
		const next = byUrl ?? current ?? newest(this.previews);
		if (next && next.id !== this.selected?.id) await this.select(next.id);
		else if (!next) this.clear();
	}

	async select(id: string) {
		const preview = this.previews.find((p) => p.id === id);
		if (!preview) return;
		if (preview.id !== this.selected?.id) this.stopShare();
		this.selected = preview;
		await this.frameSelected();
	}

	/** Re-list the previews, then frame the selected one again through a fresh ticket. */
	async reload() {
		await this.refresh();
		if (this.selected) await this.frameSelected();
	}

	/** Point the framed app at `input`, kept on the preview's origin. */
	navigate(input: string) {
		const origin = this.origin;
		const path = relativePath(input);
		const win = this.frame?.contentWindow;
		if (!origin || !win || path === null) return;
		this.picking = false;
		this.ruler = false;
		this.hmr = null;
		this.route = path;
		win.location.href = origin + path;
	}

	/** Reload the framed page where it is, e.g. once hot reload stopped reaching it. */
	reloadFrame() {
		this.navigate(this.route || '/');
	}

	/** Scroll the app back to the agent's highlight #id. */
	focusShow(id: number) {
		this.post({ type: 'show:focus', id });
	}

	private note(
		entry: { kind: 'navigated'; text: string } | { kind: 'showed'; text: string; id: number },
	) {
		const next: Activity = { ...entry, key: ++this.activityKey };
		this.activity = [next, ...this.activity].slice(0, ACTIVITY_MAX);
	}

	/** A fresh authenticated URL of the selected preview, for a new tab. */
	async tabUrl(): Promise<string | null> {
		if (!this.selected) return null;
		try {
			return await authUrl(this.session.id, this.selected);
		} catch (err) {
			this.error = (err as Error).message;
			return null;
		}
	}

	private async frameSelected() {
		const preview = this.selected;
		if (!preview) return;
		this.picking = false;
		this.ruler = false;
		this.hmr = null;
		this.status = 'loading';
		this.error = '';
		try {
			const url = await authUrl(this.session.id, preview);
			if (this.selected?.id !== preview.id) return;
			this.url = url;
			this.epoch++;
		} catch (err) {
			this.error = (err as Error).message;
			this.status = 'idle';
		}
	}

	private clear() {
		this.stopShare();
		this.selected = null;
		this.url = '';
		this.picking = false;
		this.ruler = false;
		this.status = 'idle';
	}

	onFrameLoad() {
		if (this.status === 'loading') this.status = 'waiting';
		this.ruler = false;
		if (this.pins.length) this.post({ type: 'pins:set', pins: this.pins });
		this.greet();
	}

	/** What a freshly loaded picker must know; the consent last, as it starts serving looks. */
	private greet() {
		if (this.sharing) this.post({ type: 'capture:state', sharing: true });
		this.post({ type: 'look:allow', allowed: this.lookAllowed });
	}

	toggleShare() {
		if (this.sharing) this.stopShare();
		else void this.startShare();
	}

	private async startShare() {
		const { box } = this;
		if (this.asking || !box || !this.lookAllowed || this.status !== 'connected') return;
		const turn = ++this.shareTurn;
		this.asking = true;
		this.error = '';
		try {
			const share = await TabShare.start(box, () => {
				if (turn === this.shareTurn) this.stopShare();
			});
			if (turn !== this.shareTurn || !share.live) {
				share.stop();
				return;
			}
			this.share = share;
			this.sharing = true;
			this.post({ type: 'capture:state', sharing: true });
		} catch (err) {
			const dismissed = (err as Error).name === 'NotAllowedError';
			if (turn === this.shareTurn && !dismissed) this.error = (err as Error).message;
		} finally {
			this.asking = false;
		}
	}

	private stopShare() {
		this.shareTurn++;
		this.share?.stop();
		this.share = null;
		if (!this.sharing) return;
		this.sharing = false;
		this.post({ type: 'capture:state', sharing: false });
	}

	private async sendFrame(requestId: string) {
		const { share, frame } = this;
		if (!share || !frame) {
			this.post({ type: 'capture:frame', requestId, error: 'the tab is not shared' });
			return;
		}
		try {
			const png = await share.grab();
			if (this.share !== share || this.frame !== frame) return;
			this.post({ type: 'capture:frame', requestId, png }, [png]);
		} catch (err) {
			this.post({ type: 'capture:frame', requestId, error: (err as Error).message });
		}
	}

	/** Flip the consent switch: remembered, and told to the framed picker at once. */
	setLookAllowed(allowed: boolean) {
		this.lookAllowed = allowed;
		writeLookAllowed(allowed);
		if (!allowed) this.stopShare();
		this.post({ type: 'look:allow', allowed });
	}

	private noteLook(msg: { kind: string; selector?: string }) {
		this.looks++;
		this.lookNotice = lookNoticeText(msg);
		if (this.noticeTimer) clearTimeout(this.noticeTimer);
		this.noticeTimer = setTimeout(() => {
			this.lookNotice = '';
			this.noticeTimer = null;
		}, LOOK_NOTICE_MS);
	}

	post(msg: ParentPayload, transfer?: Transferable[]) {
		const origin = this.origin;
		const win = this.frame?.contentWindow;
		if (!origin || !win) return;
		const data = { ...msg, yubi: YUBI };
		if (transfer) win.postMessage(data, origin, transfer);
		else win.postMessage($state.snapshot(data), origin);
	}

	togglePick() {
		if (this.status !== 'connected') return;
		this.post({ type: this.picking ? 'pick:stop' : 'pick:start' });
	}

	toggleRuler() {
		if (this.status !== 'connected') return;
		this.post({ type: 'ruler:set', on: !this.ruler, grid: this.grid });
	}

	/** Grid size for ruler mode; sent at once when the ruler is on. */
	setGrid(grid: number) {
		this.grid = grid > 0 ? grid : 0;
		if (this.ruler) this.post({ type: 'ruler:set', on: true, grid: this.grid });
	}

	onMessage(e: MessageEvent) {
		if (!isTrustedEvent(e, this.frame, this.origin)) return;
		const msg = parseChildMessage(e.data);
		if (!msg) return;
		if (this.status !== 'connected') {
			this.status = 'connected';
			if (msg.type !== 'route') this.greet();
		}
		switch (msg.type) {
			case 'pick:state':
				this.picking = msg.picking;
				break;
			case 'route':
				this.route = msg.route;
				this.greet();
				break;
			case 'pick:cancel':
				this.picking = false;
				break;
			case 'ruler:state':
				this.ruler = msg.on;
				break;
			case 'pin:open':
				this.composer.focus();
				break;
			case 'pick:selected':
				this.route = msg.route;
				this.insertSelection(msg);
				break;
			case 'pick:hover':
				break;
			case 'look:served':
				this.noteLook(msg);
				break;
			case 'agent:navigated':
				this.route = msg.to;
				this.note({ kind: 'navigated', text: m.agentNavigated(msg.from, msg.to) });
				break;
			case 'agent:showed':
				this.note({ kind: 'showed', text: m.agentShowed(msg.label), id: msg.id });
				break;
			case 'hmr':
				this.hmr = msg.status;
				break;
			case 'capture:request':
				void this.sendFrame(msg.requestId);
				break;
		}
	}

	private insertSelection(msg: Selected) {
		const first = msg.targets[0];
		if (!first) return;
		const id = this.pins.length + 1;
		this.composer.insertText(formatContextBlock(msg, id));
		this.pins = [...this.pins, { id, selector: first.selector }];
		this.post({ type: 'pick:clear', id });
		this.post({ type: 'pins:set', pins: this.pins });
	}
}
