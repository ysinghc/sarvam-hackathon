export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/__health") return new Response("healthy\n");
    if ((request.headers.get("x-upload-token") || url.searchParams.get("token")) !== env.UPLOAD_TOKEN) return new Response("forbidden\n", { status: 403 });
    if (request.method === "PUT" && url.pathname === "/__upload") {
      const key = url.searchParams.get("key");
      if (!key || key.startsWith("/") || key.includes("..")) return new Response("bad key\n", { status: 400 });
      const bytes = await request.arrayBuffer();
      await env.BUCKET.put(key, bytes, {
        httpMetadata: { contentType: request.headers.get("content-type") || "application/octet-stream" },
      });
      return new Response(`ok ${bytes.byteLength}\n`);
    }
    if (request.method === "GET" && url.pathname === "/__file") {
      const key = url.searchParams.get("key");
      if (!key || key.includes("..")) return new Response("bad key\n", { status: 400 });
      const object = await env.BUCKET.get(key);
      if (!object) return new Response("missing\n", { status: 404 });
      return new Response(object.body);
    }
    return new Response("not deployed yet\n", { status: 503 });
  },
};
