/**
 * 练习辅助的模型设置：图片读题用哪个模型、讲题 / 判分用哪个模型。
 * 存 数据目录/tutor/settings.json；空 = 自动（取宿主第一个可用模型）。
 * 文件缺失或损坏按默认处理：设置丢了可以重选，不能让练习页起不来。
 */
import { readJson, writeJson } from './store.js';

export const SETTINGS_VERSION = 1;
export const DEFAULT_SETTINGS = { version: SETTINGS_VERSION, vision: { provider: '', model: '' }, tutor: { provider: '', model: '' } };

const str = (v) => String(v ?? '').trim();

/**
 * 归一化一项模型选择。没有 provider 时 model 也清空；只选了 provider（还没选模型）是合法的中间状态，
 * 必须保存下来，否则下拉里选了 provider 会立刻弹回「自动」，永远选不到模型。
 * 运行期是否生效由 targetFor 判断：必须 provider 与 model 成对才用，否则按自动处理。
 */
export function normalizeTarget(t) {
	const provider = str(t?.provider);
	return provider ? { provider, model: str(t?.model) } : { provider: '', model: '' };
}

export function normalizeSettings(raw) {
	return { version: SETTINGS_VERSION, vision: normalizeTarget(raw?.vision), tutor: normalizeTarget(raw?.tutor) };
}

/**
 * 校验选择是否在宿主模型清单里。清单 = [{id, models:[{id}]}]（run.capabilities 的 models.providers）。
 * 清单为空（宿主没给模型服务）时不校验，交给运行期报错。
 */
export function validateTarget(target, providers) {
	if (!target.provider) return null;
	if (!Array.isArray(providers) || providers.length === 0) return null;
	const p = providers.find((x) => x.id === target.provider);
	if (!p) return '没有这个 provider：' + target.provider;
	if (!target.model) return null; // 只选了 provider：中间状态，等用户再选模型
	if (!(p.models ?? []).some((m) => (m.id ?? m.name) === target.model)) return 'provider ' + target.provider + ' 下没有模型：' + target.model;
	return null;
}

/**
 * 宿主可用的模型清单：{ available, providers:[{id,name,models:[{id,name}]}] }。
 * 单个 provider 取模型失败不影响其他；整体失败带 error 返回，不抛。
 * 考试辅助的 run.capabilities 与练习的 tutor.settings.get 共用，避免两处各写一份。
 */
export async function listModelProviders(llm) {
	if (!llm) return { available: false, providers: [] };
	try {
		const providers = llm.listProviders() ?? [];
		const detail = [];
		for (const p of providers) {
			let ms = [];
			try { ms = (await llm.listModels(p.id)) ?? []; } catch { /* 单个 provider 失败不影响其他 */ }
			detail.push({
				id: p.id,
				name: p.name ?? p.id,
				models: ms.map((m) => ({ id: m.id ?? m.name ?? String(m), name: m.name ?? m.displayName ?? m.id ?? String(m) })),
			});
		}
		return { available: providers.length > 0, providers: detail };
	} catch (err) {
		return { available: false, providers: [], error: err?.message ?? String(err) };
	}
}

export class TutorSettings {
	constructor(file = '') {
		this.file = file;
		this.data = file ? normalizeSettings(readJson(file, null)) : normalizeSettings(null);
	}

	get() { return { ...this.data, vision: { ...this.data.vision }, tutor: { ...this.data.tutor } }; }

	/** 返回 provider/model 对象，自动时返回 null（askModel 据此取第一个可用模型）。 */
	targetFor(kind) {
		const t = this.data[kind];
		return t?.provider && t?.model ? { provider: t.provider, model: t.model } : null;
	}

	set(patch) {
		const next = { ...this.data };
		if (patch && 'vision' in patch) next.vision = normalizeTarget(patch.vision);
		if (patch && 'tutor' in patch) next.tutor = normalizeTarget(patch.tutor);
		this.data = normalizeSettings(next);
		if (this.file) writeJson(this.file, this.data);
		return this.get();
	}
}
