export interface Camera {
	k: number;
	x: number;
	y: number;
}

export interface NumberParts {
	prefix: string;
	suffix: string;
	value: number;
	decimals: number;
	grouped: boolean;
}

export function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

export function lerp(from: number, to: number, amount: number): number {
	return from + (to - from) * amount;
}

export function damp(from: number, to: number, rate: number, seconds: number): number {
	return lerp(from, to, 1 - Math.exp(-rate * seconds));
}

export function edgeRates(moved: number, lead = 24, trail = 12): { start: number; end: number } {
	return moved >= 0 ? { start: trail, end: lead } : { start: lead, end: trail };
}

export function zoomAround(camera: Camera, scale: number, x: number, y: number): Camera {
	return { k: camera.k * scale, x: x - (x - camera.x) * scale, y: y - (y - camera.y) * scale };
}

export function splitNumber(text: string | number): NumberParts | null {
	const match = /^([^\d-]*)(-?\d[\d,]*)(\.\d+)?(\D*)$/.exec(String(text));
	if (!match) return null;
	const [, prefix = "", whole = "", fraction = "", suffix = ""] = match;
	return { prefix, suffix, value: Number(`${whole.replaceAll(",", "")}${fraction}`), decimals: Math.max(0, fraction.length - 1), grouped: whole.includes(",") };
}

export function formatNumber(parts: NumberParts, value: number): string {
	const fixed = value.toFixed(parts.decimals);
	if (!parts.grouped) return `${parts.prefix}${fixed}${parts.suffix}`;
	const [whole = "", fraction] = fixed.split(".");
	const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
	return `${parts.prefix}${grouped}${fraction ? `.${fraction}` : ""}${parts.suffix}`;
}

export function sameFormat(a: NumberParts | null, b: NumberParts | null): boolean {
	return Boolean(a && b && a.prefix === b.prefix && a.suffix === b.suffix && a.decimals === b.decimals);
}
