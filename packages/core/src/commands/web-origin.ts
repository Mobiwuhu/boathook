export function httpOrigin(value: string): URL | undefined {
	// Reject paths and wildcard hosts before URL parsing can normalize them.
	if (!/^https?:\/\/[^\\/?#*\s]+\/?$/i.test(value)) return;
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
