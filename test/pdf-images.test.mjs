// 扫描 PDF 的页图提取：只取 DCTDecode（JPEG）且够大的图。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pdfPageImages } from '../lib/core/pdf-text.js';

const JPEG = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, 7), Buffer.from([0xff, 0xd9])]);

/** 拼一个最小 PDF：每个对象 = [字典文本, 流数据]。 */
function pdf(objs) {
	const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
	objs.forEach(([dict, data], i) => {
		parts.push(Buffer.from(`${i + 1} 0 obj\n<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream\nendobj\n', 'latin1'));
	});
	parts.push(Buffer.from('%%EOF', 'latin1'));
	return Buffer.concat(parts);
}

const imgDict = (w, h, filter = '/DCTDecode') => `/Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter ${filter}`;

test('取出 JPEG 页图，按出现顺序，并带宽高', () => {
	const a = JPEG(50), b = JPEG(80);
	const imgs = pdfPageImages(pdf([[imgDict(1200, 1600), a], [imgDict(1200, 1600), b]]));
	assert.equal(imgs.length, 2);
	assert.deepEqual([imgs[0].width, imgs[0].height], [1200, 1600]);
	assert.ok(imgs[0].data.equals(a));
	assert.ok(imgs[1].data.equals(b));
});

test('小图（图标 / 示例标记）丢掉；非 JPEG 过滤器的位图不取', () => {
	const imgs = pdfPageImages(pdf([
		[imgDict(64, 64), JPEG(20)],
		[imgDict(1200, 1600, '/FlateDecode'), Buffer.alloc(30, 1)],
		[imgDict(1000, 1400), JPEG(40)],
	]));
	assert.equal(imgs.length, 1);
	assert.equal(imgs[0].width, 1000);
});

test('声明是 JPEG 但数据不是 FFD8 开头：不当图片交出去', () => {
	assert.equal(pdfPageImages(pdf([[imgDict(1200, 1600), Buffer.alloc(40, 9)]])).length, 0);
});

test('没有图片 / 空输入：返回空数组，不抛错；max 限制张数', () => {
	assert.deepEqual(pdfPageImages(pdf([['/Type /Page', Buffer.from('BT ET')]])), []);
	assert.deepEqual(pdfPageImages(Buffer.alloc(0)), []);
	const many = pdf(Array.from({ length: 6 }, () => [imgDict(900, 900), JPEG(10)]));
	assert.equal(pdfPageImages(many, { max: 3 }).length, 3);
});
