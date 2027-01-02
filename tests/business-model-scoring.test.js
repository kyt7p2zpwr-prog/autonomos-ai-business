import test from "node:test";
import assert from "node:assert/strict";
import { scoreBusinessModels } from "../agents/business-model-scoring.js";

test("scores only model dimensions backed by explicit evidence", () => {
  const opportunities = [{
    evidence: [{
      revenueModel: "software_or_api",
      metrics: {
        demand: 5, evidence_quality: 4, delivery_readiness: 3,
        margin_potential: 5, distribution_access: 2, legal_clarity: 4,
        cost_efficiency: 5,
      },
    }],
  }];
  const sourceId = "123e4567-e89b-42d3-a456-426614174000";
  opportunities[0].evidence[0].sourceEvidenceIds = [sourceId];
  const scores = scoreBusinessModels(opportunities, new Set([sourceId]));
  const software = scores.find(item => item.model === "software_or_api");
  const subscription = scores.find(item => item.model === "subscription");
  assert.equal(software.score, 82);
  assert.equal(software.status, "scored");
  assert.equal(software.evidenceCount, 1);
  assert.equal(subscription.score, null);
  assert.equal(subscription.status, "insufficient_evidence");
});

test("does not rank a model when evidence coverage is too low or malformed", () => {
  const scores = scoreBusinessModels([{ evidence: [
    { model: "services", sourceEvidenceIds: ["source-1"], metrics: { demand: 5, evidence_quality: 5 } },
    { model: "unknown_model", sourceEvidenceIds: ["source-1"], metrics: { demand: 5, evidence_quality: 5, delivery_readiness: 5, margin_potential: 5 } },
    { model: "services", sourceEvidenceIds: ["source-1"], metrics: { legal_clarity: 99, cost_efficiency: -1 } },
  ] }], new Set(["source-1"]));
  const service = scores.find(item => item.model === "services");
  assert.equal(service.score, null);
  assert.equal(service.dimensionsCovered, 2);
  assert.equal(service.status, "insufficient_evidence");
});

test("returns every supported business model even when there is no evidence", () => {
  const scores = scoreBusinessModels([]);
  assert.equal(scores.length, 11);
  assert.ok(scores.every(item => item.score === null && item.confidence === "insufficient"));
});

test("ignores agent ratings that do not link to stored research evidence", () => {
  const opportunities = [{
    evidence: [{
      revenueModel: "services",
      sourceEvidenceIds: ["not-stored"],
      metrics: {
        demand: 5, evidence_quality: 5, delivery_readiness: 5,
        margin_potential: 5, distribution_access: 5,
      },
    }],
  }];
  const scores = scoreBusinessModels(opportunities, new Set(["stored-source"]));
  const service = scores.find(item => item.model === "services");
  assert.equal(service.score, null);
  assert.equal(service.evidenceCount, 0);
  assert.equal(service.status, "insufficient_evidence");
});
