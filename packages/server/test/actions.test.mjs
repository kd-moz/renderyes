import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  createManualCatalog,
  defineAction,
  defineCapability,
  defineDataType,
} from "@renderyes/capability-catalog/server";
import {
  defineComponent,
  defineProps,
  defineSite,
  defineSurface,
  toSiteManifest,
} from "@renderyes/site-sdk";
import {
  UnauthenticatedError,
  VIEW_HTTP_ROUTES,
  createViewHttpHandler,
  createViewServer,
} from "../dist/index.js";

/**
 * A press, end to end: from `/api/actions` through the origin gate, the
 * confirmation round trip and the executor, to the audit line.
 *
 * What these pin is the set of ways a request that is not a visitor's press
 * on a wired component gets refused — a component the UI catalog never wired
 * to the action, a token for a different input or a different visitor, a
 * token spent twice, a host with no owner key for a confirming action, a host
 * with no audit sink — and that none of the operator-facing detail behind a
 * refusal reaches the browser.
 */

const Draft = z.strictObject({ id: z.string(), status: z.string() });

function catalogWith({ execute } = {}) {
  return createManualCatalog({
    id: "setup",
    version: "1.0.0",
    description: "A draft and its confirmation.",
    dataTypes: [
      defineDataType({
        id: "draft",
        version: "1.0.0",
        description: "A setup draft.",
        schema: Draft,
        fields: {
          id: { label: "Draft", semanticType: "identifier" },
          status: { label: "Status", semanticType: "status" },
        },
      }),
    ],
    sources: [{ id: "drafts", label: "Draft store" }],
    capabilities: [
      defineCapability({
        id: "draft.read",
        version: "1.0.0",
        purpose: "Read the draft.",
        kind: "query",
        inputSchema: z.strictObject({}),
        outputSchema: Draft,
        output: { dataTypeId: "draft", shape: "entity" },
        requiredSessionKeys: [],
        sourceIds: ["drafts"],
        policy: { authentication: "public" },
        execute: async () => ({
          ok: false,
          error: { code: "RUNTIME_ERROR", message: "unused", retryable: false },
        }),
      }),
    ],
    actions: [
      defineAction({
        id: "draft.confirm",
        version: "1.0.0",
        purpose: "Confirm this setup, so the emailed link applies it.",
        inputSchema: z.strictObject({ draftId: z.string() }),
        outputSchema: z.strictObject({ status: z.literal("confirmed") }),
        requiredSessionKeys: ["visitorId"],
        sourceIds: ["drafts"],
        policy: { authentication: "session", confirm: true },
        execute: execute ?? (async () => ({ ok: true, data: { status: "confirmed" } })),
      }),
      defineAction({
        id: "draft.touch",
        version: "1.0.0",
        purpose: "Note that the visitor looked.",
        inputSchema: z.strictObject({}),
        outputSchema: z.strictObject({ touched: z.boolean() }),
        requiredSessionKeys: [],
        sourceIds: ["drafts"],
        policy: { authentication: "public", confirm: false },
        execute: async () => ({ ok: true, data: { touched: true } }),
      }),
    ],
  });
}

const LawList = defineComponent({
  id: "LawList",
  version: "1.0.0",
  description: "The laws that apply, with a continue button.",
  props: defineProps({}),
  renderer: { component: "LawList", props: { draft: { path: "/draft" } } },
  dataSlots: { draft: { accepts: [{ dataTypeId: "draft", shapes: ["entity"] }] } },
  actions: {
    continue: {
      description: "The visitor says the laws look right.",
      runs: "draft.confirm",
    },
    glance: { description: "The visitor opened the details.", runs: "draft.touch" },
    publish: { description: "Handled by the page, not the service." },
    vanish: {
      description: "Wired to an action the catalog does not declare.",
      runs: "draft.delete",
    },
  },
});

const site = defineSite({
  id: "setup",
  name: "Setup",
  version: "1.0.0",
  catalogId: "setup",
  components: [LawList],
  surfaces: [
    defineSurface({
      id: "main",
      description: "Main.",
      componentIds: ["LawList"],
      maxComponents: 1,
    }),
  ],
});

