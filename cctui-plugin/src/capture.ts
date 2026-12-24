import type { Rect } from '../../src/picker/measure.ts';
import { messages as m } from './messages.ts';

type Size = { width: number; height: number };
type Target = { fromElement(el: Element): Promise<unknown> };
type Region = {
	RestrictionTarget?: Target;
	CropTarget?: Target;
};
type CroppableTrack = MediaStreamTrack & {
	restrictTo?(target: unknown): Promise<void>;
	cropTo?(target: unknown): Promise<void>;
};

export const SHARE_OPTIONS = {
	video: { displaySurface: 'browser' },
	audio: false,
	preferCurrentTab: true,
	selfBrowserSurface: 'include',
	surfaceSwitching: 'exclude',
	monitorTypeSurfaces: 'exclude',
};
export const GRAB_TIMEOUT_MS = 5_000;
const MAX_QUEUED = 4;

/** Browsers without it (phones, insecure pages) get no share button. */
export const canShareTab = (): boolean =>
	typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function';

/** Where `rect` (CSS px of the page) lies in an image of the whole tab, in whole image pixels
 *  and never outside the image; `null` when nothing of it is in view. */
export function cropRect(image: Size, page: Size, rect: Rect): Rect | null {
	if (!(page.width > 0)) return null;
	const scale = image.width / page.width;
	const inside = (v: number, max: number) => Math.min(max, Math.max(0, Math.round(v * scale)));
	const x = inside(rect.x, image.width);
	const y = inside(rect.y, image.height);
	const width = inside(rect.x + rect.width, image.width) - x;
	const height = inside(rect.y + rect.height, image.height) - y;
	return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function within<T>(job: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error('the browser delivered no frame')), ms);
	});
	return Promise.race([job, late]).finally(() => clearTimeout(timer));
}

/** Through a `<video>` rather than `ImageCapture.grabFrame()`, which waits for a repaint and so
 *  fails on a page that stands still. */
async function currentFrame(track: MediaStreamTrack): Promise<ImageBitmap> {
	const video = document.createElement('video');
	video.muted = true;
	video.srcObject = new MediaStream([track]);
	try {
		await within(video.play(), GRAB_TIMEOUT_MS);
		return await createImageBitmap(video);
	} finally {
		video.srcObject = null;
	}
}

async function toPng(image: ImageBitmap, at: Rect): Promise<ArrayBuffer> {
	const canvas = document.createElement('canvas');
	canvas.width = at.width;
	canvas.height = at.height;
	canvas.getContext('2d')?.drawImage(image, -at.x, -at.y);
	const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
	if (!blob) throw new Error('the frame could not be encoded');
	return blob.arrayBuffer();
}

/** The user's grant to capture this tab, narrowed to the framed app. */
export class TabShare {
	private readonly track: CroppableTrack;
	private readonly box: HTMLElement;
	private byBrowser = false;
	private queued = 0;
	private last: Promise<unknown> = Promise.resolve();

	private constructor(track: MediaStreamTrack, box: HTMLElement) {
		this.track = track;
		this.box = box;
	}

	/** Prompts for this tab, and narrows the capture to `box`, the element around the framed app:
	 *  it must outlive the frame, as a capture cannot be aimed anew once its target is gone.
	 *  Must run in the click's own task: the browser wants user activation. */
	static async start(box: HTMLElement, onended: () => void): Promise<TabShare> {
		const stream = await navigator.mediaDevices.getDisplayMedia(
			SHARE_OPTIONS as DisplayMediaStreamOptions,
		);
		const track = stream.getVideoTracks()[0];
		if (!track) throw new Error(m.shareThisTabOnly);
		const share = new TabShare(track, box);
		try {
			if (track.getSettings().displaySurface !== 'browser') throw new Error();
			// Rejects when the captured tab is not the one `box` is in.
			await within(share.aim(), GRAB_TIMEOUT_MS);
		} catch {
			share.stop();
			throw new Error(m.shareThisTabOnly);
		}
		track.addEventListener('ended', onended);
		return share;
	}

	get live(): boolean {
		return this.track.readyState === 'live';
	}

	stop() {
		this.track.stop();
	}

	/** One PNG of the framed app. */
	grab(): Promise<ArrayBuffer> {
		if (this.queued >= MAX_QUEUED)
			return Promise.reject(new Error('too many frames asked at once'));
		this.queued++;
		const job = this.last.then(() => this.take()).finally(() => this.queued--);
		this.last = job.catch(() => undefined);
		return job;
	}

	private async take(): Promise<ArrayBuffer> {
		if (!this.live) throw new Error('the tab is no longer shared');
		const image = await currentFrame(this.track);
		try {
			const page = { width: window.innerWidth, height: window.innerHeight };
			const at = this.byBrowser
				? { x: 0, y: 0, width: image.width, height: image.height }
				: cropRect(image, page, this.box.getBoundingClientRect());
			if (!at) throw new Error('the app frame is not in view');
			return await toPng(image, at);
		} finally {
			image.close();
		}
	}

	/** Element capture leaves out what lies over the app, region capture does not; without
	 *  either, the app is cut out of the whole tab. */
	private async aim() {
		const { RestrictionTarget, CropTarget } = globalThis as Region;
		const { track, box } = this;
		if (RestrictionTarget && track.restrictTo) {
			await track.restrictTo(await RestrictionTarget.fromElement(box));
			this.byBrowser = true;
		} else if (CropTarget && track.cropTo) {
			await track.cropTo(await CropTarget.fromElement(box));
			this.byBrowser = true;
		}
	}
}
