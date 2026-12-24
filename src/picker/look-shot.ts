import type { LookArgs, LookContext, LookHandler } from './look.ts';
import { resolveOne } from './look-dom.ts';
import { liveShot } from './look-live.ts';
import { checkSize, hideOverlays, NARROW } from './shot-output.ts';

export const RASTER_PATH = '/__yubi/raster.js';

export const DEFAULT_SHOT_BUDGET_MS = 45_000;
const LIVE_TIMEOUT_MS = 8_000;

export const RASTER_WARNING =
	'raster shot: cross-origin images without CORS, <video>, some filters/backdrop-filter and canvases tainted by cross-origin content render blank or wrong';

export type ShotResult =
	| {
			png: string;
			/** `tab`: real pixels of the shared tab; absent or `raster`: rendered from the DOM. */
			source?: 'tab' | 'raster';
			width: number;
			height: number;
			scale: number;
			dpr: number;
			selector?: string;
			warnings: string[];
	  }
	| { error: string; matches: { count: number; first: string[] } };

type Raster = {
	domToPng(node: Node, options?: Record<string, unknown>): Promise<string>;
};

let raster: Promise<Raster> | null = null;

/** The DOM-to-canvas renderer, fetched from the proxy on the first shot only. */
const loadRaster = (win: Window) => {
	if (!raster) {
		const url = `${win.location.origin}${RASTER_PATH}`;
		raster = (import(url) as Promise<Raster>).catch((err) => {
			raster = null;
			throw new Error(`the raster renderer could not be loaded: ${(err as Error).message}`);
		});
	}
	return raster;
};

/** Keeps the boxes of elements wholly below or right of the viewport but skips what is inside
 *  them, so the cost of a viewport shot follows what is visible rather than the page length. */
export function viewportFilter(win: Window, root: Element) {
	const offscreen = new WeakMap<Element, boolean>();
	const below = (el: Element) => {
		let known = offscreen.get(el);
		if (known === undefined) {
			const r = el.getBoundingClientRect();
			const sized = r.width > 0 || r.height > 0;
			known = sized && (r.top >= win.innerHeight || r.left >= win.innerWidth);
			offscreen.set(el, known);
		}
		return known;
	};
	return (node: Node) => {
		if (root.contains(node)) return false;
		const parent = node.parentElement;
		return !parent || !below(parent);
	};
}

/** Cloning is one long task: about this many nodes keep the tab frozen for seconds. */
export const MAX_SHOT_NODES = 20_000;

function countNodes(doc: Document, target: Element, keep: (node: Node) => boolean): number {
	const walker = doc.createTreeWalker(target, 0x1 | 0x4, (node) => (keep(node) ? 1 : 2));
	let count = 1;
	while (count <= MAX_SHOT_NODES && walker.nextNode()) count++;
	return count;
}

const STUCK = 'data-yubi-stuck';

/** Marks each sticky element with how far scrolling has moved it from its place in the flow: the
 *  clone is not scrolled, so it would fall back there. Returns the clean-up. */
function markStuck(doc: Document, win: Window): () => void {
	const marked: Element[] = [];
	for (const el of doc.querySelectorAll<HTMLElement>('body *')) {
		if (!el.style || win.getComputedStyle(el).position !== 'sticky') continue;
		const now = el.getBoundingClientRect();
		const before = el.getAttribute('style');
		el.style.setProperty('position', 'static', 'important');
		const flow = el.getBoundingClientRect();
		if (before === null) el.removeAttribute('style');
		else el.setAttribute('style', before);
		el.setAttribute(STUCK, `${now.left - flow.left} ${now.top - flow.top}`);
		marked.push(el);
	}
	return () => {
		for (const el of marked) el.removeAttribute(STUCK);
	};
}

function pin(cloned: Node) {
	const stuck = (cloned as Partial<Element>).getAttribute?.(STUCK);
	if (!stuck) return;
	const [left, top] = stuck.split(' ');
	const { style } = cloned as HTMLElement;
	for (const [name, value] of [
		['position', 'relative'],
		['left', `${left}px`],
		['top', `${top}px`],
		['right', 'auto'],
		['bottom', 'auto'],
	] as const)
		style.setProperty(name, value, 'important');
}

