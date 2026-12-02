// 页面形态签名 + 配方库：让"同一个模板的页面"第二次就能按上次跑通的方式读。
//
// 分两层，职责不同：
//   签名（signatureOf）  —— 从一次采集结果里抽出几个结构特征，算成短哈希。
//                           不含域名，同一模板的页面必须撞同一签名。
//   配方库（RecipeStore）—— 按签名记住"上次用哪种读法跑通了"，下次优先复用。
//
// 为什么配方只做"加速器"：通用结构识别（web-extract 的第 0 层）永远兜底，
// 配方只覆盖它真正确认过的键。库文件损坏、字段缺失、版本不符都必须退化成空库，
// 不能因为一个缓存文件让整条读题链路起不来。

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const RECIPE_VERSION = 1;

/** 失败多少次后把该变体标记为"暂不优先"（不删除，只降权）。 */
export const DEPRIORITIZE_AFTER = 3;

/**
 * 从采集结果算页面形态签名。
 *
 * 特征只取结构，不取文案、不取域名 —— 同一套模板换一套题也应当命中同一签名：
 *   hiddenInput  是否存在"自身不可见、但有可见祖先代理"的作答控件
 *   lettered     选项是否自带字母前缀（A. / A、/ A)）
 *   multiGroup   识别出的候选组是否 ≥2（单页多题 vs 单页单题）
 *   depth        题目容器的层级深度档位（浅 / 中 / 深）
 *
 * @param {object} raw collectPage() 的返回
 * @returns {string} 12 位十六进制短哈希
 */
export function signatureOf(raw) {
	const groups = Array.isArray(raw?.controlGroups) ? raw.controlGroups : [];
	const controls = groups.flatMap((g) => (Array.isArray(g?.controls) ? g.controls : []));

	// 控件本身 rect 为 0 但整组仍判为可见 —— 说明文字画在别处，靠祖先代理点击
	const hiddenInput = controls.some((c) => c?.visible === true && c?.rect && c.rect.w > 0 && c?.inputHidden === true);
	const lettered = controls.some((c) => /^[A-H]$/.test(String(c?.letter ?? '')));

	// 候选组：与 buildQuestion 的口径保持一致（≥2 个控件、字母连续可解析）
	const candidateGroups = groups.filter((g) => {
		const cs = Array.isArray(g?.controls) ? g.controls : [];
		return cs.length >= 2;
	});
	const multiGroup = candidateGroups.length >= 2;

	// 层级深度：取题干容器相对控件容器的层数，量化成 3 档，避免细小结构差异导致签名漂移
	const depthRaw = Number(raw?.groupDepth) || 0;
	const depth = depthRaw <= 2 ? 's' : depthRaw <= 5 ? 'm' : 'd';

	const basis = [hiddenInput ? 'h1' : 'h0', lettered ? 'l1' : 'l0', multiGroup ? 'm1' : 'm0', depth].join('|');
	return createHash('sha1').update(basis).digest('hex').slice(0, 12);
}

/** 页面形态的可读描述（给运行页状态行用）。 */
export function describeShape(raw) {
	const groups = Array.isArray(raw?.controlGroups) ? raw.controlGroups : [];
	const candidateGroups = groups.filter((g) => (Array.isArray(g?.controls) ? g.controls : []).length >= 2);
	if (candidateGroups.length === 0) return '未识别';
	return candidateGroups.length >= 2 ? '单页多题' : '单页单题';
}

/**
 * 配方库。
 *
 * 数据形如 {version, signatures: {<sig>: {variants: {...}, failures: {...}}}}，
 * variants 里按"读法键"存命中次数与结构描述，用于下次优先采用。
 */
export class RecipeStore {
	/**
	 * @param {string} [path] JSON 文件路径；空表示只在内存里用（不落盘）
	 */
	constructor(path = '') {
		this.path = path || '';
		/** @type {Record<string, {variants: Record<string, object>, failures: Record<string, object>}>} */
		this.data = {};
	}

