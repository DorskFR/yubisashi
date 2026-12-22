import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createInjector, HEAD_MAX } from '../dist/inject.js';

const make = (contentType = 'text/html; charset=utf-8') =>
	createInjector({ contentType, first: '/first.js', picker: '/picker.js' });
const FIRST = '<script src="/first.js"></script>';
const PICKER = '<script type="module" src="/picker.js"></script>';

const run = (chunks: (string | Buffer)[], contentType?: string) => {
	const injector = make(contentType);
	const out = chunks.map((c) => injector.push(Buffer.from(c as string)));
	return Buffer.concat([...out, injector.end()]);
};

describe('createInjector', () => {
	test('the first script opens the head and the picker closes it, wherever the chunks are cut', () => {
		const page = '<!doctype html><html><head><title>é</title></head><body>日本</body></html>';
		const expected = page
			.replace('<head>', `<head>${FIRST}`)
			.replace('</head>', `${PICKER}</head>`);
		const bytes = Buffer.from(page);
		for (let cut = 0; cut <= bytes.length; cut++)
			assert.equal(
				run([bytes.subarray(0, cut), bytes.subarray(cut)]).toString(),
				expected,
				`${cut}`,
			);
	});

	test('the head goes out as soon as it is complete, and the rest untouched', () => {
		const injector = make();
		assert.equal(injector.push(Buffer.from('<head><title>x</title>')).length, 0);
		assert.match(
			injector.push(Buffer.from('</head><body>')).toString(),
			/picker\.js.*<\/head><body>$/,
		);
		const late = Buffer.from('</head> late');
		assert.equal(injector.push(late), late);
		assert.equal(injector.end().length, 0);
	});

	test('the bytes of a Shift_JIS page are kept', () => {
		const text = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]);
		const [before, after] = ['<html><head></head><body>', '</body></html>'];
		const out = run([Buffer.concat([Buffer.from(before), text, Buffer.from(after)])]);
		assert.ok(out.includes(Buffer.concat([Buffer.from('<body>'), text, Buffer.from('</body>')])));
	});

	test('a UTF-16 page and an empty answer pass through', () => {
		const utf16 = Buffer.from('\ufeff<html><head></head></html>', 'utf16le');
		assert.deepEqual(run([utf16]), utf16);
		assert.equal(run([]).length, 0);
	});

	test('the nonce of the page is reused even when it comes last in the head', () => {
		const out = run(['<head><meta>', '<script nonce="n1">1</script></head>']).toString();
		assert.equal(out.match(/nonce="n1"/g)?.length, 3);
	});

	test('a page without an end of head still gets both scripts, before the body', () => {
		const out = run(['<html><head><title>x</title><body><p>hi</p>']).toString();
		assert.match(out, /first\.js.*picker\.js.*<body>/);
		assert.match(run(['hello']).toString(), /^hello.*picker\.js/);
	});

	test('an endless head is not held back for ever', () => {
		const injector = make();
		const out = injector.push(Buffer.from(`<html><head>${'<meta>'.repeat(HEAD_MAX / 6 + 1)}`));
		assert.match(
			out.toString().slice(0, 200),
			/^<html><head><script src="\/first\.js">.*picker\.js/,
		);
	});
});
