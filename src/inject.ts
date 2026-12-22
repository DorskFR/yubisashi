import { injectFirstScript, injectScript, scriptTags } from './frame.ts';

/** How much of a page without `</head>` is held back before the scripts go in anyway. */
export const HEAD_MAX = 64 * 1024;

export type Injector = {
	/** What can be sent now that `chunk` has arrived; empty while the head is incomplete. */
	push(chunk: Buffer): Buffer;
	end(): Buffer;
};

const EMPTY: Buffer = Buffer.alloc(0);

/** UTF-16 is the one encoding on the web in which ASCII tags are not ASCII bytes. */
const isUtf16 = (bytes: Buffer, contentType: string) =>
	/charset\s*=\s*"?utf-16/i.test(contentType) ||
	(bytes.length > 1 &&
		((bytes[0] === 0xff && bytes[1] === 0xfe) ||
			(bytes[0] === 0xfe && bytes[1] === 0xff) ||
			bytes[0] === 0 ||
			bytes[1] === 0));

/** Adds the scripts to a page as it streams through. Tags are looked for in a latin1 view of the
 *  bytes, one character per byte, so the page is never re-encoded. The head is held back until it
 *  is complete because the nonce its scripts carry may come last. */
export function createInjector(options: {
	contentType: string;
	/** A blocking script for the start of the head. */
	first?: string;
	picker: string;
}): Injector {
	const { first, picker } = options;
	let held: Buffer = EMPTY;
	let done = false;

	const release = (html: string) => {
		done = true;
		held = EMPTY;
		return Buffer.from(html, 'latin1');
	};
	const withFirst = (html: string) => (first ? injectFirstScript(html, first) : html);

	function push(chunk: Buffer): Buffer {
		if (done) return chunk;
		held = held.length ? Buffer.concat([held, chunk]) : chunk;
		if (held.length < 2) return EMPTY;
		if (isUtf16(held, options.contentType)) {
			done = true;
			return held;
		}
		const html = held.toString('latin1');
		const head = /<\/head>/i.exec(html);
		if (head) {
			const at = head.index + head[0].length;
			return release(injectScript(withFirst(html.slice(0, at)), picker) + html.slice(at));
		}
		const body = /<body[\s>]/i.exec(html);
		if (!body && held.length < HEAD_MAX) return EMPTY;
		const at = body?.index ?? /<head(\s[^>]*)?>/i.exec(html)?.[0].length;
		if (at === undefined) return release(scriptTags(html, first, picker) + html);
		const before = html.slice(0, body ? at : html.search(/<head(\s[^>]*)?>/i) + at);
		return release(before + scriptTags(html, first, picker) + html.slice(before.length));
	}

	return {
		push,
		end() {
			if (done || !held.length) return EMPTY;
			return release(injectScript(withFirst(held.toString('latin1')), picker));
		},
	};
}
