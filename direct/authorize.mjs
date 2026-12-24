import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { once } from "node:events";

export async function authorize(mcpUrl, save) {
  const { origin, hostname, protocol } = new URL(mcpUrl);
  if (!["127.0.0.1", "localhost"].includes(hostname) || !["http:", "https:"].includes(protocol)) {
    throw new Error("仅支持本机 T3 授权");
  }
  const nonce = () => randomBytes(32).toString("base64url");
  const state = nonce();
  const verifier = nonce();
  const scope = "orchestration:read orchestration:operate";
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const local = "http://127.0.0.1:" + server.address().port;
  const redirect_uri = local + "/callback";
  async function post(path, body, type) {
    const response = await fetch(origin + "/oauth/mcp/" + path, {
      method: "POST", redirect: "error", headers: { "content-type": type },
      body, signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error("T3 OAuth " + path + " HTTP " + response.status);
    return response.json();
  }
  try {
    const { client_id } = await post("register", JSON.stringify({
      client_name: "Weixin T3 Bridge", redirect_uris: [redirect_uri],
      grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none",
    }), "application/json");
    if (!client_id) throw new Error("未取得 T3 客户端编号");
    const params = new URLSearchParams({
      client_id, redirect_uri, state, scope, response_type: "code", resource: mcpUrl,
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    let used = false;
    const timer = setTimeout(() => server.close(), 30 * 60_000);
    server.once("close", () => clearTimeout(timer));
    server.on("request", async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Referrer-Policy", "no-referrer");
      if (used || req.method !== "GET" || req.headers.host !== new URL(local).host) return res.writeHead(400).end();
      const url = new URL(req.url, local);
      if (url.pathname === "/authorize") {
        return res.writeHead(302, { Location: origin + "/oauth/mcp/authorize?" + params }).end();
      }
      const q = url.searchParams;
      if (url.pathname !== "/callback" || q.get("state") !== state || (q.has("iss") && q.get("iss") !== origin)) {
        return res.writeHead(400).end();
      }
      if (!q.get("code")) return res.writeHead(400).end("未授权。可以关闭页面。");
      used = true;
      try {
        const result = await post("token", new URLSearchParams({
          grant_type: "authorization_code", client_id, redirect_uri, code: q.get("code"),
          code_verifier: verifier, resource: mcpUrl,
        }), "application/x-www-form-urlencoded");
        if (!result.access_token) throw new Error("未取得授权");
        const mode = await save(result.access_token, result.expires_in);
        res.end("微信桥接已授权，T3 返回的权限上限为 " + mode + "。可以关闭页面。");
        server.close();
      } catch (error) {
        used = false;
        res.writeHead(502).end("未保存授权，请重新打开授权链接。" + error.message);
      }
    });
    return local + "/authorize";
  } catch (error) {
    server.close();
    throw error;
  }
}
