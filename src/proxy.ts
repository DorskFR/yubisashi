import { readFile } from 'node:fs/promises';
import { type IncomingMessage, request, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, isIP, type Socket } from 'node:net';
import type { Duplex, Readable } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { bootstrap, CSP_HEADERS, frameAncestors, isNavigation, relaxCsp } from './frame.ts';
import { createInjector } from './inject.ts';
import { createLookChannel, type LookChannel } from './look.ts';
import { HMR_WATCH_JS, HMR_WATCH_PATH } from './picker/hmr-watch.ts';

export const PICKER_PATH = '/__yubi/picker.js';
export const RASTER_PATH = '/__yubi/raster.js';
const PICKER_DIR = new URL('./picker/', import.meta.url);
const MODULE_PREFIX = '/__yubi/picker/';

/** The DOM-to-canvas renderer's ESM bundle, resolved once; null when the dependency is missing. */
function rasterFile(): string | null {
	try {
		return fileURLToPath(import.meta.resolve('modern-screenshot'));
	} catch {
		return null;
	}
}

export type ProxyOptions = {
	target: URL;
	origins: string[];
	/** Token the CLI must present on `POST /__yubi/look`; without it there is no look channel. */
	lookToken?: string;
	lookTimeout?: number;
	/** Names the proxy is reached under, besides loopback and IP addresses. */
	hosts?: string[];
};

export type Proxy = {
	request: (req: IncomingMessage, res: ServerResponse) => void;
	upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
	look: LookChannel | null;
	/** Another origin the browser knows this proxy by, e.g. a tunnel in front of it. */
	addOrigin: (url: string) => void;
	close: () => void;
};

const selfOrigin = (req: IncomingMessage) => {
	const secure = 'encrypted' in req.socket && req.socket.encrypted;
	return `${secure ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}`;
};

const acceptsHtml = (req: IncomingMessage) => (req.headers.accept ?? '').includes('text/html');

const hostName = (host: string) =>
	host
		.replace(/:\d+$/, '')
		.replace(/^\[(.*)\]$/, '$1')
		.toLowerCase();

function requestHeaders(req: IncomingMessage, target: URL, own: string[]) {
	const headers: Record<string, string | string[] | undefined> = {
		...req.headers,
		host: target.host,
	};
	if (typeof headers.origin === 'string' && own.includes(headers.origin))
		headers.origin = target.origin;
	const { referer } = headers;
	const from =
		typeof referer === 'string' && own.find((o) => referer === o || referer.startsWith(`${o}/`));
	if (from) headers.referer = target.origin + (referer as string).slice(from.length);
	if (acceptsHtml(req)) headers['accept-encoding'] = 'identity';
	return headers;
}

/** The review panel is another site, so a framed app's cookies must be allowed cross-site (partitioned per panel). */
export function frameCookie(cookie: string): string {
	const kept = cookie
		.split(';')
		.map((part) => part.trim())
		.filter((part) => part && !/^(samesite|secure|partitioned)\b/i.test(part));
	return [...kept, 'SameSite=None', 'Secure', 'Partitioned'].join('; ');
}

function responseHeaders(
	headers: IncomingMessage['headers'],
	target: URL,
	self: string,
	origins: string[],
) {
	const out = { ...headers };
	delete out['x-frame-options'];
	for (const name of CSP_HEADERS) {
		const value = out[name];
		if (typeof value === 'string') out[name] = relaxCsp(value, origins);
	}
	if (!out['content-security-policy'] && (out['content-type'] ?? '').includes('text/html'))
		out['content-security-policy'] = frameAncestors(origins);
	if (typeof out.location === 'string' && out.location.startsWith(target.origin))
		out.location = out.location.slice(target.origin.length) || '/';
	if (self.startsWith('https:') && out['set-cookie'])
		out['set-cookie'] = out['set-cookie'].map(frameCookie);
	return out;
}

/** The body as plain bytes; null for an encoding this proxy cannot read. */
function decoded(up: IncomingMessage, encoding: string): Readable | null {
	switch (encoding) {
		case 'gzip':
		case 'x-gzip':
			return up.pipe(createGunzip());
		case 'deflate':
			return up.pipe(createInflate());
		case 'br':
			return up.pipe(createBrotliDecompress());
		case '':
		case 'identity':
			return up;
		default:
			return null;
	}
}

async function servePicker(
	pathname: string,
	res: ServerResponse,
	origins: string[],
	look: boolean,
) {
	res.setHeader('content-type', 'text/javascript; charset=utf-8');
	res.setHeader('cache-control', 'no-store');
	if (pathname === PICKER_PATH)
		return res.end(bootstrap(`${MODULE_PREFIX}index.js`, origins, { look }));
	const file = pathname.slice(MODULE_PREFIX.length);
	if (!/^[\w-]+\.js$/.test(file)) return res.writeHead(404).end();
	try {
		res.end(await readFile(fileURLToPath(new URL(file, PICKER_DIR))));
	} catch {
		res.writeHead(404).end();
	}
}

async function serveRaster(res: ServerResponse) {
	const file = rasterFile();
	res.setHeader('cache-control', 'no-store');
	if (!file) {
		res.writeHead(404, { 'content-type': 'text/plain' });
		return res.end('yubisashi: modern-screenshot is not installed next to @dorsk/yubisashi');
	}
	try {
		const body = await readFile(file);
		res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
		res.end(body);
	} catch {
		res.writeHead(404).end();
	}
}

