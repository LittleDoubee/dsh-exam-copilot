/**
 * 带文字层 PDF → 纯文本。不引依赖：只用 zlib 解 FlateDecode，扫描内容流里的文字算子。
 *
 * 覆盖：Tj、TJ、'、"；Td、TD、T星号、ET 视作换行；字面串转义与八进制；十六进制串；
 *       ToUnicode CMap（bfchar / bfrange）——中文 PDF 多为 Identity-H + CMap。
 * 不覆盖（明确报错，不输出乱码）：扫描件（无文字）、加密 PDF、无 CMap 的 CID 字体、
 *       LZW/ASCII85 等其他过滤器。
 * 已知局限：各字体的 CMap 合并成一张表（未按 Tf 切换字体），同一文件多套 CID 编码冲突时可能错字。
 */
import { inflateSync, constants as Z } from 'node:zlib';

function inflate(data) {
	try { return inflateSync(data); } catch { /* 尾部多余字节时用同步刷新再试 */ }
	try { return inflateSync(data, { finishFlush: Z.Z_SYNC_FLUSH }); } catch { return null; }
}

/** 切出所有流：{ dict, data(Buffer, 已解压) }。不认识的过滤器跳过。 */
export function pdfStreams(buf) {
	const s = buf.toString('latin1');
	const out = [];
	const re = /stream\r?\n/g;
	let m;
	while ((m = re.exec(s))) {
		if (s.slice(Math.max(0, m.index - 3), m.index) === 'end') continue;
		const start = m.index + m[0].length;
		const end = s.indexOf('endstream', start);
		if (end < 0) break;
		const objAt = s.lastIndexOf(' obj', m.index);
		const dict = s.slice(objAt < 0 ? Math.max(0, m.index - 400) : objAt, m.index);
		re.lastIndex = end + 9;
		if (/\/Subtype\s*\/Image|\/Length1|\/Length2|\/Type\s*\/XRef/.test(dict)) continue;
		let raw = buf.subarray(start, end);
		while (raw.length && (raw[raw.length - 1] === 0x0a || raw[raw.length - 1] === 0x0d)) raw = raw.subarray(0, raw.length - 1);
		const filt = (dict.match(/\/Filter\s*(\[[^\]]*\]|\/\w+)/) || [])[1] || '';
		let data = raw;
		if (filt) {
			if (filt.replace(/[\[\]\s]/g, '') !== '/FlateDecode') continue;
			data = inflate(raw);
			if (!data) continue;
		}
		out.push({ dict, data });
	}
	return out;
}

/**
 * 扫描 PDF 的页图：取出所有 DCTDecode（JPEG）图片流，按出现顺序返回 [{ data:Buffer, width, height }]。
 * 扫描件的每一页通常就是一张嵌入的 JPEG，原样取出即可交给 OCR / 视觉模型，不需要渲染库。
 * 只认 JPEG：位图流（FlateDecode 等）要还原像素，这里不做，调用方按「取不到」处理并提示。
 * 小于 minSide 的图（图标、示例标记、分隔线）丢掉。
 */
export function pdfPageImages(buf, { minSide = 300, max = 40 } = {}) {
	const s = buf.toString('latin1');
	const out = [];
	const re = /stream\r?\n/g;
	let m;
	while ((m = re.exec(s)) && out.length < max) {
		if (s.slice(Math.max(0, m.index - 3), m.index) === 'end') continue;
		const start = m.index + m[0].length;
		const end = s.indexOf('endstream', start);
		if (end < 0) break;
		const objAt = s.lastIndexOf(' obj', m.index);
		const dict = s.slice(objAt < 0 ? Math.max(0, m.index - 400) : objAt, m.index);
		re.lastIndex = end + 9;
		if (!/\/Subtype\s*\/Image/.test(dict) || !/\/DCTDecode/.test(dict)) continue;
		const width = Number((dict.match(/\/Width\s+(\d+)/) || [])[1]) || 0;
		const height = Number((dict.match(/\/Height\s+(\d+)/) || [])[1]) || 0;
		if (Math.min(width, height) < minSide) continue;
		let raw = buf.subarray(start, end);
		while (raw.length && (raw[raw.length - 1] === 0x0a || raw[raw.length - 1] === 0x0d)) raw = raw.subarray(0, raw.length - 1);
		// JPEG 以 FFD8 开头；不是就别当图片交出去
		if (raw.length < 4 || raw[0] !== 0xff || raw[1] !== 0xd8) continue;
		out.push({ data: Buffer.from(raw), width, height });
	}
	return out;
}

