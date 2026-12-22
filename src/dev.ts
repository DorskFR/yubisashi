import { type ChildProcess, execFile, spawn } from 'node:child_process';
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { type AddressInfo, createServer as createNetServer, isIPv6 } from 'node:net';
import { delimiter, join } from 'node:path';
import { createSecureContext, type SecureContext, TLSSocket } from 'node:tls';
import { cacheDir, ensureCert, namesFor } from './cert.ts';
import { DEFAULT_LOOK_TIMEOUT, newToken } from './look.ts';
import { createProxy } from './proxy.ts';

export type DevOptions = {
	command?: string[];
	cwd?: string;
	target?: string;
	port?: number;
	host?: string;
	origins: string[];
	https?: boolean;
	/** Certificate + key to serve instead of a generated self-signed one. */
	tls?: TlsFiles;
	/** Host name or address printed in URLs (and added to a generated certificate). */
	advertise?: string;
	certDir?: string;
	log?: (line: string) => void;
	childOutput?: NodeJS.WritableStream | null;
	detectTimeout?: number;
	readyTimeout?: number;
	/** Publish the proxy as a cctui preview of this session instead of printing local URLs. */
	cctui?: CctuiOptions;
	/** Seconds a `yubi look` request waits for the browser before 504. */
	lookTimeout?: number;
	/** Skip the look channel and its state file. */
	noLook?: boolean;
	/** Stops a start-up that is still under way, and the dev command with it. */
	signal?: AbortSignal;
};

export const STATE_DIR = '.yubisashi';
export const STATE_FILE = 'dev.json';

/** What `yubi look` needs to reach the proxy that `yubi dev` started in the same directory. */
export type DevState = {
	scheme: 'http' | 'https';
	host: string;
	port: number;
	token: string;
	pid: number;
};

export const statePath = (cwd: string) => join(cwd, STATE_DIR, STATE_FILE);

export function readDevState(cwd: string): DevState | null {
	try {
		const parsed = JSON.parse(readFileSync(statePath(cwd), 'utf8')) as Partial<DevState>;
		if (typeof parsed.port !== 'number' || typeof parsed.token !== 'string') return null;
		return {
			scheme: parsed.scheme === 'https' ? 'https' : 'http',
			host: parsed.host || '127.0.0.1',
			port: parsed.port,
			token: parsed.token,
			pid: parsed.pid ?? 0,
		};
	} catch {
		return null;
	}
}

function writeDevState(cwd: string, state: DevState) {
	mkdirSync(join(cwd, STATE_DIR), { recursive: true });
	const ignore = join(cwd, STATE_DIR, '.gitignore');
	if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
	writeFileSync(statePath(cwd), `${JSON.stringify(state, null, '\t')}\n`, { mode: 0o600 });
}

function removeDevState(cwd: string, token: string) {
	if (readDevState(cwd)?.token !== token) return;
	rmSync(statePath(cwd), { force: true });
}

export type CctuiOptions = { sessionId: string; bin?: string };

export const CCTUI_BIN = 'cctui-daemon';

/** Path of `cctui-daemon` when it is on PATH, else null. */
export function findCctui(env: NodeJS.ProcessEnv = process.env): string | null {
	for (const dir of (env.PATH ?? '').split(delimiter)) {
		if (!dir) continue;
		const file = join(dir, CCTUI_BIN);
		try {
			accessSync(file, constants.X_OK);
			return file;
		} catch {}
	}
	return null;
}

/** The cctui session this run publishes a preview of. `--session` wins over
 *  `CCTUI_SESSION_ID`, which adapters other than claude-code do not always set. */
export function resolveCctui(input: {
	session?: string;
	noCctui?: boolean;
	env?: NodeJS.ProcessEnv;
}): CctuiOptions | undefined {
	if (input.noCctui) return undefined;
	const env = input.env ?? process.env;
	const sessionId = input.session?.trim() || env.CCTUI_SESSION_ID;
	if (!sessionId) return undefined;
	const bin = findCctui(env);
	return bin ? { bin, sessionId } : undefined;
}

function cctuiPreview(bin: string, action: 'open' | 'close', port: number, sessionId: string) {
	return new Promise<string>((resolve, reject) => {
		execFile(
			bin,
			['preview', action, '--port', String(port), '--session', sessionId],
			{ timeout: 30000 },
			(err, stdout, stderr) => {
				if (err)
					reject(
						new Error(
							`yubisashi: ${CCTUI_BIN} preview ${action} failed: ${stderr.trim() || err.message}`,
						),
					);
				else resolve(stdout.trim());
			},
		);
	});
}

