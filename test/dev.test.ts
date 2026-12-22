import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { connect as tlsConnect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { type Browser, chromium } from 'playwright';
import { createServer as createVite } from 'vite';
import { ensureCert, namesFor } from '../dist/cert.js';
import {
	type DevHandle,
	detectUrl,
	findCctui,
	reachableUrls,
	resolveCctui,
	startDev,
} from '../dist/dev.js';
import type { ChildMessage } from '../dist/picker/index.js';

const PARENT = 'https://review.example';
const PICKER_SCRIPT = /<script type="module" src="\/__yubi\/picker\.js"><\/script>/;
const CERT_DIR = fileURLToPath(new URL('../.qa/cert-cache/', import.meta.url));
const VITE_ROOT = fileURLToPath(new URL('./fixture-vite/', import.meta.url));
const PAGE = '<!doctype html><html><head><title>up</title></head><body><h1>up</h1></body></html>';

/** What a browser sends when the response becomes a document. */
const DOCUMENT = { accept: 'text/html', 'sec-fetch-dest': 'document' };

const SJIS = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]);

const listen = (server: Server) =>
	new Promise<string>((r) =>
		server.listen(0, '127.0.0.1', () =>
			r(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
		),
	);

function upstreamServer() {
	const server = createHttpServer((req, res) => {
		const frameHeaders = {
			'x-frame-options': 'DENY',
			'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
		};
		switch (req.url) {
			case '/':
				return res
					.writeHead(200, {
						...frameHeaders,
						'content-type': 'text/html; charset=utf-8',
						'content-length': Buffer.byteLength(PAGE),
						'x-seen-encoding': req.headers['accept-encoding'] ?? 'none',
						'x-seen-origin': req.headers.origin ?? 'none',
						'x-seen-referer': req.headers.referer ?? 'none',
					})
					.end(PAGE);
			case '/gz': {
				const body = gzipSync(PAGE);
				return res
					.writeHead(200, {
						'content-type': 'text/html',
						'content-encoding': 'gzip',
						'content-length': body.length,
					})
					.end(body);
			}
			case '/main.js':
				return res
					.writeHead(200, { 'content-type': 'text/javascript', ...frameHeaders })
					.end('console.log("</head>")');
			case '/login':
				return res
					.writeHead(204, {
						'set-cookie': ['sid=1; Path=/; HttpOnly; SameSite=Lax', 'theme=dark; Secure'],
					})
					.end();
			case '/redir':
				return res.writeHead(302, { location: `http://${req.headers.host}/after` }).end();
			case '/slow':
				res.writeHead(200, { 'content-type': 'text/html' });
				res.write('<html><head><title>slow</title></head><body><p>shell</p>');
				setTimeout(() => res.end('<p>late</p></body></html>'), 1500);
				return;
			case '/sjis':
				return res
					.writeHead(200, { 'content-type': 'text/html; charset=Shift_JIS' })
					.end(Buffer.concat([Buffer.from('<head></head><body>'), SJIS]));
			case '/broken':
				res.writeHead(200, { 'content-type': 'text/html' });
				res.write('<html><head>');
				setTimeout(() => res.socket?.destroy(), 50);
				return;
			default:
				return res.writeHead(404).end();
		}
	});
	server.on('upgrade', (req, socket) => {
		const accept = createHash('sha1')
			.update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest('base64');
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		const payload = Buffer.from(`hello ${req.headers.host}`);
		socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
		socket.on('end', () => socket.end());
	});
	return server.unref();
}

const proxied = (target: string, extra: Partial<Parameters<typeof startDev>[0]> = {}) =>
	startDev({
		target,
		origins: [PARENT, 'https://second.example'],
		host: '127.0.0.1',
		port: 0,
		https: false,
		childOutput: null,
		...extra,
	});

describe('http proxy', () => {
	let upstream: Server;
	let target: string;
	let dev: DevHandle;
	let origin: string;

	before(async () => {
		upstream = upstreamServer();
		target = await listen(upstream);
		dev = await proxied(target);
		origin = `http://127.0.0.1:${dev.port}`;
	});
	after(async () => {
		await dev.close();
		await new Promise((r) => upstream.close(r));
	});

	test('injects the picker once, drops content-length, relaxes frame headers', async () => {
		const res = await fetch(`${origin}/`, {
			headers: { ...DOCUMENT, origin, referer: `${origin}/from` },
		});
		const html = await res.text();
		assert.match(html, PICKER_SCRIPT);
		assert.equal(html.match(/__yubi\/picker\.js/g)?.length, 1);
		assert.equal(res.headers.get('content-length'), null, 'the length of the bare page is dropped');
		assert.ok(html.endsWith('</html>'));
		assert.equal(res.headers.get('x-frame-options'), null);
		assert.equal(
			res.headers.get('content-security-policy'),
			`default-src 'self'; frame-ancestors 'self' ${PARENT} https://second.example`,
		);
		assert.equal(res.headers.get('x-seen-encoding'), 'identity');
		assert.equal(res.headers.get('x-seen-origin'), target);
		assert.equal(res.headers.get('x-seen-referer'), `${target}/from`);
	});

	test('a page without a policy gets one naming who may frame it', async () => {
		const res = await fetch(`${origin}/gz`, { headers: DOCUMENT });
		assert.equal(
			res.headers.get('content-security-policy'),
			`frame-ancestors 'self' ${PARENT} https://second.example`,
		);
	});

	test('HTML fetched by the app itself passes through untouched', async () => {
		const res = await fetch(`${origin}/`, {
			headers: { accept: 'text/html', 'sec-fetch-dest': 'empty' },
		});
		assert.equal(await res.text(), PAGE);
	});

	test('decompresses a gzip upstream that ignores accept-encoding', async () => {
		const res = await fetch(`${origin}/gz`, { headers: DOCUMENT });
		assert.equal(res.headers.get('content-encoding'), null);
		const html = await res.text();
		assert.match(html, /<h1>up<\/h1>/);
		assert.equal(html.match(/__yubi\/picker\.js/g)?.length, 1);
	});

	test('loads the hot-reload watcher first in head, before any module', async () => {
		const html = await (await fetch(`${origin}/`, { headers: DOCUMENT })).text();
		assert.match(html, /<head><script src="\/__yubi\/hmr\.js"><\/script><title>/);
		const watch = await fetch(`${origin}/__yubi/hmr.js`);
		assert.equal(watch.status, 200);
		assert.match(watch.headers.get('content-type') ?? '', /javascript/);
		const source = await watch.text();
		assert.match(source, /vite-hmr/);
		assert.match(source, /window\.parent === window/);
	});

	test('a streamed page arrives as it is written, not at the end', async () => {
		const res = await fetch(`${origin}/slow`, { headers: DOCUMENT });
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		const started = Date.now();
		const first = Buffer.from((await reader.read()).value ?? []).toString();
		assert.match(first, /picker\.js.*shell/s);
		assert.ok(Date.now() - started < 1000, 'the shell waited for the end of the page');
		let rest = '';
		for (let part = await reader.read(); !part.done; part = await reader.read())
			rest += Buffer.from(part.value).toString();
		assert.match(rest, /late<\/p><\/body><\/html>$/);
	});

	test('a page in another charset keeps its bytes', async () => {
		const res = await fetch(`${origin}/sjis`, { headers: DOCUMENT });
		const bytes = Buffer.from(await res.arrayBuffer());
		assert.ok(bytes.subarray(-SJIS.length).equals(SJIS));
		assert.match(bytes.toString('latin1'), PICKER_SCRIPT);
	});

	test('a page that breaks mid-body ends with a 502 instead of hanging', async () => {
		const res = await fetch(`${origin}/broken`, {
			headers: DOCUMENT,
			signal: AbortSignal.timeout(5000),
		});
		assert.equal(res.status, 502);
		assert.match(await res.text(), /sent a broken page/);
	});

	test('passes non-HTML through untouched', async () => {
		const res = await fetch(`${origin}/main.js`);
		assert.equal(await res.text(), 'console.log("</head>")');
		assert.equal(res.headers.get('x-frame-options'), null);
	});

	test('rewrites redirects to the app origin as relative ones', async () => {
		const res = await fetch(`${origin}/redir`, { redirect: 'manual' });
		assert.equal(res.status, 302);
		assert.equal(res.headers.get('location'), '/after');
	});

	test('serves the picker bootstrap and its modules', async () => {
		const boot = await (await fetch(`${origin}/__yubi/picker.js`)).text();
		assert.match(boot, /window\.parent !== window/);
		assert.match(boot, new RegExp(`parentOrigin: \\["${PARENT}","https://second.example"\\]`));
		const mod = await fetch(`${origin}/__yubi/picker/index.js`);
		assert.equal(mod.status, 200);
		assert.match(await mod.text(), /createPicker/);
		assert.equal((await fetch(`${origin}/__yubi/picker/../cli.js`)).status, 404);
	});

	const statusFor = (host: string, headers: Record<string, string> = {}) =>
		new Promise<number>((resolve, reject) => {
			const req = httpRequest(
				{ host: '127.0.0.1', port: dev.port, path: '/', headers: { ...headers, host } },
				(res) => {
					res.resume();
					resolve(res.statusCode ?? 0);
				},
			);
			req.on('upgrade', (res, socket) => {
				socket.destroy();
				resolve(res.statusCode ?? 0);
			});
			req.on('error', reject);
			req.end();
		});

	test('refuses a host name it is not known by, for pages and sockets', async () => {
		const upgrade = {
			connection: 'Upgrade',
			upgrade: 'websocket',
			'sec-websocket-version': '13',
			'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
		};
		assert.equal(await statusFor(`rebind.example:${dev.port}`), 403);
		assert.equal(await statusFor(`rebind.example:${dev.port}`, upgrade), 403);
		assert.equal(await statusFor(`localhost:${dev.port}`), 200);
		assert.equal(await statusFor(`localhost:${dev.port}`, upgrade), 101);
		assert.equal(await statusFor(`[::1]:${dev.port}`), 200);
		const named = await proxied(target, { advertise: 'dev.example' });
		try {
			const res = await new Promise<number>((resolve, reject) =>
				httpRequest(
					{ host: '127.0.0.1', port: named.port, headers: { host: `dev.example:${named.port}` } },
					(r) => {
						r.resume();
						resolve(r.statusCode ?? 0);
					},
				)
					.on('error', reject)
					.end(),
			);
			assert.equal(res, 200);
		} finally {
			await named.close();
		}
	});

	test('tunnels a WebSocket upgrade with a rewritten host', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${dev.port}/ws`);
		const message = await new Promise<string>((resolve, reject) => {
			ws.onmessage = (e) => resolve(String(e.data));
			ws.onerror = () => reject(new Error('ws failed'));
		});
		ws.close();
		assert.equal(message, `hello ${new URL(target).host}`);
	});
});

const sanOf = (host: string, port: number) =>
	new Promise<string>((resolve, reject) => {
		const socket = tlsConnect({ host, port, rejectUnauthorized: false }, () => {
			resolve(socket.getPeerCertificate().subjectaltname ?? '');
			socket.end();
		});
		socket.on('error', reject);
	});

describe('https', () => {
	test('each address gets a certificate naming only itself', async () => {
		const upstream = upstreamServer();
		const target = await listen(upstream);
		const dev = await proxied(target, { https: true, host: '0.0.0.0', certDir: CERT_DIR });
		try {
			const lan = Object.values(networkInterfaces())
				.flat()
				.filter((i) => i && i.family === 'IPv4' && !i.internal)
				.map((i) => (i as { address: string }).address);
			const local = await sanOf('127.0.0.1', dev.port);
			assert.match(local, /IP Address:127\.0\.0\.1/);
			for (const address of lan)
				assert.ok(!local.includes(address), `${address} leaked to loopback`);
			for (const address of lan)
				assert.equal(await sanOf(address, dev.port), `IP Address:${address}`);
		} finally {
			await dev.close();
			upstream.close();
		}
	});

	test('binds loopback only by default', async () => {
		const upstream = upstreamServer();
		const target = await listen(upstream);
		const dev = await startDev({
			target,
			origins: [PARENT],
			port: 0,
			https: false,
			childOutput: null,
		});
		try {
			assert.deepEqual(dev.urls, [`http://localhost:${dev.port}/`]);
		} finally {
			await dev.close();
			upstream.close();
		}
	});

	test('serves the caller certificate and advertised name', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yubi-cert-'));
		execFileSync(
			'openssl',
			[
				'req',
				'-x509',
				'-newkey',
				'rsa:2048',
				'-nodes',
				'-days',
				'1',
				'-subj',
				'/CN=dev.example.test',
				'-addext',
				'subjectAltName=DNS:dev.example.test',
				'-keyout',
				join(dir, 'k.pem'),
				'-out',
				join(dir, 'c.pem'),
			],
			{ stdio: 'ignore' },
		);
		const upstream = upstreamServer();
		const target = await listen(upstream);
		const dev = await proxied(target, {
			https: true,
			advertise: 'dev.example.test',
			tls: { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) },
		});
		try {
			assert.deepEqual(dev.urls, [`https://dev.example.test:${dev.port}/`]);
			assert.equal(await sanOf('127.0.0.1', dev.port), 'DNS:dev.example.test');
		} finally {
			await dev.close();
			upstream.close();
		}
	});

	test('makes the app cookies usable inside the cross-site frame over TLS', async () => {
		const upstream = upstreamServer();
		const target = await listen(upstream);
		const dev = await proxied(target, { https: true, certDir: CERT_DIR });
		try {
			const cookies = await new Promise<string[]>((resolve, reject) =>
				httpsRequest(
					{ host: 'localhost', port: dev.port, path: '/login', rejectUnauthorized: false },
					(res) => {
						res.resume();
						resolve(res.headers['set-cookie'] ?? []);
					},
				)
					.on('error', reject)
					.end(),
			);
			assert.deepEqual(cookies, [
				'sid=1; Path=/; HttpOnly; SameSite=None; Secure; Partitioned',
				'theme=dark; SameSite=None; Secure; Partitioned',
			]);
		} finally {
			await dev.close();
			upstream.close();
		}
	});

	test('leaves cookies alone over plain HTTP', async () => {
		const upstream = upstreamServer();
		const target = await listen(upstream);
		const dev = await proxied(target);
		try {
			const res = await fetch(`http://127.0.0.1:${dev.port}/login`);
			assert.deepEqual(res.headers.getSetCookie(), [
				'sid=1; Path=/; HttpOnly; SameSite=Lax',
				'theme=dark; Secure',
			]);
		} finally {
			await dev.close();
			upstream.close();
		}
	});

	test('serves over TLS with a generated certificate', async () => {
		const upstream = upstreamServer();
		const target = await listen(upstream);
		const logs: string[] = [];
		const dev = await proxied(target, { https: true, certDir: CERT_DIR, log: (l) => logs.push(l) });
		try {
			assert.deepEqual(dev.urls, [`https://localhost:${dev.port}/`]);
			assert.ok(logs.some((l) => /certificate .*cert\.pem \((mkcert|openssl)\)/.test(l)));
			const html = await new Promise<string>((resolve, reject) =>
				httpsRequest(
					{
						host: 'localhost',
						port: dev.port,
						path: '/',
						headers: DOCUMENT,
						rejectUnauthorized: false,
					},
					(res) => {
						let body = '';
						res.setEncoding('utf8');
						res.on('data', (c) => (body += c));
						res.on('end', () => resolve(body));
					},
				)
					.on('error', reject)
					.end(),
			);
			assert.match(html, PICKER_SCRIPT);
		} finally {
			await dev.close();
			await new Promise((r) => upstream.close(r));
		}
	});
});