const hexToBytes = (h) => {
	const c = h.replace(/[^0-9a-fA-F]/g, '');
	const p = c.length % 2 ? c + '0' : c;
	let r = '';
	for (let i = 0; i < p.length; i += 2) r += String.fromCharCode(parseInt(p.slice(i, i + 2), 16));
	return r;
};
const utf16 = (h) => {
	const c = h.replace(/[^0-9a-fA-F]/g, '');
	let r = '';
	for (let i = 0; i + 4 <= c.length; i += 4) r += String.fromCharCode(parseInt(c.slice(i, i + 4), 16));
	return r;
};

/** 解析 ToUnicode CMap：返回 { map: Map<码(二进制串), 文本>, len: 码字节数 }。 */
export function parseCMap(text) {
	const map = new Map();
	let len = 1;
	for (const blk of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
		for (const p of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) {
			len = Math.max(len, p[1].length / 2);
			map.set(hexToBytes(p[1]), utf16(p[2]));
		}
	}
	for (const blk of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
		for (const p of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]*>|\[[^\]]*\])/g)) {
			const w = p[1].length;
			len = Math.max(len, w / 2);
			const lo = parseInt(p[1], 16);
			const hi = Math.min(parseInt(p[2], 16), lo + 0xffff);
			const arr = p[3].startsWith('[') ? [...p[3].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => utf16(x[1])) : null;
			const base = arr ? 0 : parseInt(p[3].slice(1, -1) || '0', 16);
			for (let c = lo; c <= hi; c++) {
				const key = hexToBytes(c.toString(16).padStart(w, '0'));
				map.set(key, arr ? (arr[c - lo] ?? '') : String.fromCodePoint(base + (c - lo)));
			}
		}
	}
	return { map, len };
}

function decodeBytes(bin, cmap, isHex) {
	if (bin.startsWith('\xfe\xff')) {
		let r = '';
		for (let i = 2; i + 1 < bin.length; i += 2) r += String.fromCharCode((bin.charCodeAt(i) << 8) | bin.charCodeAt(i + 1));
		return r;
	}
	if (cmap && cmap.map.size && (isHex || cmap.len === 1)) {
		let r = '';
		for (let i = 0; i < bin.length; i += cmap.len) {
			const k = bin.slice(i, i + cmap.len);
			r += cmap.map.has(k) ? cmap.map.get(k) : '\ufffd';
		}
		return r;
	}
	if (isHex && bin.length >= 2 && cmap === null) return '\ufffd'.repeat(Math.ceil(bin.length / 2));
	return bin;
}

function readLiteral(s, i) {
	let depth = 1;
	let r = '';
	let j = i + 1;
	for (; j < s.length && depth > 0; j++) {
		const ch = s[j];
		if (ch === '\\') {
			const n = s[++j];
			const esc = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
			if (n in esc) r += esc[n];
			else if (/[0-7]/.test(n)) {
				let o = n;
				while (o.length < 3 && /[0-7]/.test(s[j + 1])) o += s[++j];
				r += String.fromCharCode(parseInt(o, 8) & 0xff);
			} else if (n === '\r') { if (s[j + 1] === '\n') j++; } else if (n !== '\n') r += n;
			continue;
		}
		if (ch === '(') depth++;
		else if (ch === ')' && --depth === 0) break;
		r += ch;
	}
	return [r, j + 1];
}

