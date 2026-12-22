import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { type Browser, chromium, type Frame, type Page } from 'playwright';
import { formatContextBlock } from '../cctui-plugin/src/context.logic.ts';
import { measure } from '../src/picker/measure.ts';
import type { ChildMessage, ParentMessage, Unmarked } from '../src/picker/protocol.ts';

const DIST = new URL('../dist/picker/', import.meta.url);
const FIXTURE = readFileSync(new URL('./fixture/index.html', import.meta.url), 'utf8');

const APP = FIXTURE.replace(
	'</body>',
	`<input id="note" />
	<script type="module">
		import { createPicker } from '/picker/index.js';
		window.picker = createPicker({ parentOrigin: ['https://other.example', location.origin] });
	</script></body>`,
);
const HARNESS = `<!doctype html><html><body style="margin:0">
	<iframe id="app" src="/app.html" style="display:block;width:1000px;height:700px;border:0"></iframe>
	<script>
		window.messages = [];
		addEventListener('message', (e) => {
			if (e.source === document.getElementById('app').contentWindow) window.messages.push(e.data);
		});
		window.send = (m) => document.getElementById('app').contentWindow.postMessage({ yubi: 1, ...m }, location.origin);
	</script></body></html>`;

const SHOTS = process.env.YUBI_SHOTS;
const shot = (name: string) =>
	SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : Promise.resolve();

let server: Server;
let browser: Browser;
let page: Page;
let app: Frame;
let origin: string;