export type DevHandle = {
	target: URL;
	urls: string[];
	port: number;
	child: ChildProcess | null;
	close: () => Promise<void>;
};

export const FALLBACK_TARGET = 'http://localhost:5173';
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d+\/?/;

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');

export const detectUrl = (line: string) => {
	const found = line.replace(ANSI, '').match(LOCAL_URL)?.[0];
	if (!found) return null;
	const url = new URL(found);
	if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = 'localhost';
	return url.origin;
};

export const killTree = (child: ChildProcess | null, signal: NodeJS.Signals = 'SIGTERM') => {
	if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
	try {
		process.kill(-child.pid, signal);
	} catch {
		child.kill(signal);
	}
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Any answer counts, over a self-signed certificate too: the proxy accepts the same. */
const probe = (target: URL) =>
	new Promise<void>((resolve, reject) => {
		const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
		const req = send(target, { rejectUnauthorized: false, timeout: 2000 }, (res) => {
			res.destroy();
			resolve();
		});
		req.on('timeout', () => req.destroy(new Error('no answer within 2s')));
		req.on('error', reject);
		req.end();
	});

async function waitReachable(target: URL, timeout: number, signal?: AbortSignal) {
	const deadline = Date.now() + timeout;
	let last = '';
	while (Date.now() < deadline && !signal?.aborted) {
		try {
			return await probe(target);
		} catch (err) {
			last = (err as Error).message || String((err as NodeJS.ErrnoException).code);
			await sleep(250);
		}
	}
	throw new Error(
		`yubisashi: ${target.origin} did not answer within ${timeout}ms${last && ` (${last})`}`,
	);
}

function startChild(command: string[], cwd: string, out: NodeJS.WritableStream | null) {
	const [cmd, ...args] = command;
	if (!cmd) return { child: null, detected: Promise.resolve<string | null>(null) };
	const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'], detached: true });
	const detected = new Promise<string | null>((resolve) => {
		let rest = '';
		child.stdout?.on('data', (chunk: Buffer) => {
			out?.write(chunk);
			rest += chunk.toString('utf8');
			const lines = rest.split('\n');
			rest = lines.pop() ?? '';
			for (const line of lines) {
				const url = detectUrl(line);
				if (url) resolve(url);
			}
		});
		child.on('exit', () => resolve(null));
	});
	return { child, detected };
}

const WILDCARD = new Set(['0.0.0.0', '::']);
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/** URLs to print: the advertised name if given, else the bound address; never a scan of the machine's interfaces. */
export function reachableUrls(host: string, port: number, scheme: string, advertise?: string) {
	const name = advertise || (WILDCARD.has(host) || LOOPBACK.has(host) ? 'localhost' : host);
	return [`${scheme}://${isIPv6(name) ? `[${name}]` : name}:${port}/`];
}

export type TlsFiles = { key: Buffer; cert: Buffer };

/** Where the CLI on this machine reaches a server bound to `address`. */
const localAddress = (address: string) =>
	address === '0.0.0.0' ? '127.0.0.1' : address === '::' ? '::1' : address;

/** TLS in front of `app`: the caller's certificate, else a generated one per local address naming only that address. */
function tlsListener(
	app: Server,
	options: {
		host: string;
		tls?: TlsFiles;
		advertise?: string;
		certDir: string;
		log: (line: string) => void;
	},
) {
	const { host, tls, advertise, certDir, log } = options;
	const fixed = tls && createSecureContext(tls);
	const contexts = new Map<string, SecureContext>();
	const contextFor = (address: string) => {
		if (fixed) return fixed;
		const names = [...namesFor(address), ...(advertise ? [advertise] : [])];
		const id = names.join(',');
		let ctx = contexts.get(id);
		if (!ctx) {
			const cert = ensureCert(names, certDir);
			ctx = createSecureContext({ key: cert.key, cert: cert.cert });
			contexts.set(id, ctx);
			log(`yubisashi: self-signed certificate ${cert.file} (${cert.tool}) for ${names.join(', ')}`);
		}
		return ctx;
	};
	contextFor(WILDCARD.has(host) ? '127.0.0.1' : host);
	return createNetServer((socket) => {
		const secure = new TLSSocket(socket, {
			isServer: true,
			secureContext: contextFor(socket.localAddress ?? '127.0.0.1'),
		});
		secure.on('error', () => socket.destroy());
		app.emit('connection', secure);
	});
}

export async function startDev(options: DevOptions): Promise<DevHandle> {
	const {
		command = [],
		cwd = process.cwd(),
		port = 4780,
		host = '127.0.0.1',
		origins,
		https = true,
		log = () => {},
		childOutput = process.stdout,
		detectTimeout = 15000,
		readyTimeout = 120000,
	} = options;
	if (!origins.length)
		throw new Error('yubisashi: --parent-origin (or YUBI_PARENT_ORIGIN) is required');

	const { signal } = options;
	const scheme = https ? 'https' : 'http';
	const lookToken = options.noLook ? undefined : newToken();
	const cctui = options.cctui && {
		bin: options.cctui.bin ?? CCTUI_BIN,
		sessionId: options.cctui.sessionId,
	};
	const { child, detected } = startChild(command, cwd, childOutput);
	const exited = new Promise<never>((_, reject) =>
		child?.on('exit', (code) => reject(new Error(`yubisashi: dev command exited with ${code}`))),
	);
	const interrupted = new Promise<never>((_, reject) => {
		const stop = () => reject(new Error('yubisashi: interrupted'));
		if (signal?.aborted) stop();
		else signal?.addEventListener('abort', stop, { once: true });
	});
	for (const p of [exited, interrupted]) p.catch(() => {});

	let proxy: ReturnType<typeof createProxy> | undefined;
	let app: Server | undefined;
	let server: Server | ReturnType<typeof createNetServer> | undefined;
	let preview: { port: number; url: Promise<string> } | undefined;

	let closing: Promise<void> | undefined;
	const close = () => {
		closing ??= shutDown();
		return closing;
	};
	async function shutDown() {
		if (lookToken) removeDevState(cwd, lookToken);
		killTree(child);
		if (cctui && preview) {
			const { port, url } = preview;
			const opened = await url.then(
				() => true,
				() => false,
			);
			if (opened) await cctuiPreview(cctui.bin, 'close', port, cctui.sessionId).catch(() => {});
		}
		proxy?.close();
		app?.closeAllConnections();
		await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
		if (child?.pid && child.exitCode === null && child.signalCode === null)
			await new Promise<void>((r) => {
				const t = setTimeout(() => {
					killTree(child, 'SIGKILL');
					r();
				}, 3000);
				child.once('exit', () => {
					clearTimeout(t);
					r();
				});
			});
	}

	async function start(): Promise<DevHandle> {
		let targetUrl = options.target;
		if (!targetUrl) {
			const found = child
				? await Promise.race([detected, sleep(detectTimeout).then(() => null)])
				: null;
			targetUrl = found ?? FALLBACK_TARGET;
			log(
				found
					? `yubisashi: target ${found} (from dev server output)`
					: `yubisashi: target ${targetUrl}`,
			);
		}
		const target = new URL(targetUrl);
		await Promise.race([waitReachable(target, readyTimeout, signal), ...(child ? [exited] : [])]);
		signal?.throwIfAborted();

		proxy = createProxy({
			target,
			origins,
			lookToken,
			lookTimeout: (options.lookTimeout ?? DEFAULT_LOOK_TIMEOUT / 1000) * 1000,
			hosts: [host, ...(options.advertise ? [options.advertise] : [])],
		});
		app = createHttpServer(proxy.request);
		app.on('upgrade', proxy.upgrade);
		const listener = https
			? tlsListener(app, {
					host,
					tls: options.tls,
					advertise: options.advertise,
					certDir: options.certDir ?? cacheDir(),
					log,
				})
			: app;
		server = listener;
		await new Promise<void>((resolve, reject) => {
			listener.once('error', reject);
			listener.listen(port, host, resolve);
		});
		signal?.throwIfAborted();
		const bound = listener.address() as AddressInfo;
		let urls: string[];
		if (cctui) {
			preview = {
				port: bound.port,
				url: cctuiPreview(cctui.bin, 'open', bound.port, cctui.sessionId),
			};
			const url = await preview.url;
			signal?.throwIfAborted();
			if (URL.canParse(url)) proxy.addOrigin(url);
			urls = [url];
		} else urls = reachableUrls(host, bound.port, scheme, options.advertise);
		if (lookToken)
			writeDevState(cwd, {
				scheme,
				host: localAddress(bound.address),
				port: bound.port,
				token: lookToken,
				pid: process.pid,
			});
		child?.on('exit', () => void close());
		return { target, urls, port: bound.port, child, close };
	}

	try {
		return await Promise.race([start(), interrupted]);
	} catch (err) {
		await close();
		throw err;
	}
}
