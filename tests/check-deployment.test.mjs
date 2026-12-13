import assert from "node:assert/strict";
import test from "node:test";
import { deploymentReport } from "../scripts/check-deployment.mjs";

const commit = "a".repeat(40);
const nameservers = ["ns1076.ui-dns.biz", "ns1049.ui-dns.de", "ns1125.ui-dns.com", "ns1025.ui-dns.org"];
const shell = '<title>Lineage Theatre</title><div id="root"></div>';
const httpsResult = {
  status: 200,
  headers: { server: "Vercel" },
  body: shell + `<meta name="lineage-build" content="${commit}">`,
};

function report(overrides = {}) {
  return deploymentReport({
    expectedCommit: commit,
    nameservers,
    apexA: ["192.0.2.1"],
    wwwCname: ["example.vercel-dns.com"],
    httpResult: { status: 308, headers: { location: "https://lineagetheater.com/" } },
    httpsResult,
    ...overrides,
  });
}

test("a matching Vercel build passes with any DNS provider", () => {
  for (const servers of [nameservers, ["dns1.registrar-servers.com"], ["dns1.namecheaphosting.com"], ["ns.example.org"]]) {
    const result = report({ nameservers: servers });
    assert.equal(result.ready, true);
    assert.equal(result.dns.nameserversResolved, true);
    assert.deepEqual(result.dns.nameservers, servers);
    assert.equal(result.deployedCommit, commit);
  }
});

test("a missing nameserver response still fails the deployment check", () => {
  const result = report({ nameservers: [] });
  assert.equal(result.dns.nameserversResolved, false);
  assert.equal(result.ready, false);
});

test("the checker still requires a successful Vercel response and the Lineage app shell", () => {
  for (const change of [{ status: 503 }, { headers: {} }, { body: httpsResult.body.replace(shell, "") }]) {
    assert.equal(report({ httpsResult: { ...httpsResult, ...change } }).ready, false);
  }
});

test("wrong, missing and local build markers still fail", () => {
  assert.equal(report({ expectedCommit: "b".repeat(40) }).ready, false);
  assert.equal(report({ httpsResult: { ...httpsResult, body: shell } }).ready, false);
  assert.equal(report({ expectedCommit: "" }).ready, true);
  const local = { ...httpsResult, body: httpsResult.body.replace(commit, "local") };
  assert.equal(report({ expectedCommit: "", httpsResult: local }).ready, false);
});