describe('dev command', () => {
	test('detectUrl finds the first local URL in a line', () => {
		assert.equal(detectUrl('  ➜  Local:   http://localhost:5174/'), 'http://localhost:5174');
		assert.equal(
			detectUrl(
				'  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5199\x1b[22m/\x1b[39m',
			),
			'http://localhost:5199',
		);
		assert.equal(detectUrl('listening on http://0.0.0.0:3000'), 'http://localhost:3000');
		assert.equal(detectUrl('  ➜  Network: http://192.0.2.2:5174/'), null);
	});

	test('detects the target from the child output and kills the child on close', async () => {
		const script = `
const http = require('node:http');
const server = http.createServer((req, res) =>
	res.writeHead(200, { 'content-type': 'text/html' }).end('<html><body>child</body></html>'));
server.listen(0, '127.0.0.1', () => {
	console.log('  VITE v8  ready in 10 ms');
	console.log('  ➜  Local:   http://localhost:' + server.address().port + '/');
});
`;
		const dev = await startDev({
			command: [process.execPath, '-e', script],
			origins: [PARENT],
			host: '127.0.0.1',
			port: 0,
			https: false,
			childOutput: null,
		});
		const pid = dev.child?.pid;
		assert.ok(pid);
		assert.match(dev.target.origin, /^http:\/\/localhost:\d+$/);
		const html = await (await fetch(`http://127.0.0.1:${dev.port}/`, { headers: DOCUMENT })).text();
		assert.match(html, /child/);
		assert.match(html, PICKER_SCRIPT);
		await dev.close();
		await new Promise((r) => setTimeout(r, 200));
		assert.throws(() => process.kill(pid, 0), 'child still alive after close');
	});

	const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
	const scratch = () => mkdtempSync(join(tmpdir(), 'yubi-run-'));
	const until = async <T>(read: () => T | null | undefined | false, what: string) => {
		const deadline = Date.now() + 10_000;
		for (;;) {
			const value = read();
			if (value) return value;
			if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
			await new Promise((r) => setTimeout(r, 50));
		}
	};
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	const run = (dir: string, script: string) => {
		const child = spawn(
			process.execPath,
			[CLI, 'dev', '--no-cctui', '--http', '--port', '0', '--parent-origin', PARENT].concat([
				'--',
				process.execPath,
				'-e',
				script,
			]),
			{ cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] },
		);
		let out = '';
		child.stdout.on('data', (c) => (out += c));
		child.stderr.on('data', (c) => (out += c));
		const code = new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
		return { child, code, out: () => out };
	};
	const pidFile = "require('node:fs').writeFileSync('pid', String(process.pid));";
	const SERVES = `${pidFile}
const s = require('node:http').createServer((q, r) => r.end('ok'));
s.listen(0, '127.0.0.1', () => console.log('http://localhost:' + s.address().port + '/'));`;
	const pidIn = (dir: string) =>
		until(
			() => existsSync(join(dir, 'pid')) && Number(readFileSync(join(dir, 'pid'), 'utf8')),
			'the dev command started',
		);

	test('Ctrl-C during start-up stops the dev command too', async () => {
		const dir = scratch();
		const cli = run(dir, `${pidFile} setInterval(() => {}, 1000);`);
		const pid = await pidIn(dir);
		cli.child.kill('SIGINT');
		assert.equal(await cli.code, 130);
		await until(() => !alive(pid), 'the dev command ended');
	});

	test('the exit code tells a signal from a dev command that ended', async () => {
		const dir = scratch();
		const cli = run(dir, `${SERVES} process.on('SIGTERM', () => process.exit(0));`);
		await until(() => existsSync(join(dir, '.yubisashi/dev.json')), 'yubi dev is up');
		cli.child.kill('SIGTERM');
		assert.equal(await cli.code, 143);

		const other = scratch();
		const ended = run(other, SERVES);
		await until(() => existsSync(join(other, '.yubisashi/dev.json')), 'yubi dev is up');
		process.kill(await pidIn(other), 'SIGKILL');
		assert.equal(await ended.code, 137);
	});

	test('a start-up that fails after the dev command is up leaves nothing running', async () => {
		const dir = scratch();
		writeFileSync(join(dir, '.yubisashi'), 'a file where the state directory should go');
		await assert.rejects(
			startDev({
				command: [process.execPath, '-e', SERVES],
				cwd: dir,
				origins: [PARENT],
				port: 0,
				https: false,
				childOutput: null,
			}),
		);
		const pid = await pidIn(dir);
		await until(() => !alive(pid), 'the dev command ended');
	});

	test('the state directory ignores itself in any repository layout', async () => {
		const repo = scratch();
		execFileSync('git', ['init', '-q', repo]);
		const dir = join(repo, 'apps', 'web');
		mkdirSync(dir, { recursive: true });
		const upstream = upstreamServer();
		const dev = await proxied(await listen(upstream), { cwd: dir });
		try {
			assert.ok(existsSync(join(dir, '.yubisashi/dev.json')));
			const status = execFileSync('git', ['-C', repo, 'status', '--porcelain', '-uall']);
			assert.equal(status.toString(), '');
		} finally {
			await dev.close();
			upstream.close();
		}
	});

	const lookPage = async (dir: string) => {
		const err: string[] = [];
		const { look } = await import('../dist/look-cli.js');
		const res = await look({ cwd: dir } as never, 'page', {}, 1000);
		if ('message' in res) err.push(res.message);
		return { code: 'code' in res ? res.code : 0, message: err.join('') };
	};

	test('yubi look tells a stale state file from a running proxy', async () => {
		const upstream = upstreamServer();
		const dir = scratch();
		const dev = await proxied(await listen(upstream), { cwd: dir });
		try {
			const file = join(dir, '.yubisashi/dev.json');
			const state = JSON.parse(readFileSync(file, 'utf8'));
			assert.equal((await lookPage(dir)).code, 4, 'the proxy answers: no browser');
			writeFileSync(file, JSON.stringify({ ...state, token: 'from-another-run' }));
			const other = await lookPage(dir);
			assert.equal(other.code, 3);
			assert.match(other.message, /belongs to another one.*stale/);
			const dead = spawnSync(process.execPath, ['-e', '']).pid;
			writeFileSync(file, JSON.stringify({ ...state, pid: dead }));
			const gone = await lookPage(dir);
			assert.equal(gone.code, 3);
			assert.match(gone.message, /its process \d+ is gone/);
			writeFileSync(file, JSON.stringify(state));
		} finally {
			await dev.close();
			upstream.close();
		}
	});

	const hasIpv6 = Object.values(networkInterfaces()).some((all) =>
		all?.some((i) => i.address === '::1'),
	);
	test('yubi look reaches a proxy bound to ::1', { skip: !hasIpv6 }, async () => {
		const upstream = upstreamServer();
		const dir = scratch();
		const dev = await proxied(await listen(upstream), { cwd: dir, host: '::1' });
		try {
			assert.equal((await lookPage(dir)).code, 4, 'answered: no browser has the app open');
		} finally {
			await dev.close();
			upstream.close();
		}
	});

	test('IPv6 addresses are bracketed in URLs and named as addresses in certificates', async () => {
		assert.deepEqual(reachableUrls('fd00::5', 4780, 'https'), ['https://[fd00::5]:4780/']);
		const { cert } = ensureCert(['fd00::5'], CERT_DIR);
		assert.match(new X509Certificate(cert).subjectAltName ?? '', /IP Address:FD00:0:0:0:0:0:0:5/i);
		assert.ok(namesFor('::1').includes('::1'));
	});

	test('a dev server with a self-signed certificate counts as ready', async () => {
		const { key, cert } = ensureCert(['localhost'], CERT_DIR);
		const upstream = createHttpsServer({ key, cert }, (_req, res) => res.end('ok'));
		await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
		const dev = await proxied(`https://localhost:${(upstream.address() as AddressInfo).port}`, {
			readyTimeout: 3000,
			noLook: true,
		});
		await dev.close();
		upstream.close();
	});
});

