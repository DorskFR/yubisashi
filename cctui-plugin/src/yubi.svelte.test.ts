// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PREVIEWS_DISABLED, type Preview } from './previews.ts';
import {
	ACTIVITY_MAX,
	GRID_SIZES,
	LOOK_ALLOWED_KEY,
	LOOK_NOTICE_MS,
	readLookAllowed,
	relativePath,
	START_POLL_MS,
	START_PROMPT,
	START_TIMEOUT_MS,
	shouldAutoStart,
	YubiController,
} from './yubi.svelte.ts';

const PREVIEW: Preview = {
	id: 'abc123',
	port: 4780,
	url: 'https://cctui-pv-abc123.example.com/',
	opened_at: '2026-09-26T10:00:00Z',
};
const OLDER: Preview = {
	id: 'old000',
	port: 3000,
	url: 'https://cctui-pv-old000.example.com/',
	opened_at: '2026-09-25T10:00:00Z',
};

function mockApi(previews: Preview[]) {
	const calls: string[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: string, init?: RequestInit) => {
			calls.push(`${init?.method ?? 'GET'} ${input}`);
			if (input.endsWith('/ticket')) return Response.json({ ticket: `t-${calls.length}` });
			return Response.json(previews);
		}),
	);
	return calls;
}

function mockDisabled() {
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => Response.json({ error: PREVIEWS_DISABLED }, { status: 503 })),
	);
}

afterEach(() => vi.unstubAllGlobals());

const TARGET = {
	tag: 'h1',
	selector: 'body > h1',
	text: 'Kit fixture',
	html: '<h1>Kit fixture</h1>',
	attrs: {},
	rect: { x: 0, y: 0, width: 10, height: 10 },
	source: { file: 'src/routes/+page.svelte', line: 5, column: 0 },
	stack: [],
};

async function connected() {
	mockApi([PREVIEW]);
	const composer = { insertText: vi.fn(), addFiles: vi.fn(), focus: vi.fn() };
	const ctl = new YubiController({ id: 's', machine_id: 'm', working_dir: '/w' }, composer);
	await ctl.refresh();
	const contentWindow = { postMessage: vi.fn() };
	ctl.frame = { contentWindow } as unknown as HTMLIFrameElement;
	const deliver = (data: unknown) =>
		ctl.onMessage({
			source: contentWindow,
			origin: 'https://cctui-pv-abc123.example.com',
			data,
		} as unknown as MessageEvent);
	return { ctl, composer, contentWindow, deliver };
}

describe('YubiController.refresh', () => {
	it('frames the newest preview through a fresh ticket', async () => {
		const calls = mockApi([OLDER, PREVIEW]);
		const ctl = new YubiController(
			{ id: 's', machine_id: 'm', working_dir: '/w' },
			{ insertText: vi.fn(), addFiles: vi.fn(), focus: vi.fn() },
		);
		await ctl.refresh();
		expect(ctl.selected?.id).toBe('abc123');
		expect(ctl.url).toBe('https://cctui-pv-abc123.example.com/__cctui/auth?ticket=t-2');
		expect(ctl.origin).toBe('https://cctui-pv-abc123.example.com');
		expect(ctl.status).toBe('loading');
		expect(calls).toEqual([
			'GET /api/v1/sessions/s/previews',
			'POST /api/v1/sessions/s/previews/abc123/ticket',
		]);

		await ctl.refresh('https://cctui-pv-abc123.example.com/');
		expect(calls).toHaveLength(3);
		await ctl.select('old000');
		expect(ctl.selected?.id).toBe('old000');
		expect(ctl.url).toMatch(/ticket=t-4$/);
		await ctl.reload();
		expect(calls.at(-2)).toBe('GET /api/v1/sessions/s/previews');
		expect(ctl.url).toMatch(/ticket=t-6$/);
	});

	it('clears the frame when no preview is left and surfaces API errors', async () => {
		const ctl = new YubiController(
			{ id: 's', machine_id: 'm', working_dir: '/w' },
			{ insertText: vi.fn(), addFiles: vi.fn(), focus: vi.fn() },
		);
		mockApi([]);
		await ctl.refresh();
		expect(ctl.selected).toBeNull();
		expect(ctl.url).toBe('');
		expect(ctl.status).toBe('idle');
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('', { status: 401 })),
		);
		await ctl.refresh();
		expect(ctl.error).toBe('previews: 401');
	});
});