	/**
	 * 读取配方库。**永不抛异常**：文件缺失/损坏/版本不符一律按空库处理。
	 * @param {string} path
	 * @returns {RecipeStore}
	 */
	static load(path) {
		const store = new RecipeStore(path);
		if (!store.path) return store;
		let raw;
		try {
			raw = JSON.parse(readFileSync(store.path, 'utf8'));
		} catch {
			// 文件不存在或不是合法 JSON：配方只是加速器，按空库继续
			return store;
		}
		if (!raw || typeof raw !== 'object') return store;
		if (Number(raw.version) !== RECIPE_VERSION) return store;
		const sigs = raw.signatures;
		if (!sigs || typeof sigs !== 'object') return store;
		for (const [sig, entry] of Object.entries(sigs)) {
			if (!entry || typeof entry !== 'object') continue;
			store.data[String(sig)] = {
				variants: entry.variants && typeof entry.variants === 'object' ? entry.variants : {},
				failures: entry.failures && typeof entry.failures === 'object' ? entry.failures : {},
			};
		}
		return store;
	}

	/** 落盘。失败只吞掉——写不进去不影响本次运行。 */
	save() {
		if (!this.path) return false;
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			writeFileSync(
				this.path,
				JSON.stringify({ version: RECIPE_VERSION, signatures: this.data }, null, 2),
				'utf8',
			);
			return true;
		} catch {
			return false;
		}
	}

	_entry(sig) {
		const key = String(sig ?? '');
		if (!this.data[key]) this.data[key] = { variants: {}, failures: {} };
		const e = this.data[key];
		if (!e.variants || typeof e.variants !== 'object') e.variants = {};
		if (!e.failures || typeof e.failures !== 'object') e.failures = {};
		return e;
	}

	/**
	 * 这个签名下最可信的读法；没有或已被降权则返回 null。
	 * @param {string} sig
	 */
	best(sig) {
		const e = this.data[String(sig ?? '')];
		if (!e || !e.variants) return null;
		const list = Object.entries(e.variants)
			.map(([key, v]) => ({ key, ...(v && typeof v === 'object' ? v : {}) }))
			.filter((v) => !v.deprioritized);
		if (list.length === 0) return null;
		// 命中次数多的优先；同分时用键名保证顺序稳定（避免每次运行行为漂移）
		list.sort((a, b) => Number(b.hits ?? 0) - Number(a.hits ?? 0) || String(a.key).localeCompare(String(b.key)));
		return list[0];
	}

	/**
	 * 记一次跑通，并立刻落盘。合并键是"读法键"，同签名下同读法累加命中数。
	 * @param {string} sig
	 * @param {{key: string, shape?: string, strategy?: string}} variant
	 */
	recordSuccess(sig, variant = {}) {
		const key = String(variant.key ?? '').trim();
		if (!key) return null;
		const e = this._entry(sig);
		const prev = e.variants[key] && typeof e.variants[key] === 'object' ? e.variants[key] : {};
		const next = {
			hits: Number(prev.hits ?? 0) + 1,
			shape: String(variant.shape ?? prev.shape ?? ''),
			strategy: String(variant.strategy ?? prev.strategy ?? ''),
			deprioritized: false,
		};
		e.variants[key] = next;
		// 同一读法重新跑通，说明之前的失败不再成立，清掉计数
		if (e.failures[key]) delete e.failures[key];
		this.save();
		return next;
	}

	/**
	 * 记一次失败。达到阈值后把该读法标记为降权（不删除，保留命中记录）。
	 * 刻意不落盘：一轮会连写多条，交给调用方在整轮结束时 save() 一次。
	 * @param {string} sig
	 * @param {string} key
	 * @param {string} [reason]
	 */
	recordFailure(sig, key, reason = '') {
		const k = String(key ?? '').trim();
		if (!k) return null;
		const e = this._entry(sig);
		const prev = e.failures[k] && typeof e.failures[k] === 'object' ? e.failures[k] : {};
		const count = Number(prev.count ?? 0) + 1;
		e.failures[k] = { count, reason: String(reason ?? ''), deprioritized: count >= DEPRIORITIZE_AFTER };
		if (e.variants[k]) e.variants[k].deprioritized = count >= DEPRIORITIZE_AFTER;
		return e.failures[k];
	}
}