describe('cctui preview', () => {
	const bin = mkdtempSync(join(tmpdir(), 'yubi-cctui-'));
	const log = join(bin, 'calls.log');
	writeFileSync(
		join(bin, 'cctui-daemon'),
		`#!/bin/sh\necho "$@" >> "${log}"\n[ "$2" = open ] && echo "https://cctui-pv-abc123.example.com/"\nexit 0\n`,
	);
	chmodSync(join(bin, 'cctui-daemon'), 0o755);
	let upstream: Server;
	let target: string;
	before(async () => {
		upstream = upstreamServer();
		target = await listen(upstream);
	});
	after(() => new Promise((r) => upstream.close(r)));

	test('findCctui looks the daemon up on PATH', () => {
		assert.equal(findCctui({ PATH: `/nonexistent:${bin}` }), join(bin, 'cctui-daemon'));
		assert.equal(findCctui({ PATH: '/nonexistent' }), null);
		assert.equal(findCctui({}), null);
	});

	test('--session stands in for CCTUI_SESSION_ID, and wins over it', () => {
		const daemon = join(bin, 'cctui-daemon');
		const env = { PATH: bin };
		assert.deepEqual(resolveCctui({ session: 'sess-flag', env }), {
			bin: daemon,
			sessionId: 'sess-flag',
		});
		assert.deepEqual(resolveCctui({ env: { ...env, CCTUI_SESSION_ID: 'sess-env' } }), {
			bin: daemon,
			sessionId: 'sess-env',
		});
		assert.deepEqual(
			resolveCctui({ session: 'sess-flag', env: { ...env, CCTUI_SESSION_ID: 'sess-env' } }),
			{ bin: daemon, sessionId: 'sess-flag' },
		);
		assert.equal(resolveCctui({ env }), undefined, 'no session id anywhere');
		assert.equal(resolveCctui({ session: '  ', env }), undefined, 'a blank flag is no id');
		assert.equal(resolveCctui({ session: 'sess-flag', noCctui: true, env }), undefined);
		assert.equal(
			resolveCctui({ session: 'sess-flag', env: { PATH: '/nonexistent' } }),
			undefined,
			'no daemon on PATH',
		);
	});

	test('publishes the loopback proxy as a preview and closes it on exit', async () => {
		const dev = await startDev({
			target,
			origins: [PARENT],
			port: 0,
			https: false,
			cctui: { sessionId: 'sess-1', bin: join(bin, 'cctui-daemon') },
		});
		assert.deepEqual(dev.urls, ['https://cctui-pv-abc123.example.com/']);
		const res = await fetch(`http://127.0.0.1:${dev.port}/`, { headers: DOCUMENT });
		assert.match(await res.text(), PICKER_SCRIPT);
		await dev.close();
		assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
			`preview open --port ${dev.port} --session sess-1`,
			`preview close --port ${dev.port} --session sess-1`,
		]);
	});

	test('requests sent under the preview origin reach the app as its own', async () => {
		const dev = await startDev({
			target,
			origins: [PARENT],
			port: 0,
			https: false,
			noLook: true,
			cctui: { sessionId: 'sess-1', bin: join(bin, 'cctui-daemon') },
		});
		try {
			const preview = 'https://cctui-pv-abc123.example.com';
			const own = await fetch(`http://127.0.0.1:${dev.port}/`, {
				headers: { origin: preview, referer: `${preview}/form` },
			});
			assert.equal(own.headers.get('x-seen-origin'), target);
			assert.equal(own.headers.get('x-seen-referer'), `${target}/form`);
			const foreign = await fetch(`http://127.0.0.1:${dev.port}/`, {
				headers: { origin: 'https://evil.example', referer: `${preview}.evil.example/` },
			});
			assert.equal(foreign.headers.get('x-seen-origin'), 'https://evil.example');
			assert.equal(foreign.headers.get('x-seen-referer'), `${preview}.evil.example/`);
		} finally {
			await dev.close();
		}
	});

	test('fails to start when the daemon refuses', async () => {
		writeFileSync(join(bin, 'broken'), '#!/bin/sh\necho "no such session" >&2\nexit 1\n');
		chmodSync(join(bin, 'broken'), 0o755);
		await assert.rejects(
			startDev({
				target,
				origins: [PARENT],
				port: 0,
				https: false,
				cctui: { sessionId: 'sess-1', bin: join(bin, 'broken') },
			}),
			/preview open failed: no such session/,
		);
	});
});

