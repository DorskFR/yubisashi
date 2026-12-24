// @vitest-environment happy-dom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cropRect, SHARE_OPTIONS } from './capture.ts';
import { messages as m } from './messages.ts';
import type { Preview } from './previews.ts';
import YubisashiPane from './YubisashiPane.svelte';
import { LOOK_ALLOWED_KEY, YubiController } from './yubi.svelte.ts';

describe('cropRect', () => {
	const page = { width: 1200, height: 800 };
	const frame = { x: 300, y: 40, width: 600, height: 700 };

	it('maps the frame to image pixels at the capture scale', () => {
		expect(cropRect(page, page, frame)).toEqual(frame);
		expect(cropRect({ width: 2400, height: 1600 }, page, frame)).toEqual({
			x: 600,
			y: 80,
			width: 1200,
			height: 1400,
		});
	});

	it('rounds edges, so neighbouring boxes neither overlap nor leave a gap', () => {
		const image = { width: 1500, height: 1000 };
		const left = cropRect(image, page, { x: 0, y: 0, width: 100.3, height: 10 });
		const right = cropRect(image, page, { x: 100.3, y: 0, width: 50, height: 10 });
		expect((left?.x ?? 0) + (left?.width ?? 0)).toBe(right?.x);
	});

	it('stays inside the image and refuses what is out of view', () => {
		expect(cropRect(page, page, { x: -50, y: 700, width: 200, height: 400 })).toEqual({
			x: 0,
			y: 700,
			width: 150,
			height: 100,
		});
		expect(cropRect(page, page, { x: 1300, y: 0, width: 10, height: 10 })).toBeNull();
		expect(cropRect(page, { width: 0, height: 0 }, frame)).toBeNull();
	});
});

const ORIGIN = 'https://cctui-pv-abc123.example.com';
const previews: Preview[] = ['abc123', 'old000'].map((id, i) => ({
	id,
	port: 4780 + i,
	url: `https://cctui-pv-${id}.example.com/`,
	opened_at: `2026-09-2${6 - i}T10:00:00Z`,
}));

class FakeTrack extends EventTarget {
	readyState = 'live';
	surface = 'browser';
	stop = vi.fn(() => {
		this.readyState = 'ended';
	});
	cropTo = vi.fn(async (_target: unknown) => {});
	getSettings = () => ({ displaySurface: this.surface });
}

const settle = async () => {
	for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

let track: FakeTrack;
let ask: ReturnType<typeof vi.fn>;
const PNG = new Uint8Array([1, 2, 3]);

beforeEach(() => {
	track = new FakeTrack();
	ask = vi.fn(async () => ({ getVideoTracks: () => [track] }));
	vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: ask } });
	vi.stubGlobal('CropTarget', { fromElement: vi.fn(async (el: Element) => ({ el })) });
	vi.stubGlobal('MediaStream', class {});
	vi.stubGlobal('createImageBitmap', async () => ({ width: 600, height: 400, close() {} }));
	vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
	vi.spyOn(HTMLMediaElement.prototype, 'srcObject', 'set').mockImplementation(() => {});
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: string) =>
			input.endsWith('/ticket') ? Response.json({ ticket: 't' }) : Response.json(previews),
		),
	);
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
	vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => cb(new Blob([PNG])));
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	localStorage.removeItem(LOOK_ALLOWED_KEY);
	document.body.innerHTML = '';
});

async function connected() {
	const ctl = new YubiController(
		{ id: 's', machine_id: 'm', working_dir: '/w' },
		{ insertText: vi.fn(), addFiles: vi.fn(), focus: vi.fn() },
	);
	await ctl.refresh();
	const contentWindow = { postMessage: vi.fn() };
	ctl.frame = { contentWindow } as unknown as HTMLIFrameElement;
	ctl.box = document.createElement('div');
	const deliver = (data: object, from: { source?: unknown; origin?: string } = {}) =>
		ctl.onMessage({
			source: contentWindow,
			origin: ORIGIN,
			...from,
			data: { yubi: 1, ...data },
		} as unknown as MessageEvent);
	deliver({ type: 'route', route: '/' });
	const posted = (type: string) =>
		contentWindow.postMessage.mock.calls.filter(([data]) => data.type === type);
	return { ctl, deliver, posted, post: contentWindow.postMessage };
}

async function sharing() {
	const pane = await connected();
	pane.ctl.toggleShare();
	await settle();
	expect(pane.ctl.sharing).toBe(true);
	return pane;
}

