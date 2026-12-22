import type { IncomingHttpHeaders } from 'node:http';

export const CSP_HEADERS = ['content-security-policy', 'content-security-policy-report-only'];

export function parentOrigins(
	option: string | string[] | undefined,
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const raw = option ?? env.YUBI_PARENT_ORIGIN ?? '';
	return [raw]
		.flat()
		.flatMap((s) => s.split(','))
		.map((s) => s.trim())
		.filter(Boolean)
		.map((s) => new URL(s).origin);
}

export const frameAncestors = (origins: string[], existing: string[] = []) =>
	`frame-ancestors ${[...new Set(["'self'", ...existing, ...origins])].join(' ')}`;

/** Adds `origins` to who may frame the page. Repeated CSP headers arrive joined by commas, and
 *  the browser enforces each of those policies, so each one is widened. */
export function relaxCsp(value: string, origins: string[]): string {
	const policies = value
		.split(',')
		.map((policy) =>
			policy
				.split(';')
				.map((d) => d.trim())
				.filter(Boolean),
		)
		.filter((policy) => policy.length);
	let found = false;
	const relaxed = policies.map((policy) => {
		const own = policy.find((d) => /^frame-ancestors(\s|$)/i.test(d));
		if (own === undefined) return policy;
		found = true;
		const sources = own
			.split(/\s+/)
			.slice(1)
			.filter((s) => s.toLowerCase() !== "'none'");
		return [...policy.filter((d) => d !== own), frameAncestors(origins, sources)];
	});
	if (!found) {
		const [first = [], ...rest] = relaxed;
		return [[...first, frameAncestors(origins)], ...rest].map((p) => p.join('; ')).join(', ');
	}
	return relaxed.map((p) => p.join('; ')).join(', ');
}

/** Whether the response becomes a document; fetched HTML fragments must stay untouched. */
export function isNavigation(headers: IncomingHttpHeaders): boolean {
	const dest = headers['sec-fetch-dest'];
	if (typeof dest === 'string') return /^(document|iframe|frame)$/.test(dest);
	const mode = headers['sec-fetch-mode'];
	if (typeof mode === 'string' && mode !== 'navigate') return false;
	return (headers.accept ?? '').includes('text/html');
}

const pageNonce = (html: string) => html.match(/<script[^>]*\snonce="([^"]+)"/i)?.[1];

const nonceAttr = (html: string) => {
	const nonce = pageNonce(html);
	return nonce ? ` nonce="${nonce}"` : '';
};
const firstTag = (html: string, src: string) => `<script${nonceAttr(html)} src="${src}"></script>`;
const pickerTag = (html: string, src: string) =>
	`<script type="module"${nonceAttr(html)} src="${src}"></script>`;

/** Both scripts side by side, for a page whose head has no end to put the picker before. */
export const scriptTags = (html: string, first: string | undefined, picker: string) =>
	(first ? firstTag(html, first) : '') + pickerTag(html, picker);

/** A classic, blocking script at the very start of `<head>`, so it runs before any module. */
export function injectFirstScript(html: string, src: string): string {
	const tag = firstTag(html, src);
	const head = html.match(/<head(\s[^>]*)?>/i);
	if (head?.index !== undefined) {
		const at = head.index + head[0].length;
		return html.slice(0, at) + tag + html.slice(at);
	}
	const script = html.search(/<script\b/i);
	return script < 0 ? html : html.slice(0, script) + tag + html.slice(script);
}

export function injectScript(html: string, src: string): string {
	const tag = pickerTag(html, src);
	if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${tag}</head>`);
	if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${tag}</body>`);
	return html + tag;
}

/** A frame nested inside the app has a same-origin parent; the panel is another origin, whose
 *  location throws. Only the document the panel frames gets a picker. */
export const bootstrap = (
	pickerModule: string,
	origins: string[],
	extra: { look?: boolean } = {},
) =>
	`import { createPicker } from ${JSON.stringify(pickerModule)};
const nested = () => {
	try {
		return window.parent.location.origin === window.location.origin;
	} catch {
		return false;
	}
};
if (window.parent !== window && !nested()) createPicker({ parentOrigin: ${JSON.stringify(origins)}${extra.look ? ', look: true' : ''} });
`;