const HARNESS = `<!doctype html><html><body style="margin:0">
	<script>
		window.messages = [];
		addEventListener('message', (e) => {
			if (e.source === document.getElementById('app')?.contentWindow) window.messages.push(e.data);
		});
		window.frameApp = (src) => {
			const f = document.createElement('iframe');
			f.id = 'app';
			f.src = src;
			f.style.cssText = 'display:block;width:1000px;height:700px;border:0';
			document.body.append(f);
		};
		window.send = (m) => document.getElementById('app').contentWindow.postMessage({ yubi: 1, ...m }, '*');
	</script></body></html>`;

const harnessServer = () =>
	createHttpServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(HARNESS));

describe('hot reload through the proxy', () => {
	const root = mkdtempSync(join(tmpdir(), 'yubi-hmr-'));
	const css = join(root, 'style.css');
	let harness: Server;
	let harnessOrigin: string;
	let vite: Awaited<ReturnType<typeof createVite>>;
	let dev: DevHandle;
	let browser: Browser;

	before(async () => {
		writeFileSync(
			join(root, 'index.html'),
			'<!doctype html><html><head><title>hmr</title></head><body><h1>hot</h1><script type="module" src="/main.js"></script></body></html>',
		);
		writeFileSync(join(root, 'main.js'), "import './style.css';\n");
		writeFileSync(css, 'h1 { color: rgb(1, 2, 3); }\n');
		harness = harnessServer();
		harnessOrigin = await listen(harness);
		vite = await createVite({
			root,
			configFile: false,
			logLevel: 'silent',
			server: { host: '127.0.0.1', port: 0 },
		});
		await vite.listen();
		const address = vite.httpServer?.address() as AddressInfo;
		dev = await proxied(`http://127.0.0.1:${address.port}`, { origins: [harnessOrigin] });
		browser = await chromium.launch();
	});

	after(async () => {
		await browser?.close();
		await dev?.close();
		await vite?.close();
		await new Promise((r) => harness.close(r));
		rmSync(root, { recursive: true, force: true });
	});

	test('a CSS edit after a failed compile still reaches the framed page, and a dropped socket is reported', async () => {
		const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
		page.setDefaultTimeout(15000);
		await page.goto(`${harnessOrigin}/`);
		await page.evaluate(
			(src) => (window as unknown as { frameApp: (s: string) => void }).frameApp(src),
			`http://127.0.0.1:${dev.port}/`,
		);
		await page.frameLocator('#app').locator('[data-yubi="root"]').waitFor();
		const app = page.frames().find((f) => f !== page.mainFrame());
		assert.ok(app);
		const hmr = () =>
			page.evaluate(() =>
				((window as { messages?: { type: string; status?: string }[] }).messages ?? [])
					.filter((m) => m.type === 'hmr')
					.map((m) => m.status),
			);
		const color = (want: string) =>
			app.waitForFunction(
				(c) => getComputedStyle(document.querySelector('h1') as Element).color === c,
				want,
			);
		await color('rgb(1, 2, 3)');
		await page.waitForFunction(() =>
			(window as { messages?: { type: string; status?: string }[] }).messages?.some(
				(m) => m.type === 'hmr' && m.status === 'connected',
			),
		);
		await app.evaluate(() => {
			(window as { __kept?: number }).__kept = 1;
		});

		writeFileSync(css, 'h1 { color: rgb(10, 20, 30); }\n');
		await color('rgb(10, 20, 30)');
		writeFileSync(css, 'h1 { color: rgb(40, 50, 60);\n');
		await new Promise((r) => setTimeout(r, 1500));
		writeFileSync(css, 'h1 { color: rgb(70, 80, 90); }\n');
		await color('rgb(70, 80, 90)');
		assert.equal(await app.evaluate(() => (window as { __kept?: number }).__kept), 1);
		assert.deepEqual(await hmr(), ['connected']);

		await vite.ws.close();
		await page.waitForFunction(() =>
			(window as { messages?: { type: string; status?: string }[] }).messages?.some(
				(m) => m.type === 'hmr' && m.status === 'lost',
			),
		);
		assert.deepEqual((await hmr()).slice(0, 2), ['connected', 'lost']);
		await page.close();
	});
});