describe('relativePath', () => {
	it('keeps typed addresses relative to the framed origin', () => {
		expect(relativePath('')).toBe('/');
		expect(relativePath('  /sessions ')).toBe('/sessions');
		expect(relativePath('sessions?tab=1#top')).toBe('/sessions?tab=1#top');
		expect(relativePath('https://evil.example/steal?x=1')).toBe('/steal?x=1');
		expect(relativePath('//evil.example/steal')).toBe('/steal');
	});

	it('rejects non-http schemes', () => {
		expect(relativePath('javascript:alert(1)')).toBeNull();
		expect(relativePath('data:text/html,hi')).toBeNull();
	});
});

describe('YubiController.navigate', () => {
	it('moves the frame to the path on the preview origin and drops picking', async () => {
		const { ctl, contentWindow } = await connected();
		const hrefs: string[] = [];
		(contentWindow as { location?: unknown }).location = {
			set href(v: string) {
				hrefs.push(v);
			},
		};
		ctl.picking = true;
		ctl.navigate('https://evil.example/sessions?tab=1');
		expect(hrefs).toEqual(['https://cctui-pv-abc123.example.com/sessions?tab=1']);
		expect(ctl.route).toBe('/sessions?tab=1');
		expect(ctl.picking).toBe(false);
		ctl.navigate('javascript:alert(1)');
		expect(hrefs).toHaveLength(1);
	});
});

describe('agent activity and hot reload', () => {
	it('lists agent navigations and highlights newest first, and moves the address field', async () => {
		const { ctl, deliver } = await connected();
		deliver({ yubi: 1, type: 'agent:navigated', from: '/a', to: '/b' });
		expect(ctl.route).toBe('/b');
		deliver({ yubi: 1, type: 'agent:showed', id: 2, label: 'the retry button' });
		expect(ctl.activity.map((a) => a.text)).toEqual([
			'Agent showed: the retry button',
			'Agent navigated: /a → /b',
		]);
		expect(ctl.activity[0]).toMatchObject({ kind: 'showed', id: 2 });
		for (let i = 0; i < ACTIVITY_MAX + 5; i++)
			deliver({ yubi: 1, type: 'agent:navigated', from: '/', to: `/${i}` });
		expect(ctl.activity).toHaveLength(ACTIVITY_MAX);
	});

	it('asks the picker to scroll back to a highlight', async () => {
		const { ctl, contentWindow } = await connected();
		ctl.focusShow(3);
		expect(contentWindow.postMessage.mock.calls.at(-1)?.[0]).toEqual({
			yubi: 1,
			type: 'show:focus',
			id: 3,
		});
	});

	it('tracks the hot-reload socket and reloads the frame where it is', async () => {
		const { ctl, contentWindow, deliver } = await connected();
		const hrefs: string[] = [];
		(contentWindow as { location?: unknown }).location = {
			set href(v: string) {
				hrefs.push(v);
			},
		};
		deliver({ yubi: 1, type: 'route', route: '/sessions' });
		deliver({ yubi: 1, type: 'hmr', status: 'connected' });
		expect(ctl.hmr).toBe('connected');
		deliver({ yubi: 1, type: 'hmr', status: 'lost' });
		expect(ctl.hmr).toBe('lost');
		deliver({ yubi: 1, type: 'hmr', status: 'weird' });
		expect(ctl.hmr).toBe('lost');
		ctl.reloadFrame();
		expect(hrefs).toEqual(['https://cctui-pv-abc123.example.com/sessions']);
		expect(ctl.hmr).toBeNull();
	});
});

