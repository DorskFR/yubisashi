import type { Frame, Target } from './protocol.ts';

type MetaFrame = {
	type: string;
	componentTag?: string;
	file?: string;
	line?: number;
	column?: number;
	parent?: MetaFrame | null;
};
type Meta = { loc: { file: string; line: number; column?: number }; parent?: MetaFrame | null };

export const shortFile = (file?: string) => (file ? (file.split('/').at(-1) ?? '') : '');

function svelteMeta(el: Element): Meta | null {
	for (let node: Element | null = el; node; node = node.parentElement) {
		const meta = (node as Element & { __svelte_meta?: Meta }).__svelte_meta;
		if (meta) return meta;
	}
	return null;
}

function stackOf(meta: Meta | null): Frame[] {
	const frames: Frame[] = [];
	for (let p = meta?.parent; p && frames.length < 12; p = p.parent) {
		if (p.type !== 'component' || p.file?.includes('.svelte-kit/generated')) continue;
		frames.push({
			type: p.type,
			name: p.componentTag ? `<${p.componentTag}>` : undefined,
			file: p.file,
			line: p.line,
			column: p.column,
		});
	}
	return frames;
}

const SCOPED_CLASS = /^(svelte|s)-[\w-]{5,}$/;
const HOOK_ATTRS = ['data-testid', 'data-verb', 'data-test'];
const KEPT_ATTRS = ['role', 'aria-label', 'href', 'name', 'type', 'title', 'alt'];

const READABLE_PARTS = 6;

/** A selector that matches only `el` in its document or shadow root: the shortest path from a
 *  test hook or id that is unique, else the path up to where it becomes unique. */
export function selectorOf(el: Element): string {
	const scope = el.getRootNode() as Document | ShadowRoot | Element;
	const parts: string[] = [];
	const unique = () => {
		let count = 0;
		for (const match of scope.querySelectorAll(parts.join(' > ')))
			if (!match.closest('[data-yubi="root"]') && ++count > 1) return false;
		return count === 1;
	};
	for (
		let node: Element | null = el;
		node && node !== el.ownerDocument.documentElement;
		node = node.parentElement
	) {
		const { localName } = node;
		const siblings = [...(node.parentNode?.children ?? [])].filter(
			(s) => s.localName === localName,
		);
		const nth = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(node) + 1})` : '';
		const hook = HOOK_ATTRS.find((attr) => node?.getAttribute(attr));
		let anchor = '';
		if (hook) anchor = `[${hook}="${CSS.escape(node.getAttribute(hook) ?? '')}"]`;
		else if (node.id && !/\d{3,}/.test(node.id)) anchor = `#${CSS.escape(node.id)}`;
		if (anchor) {
			parts.unshift(anchor);
			if (unique()) break;
			parts[0] = anchor + nth;
		} else {
			const classes = [...node.classList].filter((c) => !SCOPED_CLASS.test(c)).slice(0, 2);
			parts.unshift(localName + classes.map((c) => `.${CSS.escape(c)}`).join('') + nth);
		}
		if ((anchor || parts.length >= READABLE_PARTS) && unique()) break;
	}
	return parts.join(' > ');
}

export function describe(el: Element): Target {
	const meta = svelteMeta(el);
	const attrs: Record<string, string> = {};
	for (const a of el.attributes) {
		if (a.name.startsWith('data-') || KEPT_ATTRS.includes(a.name))
			attrs[a.name] = a.value.slice(0, 200);
	}
	const r = el.getBoundingClientRect();
	const html = el.outerHTML.replace(/\s+/g, ' ');
	const text = (el as HTMLElement).innerText ?? el.textContent ?? '';
	return {
		tag: el.localName,
		selector: selectorOf(el),
		text: text.replace(/\s+/g, ' ').trim().slice(0, 100),
		html: html.length > 500 ? `${html.slice(0, 500)}…` : html,
		attrs,
		rect: {
			x: Math.round(r.x),
			y: Math.round(r.y),
			width: Math.round(r.width),
			height: Math.round(r.height),
		},
		source: meta
			? { file: meta.loc.file, line: meta.loc.line, column: meta.loc.column ?? 0 }
			: undefined,
		stack: stackOf(meta),
	};
}

export const label = (info: Target) =>
	`<${info.tag}> ${info.source ? `${shortFile(info.source.file)}:${info.source.line}` : info.selector}`;
