// A trivial Worker. It answers with what it received, so a check can see that Caddy sent no Pim header and the public URL.
export default {
	fetch(request) {
		return Response.json({ hello: "celld", url: request.url, headers: Object.fromEntries(request.headers) });
	},
};
