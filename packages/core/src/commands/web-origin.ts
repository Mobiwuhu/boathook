export function httpOrigin(value: string): URL | undefined {
	const url = URL.parse(value);
	if (
		!url ||
		(url.protocol !== "http:" && url.protocol !== "https:") ||
		url.username ||
		url.password ||
		url.href !== `${url.origin}/`
	)
		return undefined;
	return url;
}
