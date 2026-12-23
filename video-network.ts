import { Connection, type Origin } from "@moq/net";
import type { VideoEndpoint } from "./video-relay.ts";

export const codec = "avc1.42002a";

export async function connect(
	endpoint: VideoEndpoint,
	wiring: { publish: Origin.Consumer } | { consume: Origin.Producer },
	signal?: AbortSignal,
) {
	const session = await Connection.connect({
		url: new URL(endpoint.url),
		versions: ["moq-transport-22"],
		websocket: { enabled: false },
		webtransport: { serverCertificateHashes: [{ value: endpoint.hash }] },
		signal,
		...wiring,
	});
	if (signal?.aborted || session.transport !== "webtransport" || session.version !== "moq-transport-22") {
		session.abort();
		throw new Error("Video connection unavailable");
	}
	return session;
}
