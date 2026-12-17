interface Env {
  AI: Ai;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST") return new Response("POST only", { status: 405 });
    const { texts } = (await request.json()) as { texts: string[] };
    const result = (await env.AI.run("@cf/baai/bge-m3", { text: texts })) as { data: number[][] };
    return Response.json({ vectors: result.data });
  },
};