describe('YubiController.post', () => {
	it('posts plain structured-cloneable objects, never a $state proxy', async () => {
		const { ctl, composer, contentWindow, deliver } = await connected();
		deliver({
			yubi: 1,
			type: 'pick:selected',
			targets: [TARGET],
			route: '/',
			viewport: { width: 1, height: 1 },
		});

		expect(composer.insertText).toHaveBeenCalledTimes(1);
		expect(ctl.pins).toEqual([{ id: 1, selector: 'body > h1' }]);
		const posted = contentWindow.postMessage.mock.calls.map(([data, origin]) => {
			expect(origin).toBe('https://cctui-pv-abc123.example.com');
			expect(() => structuredClone(data)).not.toThrow();
			return data;
		});
		expect(posted).toEqual([
			{ yubi: 1, type: 'look:allow', allowed: true },
			{ yubi: 1, type: 'pick:clear', id: 1 },
			{ yubi: 1, type: 'pins:set', pins: [{ id: 1, selector: 'body > h1' }] },
		]);
	});
});

describe('shouldAutoStart', () => {
	const base = {
		previews: 0,
		error: '',
		canSend: true,
		sent: false,
		boot: 'idle' as const,
		disabled: false,
	};
	it('asks only when the host can send, nothing is listed, and nothing was asked yet', () => {
		expect(shouldAutoStart(base)).toBe(true);
		expect(shouldAutoStart({ ...base, previews: 1 })).toBe(false);
		expect(shouldAutoStart({ ...base, canSend: false })).toBe(false);
		expect(shouldAutoStart({ ...base, sent: true })).toBe(false);
		expect(shouldAutoStart({ ...base, boot: 'pending' })).toBe(false);
		expect(shouldAutoStart({ ...base, error: 'previews: 500' })).toBe(false);
		expect(shouldAutoStart({ ...base, disabled: true })).toBe(false);
	});
});

describe('YubiController.open', () => {
	const session = { id: 's', machine_id: 'm', working_dir: '/w' };
	const bridge = () => ({ insertText: vi.fn(), addFiles: vi.fn(), focus: vi.fn(), send: vi.fn() });
	afterEach(() => vi.useRealTimers());

	it('sends the start prompt once when no preview exists and polls', async () => {
		vi.useFakeTimers();
		const composer = bridge();
		const ctl = new YubiController(session, composer);
		const calls = mockApi([]);
		await ctl.open();
		expect(composer.send).toHaveBeenCalledExactlyOnceWith(START_PROMPT);
		expect(ctl.boot).toBe('pending');
		await ctl.open();
		expect(composer.send).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(START_POLL_MS);
		expect(calls.filter((c) => c.endsWith('/previews'))).toHaveLength(3);
		ctl.destroy();
	});

	it('frames the preview that appears while polling', async () => {
		vi.useFakeTimers();
		const composer = bridge();
		const ctl = new YubiController(session, composer);
		const previews: Preview[] = [];
		mockApi(previews);
		await ctl.open();
		await vi.advanceTimersByTimeAsync(START_POLL_MS);
		expect(ctl.selected).toBeNull();
		previews.push(PREVIEW);
		await vi.advanceTimersByTimeAsync(START_POLL_MS);
		expect(ctl.boot).toBe('idle');
		expect(ctl.selected?.id).toBe('abc123');
		expect(ctl.url).toContain('https://cctui-pv-abc123.example.com/__cctui/auth?ticket=');
		await vi.advanceTimersByTimeAsync(START_POLL_MS * 3);
		expect(composer.send).toHaveBeenCalledTimes(1);
	});

	it('times out after three minutes and lets a retry send again', async () => {
		vi.useFakeTimers();
		const composer = bridge();
		const ctl = new YubiController(session, composer);
		mockApi([]);
		await ctl.open();
		await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS + START_POLL_MS);
		expect(ctl.boot).toBe('timeout');
		ctl.startServer();
		expect(composer.send).toHaveBeenCalledTimes(2);
		expect(ctl.boot).toBe('pending');
		ctl.destroy();
	});

	it('sends nothing when a preview already exists', async () => {
		const composer = bridge();
		const ctl = new YubiController(session, composer);
		mockApi([PREVIEW]);
		await ctl.open();
		expect(composer.send).not.toHaveBeenCalled();
		expect(ctl.boot).toBe('idle');
		expect(ctl.selected?.id).toBe('abc123');
	});

	it('shows the disabled refusal instead of waiting when previews are off', async () => {
		vi.useFakeTimers();
		const composer = bridge();
		const ctl = new YubiController(session, composer);
		mockDisabled();
		await ctl.open();
		expect(ctl.disabled).toBe(true);
		expect(ctl.error).toBe(PREVIEWS_DISABLED);
		expect(composer.send).not.toHaveBeenCalled();
		expect(ctl.boot).toBe('idle');
		await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS + START_POLL_MS);
		expect(ctl.boot).toBe('idle');
		ctl.startServer();
		expect(composer.send).not.toHaveBeenCalled();
	});

	it('stops a pending start as soon as previews turn off', async () => {
		vi.useFakeTimers();
		const composer = bridge();
		const ctl = new YubiController(session, composer);
		mockApi([]);
		await ctl.open();
		expect(ctl.boot).toBe('pending');
		mockDisabled();
		await vi.advanceTimersByTimeAsync(START_POLL_MS);
		expect(ctl.boot).toBe('idle');
		expect(ctl.disabled).toBe(true);
		expect(ctl.error).toBe(PREVIEWS_DISABLED);
		const before = composer.send.mock.calls.length;
		await vi.advanceTimersByTimeAsync(START_POLL_MS * 5);
		expect(composer.send.mock.calls).toHaveLength(before);
	});

	it('clears the disabled state once previews come back', async () => {
		const ctl = new YubiController(session, bridge());
		mockDisabled();
		await ctl.refresh();
		expect(ctl.disabled).toBe(true);
		mockApi([PREVIEW]);
		await ctl.refresh();
		expect(ctl.disabled).toBe(false);
		expect(ctl.error).toBe('');
		expect(ctl.selected?.id).toBe('abc123');
	});

	it('falls back to the plain empty state on hosts without send', async () => {
		const ctl = new YubiController(session, {
			insertText: vi.fn(),
			addFiles: vi.fn(),
			focus: vi.fn(),
		});
		mockApi([]);
		await ctl.open();
		expect(ctl.boot).toBe('idle');
		expect(ctl.selected).toBeNull();
	});
});

