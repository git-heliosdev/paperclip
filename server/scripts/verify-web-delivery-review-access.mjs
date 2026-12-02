import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { createDb } from '@paperclipai/db';
import { sql } from 'drizzle-orm';
import { createLocalAgentJwt } from '../src/agent-auth-jwt.ts';

assert.equal(process.env.PAPERCLIP_MEMBERSHIP_FIXTURE, 'web-delivery-review-fixture-v1');
assert(!process.env.DATABASE_URL);
assert(Object.values(networkInterfaces()).flat().every((address) => address.internal));
assert.match(readFileSync('/proc/self/mountinfo', 'utf8'), /^.* \/paperclip .* - tmpfs .*$/m);
const origin = 'http://127.0.0.1:3100';
const db = createDb('postgres://paperclip:paperclip@127.0.0.1:54329/paperclip');
const provisionerId = process.env.PAPERCLIP_PROJECT_PROVISIONING_AGENT_ID;
assert.match(provisionerId ?? '', /^[0-9a-f-]{36}$/);
const policy = JSON.parse(process.env.PAPERCLIP_WEB_DELIVERY_REVIEW_POLICY ?? 'null');
assert(policy);
const reviewerIds = Object.values(policy.reviewers);
assert.equal(reviewerIds.length, 5);
const principals = [policy.companyId, policy.designAgentId, provisionerId, ...reviewerIds];
assert(principals.every(value => /^[0-9a-f-]{36}$/.test(value)));
assert.equal(new Set(principals).size, 8);