async function serverWith({
  bundle = catalogWith(),
  config = {},
  host = {},
  runtimes,
} = {}) {
  const audited = [];
  const server = createViewServer({
    host: {
      isAuthenticated: (session) => Boolean(session.token),
      hasPermission: () => false,
      getSessionValue: (session, key) => session[key],
      auditAction: (event) => {
        audited.push(event);
      },
      ...host,
    },
    resolveSession: (request) => {
      const authorization = request.headers.get("authorization");
      if (!authorization) throw new UnauthenticatedError("No session token present.");
      const token = authorization.slice(7);
      return { token, visitorId: token };
    },
    resolveViewOwner: (session) => session.token,
    allowedUpstreamOrigins: ["http://127.0.0.1:4000"],
    actionRuntimes: runtimes ?? [...bundle.actionRuntimes.values()],
    ...config,
  });
  const publication = await server.publishReviewedCatalog({
    catalog: bundle.catalog,
    bindings: {},
  });
  await server.publishUiCatalog({ manifest: toSiteManifest(site) });
  const handler = createViewHttpHandler(server, { requireAdmin: () => false });
  const press = async (body, { token = "v1", ...rest } = {}) => {
    const response = await handler(
      new Request("http://localhost:4200/api/actions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          catalogId: "setup",
          actionId: "draft.confirm",
          input: { draftId: "d1" },
          origin: {
            componentId: "LawList",
            actionName: "continue",
            surfaceId: "main",
            sourceComponentId: "n1",
          },
          ...body,
          ...rest,
        }),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
  return { server, handler, press, audited, publication };
}

test("/api/actions is a visitor route, and publishing reports declared and unbound actions", async () => {
  const route = VIEW_HTTP_ROUTES.find((candidate) => candidate.path === "/api/actions");
  assert.deepEqual(route, {
    method: "POST",
    path: "/api/actions",
    serverMethod: "runAction",
    admin: false,
  });

  const bound = await serverWith();
  assert.equal(bound.publication.actionCount, 2);
  assert.deepEqual(bound.publication.unboundActions, []);
  const unbound = await serverWith({ runtimes: [] });
  assert.deepEqual(unbound.publication.unboundActions, ["draft.confirm", "draft.touch"]);
});

test("a confirming action is answered with a token first, and runs only when the token comes back", async () => {
  let ran = 0;
  const { press, audited } = await serverWith({
    bundle: catalogWith({
      execute: async () => ((ran += 1), { ok: true, data: { status: "confirmed" } }),
    }),
  });

  const first = await press({});
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.equal(first.body.status, "confirmation-required");
  assert.equal(
    first.body.confirmation.purpose,
    "Confirm this setup, so the emailed link applies it.",
  );
  assert.deepEqual(first.body.confirmation.input, { draftId: "d1" });
  assert.match(first.body.confirmation.token, /^[0-9a-f-]{36}$/);
  assert.ok(Date.parse(first.body.confirmation.expiresAt) > Date.now());
  assert.equal(ran, 0, "the press alone runs nothing");
  assert.equal(
    audited.length,
    0,
    "asking for confirmation changes nothing, so there is nothing to audit",
  );

  const second = await press({ confirmationToken: first.body.confirmation.token });
  assert.equal(second.body.status, "done");
  assert.deepEqual(second.body.data, { status: "confirmed" });
  assert.deepEqual(second.body.sourceIds, ["drafts"]);
  assert.equal(ran, 1);
  assert.equal(audited.length, 1);
  assert.deepEqual(
    { ...audited[0], durationMs: 0, at: "" },
    {
      actionId: "draft.confirm",
      outcome: "succeeded",
      input: { draftId: "d1" },
      identity: { visitorId: "v1" },
      confirmed: true,
      origin: { componentId: "LawList", surfaceId: "main", sourceComponentId: "n1" },
      durationMs: 0,
      at: "",
    },
  );
});

test("a token confirms one visitor's one input once", async () => {
  let ran = 0;
  const { press, audited } = await serverWith({
    bundle: catalogWith({
      execute: async () => ((ran += 1), { ok: true, data: { status: "confirmed" } }),
    }),
  });
  const issue = async (options) => (await press({}, options)).body.confirmation.token;

  // Spent on first use, whatever the outcome.
  const spent = await issue();
  assert.equal((await press({ confirmationToken: spent })).body.status, "done");
  const reused = await press({ confirmationToken: spent });
  assert.deepEqual(reused.body, {
    ok: false,
    kind: "refused",
    catalogId: "setup",
    actionId: "draft.confirm",
    code: "CONFIRMATION_INVALID",
    reason: "That confirmation has expired. Press again to confirm.",
    error: "That confirmation has expired. Press again to confirm.",
  });

  // A different input than the one the visitor was shown.
  const forInput = await issue();
  assert.equal(
    (await press({ confirmationToken: forInput, input: { draftId: "d2" } })).body.code,
    "CONFIRMATION_INVALID",
  );
  // Key order does not make a different input.
  const reordered = await press({}, { input: { draftId: "d1" } });
  assert.equal(
    (
      await press({
        confirmationToken: reordered.body.confirmation.token,
        input: JSON.parse('{"draftId":"d1"}'),
      })
    ).body.status,
    "done",
  );

  // Another visitor's token.
  const theirs = await issue({ token: "v2" });
  assert.equal(
    (await press({ confirmationToken: theirs }, { token: "v1" })).body.code,
    "CONFIRMATION_INVALID",
  );

  // A token for another action.
  const forConfirm = await issue();
  assert.equal(
    (
      await press({
        confirmationToken: forConfirm,
        actionId: "draft.touch",
        input: {},
        origin: { componentId: "LawList", actionName: "glance" },
      })
    ).body.status,
    "done",
    "a non-confirming action ignores a token and runs",
  );

  assert.equal(ran, 2);
  assert.deepEqual(
    audited
      .filter((event) => event.outcome === "refused")
      .map((event) => event.failureCode),
    ["CONFIRMATION_INVALID", "CONFIRMATION_INVALID", "CONFIRMATION_INVALID"],
  );
});

test("an expired token is refused even when the store still holds it", async () => {
  const held = new Map();
  const { press } = await serverWith({
    config: {
      actionConfirmations: {
        async issue(record) {
          held.set("t1", { ...record, expiresAt: Date.now() - 1 });
          return "t1";
        },
        async take(token) {
          const record = held.get(token);
          held.delete(token);
          return record;
        },
      },
    },
  });
  const first = await press({});
  assert.equal(first.body.confirmation.token, "t1");
  assert.equal(
    (await press({ confirmationToken: "t1" })).body.code,
    "CONFIRMATION_INVALID",
  );
});

test("a press is refused unless the published UI catalog wires that component and name to the action", async () => {
  let ran = 0;
  const { press, audited } = await serverWith({
    bundle: catalogWith({
      execute: async () => ((ran += 1), { ok: true, data: { status: "confirmed" } }),
    }),
  });

  const unwired = await press({
    origin: { componentId: "LawList", actionName: "publish" },
  });
  assert.equal(unwired.body.code, "ACTION_NOT_DECLARED");
  assert.equal(unwired.body.reason, "That action is not available from here.");

  const unknownComponent = await press({
    origin: { componentId: "Elsewhere", actionName: "continue" },
  });
  assert.equal(unknownComponent.body.code, "ACTION_NOT_DECLARED");

  const otherAction = await press({
    actionId: "draft.touch",
    origin: { componentId: "LawList", actionName: "continue" },
  });
  assert.equal(
    otherAction.body.code,
    "ACTION_NOT_DECLARED",
    "continue runs draft.confirm, not draft.touch",
  );

  const missing = await press({ origin: undefined });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error, /origin\.componentId/);

  assert.equal(ran, 0);
  assert.deepEqual(
    audited.map((event) => [event.outcome, event.failureCode, event.origin.componentId]),
    [
      ["refused", "ACTION_NOT_DECLARED", "LawList"],
      ["refused", "ACTION_NOT_DECLARED", "Elsewhere"],
      ["refused", "ACTION_NOT_DECLARED", "LawList"],
    ],
  );
  assert.match(
    audited[0].failureMessage,
    /does not declare action "publish" as running "draft.confirm"/,
  );
});

