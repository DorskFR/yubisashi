/** Data URL length the proxy still accepts once wrapped in JSON (its cap is 10 MB). */
export const MAX_SHOT_CHARS = 9 * 1024 * 1024;

export const NARROW = 'shoot one element with a selector or lower --scale';

let hidden = 0;

/** Takes the picker's own layer off the page until the returned function is called. */
export function hideOverlays(root: HTMLElement): () => void {
	hidden++;
	root.style.display = 'none';
	return () => {
		hidden--;
		if (!hidden) root.style.display = '';
	};
}

const mb = (chars: number) => `${(chars / 1024 / 1024).toFixed(1)} MB`;

export function checkSize(png: string): string {
	if (png.length > MAX_SHOT_CHARS)
		throw new Error(
			`the shot is ${mb(png.length)}, over the ${mb(MAX_SHOT_CHARS)} budget; ${NARROW}`,
		);
	return png;
}
