import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { type Browser, chromium, type Page } from 'playwright';
import { createServer as createVite } from 'vite';
import { type DevHandle, startDev } from '../dist/dev.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const SHOTS = process.env.YUBI_SHOTS;
const TITLE = 'yubi capture pane';

/** Shorter than the frame, so a crop to the page instead of the frame would show. */
const APP = `<!doctype html><html><body style="margin:0;background:rgb(255,255,255)">
	<div id="box" style="position:absolute;left:20px;top:30px;width:120px;height:80px;background:rgb(0,128,0)"></div>
	<div id="far" style="position:absolute;left:0;top:3000px;width:10px;height:10px"></div>
</body></html>`;
const PANE = `<!doctype html><html><head><title>${TITLE}</title></head><body style="margin:0">
	<div id="pane" style="position:fixed;left:200px;top:0;width:701px;height:800px"></div>
	<div id="over" style="position:fixed;left:500px;top:300px;width:60px;height:60px;background:rgb(0,0,255);z-index:9"></div>
	<script type="module">
		import { mount } from 'svelte';
		import '@dorsk/tsumikit/styles/app.css';
		import Pane from '/cctui-plugin/src/YubisashiPane.svelte';
		const real = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
		navigator.mediaDevices.getDisplayMedia = async (o) => {
			const stream = await real(o);
			window.track = stream.getVideoTracks()[0];
			return stream;
		};
		mount(Pane, { target: document.getElementById('pane'), props: {
			session: { id: 's', machine_id: 'm', working_dir: '/w' },
			composer: { insertText() {}, addFiles() {}, focus() {} },
			params: {}, onclose() {},
		} });
	</script></body></html>`;

let app: Server;
let host: Awaited<ReturnType<typeof createVite>>;
let dev: DevHandle;
let browser: Browser;
let page: Page;
const dir = mkdtempSync(join(tmpdir(), 'yubi-capture-'));

const shot = (...args: string[]) =>
	new Promise<{ code: number; out: string; err: string }>((resolve) =>
		execFile(
			process.execPath,
			[CLI, 'look', 'shot', '--json', '--timeout', '20', ...args],
			{ cwd: dir },
			(e, out, err) => resolve({ code: (e as { code?: number } | null)?.code ?? 0, out, err }),
		),
	);

type Saved = { path: string; source: string; width: number; height: number; warnings: string[] };

async function saved(...args: string[]): Promise<Saved> {
	const run = await shot(...args);
	assert.equal(run.code, 0, run.err);
	return JSON.parse(run.out);
}

const pixels = (path: string, at: [number, number][]) =>
	page.evaluate(
		async ({ url, at }) => {
			const image = await createImageBitmap(await (await fetch(url)).blob());
			const canvas = new OffscreenCanvas(image.width, image.height);
			const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D;
			ctx.drawImage(image, 0, 0);
			return at.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)]);
		},
		{ url: `data:image/png;base64,${readFileSync(path).toString('base64')}`, at },
	);

/** Loose, because the capture goes through video colours. */
const near = (got: number[] | undefined, want: number[]) =>
	assert.ok(
		got?.every((v, i) => Math.abs(v - (want[i] ?? 0)) <= 25),
		`${got} is not ${want}`,
	);

const share = () => page.locator('[data-journey="share"]');
const picture = (name: string) =>
	SHOTS ? page.locator('#pane').screenshot({ path: `${SHOTS}/${name}.png` }) : Promise.resolve();

before(async () => {
	app = createHttpServer((req, res) =>
		req.url?.startsWith('/__cctui/auth')
			? res.writeHead(302, { location: '/' }).end()
			: res.writeHead(200, { 'content-type': 'text/html' }).end(APP),
	);
	await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
	host = await createVite({
		root: REPO,
		configFile: false,
		cacheDir: join(REPO, 'node_modules/.vite-capture'),
		logLevel: 'error',
		optimizeDeps: { exclude: ['@dorsk/tsumikit'] },
		server: { host: '127.0.0.1', port: 0, watch: null },
		plugins: [
			svelte({ configFile: false }),
			{
				name: 'pane-host',
				configureServer(server) {
					server.middlewares.use(async (req, res, next) => {
						const json = (body: unknown) =>
							res.setHeader('content-type', 'application/json').end(JSON.stringify(body));
						if (req.url?.endsWith('/ticket')) json({ ticket: 't' });
						else if (req.url?.endsWith('/previews'))
							json([
								{ id: 'p', port: dev.port, url: `http://localhost:${dev.port}/`, openedAt: '1' },
							]);
						else if (req.url === '/pane.html')
							res
								.setHeader('content-type', 'text/html')
								.end(await server.transformIndexHtml('/pane.html', PANE));
						else next();
					});
				},
			},
		],
	});
	await host.listen();
	const address = host.httpServer?.address() as AddressInfo;
	const hostPort = address.port;
	dev = await startDev({
		target: `http://127.0.0.1:${(app.address() as AddressInfo).port}`,
		origins: [`http://127.0.0.1:${hostPort}`],
		host: '127.0.0.1',
		port: 0,
		https: false,
		childOutput: null,
		cwd: dir,
	});
	browser = await chromium.launch({
		args: ['--use-fake-ui-for-media-stream', `--auto-select-tab-capture-source-by-title=${TITLE}`],
	});
	page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	page.setDefaultTimeout(20_000);
	await page.goto(`http://127.0.0.1:${hostPort}/pane.html`);
	await page.locator('[data-journey="status"][data-status="connected"]').waitFor();
});