test("a wired name whose action the catalog does not declare is refused by the executor and audited", async () => {
  const { press, audited } = await serverWith();
  const result = await press({
    actionId: "draft.delete",
    origin: { componentId: "LawList", actionName: "vanish" },
  });
  assert.equal(result.body.code, "UNKNOWN_ACTION");
  assert.equal(result.body.reason, "That action is not available.");
  assert.deepEqual(
    audited.map((event) => [event.outcome, event.failureCode]),
    [["refused", "UNKNOWN_ACTION"]],
  );
});

test("the executor's refusals and the host's failures reach the browser as a code and one safe sentence", async () => {
  const { press, audited } = await serverWith({
    bundle: catalogWith({
      execute: async () => {
        throw new Error("upstream said no: https://internal.example/drafts/d1 403");
      },
    }),
  });

  const signedOut = await press({}, { token: "" });
  assert.equal(signedOut.status, 401);

  const badInput = await press({ input: { draftId: "d1", visitorId: "v9" } });
  assert.equal(badInput.body.code, "INVALID_INPUT");
  assert.equal(badInput.body.reason, "That request was not valid.");

  const token = (await press({})).body.confirmation.token;
  const failed = await press({ confirmationToken: token });
  assert.deepEqual(
    { code: failed.body.code, reason: failed.body.reason },
    { code: "RUNTIME_ERROR", reason: "That could not be done." },
  );
  assert.equal(JSON.stringify(failed.body).includes("internal.example"), false);
  assert.match(audited.at(-1).failureMessage, /internal\.example/);
  assert.equal(audited.at(-1).outcome, "failed");
});

