import { randomId } from './look.ts';
import type { ChildMessage, ParentMessage, Unmarked } from './protocol.ts';

type FrameMessage = Extract<ParentMessage, { type: 'capture:frame' }>;

/** The pane's shared tab, seen from the framed document. */
export type TabCapture = {
	/** Whether the pane said it is sharing its tab. */
	readonly sharing: boolean;
	/** A PNG of the framed app as the browser shows it now. */
	grab(timeoutMs: number): Promise<ArrayBuffer>;
	setSharing(sharing: boolean): void;
	settle(message: FrameMessage): void;
	destroy(): void;
};

type Waiting = { resolve(png: ArrayBuffer): void; reject(err: Error): void };

export function createTabCapture(send: (message: Unmarked<ChildMessage>) => void): TabCapture {
	const waiting = new Map<string, Waiting>();
	let sharing = false;

	const failAll = (reason: string) => {
		for (const w of [...waiting.values()]) w.reject(new Error(reason));
	};

	return {
		get sharing() {
			return sharing;
		},
		grab(timeoutMs) {
			const requestId = randomId();
			return new Promise<ArrayBuffer>((resolve, reject) => {
				const timer = setTimeout(
					() => waiting.get(requestId)?.reject(new Error('the pane sent no frame in time')),
					timeoutMs,
				);
				const done = () => {
					clearTimeout(timer);
					waiting.delete(requestId);
				};
				waiting.set(requestId, {
					resolve(png) {
						done();
						resolve(png);
					},
					reject(err) {
						done();
						reject(err);
					},
				});
				send({ type: 'capture:request', requestId });
			});
		},
		setSharing(on) {
			sharing = on;
			if (!on) failAll('the user stopped sharing the tab');
		},
		settle({ requestId, png, error }) {
			const w = waiting.get(requestId);
			if (png) w?.resolve(png);
			else w?.reject(new Error(error || 'the pane could not grab a frame'));
		},
		destroy() {
			sharing = false;
			failAll('the page went away');
		},
	};
}
