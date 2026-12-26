// Connect to the fixture server and drop only its first matching push per connection.
import type { WebSocketRoute } from "playwright";
export default function events(ws: WebSocketRoute) {
	const server = ws.connectToServer();
	let dropped = false;
	server.onMessage((message) => {
		if (!dropped && message === "fixture:miss-once") {
			dropped = true;
			return;
		}
		ws.send(message);
	});
}
