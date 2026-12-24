import type { LookArgs, LookContext } from './look.ts';
import { resolveOne } from './look-dom.ts';
import type { ShotResult } from './look-shot.ts';
import { checkSize, hideOverlays } from './shot-output.ts';

export const NOT_SHARED =
	'the user is not sharing the tab: ask them to press "Share this tab with the agent" in the yubisashi pane';

const PAINT_TIMEOUT_MS = 500;

/** Resolves once the page has painted its current state; a hidden tab never paints, so not for long. */
const painted = (win: Window) =>
	new Promise<void>((resolve) => {
		const timer = win.setTimeout(resolve, PAINT_TIMEOUT_MS);
		win.requestAnimationFrame(() =>
			win.requestAnimationFrame(() => {
				win.clearTimeout(timer);
				resolve();
			}),
		);
	});

const toDataUrl = (blob: Blob) =>
	new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(new Error('the frame could not be read'));
		reader.readAsDataURL(blob);
	});

/** A frame of the shared tab, cut to the element when a selector is given. */
export async function liveShot(
	args: LookArgs,
	ctx: LookContext,
	timeoutMs: number,
): Promise<ShotResult> {
	const { doc, win, root, capture } = ctx;
	if (!capture?.sharing) throw new Error(NOT_SHARED);
	const selector = typeof args.selector === 'string' && args.selector ? args.selector : undefined;
	let target: Element | undefined;
	if (selector) {
		const found = resolveOne(doc, selector, root);
		if ('error' in found) return found;
		target = found.el;
	}
	const unhide = hideOverlays(root);
	let frame: ArrayBuffer;
	let rect: DOMRect | undefined;
	const viewport = { width: win.innerWidth, height: win.innerHeight };
	try {
		await painted(win);
		rect = target?.getBoundingClientRect();
		if (rect && !(rect.width > 0 && rect.height > 0))
			throw new Error('the element has no size on screen');
		if (
			rect &&
			(rect.left < -0.5 ||
				rect.top < -0.5 ||
				rect.right > viewport.width + 0.5 ||
				rect.bottom > viewport.height + 0.5)
		)
			throw new Error('the element is not entirely inside the viewport; scroll to it first');
		frame = await capture.grab(timeoutMs);
	} finally {
		unhide();
	}
	const blob = new Blob([frame], { type: 'image/png' });
	const image = await win.createImageBitmap(blob);
	// Video frames have even sides, so an odd one lost a pixel to cropping, not to scaling.
	const natural = Math.abs(image.width - viewport.width * win.devicePixelRatio) < 2;
	const scale = natural ? win.devicePixelRatio : image.width / viewport.width;
	const at = { x: 0, y: 0, width: image.width, height: image.height };
	let png: string;
	if (rect) {
		at.x = Math.max(0, Math.round(rect.left * scale));
		at.y = Math.max(0, Math.round(rect.top * scale));
		at.width = Math.max(1, Math.min(image.width, Math.round(rect.right * scale)) - at.x);
		at.height = Math.max(1, Math.min(image.height, Math.round(rect.bottom * scale)) - at.y);
		const canvas = doc.createElement('canvas');
		canvas.width = at.width;
		canvas.height = at.height;
		canvas.getContext('2d')?.drawImage(image, -at.x, -at.y);
		png = canvas.toDataURL('image/png');
	} else png = await toDataUrl(blob);
	image.close();
	return {
		png: checkSize(png),
		source: 'tab',
		width: at.width,
		height: at.height,
		scale: Math.round(scale * 1000) / 1000,
		dpr: win.devicePixelRatio,
		selector,
		warnings: [],
	};
}