test("a confirming action needs an owner key, and any action needs an audit sink", async () => {
  const withoutOwner = await serverWith({ config: { resolveViewOwner: undefined } });
  const refused = await withoutOwner.press({});
  assert.equal(refused.status, 400);
  assert.equal(refused.body.kind, "visitor-identity-required");
  assert.match(
    refused.body.error,
    /resolveViewOwner is required to run action "draft.confirm"/,
  );
  const plain = await withoutOwner.press({
    actionId: "draft.touch",
    input: {},
    origin: { componentId: "LawList", actionName: "glance" },
  });
  assert.equal(
    plain.body.status,
    "done",
    "a non-confirming action is not bound to a visitor and needs no owner key",
  );

  const withoutAudit = await serverWith({ host: { auditAction: undefined } });
  const unaudited = await withoutAudit.press({
    actionId: "draft.touch",
    input: {},
    origin: { componentId: "LawList", actionName: "glance" },
  });
  assert.equal(unaudited.body.code, "CONFIGURATION_ERROR");
  const unauditedConfirm = await withoutAudit.press({});
  assert.equal(
    unauditedConfirm.body.code,
    "CONFIGURATION_ERROR",
    "refused at the press, before any token is issued",
  );
});

test("a declared action with no runtime is refused, never stubbed", async () => {
  const { press } = await serverWith({ runtimes: [] });
  const result = await press({
    actionId: "draft.touch",
    input: {},
    origin: { componentId: "LawList", actionName: "glance" },
  });
  assert.equal(result.body.code, "RUNTIME_NOT_FOUND");
  assert.equal(result.body.reason, "That action is not available.");
});

test("runAction is never reachable from a plan: the planner manifest and the composed contract carry no actions", async () => {
  const { server } = await serverWith();
  const wiring = server.describePlanningWiring("setup");
  assert.equal(JSON.stringify(wiring).includes("draft.confirm"), false);
  const coverage = server.getCoverageReport("setup");
  assert.equal(JSON.stringify(coverage).includes("draft.confirm"), false);
});
