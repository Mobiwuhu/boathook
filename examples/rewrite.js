// Use only with the local fixture. continue() sends a real request.
export default function rewrite(route, request) {
	if (request.method() !== "POST") return route.abort();
	const plan = request.postDataJSON();
	if (plan?.id !== 42) return route.abort();
	return route.continue({
		headers: { ...request.headers(), "content-type": "application/json" },
		postData: { ...plan, priority: "P0" },
	});
}
