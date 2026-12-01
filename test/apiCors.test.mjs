import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createApp } from "../src/app.ts";

test("Expo Web gets preflight and can read Date only for a configured origin", async (t) => {
  const webOrigin = "http://localhost:8081";
  const deniedOrigin = "https://other.example";
  const server = createApp({ verifyIdToken: async () => ({ uid: "test-student" }) }, {}, undefined, [webOrigin])
    .listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const api = `http://127.0.0.1:${server.address().port}`;

  function preflight(origin, route, method) {
    return fetch(api + route, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": method,
        "Access-Control-Request-Headers": "authorization, content-type",
      },
    });
  }

  for (const [route, method] of [
    ["/api/v1/sessions/test/schedule", "PATCH"],
    ["/api/device-tokens", "DELETE"],
  ]) {
    const response = await preflight(webOrigin, route, method);
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), webOrigin);
    assert.match(response.headers.get("Access-Control-Allow-Methods"), new RegExp(method));
    assert.equal(response.headers.get("Access-Control-Allow-Headers"), "Authorization, Content-Type");
  }
  const denied = await preflight(deniedOrigin, "/api/v1/attendance/qr/issue", "POST");
  assert.equal(denied.headers.has("Access-Control-Allow-Origin"), false);
  assert.equal(denied.headers.get("Vary"), "Origin");

  const success = await fetch(api + "/api/v1/auth/me", {
    headers: { Origin: webOrigin, Authorization: "Bearer test-token" },
  });
  assert.equal(success.status, 200);
  assert.equal(success.headers.get("Access-Control-Allow-Origin"), webOrigin);
  assert.equal(success.headers.get("Access-Control-Expose-Headers"), "Date");
  assert.ok(success.headers.get("Date"));

  const unauthorized = await fetch(api + "/api/v1/auth/me", { headers: { Origin: webOrigin } });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get("Access-Control-Allow-Origin"), webOrigin);

  const native = await fetch(api + "/api/v1/auth/me", { headers: { Authorization: "Bearer test-token" } });
  assert.equal(native.status, 200);
  assert.equal(native.headers.has("Access-Control-Allow-Origin"), false);
});