const overBudget = (ms: number) =>
	new Error(`the shot did not finish within ${Math.round(ms / 1000)}s (time budget); ${NARROW}`);

function withBudget<T>(job: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(overBudget(ms)), ms);
	});
	return Promise.race([job, late]).finally(() => clearTimeout(timer));
}

const rasterShot = async (args: LookArgs, { doc, win, root }: LookContext) => {
	const scale = typeof args.scale === 'number' && args.scale > 0 ? args.scale : 1;
	const selector = typeof args.selector === 'string' && args.selector ? args.selector : undefined;
	const budget =
		typeof args.budget === 'number' && args.budget > 0 ? args.budget : DEFAULT_SHOT_BUDGET_MS;
	let target: Element = doc.documentElement;
	if (selector) {
		const found = resolveOne(doc, selector, root);
		if ('error' in found) return found satisfies ShotResult;
		target = found.el;
	}
	const { domToPng } = await loadRaster(win);
	const filter = selector ? (node: Node) => !root.contains(node) : viewportFilter(win, root);
	const bg = win.getComputedStyle(doc.body).backgroundColor;
	const backgroundColor = !bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent' ? '#ffffff' : bg;
	const viewport = { width: win.innerWidth, height: win.innerHeight };
	const nodes = countNodes(doc, target, filter);
	if (nodes > MAX_SHOT_NODES)
		throw new Error(`more than ${MAX_SHOT_NODES} nodes to draw; ${NARROW}`);
	const deadline = Date.now() + budget;
	const onCloneEachNode = (cloned: Node) => {
		if (Date.now() > deadline) throw overBudget(budget);
		pin(cloned);
	};
	const shared = { scale, filter, backgroundColor, onCloneEachNode };
	const options: Record<string, unknown> = selector
		? shared
		: {
				...shared,
				width: viewport.width,
				height: viewport.height,
				style: {
					// What only a real page root does: contain absolute elements and its children's margins.
					position: 'relative',
					display: 'flow-root',
					marginLeft: `${-win.scrollX}px`,
					marginTop: `${-win.scrollY}px`,
				},
			};
	const unhide = hideOverlays(root);
	const unmark = selector ? () => {} : markStuck(doc, win);
	const job = domToPng(target, options).finally(() => {
		unmark();
		unhide();
	});
	const png = checkSize(await withBudget(job, budget));
	const rect = selector ? target.getBoundingClientRect() : viewport;
	return {
		png,
		source: 'raster',
		width: Math.round(rect.width * scale),
		height: Math.round(rect.height * scale),
		scale,
		dpr: win.devicePixelRatio,
		selector,
		warnings: [RASTER_WARNING],
	} satisfies ShotResult;
};

/** The shared tab's own pixels when the pane shares it, else the DOM raster. A given `scale` asks
 *  for a re-render, which only the raster can do. */
export const lookShot: LookHandler = async (args, ctx) => {
	const budget =
		typeof args.budget === 'number' && args.budget > 0 ? args.budget : DEFAULT_SHOT_BUDGET_MS;
	const timeout = Math.min(LIVE_TIMEOUT_MS, budget / 2);
	if (args.live === true) return liveShot(args, ctx, timeout);
	if (!ctx.capture?.sharing || args.raster === true || typeof args.scale === 'number')
		return rasterShot(args, ctx);
	const started = Date.now();
	try {
		return await liveShot(args, ctx, timeout);
	} catch (err) {
		const left = Math.max(1, budget - (Date.now() - started));
		const shot = await rasterShot({ ...args, budget: left }, ctx);
		if ('error' in shot) return shot;
		const warning = `not a live capture: ${(err as Error).message}`;
		return { ...shot, warnings: [warning, ...shot.warnings] } satisfies ShotResult;
	}
};