before(async () => {
	server = createServer((req, res) => {
		const path = req.url ?? '/';
		if (path === '/harness.html')
			return res.writeHead(200, { 'content-type': 'text/html' }).end(HARNESS);
		if (path === '/app.html') return res.writeHead(200, { 'content-type': 'text/html' }).end(APP);
		const mod = path.match(/^\/picker\/([\w-]+\.js)$/);
		if (mod)
			return res
				.writeHead(200, { 'content-type': 'text/javascript' })
				.end(readFileSync(new URL(mod[1] ?? '', DIST)));
		res.writeHead(404).end();
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	browser = await chromium.launch();
	page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	page.setDefaultTimeout(5000);
	await page.goto(`${origin}/harness.html`);
	await page.frameLocator('#app').locator('button.retry').waitFor();
	app = page.frames().find((f) => f !== page.mainFrame()) as Frame;
});

after(async () => {
	await browser?.close();
	await new Promise((r) => server.close(r));
});

const messages = () =>
	page.evaluate(() => (window as { messages?: ChildMessage[] }).messages ?? []);
const last = async <T extends ChildMessage['type']>(type: T) =>
	(await messages()).filter((m): m is Extract<ChildMessage, { type: T }> => m.type === type).at(-1);
/** Waits for the next message of `type` (posted after `since` messages had arrived) and returns it. */
const next = async <T extends ChildMessage['type']>(type: T, since: number) => {
	await page.waitForFunction(
		([type, since]) =>
			((window as { messages?: { type: string }[] }).messages ?? [])
				.slice(since)
				.some((m) => m.type === type),
		[type, since] as const,
	);
	return last(type);
};
const count = async () => (await messages()).length;
const send = (m: Unmarked<ParentMessage>) =>
	page.evaluate((m) => (window as unknown as { send: (m: unknown) => void }).send(m), m);
const glass = () => app.locator('[data-yubi="glass"]');
const picking = () =>
	app.evaluate(() => (window as unknown as { picker: { picking: boolean } }).picker.picking);
const center = async (selector: string) => {
	const box = await page.frameLocator('#app').locator(selector).boundingBox();
	assert.ok(box, `${selector} is visible`);
	return [box.x + box.width / 2, box.y + box.height / 2] as const;
};

test('announces its route with the yubi marker and ignores messages from other origins, sources, or without the marker', async () => {
	assert.deepEqual(await last('route'), { yubi: 1, type: 'route', route: '/app.html' });
	assert.ok(
		(await messages()).every((m) => m.yubi === 1),
		'every message carries yubi: 1',
	);
	const fake = (data: unknown, origin: string, fromParent: boolean) =>
		app.evaluate(
			([data, origin, fromParent]) =>
				window.dispatchEvent(
					new MessageEvent('message', {
						data,
						origin,
						source: fromParent ? window.parent : window,
					}),
				),
			[data, origin, fromParent] as const,
		);
	await fake({ yubi: 1, type: 'pick:start' }, 'http://evil.test', true);
	assert.equal(await picking(), false, 'an origin outside the allowlist cannot start picking');
	await fake({ yubi: 1, type: 'pick:start' }, 'https://other.example', false);
	assert.equal(await picking(), false, 'a listed origin from the wrong source cannot either');
	await page.evaluate(() =>
		(document.getElementById('app') as HTMLIFrameElement).contentWindow?.postMessage(
			{ type: 'pick:start' },
			location.origin,
		),
	);
	assert.equal(await picking(), false, 'the real parent without yubi: 1 is ignored');
	await expectHidden();
	await send({ type: 'pick:start' });
	await glass().waitFor({ state: 'visible' });
	assert.equal(await picking(), true, 'the framing origin, being on the allowlist, is accepted');
	await send({ type: 'pick:stop' });
	await expectHidden();
});

async function expectHidden() {
	await glass().waitFor({ state: 'hidden' });
}

test('hovering shows the source label; a click selects and reports source, stack and selector', async () => {
	await send({ type: 'pick:start' });
	await glass().waitFor({ state: 'visible' });
	assert.deepEqual(await last('pick:state'), { yubi: 1, type: 'pick:state', picking: true });

	await page.mouse.move(...(await center('button.retry')));
	await app
		.locator('[data-yubi="hover"] [data-yubi="label"]', {
			hasText: '<button> EpisodeRow.svelte:12',
		})
		.waitFor();
	assert.equal((await last('pick:hover'))?.target?.tag, 'button');
	await shot('hover');

	const before = await count();
	await page.mouse.click(...(await center('button.retry')));
	await expectHidden();
	assert.deepEqual(await next('pick:state', before), {
		yubi: 1,
		type: 'pick:state',
		picking: false,
	});
	assert.equal(
		await app.evaluate(() => (window as { appClicks?: number }).appClicks ?? 0),
		0,
		'the app never saw the click',
	);

	const selected = await last('pick:selected');
	assert.ok(selected);
	assert.equal(selected.route, '/app.html');
	assert.deepEqual(selected.viewport, { width: 1000, height: 700 });
	assert.equal(selected.targets.length, 1);
	const [target] = selected.targets;
	assert.ok(target);
	assert.equal(target.tag, 'button');
	assert.equal(target.text, 'Retry import');
	assert.deepEqual(target.source, { file: 'src/lib/EpisodeRow.svelte', line: 12, column: 4 });
	assert.deepEqual(
		target.stack.map((f) => [f.name, `${f.file}:${f.line}:${f.column}`]),
		[
			['<EpisodeRow>', 'src/routes/+page.svelte:30:2'],
			['<Page>', 'src/routes/+layout.svelte:5:1'],
		],
	);
	assert.match(target.selector, /button\.retry$/);
	assert.doesNotMatch(target.selector, /s-BUJU|svelte-1x2/);
	assert.equal(target.attrs.type, 'button');
	assert.match(target.html, /^<button class="retry/);
	assert.ok(target.rect.width > 0 && target.rect.height > 0);
	await app
		.locator('[data-yubi="selected"] [data-yubi="label"]', {
			hasText: '<button> EpisodeRow.svelte:12',
		})
		.waitFor();
});

test('C toggles picking, shift-click adds disabled controls, the wheel scrolls the app', async () => {
	await page.mouse.move(...(await center('h1')));
	await page.keyboard.press('c');
	await glass().waitFor({ state: 'visible' });

	let before = await count();
	await page.keyboard.down('Shift');
	await page.mouse.click(...(await center('button.grab')));
	await page.keyboard.up('Shift');
	const selected = await next('pick:selected', before);
	assert.equal(selected?.targets.length, 2, 'shift-click adds to the selection');
	assert.match(selected?.targets[1]?.selector ?? '', /button\.grab$/);
	assert.equal(selected?.targets[1]?.text, 'Grab');
	assert.equal(await picking(), true, 'additive picks keep pick mode on');
	await shot('multi-select');

	await page.mouse.wheel(0, 400);
	await app.waitForFunction(() => window.scrollY > 0);
	await page.mouse.wheel(0, -400);
	await app.waitForFunction(() => window.scrollY === 0);

	before = await count();
	await page.keyboard.down('Shift');
	await page.mouse.click(...(await center('button.grab')));
	await page.keyboard.up('Shift');
	assert.equal(
		(await next('pick:selected', before))?.targets.length,
		1,
		'shift-click again removes it',
	);
});

test('Escape backs out: picking, then the selection, then the parent', async () => {
	let before = await count();
	await page.keyboard.press('Escape');
	await expectHidden();
	assert.deepEqual(await next('pick:state', before), {
		yubi: 1,
		type: 'pick:state',
		picking: false,
	});
	assert.equal((await last('pick:selected'))?.targets.length, 1);
	before = await count();
	await page.keyboard.press('Escape');
	assert.deepEqual((await next('pick:selected', before))?.targets, []);
	assert.equal(await last('pick:cancel'), undefined);
	before = await count();
	await page.keyboard.press('Escape');
	assert.deepEqual(await next('pick:cancel', before), { yubi: 1, type: 'pick:cancel' });
});

test('C while typing in the app is left alone', async () => {
	await page.frameLocator('#app').locator('#note').click();
	await page.keyboard.type('c');
	assert.equal(await picking(), false);
	assert.equal(await page.frameLocator('#app').locator('#note').inputValue(), 'c');
	await page.frameLocator('#app').locator('#note').blur();
});

test('C typed into a shadow-DOM or plaintext-only field is left alone', async () => {
	await app.evaluate(() => {
		const host = document.createElement('div');
		host.id = 'typing';
		host.attachShadow({ mode: 'open' }).innerHTML = '<input>';
		const plain = document.createElement('div');
		plain.id = 'plaintext';
		plain.setAttribute('contenteditable', 'plaintext-only');
		document.body.append(host, plain);
		host.shadowRoot?.querySelector('input')?.focus();
	});
	await page.keyboard.type('cr');
	assert.equal(await picking(), false);
	const typed = await app.evaluate(() => {
		const input = document.getElementById('typing')?.shadowRoot?.querySelector('input');
		const value = input?.value;
		document.getElementById('plaintext')?.focus();
		return value;
	});
	assert.equal(typed, 'cr');
	await page.keyboard.type('c');
	assert.equal(await picking(), false);
	const plain = await app.evaluate(() => {
		const el = document.getElementById('plaintext');
		const text = el?.textContent;
		el?.remove();
		document.getElementById('typing')?.remove();
		return text;
	});
	assert.equal(plain, 'c');
});

test('pins follow the given selectors, open their thread on click, and stick to picked elements', async () => {
	await app.evaluate(() => window.scrollTo(0, 0));
	await send({ type: 'pins:set', pins: [{ id: 1, selector: 'button.retry' }] });
	const pin = app.locator('[data-yubi="pin"][data-id="1"]');
	await pin.waitFor();
	const [retry, pinBox] = [
		await page.frameLocator('#app').locator('button.retry').boundingBox(),
		await pin.boundingBox(),
	];
	assert.ok(retry && pinBox);
	assert.ok(
		Math.abs(pinBox.x + 11 - (retry.x + retry.width)) < 2,
		'pin sits at the top-right corner',
	);
	await shot('pin');
	const before = await count();
	await pin.click();
	assert.deepEqual(await next('pin:open', before), { yubi: 1, type: 'pin:open', id: 1 });

	await send({ type: 'pick:start' });
	await glass().waitFor({ state: 'visible' });
	await page.mouse.click(...(await center('button.grab')));
	await send({ type: 'pick:clear', id: 2 });
	await app.waitForFunction(() => !document.querySelector('[data-yubi="selected"]'));
	await send({ type: 'pins:set', pins: [{ id: 2, selector: '[data-gone]' }] });
	await app.locator('[data-yubi="pin"][data-id="2"]').waitFor();

	await send({ type: 'pins:set', pins: [] });
	await app.waitForFunction(() => !document.querySelector('[data-yubi="pin"]'));
});

const ruler = (kind: string, attrs = '') => app.locator(`[data-yubi="${kind}"]${attrs}`);
const rulerText = async (kind: string, attrs = '') =>
	(await ruler(kind, attrs).first().textContent())?.trim();

test('ruler mode: hover shows size and box bands, a selected box shows distances, guides and near misses', async () => {
	let before = await count();
	await send({ type: 'ruler:set', on: true });
	assert.deepEqual(await next('ruler:state', before), { yubi: 1, type: 'ruler:state', on: true });
	await glass().waitFor({ state: 'visible' });
	assert.equal(await picking(), false);

	await page.mouse.move(...(await center('#ruler-a')));
	await ruler('ruler-hover').waitFor();
	assert.equal(await rulerText('ruler-size'), '100 × 40');
	assert.equal(await ruler('ruler-padding', '[data-side="left"]').getAttribute('data-value'), '8');
	assert.equal(await ruler('ruler-padding', '[data-side="top"]').getAttribute('data-value'), '4');
	assert.equal(await rulerText('ruler-cursor'), '650, 120');
	await ruler('ruler-top').waitFor();
	await ruler('ruler-left').waitFor();

	await page.mouse.move(...(await center('#ruler-c')));
	await ruler('ruler-margin', '[data-side="top"][data-value="5"]').waitFor();
	assert.equal(await rulerText('ruler-size'), '60 × 30');

	await page.mouse.click(...(await center('#ruler-a')));
	await ruler('ruler-anchor').waitFor();
	await page.mouse.move(...(await center('#ruler-b')));
	await ruler('ruler-distance', '[data-axis="x"]').waitFor();
	assert.equal(await ruler('ruler-distance', '[data-axis="x"]').getAttribute('data-value'), '24');
	assert.equal(await rulerText('ruler-distance', '[data-axis="x"]'), '24');
	await ruler('ruler-guide', '[data-edge="centre-y"]').waitFor();
	assert.equal(await ruler('ruler-near').count(), 0, 'nothing is nearly aligned with B');
	await shot('ruler-distance');

	await page.mouse.move(...(await center('#ruler-c')));
	await ruler('ruler-near', '[data-edge="centre-x"]').waitFor();
	assert.equal(await rulerText('ruler-near', '[data-edge="centre-x"]'), '2px off');
	assert.equal(await ruler('ruler-distance', '[data-axis="y"]').getAttribute('data-value'), '40');
	assert.equal(await ruler('ruler-guide').count(), 0);
	await shot('ruler-near-miss');

	assert.equal(
		await app.evaluate(() => {
			const root = document.querySelector('[data-yubi="root"]') as Element;
			const nodes = [...document.querySelectorAll('[data-yubi^="ruler"]')];
			return nodes.length > 0 && nodes.every((n) => root.contains(n));
		}),
		true,
		'every ruler overlay lives in the picker root',
	);

	before = await count();
	await page.mouse.click(...(await center('#ruler-c')));
	const selected = await next('pick:selected', before);
	assert.ok(selected?.measure, 'the selection carries the measurement');
	assert.deepEqual(
		selected.targets.map((t) => t.selector),
		['#ruler-a', '#ruler-c'],
	);
	assert.deepEqual(selected.measure, {
		a: { x: 600, y: 100, width: 100, height: 40 },
		b: { x: 618, y: 180, width: 60, height: 30 },
	});
	const m = measure(selected.measure.a, selected.measure.b);
	assert.equal(m.vertical.gap, 40);
	assert.deepEqual(
		m.alignments.map((al) => [al.edge, al.delta, al.status]),
		[['centre-x', -2, 'near']],
	);
	const block = formatContextBlock(selected, 1).split('\n');
	assert.ok(block.includes('measure (ruler):'), block.join('\n'));
	assert.ok(block.includes('  vertical: 40px gap (A bottom → B top)'), block.join('\n'));
	assert.ok(block.includes('  near miss: centre x A=650 B=648 (2px off)'), block.join('\n'));
	assert.equal(await ruler('ruler-anchor').count(), 0, 'a finished measurement drops A');
	await send({ type: 'pick:clear', id: 9 });
});

test('R toggles the ruler, the grid follows ruler:set, and picking turns the ruler off', async () => {
	let before = await count();
	await page.keyboard.press('r');
	assert.deepEqual(await next('ruler:state', before), { yubi: 1, type: 'ruler:state', on: false });
	await expectHidden();
	assert.equal(await ruler('ruler-top').count(), 0);

	before = await count();
	await page.keyboard.press('R');
	assert.deepEqual(await next('ruler:state', before), { yubi: 1, type: 'ruler:state', on: true });
	await send({ type: 'ruler:set', on: true, grid: 8 });
	await ruler('ruler-grid', '[data-size="8"]').waitFor();

	await page.mouse.click(...(await center('#ruler-a')));
	await ruler('ruler-anchor').waitFor();
	await page.keyboard.press('Escape');
	await app.waitForFunction(() => !document.querySelector('[data-yubi="ruler-anchor"]'));
	assert.equal(
		await app.evaluate(() => (window as unknown as { picker: { ruler: boolean } }).picker.ruler),
		true,
		'Escape drops A first',
	);

	before = await count();
	await send({ type: 'pick:start' });
	assert.deepEqual(await next('ruler:state', before), { yubi: 1, type: 'ruler:state', on: false });
	assert.equal(await picking(), true);
	await app.waitForFunction(() => !document.querySelector('[data-yubi="ruler-grid"]'));
	await send({ type: 'pick:stop' });
	await expectHidden();
});
