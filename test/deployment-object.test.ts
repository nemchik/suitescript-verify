import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Deployment } from "../src/hosts.ts";
import { deploymentObject } from "../src/sdf.ts";

/**
 * What no host in the table can write into the account. The deployments of
 * today's hosts are checked through the CLI; these are mistakes that a new host
 * could make, so they are given to the function that writes every deployment.
 */
const deployment: Deployment = {
  audience: ["customrole_runner"],
  id: "customdeploy_x",
  on: true,
  runAsRole: "customrole_exec",
  title: "x",
};
const isDeployed = (xml: string) =>
  /<isdeployed>(.)<\/isdeployed>/.exec(xml)?.[1];

describe("a deployment object", () => {
  for (const [projectOn, hostOn, written] of [
    [true, true, "T"],
    [true, false, "F"],
    [false, true, "F"],
    [false, false, "F"],
  ] as const) {
    it(`is ${written === "T" ? "on" : "off"} when the project is ${projectOn ? "deployed" : "cleaned up"} and its host asks for ${hostOn ? "on" : "off"}`, () => {
      const xml = deploymentObject(
        "suitelet",
        { ...deployment, on: hostOn },
        projectOn,
      );
      assert.equal(isDeployed(xml), written);
    });
  }

  it("is refused without an audience, in a deploy and in cleanup", () => {
    for (const deployed of [true, false]) {
      assert.throws(
        () =>
          deploymentObject(
            "restlet",
            { ...deployment, audience: [], runAsRole: undefined },
            deployed,
          ),
        /customdeploy_x has no audience/,
      );
    }
  });

  it("is refused without a run-as role when its script type runs as one", () => {
    for (const runAsRole of [undefined, ""]) {
      assert.throws(
        () => deploymentObject("suitelet", { ...deployment, runAsRole }, true),
        /customdeploy_x has no run-as role/,
      );
    }
  });

  it("is refused without a record type when its script type is on one", () => {
    assert.throws(
      () => deploymentObject("usereventscript", deployment, true),
      /customdeploy_x has no record type/,
    );
  });

  it("needs no run-as role when its script type runs as its caller", () => {
    const xml = deploymentObject(
      "restlet",
      { ...deployment, runAsRole: undefined },
      true,
    );
    assert.equal(isDeployed(xml), "T");
    assert.doesNotMatch(xml, /runasrole/);
  });
});