let phase = 'empty disposable database';
try {
  const [existing] = await db.execute(sql`select count(*)::int as n from companies`);
  assert.equal(existing.n, 0);

  phase = 'synthetic board assignment and projectless Delivery handoff';
  const seed = await db.transaction(async (tx) => {
    const owner = randomUUID();
    const [company] = await tx.execute(sql`insert into companies (id,name,issue_prefix) values (${policy.companyId}, 'Membership fixture', 'FX') returning id`);
    await tx.execute(sql`insert into "user" (id,name,email,created_at,updated_at) values (${owner}, 'Fixture owner', 'membership-fixture@example.invalid', now(), now())`);
    await tx.execute(sql`insert into company_memberships (company_id,principal_type,principal_id,status,membership_role) values (${company.id},'user',${owner},'active','member')`);

    async function agent(id, name) {
      await tx.execute(sql`insert into agents (id,company_id,name,role,adapter_type,adapter_config,runtime_config,permissions)
        values (${id},${company.id},${name},'engineer','process','{}','{}','{}')`);
      return id;
    }

    async function run(agentId, title, parent, creator) {
      const [issue] = await tx.execute(sql`insert into issues (company_id,title,status,assignee_agent_id,responsible_user_id,created_by_user_id,created_by_agent_id,parent_id,origin_kind)
        values (${company.id},${title},'in_progress',${agentId},${owner},${parent ? null : owner},${creator},${parent?.issue ?? null},'manual') returning id`);
      const snapshot = JSON.stringify({ issueId: issue.id });
      const [running] = await tx.execute(sql`insert into heartbeat_runs (company_id,agent_id,invocation_source,status,context_snapshot,responsible_user_id)
        values (${company.id},${agentId},'assignment','running',${snapshot}::jsonb,${owner}) returning id`);
      const [wake] = await tx.execute(sql`insert into agent_wakeup_requests (company_id,agent_id,source,status,payload,requested_by_actor_type,requested_by_actor_id,run_id)
        values (${company.id},${agentId},'assignment','claimed',${snapshot}::jsonb,${parent ? 'agent' : 'user'},${parent?.agent ?? owner},${running.id}) returning id`);
      const [identity] = await tx.execute(sql`insert into run_identity_contexts (company_id,run_id,revision,cause,correlation_id,status,accepted_at,responsible_user_id,parent_context_id)
        values (${company.id},${running.id},1,'issue_assigned',${randomUUID()},'accepted',now(),${owner},${parent?.identity ?? null}) returning id`);
      await tx.execute(sql`update heartbeat_runs set active_identity_context_id=${identity.id},wakeup_request_id=${wake.id} where id=${running.id}`);
      return { issue: issue.id, run: running.id, identity: identity.id, agent: agentId };
    }

    const designer = await agent(policy.designAgentId, 'Fixture Design');
    for (const [role, agentId] of Object.entries(policy.reviewers)) await agent(agentId, `Fixture ${role}`);
    const otherAgent = await agent(randomUUID(), 'Unrelated agent');
    const otherWorker = await agent(randomUUID(), 'Non-provisioning worker');
    await agent(provisionerId, 'Fixture Delivery');
    const design = await run(designer, 'Projectless Design', null, null);
    const delivery = await run(provisionerId, 'Native delegated Delivery', design, designer);
    const wrongCreator = await run(provisionerId, 'Wrong creator', design, otherAgent);
    const wrongWorker = await run(otherWorker, 'Non-provisioning worker', design, designer);
    return { company: company.id, owner, design, delivery, wrongCreator, wrongWorker, otherAgent };
  });

  async function tool(actor, name, args) {
    const bearer = createLocalAgentJwt(actor.agent, seed.company, 'process', actor.run, seed.owner);
    assert(bearer);
    const response = await fetch(`${origin}/api/mcp/project-tools`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }

  async function create(actor, key, overrides = {}) {
    return tool(actor, 'create_project', {
      name: `Membership ${key}`, visibility: 'private', leadAgentId: seed.otherAgent,
      idempotencyKey: key, reviewPolicy: 'web_delivery', ...overrides,
    });
  }

  async function projects(key) {
    return db.execute(sql`select id from projects where company_id=${seed.company} and name=${`Membership ${key}`}`);
  }

  async function expectRoster(projectId, expectedAgents) {
    const rows = await db.execute(sql`select subject_type, subject_id from project_access_members where company_id=${seed.company} and project_id=${projectId}`);
    assert.deepEqual(rows.filter(row => row.subject_type === 'user').map(row => row.subject_id), [seed.owner]);
    assert.deepEqual(rows.filter(row => row.subject_type === 'agent').map(row => row.subject_id).sort(), expectedAgents.sort());
    assert.equal(rows.length, expectedAgents.length + 1);
  }

  phase = 'normal native create, project-only roster and replay';
  const workspace = { name: 'Fixture source', repoUrl: 'https://github.com/fixture/private-website' };
  const omitted = await create(seed.delivery, 'positive', { workspace, reviewPolicy: undefined });
  assert.equal(omitted?.isError, true);
  assert.match(omitted?.content?.[0]?.text ?? '', /requires reviewPolicy/);
  assert.equal((await projects('positive')).length, 0);

  const first = await create(seed.delivery, 'positive', { workspace });
  assert.equal(first?.isError ?? false, false, first?.content?.[0]?.text?.slice(0, 220));
  const [[project], replay] = await Promise.all([projects('positive'), create(seed.delivery, 'positive', { workspace })]);
  assert.equal(replay?.isError ?? false, false, replay?.content?.[0]?.text?.slice(0, 220));
  assert(project?.id);
  assert.equal((await projects('positive')).length, 1);
  for (const result of [first, replay]) {
    const body = result.structuredContent ?? JSON.parse(result.content[0].text);
    assert.equal(body.id, project.id);
    assert.deepEqual(body.reviewAccess, { policy: 'web_delivery', grantedAtCreate: 5 });
  }
  await expectRoster(project.id, [provisionerId, seed.design.agent, ...reviewerIds]);

  phase = 'legacy create without opt-in';
  const ordinary = await create(seed.delivery, 'ordinary', { reviewPolicy: undefined });
  assert.equal(ordinary?.isError ?? false, false, ordinary?.content?.[0]?.text?.slice(0, 220));
  const [otherProject] = await projects('ordinary');
  assert(otherProject?.id);
  await expectRoster(otherProject.id, [provisionerId, seed.design.agent]);

  phase = 'negative unauthorized, open, and invalid idempotency replay';
  for (const [actor, key, overrides] of [
    [seed.wrongCreator, 'wrong-creator'],
    [seed.wrongWorker, 'wrong-worker'],
    [seed.delivery, 'open-project', { visibility: 'open' }],
  ]) {
    const denied = await create(actor, key, overrides);
    assert.equal(denied?.isError, true);
    assert.equal((await projects(key)).length, 0);
  }
  const changed = await create(seed.delivery, 'positive', { workspace, reviewPolicy: undefined });
  assert.equal(changed?.isError, true);
  assert.equal((await projects('positive')).length, 1);
  await expectRoster(project.id, [provisionerId, seed.design.agent, ...reviewerIds]);
  await expectRoster(otherProject.id, [provisionerId, seed.design.agent]);
  console.log(JSON.stringify({ result: 'pass', realProjectMcp: true, reviewerCount: 5,
    missingPolicyRejectedBeforeCommit: true, projectOnly: true, idempotentReplay: true, protectedProjectRollback: true }));
} catch (error) {
  console.error(JSON.stringify({ result: 'fail', phase, error: String(error.message).slice(0, 340), code: error.code ?? null }));
  process.exit(1);
}
process.exit(0);