describe('browser', () => {
	let harness: Server;
	let harnessOrigin: string;
	let vite: Awaited<ReturnType<typeof createVite>>;
	let dev: DevHandle;
	let browser: Browser;

	before(async () => {
		harness = harnessServer();
		harnessOrigin = await listen(harness);
		vite = await createVite({
			root: VITE_ROOT,
			configFile: false,
			logLevel: 'silent',
			server: { host: '127.0.0.1', port: 0 },
		});
		await vite.listen();
		const address = vite.httpServer?.address() as AddressInfo;
		dev = await proxied(`http://127.0.0.1:${address.port}`, {
			https: true,
			certDir: CERT_DIR,
			origins: [harnessOrigin],
		});
		browser = await chromium.launch();
	});

	after(async () => {
		await browser?.close();
		await dev?.close();
		await vite?.close();
		await new Promise((r) => harness.close(r));
	});

	test('a parent on another origin frames the https proxy and receives a pick', async () => {
		const page = await browser.newPage({
			viewport: { width: 1200, height: 800 },
			ignoreHTTPSErrors: true,
		});
		page.setDefaultTimeout(10000);
		await page.goto(`${harnessOrigin}/`);
		await page.evaluate(
			(src) => (window as unknown as { frameApp: (s: string) => void }).frameApp(src),
			`https://localhost:${dev.port}/`,
		);
		const frame = page.frameLocator('#app');
		await frame.locator('[data-yubi="root"]').waitFor();
		await page.waitForFunction(() =>
			(window as { messages?: { type: string }[] }).messages?.some((m) => m.type === 'route'),
		);
		await page.evaluate(() =>
			(window as unknown as { send: (m: unknown) => void }).send({ type: 'pick:start' }),
		);
		await frame.locator('[data-yubi="glass"]').waitFor({ state: 'visible' });
		const box = await frame.locator('#go').boundingBox();
		assert.ok(box);
		await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
		await page.waitForFunction(() =>
			(window as { messages?: { type: string }[] }).messages?.some(
				(m) => m.type === 'pick:selected',
			),
		);
		const messages = await page.evaluate(
			() => (window as { messages?: ChildMessage[] }).messages ?? [],
		);
		const selected = messages.find((m) => m.type === 'pick:selected');
		assert.ok(selected && selected.type === 'pick:selected');
		assert.equal(selected.targets[0]?.tag, 'button');
		assert.equal(selected.targets[0]?.text, 'Go');
		await page.close();
	});
});
