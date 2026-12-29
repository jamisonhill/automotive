// Tests for src/lib/invite-return.ts: the only place login may send someone
// other than the garage is back to an invite on this site.
import assert from "node:assert/strict";
import { test } from "node:test";

import { authPagePath, invitePath, safeInviteReturn } from "../../src/lib/invite-return.ts";

const TOKEN = "Zk3vT1q8Lw_p-9XnB4RmYc7HdE2sAf6G";
const PATH = `/invite?token=${TOKEN}`;

test("an invite path survives", () => {
  assert.equal(safeInviteReturn(PATH), PATH);
  assert.equal(invitePath(TOKEN), PATH);
});

test("anything that isn't exactly an invite path is refused", () => {
  const refused = [
    undefined,
    null,
    "",
    "/",
    "/vehicles",
    "/invite",
    "/invite?token=",
    [PATH, PATH],
    `https://evil.example${PATH}`,
    `//evil.example${PATH}`,
    `/\\evil.example${PATH}`,
    `/invite/../..//evil.example?token=${TOKEN}`,
    `${PATH}&next=https://evil.example`,
    `${PATH}#x`,
    `${PATH}\n`,
    `${PATH}\r\nLocation: https://evil.example`,
    ` ${PATH}`,
    "/invite?token=%2F%2Fevil.example",
    "%2Finvite?token=abc",
    "javascript:alert(1)",
    `/invite?token=${"a".repeat(201)}`,
  ];
  for (const value of refused) {
    assert.equal(safeInviteReturn(value), null, JSON.stringify(value));
  }
  assert.equal(invitePath(""), null);
  assert.equal(invitePath("a b"), null);
});

test("login and signup links keep the invite and the error", () => {
  assert.equal(authPagePath("/login"), "/login");
  assert.equal(authPagePath("/login", { next: "https://evil.example" }), "/login");
  const url = new URL(authPagePath("/signup", { next: PATH, error: "Passwords & such" }), "https://x.test");
  assert.equal(url.pathname, "/signup");
  assert.equal(url.searchParams.get("next"), PATH);
  assert.equal(url.searchParams.get("error"), "Passwords & such");
});
