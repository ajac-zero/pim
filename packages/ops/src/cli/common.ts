export function need(value: string | undefined, name: string): string {
	if (!value) throw new Error(`${name} is required`);
	return value;
}