describe('look consent', () => {
	afterEach(() => {
		vi.useRealTimers();
		localStorage.removeItem(LOOK_ALLOWED_KEY);
	});

	it('is on by default and remembered per user', () => {
		expect(readLookAllowed(null)).toBe(true);
		expect(readLookAllowed({ getItem: () => null, setItem() {} })).toBe(true);
		expect(readLookAllowed({ getItem: () => 'false', setItem() {} })).toBe(false);
		expect(readLookAllowed({ getItem: () => 'true', setItem() {} })).toBe(true);
	});

	it('tells the picker the consent on load and on every change, and persists it', async () => {
		const { ctl, contentWindow, deliver } = await connected();
		expect(ctl.lookAllowed).toBe(true);
		ctl.onFrameLoad();
		expect(contentWindow.postMessage.mock.calls.at(-1)?.[0]).toEqual({
			yubi: 1,
			type: 'look:allow',
			allowed: true,
		});
		ctl.setLookAllowed(false);
		expect(ctl.lookAllowed).toBe(false);
		expect(localStorage.getItem(LOOK_ALLOWED_KEY)).toBe('false');
		expect(contentWindow.postMessage.mock.calls.at(-1)?.[0]).toEqual({
			yubi: 1,
			type: 'look:allow',
			allowed: false,
		});
		const before = contentWindow.postMessage.mock.calls.length;
		deliver({ yubi: 1, type: 'route', route: '/' });
		expect(contentWindow.postMessage.mock.calls.length).toBe(before + 1);
		expect(contentWindow.postMessage.mock.calls.at(-1)?.[0]).toEqual({
			yubi: 1,
			type: 'look:allow',
			allowed: false,
		});
		deliver({ yubi: 1, type: 'route', route: '/again' });
		expect(contentWindow.postMessage.mock.calls.length).toBe(before + 2);
		expect(contentWindow.postMessage.mock.calls.at(-1)?.[0]).toEqual({
			yubi: 1,
			type: 'look:allow',
			allowed: false,
		});

		localStorage.setItem(LOOK_ALLOWED_KEY, 'false');
		const later = new YubiController(
			{ id: 's', machine_id: 'm', working_dir: '/w' },
			{ insertText: vi.fn(), addFiles: vi.fn(), focus: vi.fn() },
		);
		expect(later.lookAllowed).toBe(false);
	});

	it('counts every served look and shows a short notice', async () => {
		vi.useFakeTimers();
		const { ctl, deliver } = await connected();
		deliver({ yubi: 1, type: 'look:served', kind: 'styles', selector: '.card > h2' });
		expect(ctl.looks).toBe(1);
		expect(ctl.lookNotice).toBe('Agent looked: styles `.card > h2`');
		deliver({ yubi: 1, type: 'look:served', kind: 'page' });
		expect(ctl.looks).toBe(2);
		expect(ctl.lookNotice).toBe('Agent looked: page');
		await vi.advanceTimersByTimeAsync(LOOK_NOTICE_MS);
		expect(ctl.lookNotice).toBe('');
		expect(ctl.looks).toBe(2);
		ctl.destroy();
	});
});