/** 扫描一个内容流，输出文字（按文字算子顺序）。 */
export function contentToText(s, cmap) {
	let out = '';
	let ops = [];
	const emit = (str) => { out += str; };
	const decode = (v) => decodeBytes(v.bin, cmap, v.hex);
	let i = 0;
	while (i < s.length) {
		const ch = s[i];
		if (/\s/.test(ch)) { i++; continue; }
		if (ch === '%') { while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++; continue; }
		if (ch === '(') { const [v, n] = readLiteral(s, i); ops.push({ bin: v, hex: false }); i = n; continue; }
		if (ch === '<' && s[i + 1] !== '<') { const e = s.indexOf('>', i); ops.push({ bin: hexToBytes(s.slice(i + 1, e)), hex: true }); i = e + 1; continue; }
		if (ch === '<' || ch === '>') { i += 2; continue; }
		if (ch === '[') { ops.push('['); i++; continue; }
		if (ch === ']') {
			const k = ops.lastIndexOf('[');
			const arr = k >= 0 ? ops.slice(k + 1) : [];
			ops = k >= 0 ? ops.slice(0, k) : [];
			ops.push({ arr });
			i++;
			continue;
		}
		let j = i;
		while (j < s.length && !/[\s()<>\[\]\/%]/.test(s[j])) j++;
		if (ch === '/') { j = i + 1; while (j < s.length && !/[\s()<>\[\]\/%]/.test(s[j])) j++; ops.push(s.slice(i, j)); i = j; continue; }
		const w = s.slice(i, j) || s[i];
		i = j > i ? j : i + 1;
		if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) { ops.push(Number(w)); continue; }
		switch (w) {
			case 'Tj': { const v = ops[ops.length - 1]; if (v && v.bin !== undefined) emit(decode(v)); break; }
			case "'": case '"': { emit('\n'); const v = ops[ops.length - 1]; if (v && v.bin !== undefined) emit(decode(v)); break; }
			case 'TJ': {
				const a = ops[ops.length - 1]?.arr ?? [];
				for (const x of a) {
					if (typeof x === 'number') { if (x < -200) emit(' '); } else if (x && x.bin !== undefined) emit(decode(x));
				}
				break;
			}
			case 'Td': case 'TD': { const ty = ops[ops.length - 1]; if (typeof ty === 'number' && Math.abs(ty) > 0.01) emit('\n'); else emit(' '); break; }
			case 'T*': case 'ET': emit('\n'); break;
			case 'BI': { const e = s.indexOf('EI', i); i = e < 0 ? s.length : e + 2; break; }
			default: break;
		}
		ops = [];
	}
	return out;
}

/**
 * PDF 字节 → 文本。没有可读文字层时抛错（userHint: 'pdf-scan' / 'pdf-encrypted'）。
 * @param {Buffer} buf
 */
export function pdfToText(buf) {
	const head = buf.subarray(0, Math.min(buf.length, 2048)).toString('latin1') + buf.subarray(Math.max(0, buf.length - 4096)).toString('latin1');
	if (/\/Encrypt\s/.test(head)) throw Object.assign(new Error('这个 PDF 加了密，无法直接读取文字。'), { userHint: 'pdf-encrypted' });
	const streams = pdfStreams(buf);
	let cmap = null;
	const merged = { map: new Map(), len: 1 };
	for (const st of streams) {
		const t = st.data.toString('latin1');
		if (!t.includes('begincmap')) continue;
		const c = parseCMap(t);
		for (const [k, v] of c.map) merged.map.set(k, v);
		merged.len = Math.max(merged.len, c.len);
	}
	if (merged.map.size) cmap = merged;
	const parts = [];
	for (const st of streams) {
		const t = st.data.toString('latin1');
		if (!/\bBT\b/.test(t) || t.includes('begincmap')) continue;
		parts.push(contentToText(t, cmap));
	}
	const text = parts.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
	const visible = text.replace(/\s/g, '');
	const bad = (visible.match(/[\ufffd\x00-\x08\x0e-\x1f]/g) || []).length;
	if (visible.length < 10 || bad / Math.max(1, visible.length) > 0.2) {
		throw Object.assign(new Error('这个 PDF 没有可读的文字层（可能是扫描件，或用了无法映射的字体）。'), { userHint: 'pdf-scan' });
	}
	return text;
}