function fail(res: ServerResponse, message: string) {
	if (res.headersSent) return void res.destroy();
	res.writeHead(502, { 'content-type': 'text/plain' });
	res.end(`yubisashi: ${message}`);
}

export function createProxy(options: ProxyOptions): Proxy {
	const { target, origins, lookToken, lookTimeout } = options;
	const send = target.protocol === 'https:' ? httpsRequest : request;
	const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
	const tunnels = new Set<Duplex>();
	const look = lookToken ? createLookChannel({ token: lookToken, timeout: lookTimeout }) : null;

	const publicOrigins = new Set<string>();
	const names = new Set(['localhost', target.hostname, ...(options.hosts ?? [])].map(hostName));

	/** A DNS-rebinding page reaches this proxy under its own name, never under an address. */
	const knownHost = (req: IncomingMessage) => {
		if (req.headers.host === undefined) return true;
		const name = hostName(req.headers.host);
		return names.has(name) || name.endsWith('.localhost') || isIP(name) !== 0;
	};

	const proxyRequest = (req: IncomingMessage, res: ServerResponse) => {
		if (!knownHost(req)) {
			res.writeHead(403, { 'content-type': 'text/plain' });
			res.end(`yubisashi: unknown host ${req.headers.host}; pass its name with --advertise\n`);
			return;
		}
		const pathname = (req.url ?? '/').split('?')[0] ?? '/';
		if (pathname === PICKER_PATH || pathname.startsWith(MODULE_PREFIX)) {
			void servePicker(pathname, res, origins, look !== null);
			return;
		}
		if (look && pathname === RASTER_PATH) {
			void serveRaster(res);
			return;
		}
		if (pathname === HMR_WATCH_PATH) {
			res.writeHead(200, {
				'content-type': 'text/javascript; charset=utf-8',
				'cache-control': 'no-store',
			});
			res.end(HMR_WATCH_JS);
			return;
		}
		if (look?.handle(req, res)) return;
		const self = selfOrigin(req);
		const upstream = send(
			{
				protocol: target.protocol,
				hostname: target.hostname,
				port,
				method: req.method,
				path: req.url,
				headers: requestHeaders(req, target, [self, ...publicOrigins]),
				rejectUnauthorized: false,
			},
			(up) => {
				const headers = responseHeaders(up.headers, target, self, origins);
				const status = up.statusCode ?? 502;
				if (!isNavigation(req.headers) || !(headers['content-type'] ?? '').includes('text/html')) {
					res.writeHead(status, headers);
					up.on('aborted', () => res.destroy());
					up.on('error', () => res.destroy());
					up.pipe(res);
					return;
				}
				const page = decoded(up, (headers['content-encoding'] ?? '').toLowerCase());
				if (!page) {
					res.writeHead(status, headers);
					up.pipe(res);
					return;
				}
				const injector = createInjector({
					contentType: headers['content-type'] ?? '',
					first: HMR_WATCH_PATH,
					picker: PICKER_PATH,
				});
				for (const name of ['content-encoding', 'transfer-encoding', 'content-length'])
					delete headers[name];
				const start = () => {
					if (!res.headersSent) res.writeHead(status, headers);
				};
				const broken = (err?: Error) =>
					fail(res, `${target.origin} sent a broken page (${err?.message ?? 'aborted'})`);
				up.on('aborted', () => broken());
				up.on('error', broken);
				if (page !== up) page.on('error', broken);
				page.on('data', (chunk: Buffer) => {
					const out = injector.push(chunk);
					if (!out.length) return;
					start();
					if (res.write(out)) return;
					page.pause();
					res.once('drain', () => page.resume());
				});
				page.on('end', () => {
					start();
					res.end(injector.end());
				});
			},
		);
		upstream.on('error', (err) => {
			fail(res, `${target.origin} is not reachable (${err.message})`);
		});
		res.on('close', () => {
			if (!res.writableFinished) upstream.destroy();
		});
		req.pipe(upstream);
	};

	const proxyUpgrade = (req: IncomingMessage, client: Duplex, head: Buffer) => {
		if (!knownHost(req)) {
			client.on('error', () => client.destroy());
			client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
			return;
		}
		const upstream: Socket =
			target.protocol === 'https:'
				? tlsConnect({ host: target.hostname, port, rejectUnauthorized: false })
				: connect(port, target.hostname);
		upstream.once(target.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
			const lines = [`${req.method} ${req.url} HTTP/1.1`];
			for (const [key, value] of Object.entries(
				requestHeaders(req, target, [selfOrigin(req), ...publicOrigins]),
			))
				for (const v of Array.isArray(value) ? value : [value])
					if (v !== undefined) lines.push(`${key}: ${v}`);
			upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
			if (head.length) upstream.write(head);
			upstream.pipe(client).pipe(upstream);
		});
		tunnels.add(client);
		const close = () => {
			tunnels.delete(client);
			upstream.destroy();
			client.destroy();
		};
		for (const socket of [upstream, client]) {
			socket.on('error', close);
			socket.on('close', close);
		}
	};

	return {
		request: proxyRequest,
		upgrade: proxyUpgrade,
		look,
		addOrigin: (url) => {
			const { origin, hostname } = new URL(url);
			publicOrigins.add(origin);
			names.add(hostName(hostname));
		},
		close: () => {
			look?.close();
			for (const socket of tunnels) socket.destroy();
		},
	};
}
