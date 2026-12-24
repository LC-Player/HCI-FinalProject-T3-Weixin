import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { authorize } from "./authorize.mjs";

test("本机 OAuth 拒绝不匹配的 state，使用 PKCE 兑换并保存授权", async t => {
  let challenge;
  const mock = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    if (req.url === "/oauth/mcp/register") return res.end(JSON.stringify({ client_id: "test" }));
    const data = new URLSearchParams(body);
    assert.equal(createHash("sha256").update(data.get("code_verifier")).digest("base64url"), challenge);
    res.end(JSON.stringify({ access_token: "test-grant", expires_in: 60 }));
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(() => mock.close());
  const origin = "http://127.0.0.1:" + mock.address().port;
  let grant;
  const local = await authorize(origin + "/mcp", async token => {
    grant = token;
    return "full-access";
  });
  const start = await fetch(local, { redirect: "manual" });
  const params = new URL(start.headers.get("location")).searchParams;
  challenge = params.get("code_challenge");
  const callback = params.get("redirect_uri") + "?code=example&state=";
  assert.equal((await fetch(callback + "wrong")).status, 400);
  assert.equal(grant, undefined);
  assert.match(await (await fetch(callback + params.get("state"))).text(), /full-access/);
  assert.equal(grant, "test-grant");
});