after(async () => {
	await browser?.close();
	await dev?.close();
	await host?.close();
	app.closeAllConnections();
	await new Promise((r) => app.close(r));
	rmSync(dir, { recursive: true, force: true });
});

test('while the tab is not shared, --live fails and a plain shot is the DOM raster', async () => {
	await picture('before-sharing');
	const live = await shot('--live');
	assert.notEqual(live.code, 0);
	assert.match(live.err, /not sharing the tab/);
	assert.equal((await saved()).source, 'raster');
});

test('a shared tab gives a PNG the size of the framed app, without what lies over it', async () => {
	await share().click();
	await page.locator('[data-journey="sharing"]').waitFor();
	await picture('sharing');
	const frame = await page.locator('iframe').boundingBox();
	assert.ok(frame);
	const png = await saved('--live');
	console.log(`frame ${frame.width}x${frame.height}, png ${png.width}x${png.height}, tab 1200x800`);
	assert.equal(png.source, 'tab');
	assert.deepEqual(
		{ width: png.width, height: png.height },
		{ width: Math.round(frame.width), height: Math.round(frame.height) },
	);
	const over: [number, number] = [530 - Math.round(frame.x), 330 - Math.round(frame.y)];
	const [box, blank, covered] = await pixels(png.path, [[30, 40], [400, 20], over]);
	near(box, [0, 128, 0]);
	near(blank, [255, 255, 255]);
	near(covered, [255, 255, 255]);
});

test('a plain shot uses the shared tab, and --raster or --scale still render the DOM', async () => {
	assert.equal((await saved()).source, 'tab');
	assert.equal((await saved('--raster')).source, 'raster');
	const twice = await saved('#box', '--scale', '2');
	assert.deepEqual([twice.source, twice.width, twice.height], ['raster', 240, 160]);
});

test('a selector cuts the element out; one out of view is refused live and rendered otherwise', async () => {
	const box = await saved('#box', '--live');
	assert.deepEqual([box.source, box.width, box.height], ['tab', 120, 80]);
	const [corner, end] = await pixels(box.path, [
		[2, 2],
		[117, 77],
	]);
	near(corner, [0, 128, 0]);
	near(end, [0, 128, 0]);
	const far = await shot('#far', '--live');
	assert.notEqual(far.code, 0);
	assert.match(far.err, /not entirely inside the viewport/);
	const fallback = await saved('#far');
	assert.equal(fallback.source, 'raster');
	assert.match(fallback.warnings[0] ?? '', /not a live capture/);
});

test('the shot shows the page as it is now and leaves the picker overlay out', async () => {
	const frame = page.frameLocator('iframe');
	await page.locator('[data-journey="pick"]').click();
	await frame.locator('#box').hover({ force: true, position: { x: 60, y: 40 } });
	await frame.locator('[data-yubi="hover"]').waitFor();
	const app = page.frames().find((f) => f !== page.mainFrame());
	await app?.evaluate(() => {
		(document.getElementById('box') as HTMLElement).style.background = 'rgb(200, 0, 0)';
	});
	const png = await saved('--live');
	const [edge, label] = await pixels(png.path, [
		[20, 60],
		[24, 20],
	]);
	near(edge, [200, 0, 0]);
	near(label, [255, 255, 255]);
	assert.equal(await frame.locator('[data-yubi="root"]').isVisible(), true);
	await page.locator('[data-journey="pick"]').click();
});

test('a reload keeps the share and Stop ends the track', async () => {
	await page.locator('[data-journey="reload"]').click();
	await page.locator('[data-journey="status"][data-status="connected"]').waitFor();
	assert.equal((await saved('--live')).source, 'tab');
	const state = () =>
		page.evaluate(() => (window as unknown as { track: MediaStreamTrack }).track.readyState);
	assert.equal(await state(), 'live');
	await share().click();
	await page.locator('[data-journey="sharing"]').waitFor({ state: 'detached' });
	assert.equal(await state(), 'ended');
	assert.notEqual((await shot('--live')).code, 0);
	await share().click();
	await page.locator('[data-journey="sharing"]').waitFor();
	assert.equal((await saved('--live')).source, 'tab');
});
