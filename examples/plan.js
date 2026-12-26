// Use one rule for **/api/plan/{save,detail}{,?*} on an isolated fixture site.
let attempts = 0;
let savedTitle;
export default async function plan(route, request) {
	const { pathname, searchParams } = new URL(request.url());
	if (pathname === "/api/plan/save" && request.method() === "POST") {
		let input;
		try {
			input = request.postDataJSON();
		} catch {
			input = null;
		}
		if (input?.id !== 42 || typeof input.title !== "string")
			return route.fulfill({ status: 400, json: { code: "INVALID_PLAN" } });
		if (++attempts === 1)
			return route.fulfill({ status: 503, json: { code: "RETRY_SAVE" } });
		savedTitle = input.title;
		return route.fulfill({ json: { id: 42, title: savedTitle } });
	}
	if (pathname !== "/api/plan/detail" || request.method() !== "GET")
		return route.fulfill({
			status: 405,
			json: { code: "METHOD_NOT_ALLOWED" },
		});
	if (searchParams.get("id") !== "42" || savedTitle === undefined)
		return route.fallback();
	const response = await route.fetch({ maxRedirects: 0 });
	if (!response.ok()) return route.fulfill({ response });
	return route.fulfill({
		response,
		json: { ...(await response.json()), title: savedTitle },
	});
}