describe('ruler mode', () => {
	it('toggles through the picker, follows ruler:state and sends the grid', async () => {
		const { ctl, contentWindow, deliver } = await connected();
		ctl.toggleRuler();
		expect(contentWindow.postMessage.mock.calls).toHaveLength(0);
		deliver({ yubi: 1, type: 'route', route: '/' });
		ctl.toggleRuler();
		expect(contentWindow.postMessage.mock.calls.at(-1)?.[0]).toEqual({
			yubi: 1,
			type: 'ruler:set',
			on: true,
			grid: 0,
		});
		expect(ctl.ruler).toBe(false);
		deliver({ yubi: 1, type: 'ruler:state', on: true });
		expect(ctl.ruler).toBe(true);
		ctl.setGrid(GRID_SIZES[2]);
		expect(ctl.grid).toBe(8);
		expect(contentWindow.postMessage.mock.calls.at(-1)?.[0]).toEqual({
			yubi: 1,
			type: 'ruler:set',
			on: true,
			grid: 8,
		});
		ctl.toggleRuler();
		expect(contentWindow.postMessage.mock.calls.at(-1)?.[0]).toEqual({
			yubi: 1,
			type: 'ruler:set',
			on: false,
			grid: 8,
		});
		deliver({ yubi: 1, type: 'ruler:state', on: false });
		expect(ctl.ruler).toBe(false);
	});

	it('a comment made in ruler mode carries the measurement block into the composer', async () => {
		const { ctl, composer, deliver } = await connected();
		deliver({ yubi: 1, type: 'ruler:state', on: true });
		deliver({
			yubi: 1,
			type: 'pick:selected',
			targets: [TARGET, { ...TARGET, selector: 'body > p', tag: 'p' }],
			route: '/',
			viewport: { width: 1000, height: 700 },
			measure: {
				a: { x: 600, y: 100, width: 100, height: 40 },
				b: { x: 618, y: 180, width: 60, height: 30 },
			},
		});
		expect(composer.insertText).toHaveBeenCalledTimes(1);
		const text = composer.insertText.mock.calls[0]?.[0] as string;
		expect(text.startsWith('[yubisashi #1] on / (viewport 1000x700)')).toBe(true);
		expect(text).toContain('measure (ruler):');
		expect(text).toContain('  A <h1> src/routes/+page.svelte:5: 100x40 at 600,100');
		expect(text).toContain('  B <p> src/routes/+page.svelte:5: 60x30 at 618,180');
		expect(text).toContain('  vertical: 40px gap (A bottom → B top)');
		expect(text).toContain('  near miss: centre x A=650 B=648 (2px off)');
		expect(ctl.pins).toEqual([{ id: 1, selector: 'body > h1' }]);
	});
});