describe('sharing the tab', () => {
	it('asks for this tab only on the toggle, crops to the frame and tells the picker', async () => {
		const { ctl, deliver, posted } = await connected();
		ctl.onFrameLoad();
		deliver({ type: 'capture:request', requestId: '1' });
		await settle();
		expect(ask).not.toHaveBeenCalled();
		expect(posted('capture:state')).toEqual([]);
		ctl.toggleShare();
		expect(ask).toHaveBeenCalledExactlyOnceWith(SHARE_OPTIONS);
		await settle();
		expect(track.cropTo).toHaveBeenCalledExactlyOnceWith({ el: ctl.box });
		expect(posted('capture:state').map(([d]) => d.sharing)).toEqual([true]);
		ctl.toggleShare();
		expect(track.stop).toHaveBeenCalledOnce();
		expect(posted('capture:state').map(([d]) => d.sharing)).toEqual([true, false]);
	});

	it('tells a newly loaded page about the share before the consent', async () => {
		const { deliver, posted, post } = await sharing();
		const before = posted('capture:state').length;
		deliver({ type: 'route', route: '/next' });
		expect(posted('capture:state')).toHaveLength(before + 1);
		const types = post.mock.calls.map(([d]) => d.type);
		expect(types.slice(-2)).toEqual(['capture:state', 'look:allow']);
	});

	it.each([
		['the pane goes away', (c: YubiController) => c.destroy()],
		['another preview is framed', (c: YubiController) => void c.select('old000')],
		['looking is switched off', (c: YubiController) => c.setLookAllowed(false)],
		[
			'the browser ends it',
			() => {
				track.readyState = 'ended';
				track.dispatchEvent(new Event('ended'));
			},
		],
	])('stops when %s', async (_why, end) => {
		const { ctl, deliver, posted } = await sharing();
		end(ctl);
		expect(ctl.sharing).toBe(false);
		expect(track.readyState).toBe('ended');
		deliver({ type: 'capture:request', requestId: '9' });
		await settle();
		expect(posted('capture:frame').some(([d]) => d.png)).toBe(false);
	});

	it('keeps sharing over a reload of the same preview without aiming anew', async () => {
		const { ctl, deliver, posted } = await sharing();
		await ctl.reload();
		expect(ctl.sharing).toBe(true);
		ctl.frame = { contentWindow: ctl.frame?.contentWindow } as HTMLIFrameElement;
		deliver({ type: 'capture:request', requestId: '2' });
		await settle();
		expect(track.cropTo).toHaveBeenCalledOnce();
		expect(posted('capture:frame')).toHaveLength(1);
	});

	it('drops a grant that arrives after the pane is gone', async () => {
		const { ctl } = await connected();
		ctl.toggleShare();
		ctl.destroy();
		await settle();
		expect(ctl.sharing).toBe(false);
		expect(track.stop).toHaveBeenCalled();
	});

	it('refuses a screen or window, and another tab', async () => {
		const { ctl, posted } = await connected();
		track.surface = 'monitor';
		ctl.toggleShare();
		await settle();
		expect(track.stop).toHaveBeenCalledOnce();
		expect(ctl.error).toBe(m.shareThisTabOnly);
		track = new FakeTrack();
		track.cropTo.mockRejectedValue(new Error('not this tab'));
		ctl.toggleShare();
		await settle();
		expect(track.stop).toHaveBeenCalledOnce();
		expect(ctl.error).toBe(m.shareThisTabOnly);
		expect(posted('capture:state')).toEqual([]);
	});

	it('says nothing when the user dismisses the prompt', async () => {
		const { ctl } = await connected();
		ask.mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'));
		ctl.toggleShare();
		await settle();
		expect(ctl.sharing).toBe(false);
		expect(ctl.error).toBe('');
	});
});

describe('handing out frames', () => {
	it('transfers a PNG to the framed origin, and only on its own request', async () => {
		const { deliver, posted } = await sharing();
		const request = { type: 'capture:request', requestId: '1' };
		deliver(request, { source: {} });
		deliver(request, { origin: 'https://evil.example' });
		await settle();
		expect(posted('capture:frame')).toEqual([]);
		deliver(request);
		await settle();
		const [[data, origin, transfer] = []] = posted('capture:frame');
		expect(data).toMatchObject({ yubi: 1, requestId: '1' });
		expect(new Uint8Array(data.png)).toEqual(PNG);
		expect(origin).toBe(ORIGIN);
		expect(transfer).toEqual([data.png]);
	});

	it('answers with the reason when nothing is shared', async () => {
		const { deliver, posted } = await connected();
		deliver({ type: 'capture:request', requestId: '1' });
		await settle();
		expect(posted('capture:frame').map(([d]) => d)).toEqual([
			{ yubi: 1, type: 'capture:frame', requestId: '1', error: 'the tab is not shared' },
		]);
	});
});

describe('the share button', () => {
	const q = (journey: string) =>
		document.querySelector<HTMLButtonElement>(`[data-journey="${journey}"]`);
	const render = async () => {
		const pane = mount(YubisashiPane, {
			target: document.body,
			props: {
				session: { id: 's', machine_id: 'm', working_dir: '/w' },
				composer: { insertText: vi.fn(), addFiles: vi.fn(), focus: vi.fn() },
				params: {},
				onclose: vi.fn(),
			},
		});
		await settle();
		flushSync();
		return pane;
	};

	it('is off until the picker connects, shows the indicator while sharing and stops on click', async () => {
		const pane = await render();
		expect(q('share')?.disabled).toBe(true);
		const source = { postMessage: vi.fn() };
		const iframe = document.querySelector('iframe') as HTMLIFrameElement;
		Object.defineProperty(iframe, 'contentWindow', { value: source });
		const data = { yubi: 1, type: 'route', route: '/' };
		const e = Object.assign(new Event('message'), { source, origin: ORIGIN, data });
		window.dispatchEvent(e);
		flushSync();
		expect(q('share')?.disabled).toBe(false);
		expect(q('share')?.getAttribute('aria-label')).toBe(m.share);
		expect(q('sharing')).toBeNull();
		q('share')?.click();
		await settle();
		flushSync();
		expect(q('sharing')?.textContent).toContain(m.sharing);
		expect(q('share')?.getAttribute('aria-label')).toBe(m.shareStop);
		q('share')?.click();
		flushSync();
		expect(track.readyState).toBe('ended');
		expect(q('sharing')).toBeNull();
		await unmount(pane);
	});

	it('is absent where the browser cannot capture a tab', async () => {
		vi.stubGlobal('navigator', {});
		const pane = await render();
		expect(q('share')).toBeNull();
		await unmount(pane);
	});
});
