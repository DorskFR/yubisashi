const FIELDS = 'input, textarea, select';

/** True for an element that takes keyboard input. */
export const isTyping = (el: Element | null | undefined): boolean =>
	!!el?.matches && (el.matches(FIELDS) || (el as HTMLElement).isContentEditable === true);

/** The element a key event really targets: at window level `target` is only the shadow host. */
export const keyTarget = (e: Event) => (e.composedPath()[0] ?? e.target) as Element | null;

/** The focused element, looked up through open shadow roots. */
export function deepActive(doc: Document): Element | null {
	let el = doc.activeElement;
	while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
	return el;
}
