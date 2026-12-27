/**
 * #8898 (ruling QAGD = b, QAHD = A): a NEW write refuses white space inside a loc at every door that writes a node, an
 * edge or a memory-ref loc, and a STORED loc that already holds white space stays readable and writable until its rename
 * (#8901).
 *
 * Part 1: one table of doors. Each is handed a loc with inner white space (a space, a tab, a line feed, a no-break space,
 * a line separator) and must refuse it (`BAD_USER_INPUT` from GraphQL, an error result from MCP), name no value it was
 * given, and leave no row behind whose loc holds white space.
 * Part 2: a stored spaced node is read through each read door, and is still UPDATED through the doors that address it
 * by id, by loc and by URN. The write core used to validate the node's own stored loc on an update, which refused every
 * edit of such a node.
 * Part 3: a stored loc that a move or a copy carries is kept (ruling A on the gate); an authored one still refuses.
 * Part 4: `splitNodeUrnTolerant` still decomposes a URN whose loc holds white space, and its retry on the text before a
 * `#` still recovers `foo #bar`. The library bump (#8836) must change that retry in the same PR, because the library now
 * refuses a trailing white space character (urn-lib-js#80).
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { splitNodeUrnTolerant } from '../../modules/core/lib/splitNodeUrnTolerant.js';

const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const Q = resolvers.Query as Record<string, (...a: unknown[]) => Promise<any>>;

// A marker no legitimate message would hold: if it comes back in an answer, the value was echoed.
const MARK = 'ZQ9X';
const WS_RE = /[\s\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
const VARIANTS: Array<[string, string]> = [
  ['space', ' '],
  ['tab', '\t'],
  ['line feed', '\n'],
  ['no-break space', '\u00a0'],
  ['line separator', '\u2028'],
];

let user: { id: string };
let org: { id: string; urn: string };
let mem: { id: string; urn: string };
let specMem: { id: string; urn: string };
let srcNode: { id: string };
let otherNode: { id: string };
let asset: { id: string };
let mcp: ReturnType<typeof createTestableMcpServer>;

const ctx = (): Context => ({ workerCredential: null, db, userId: user.id, roles: ['ADMIN'] });
const nodeUrn = (loc: string, m = mem) => `hrn:node:${m.urn}:${loc}`;
const mk = (loc: string, memoryId = mem.id) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: `content of ${loc}` } });

async function whiteSpaceLocs(): Promise<string[]> {
  const rows = await db.node.findMany({ select: { memoryId: true, loc: true } });
  return rows.filter((r) => WS_RE.test(r.loc)).map((r) => `${r.memoryId}|${r.loc}`).sort();
}

beforeAll(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'P', urn: 'doors8898.example' } });
  user = await db.user.create({ data: { githubId: 889898, githubUsername: 'doors8898', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const memory = (suffix: string) =>
    db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${suffix}`, name: suffix, class: 'knowledge', visibility: 'ORGANIZATION' } });
  mem = await memory('m');
  specMem = await memory('s');
  srcNode = await mk('src');
  otherNode = await mk('other');
  await mk('srcb');
  asset = await db.asset.create({
    data: { id: generateId(), memoryId: mem.id, storageKey: `k-${generateId()}`, filename: 'plan.pdf', mimeType: 'application/pdf', sizeBytes: 3, scanStatus: 'CLEAN' },
  });
  mcp = createTestableMcpServer({ workerCredential: null, userId: user.id, roles: ['ADMIN'], clientId: `user:${user.id}` });
});

type Door = { door: string; urnText?: true; run: (loc: string) => Promise<unknown> };

// A GraphQL door that takes a whole URN meets the library's own refusal first for a line terminator inside it, and that
// answer (`URN "…" …`) is the URN layer's, not the loc check's: for those cases the pin is the refusal and no row,
// not the text. Every other case reaches the loc check, which answers one way and names no value it was given.
const REFUSAL = /is not a valid loc|is not a fully qualified/;

const graphqlDoors: Door[] = [
  { door: 'createNode', run: (l) => M.createNode({}, { input: { memoryRef: mem.urn, loc: l, name: 'x' } }, ctx()) },
  { door: 'createSpecNode', run: (l) => M.createSpecNode({}, { input: { memoryRef: mem.urn, loc: l, name: 'x' } }, ctx()) },
  { door: 'createReviewNode', run: (l) => M.createReviewNode({}, { input: { memoryRef: mem.urn, loc: l, name: 'x' } }, ctx()) },
  { door: 'createTaskNode', run: (l) => M.createTaskNode({}, { input: { memoryRef: mem.urn, loc: l, name: 'x' } }, ctx()) },
  { door: 'updateNode (memoryRef + a loc no node holds)', run: (l) => M.updateNode({}, { input: { memoryRef: mem.urn, loc: l, name: 'x' } }, ctx()) },
  { door: 'moveNode (targetUrn)', urnText: true, run: (l) => M.moveNode({}, { sourceRef: srcNode.id, targetUrn: nodeUrn(l) }, ctx()) },
  { door: 'cloneNode (targetUrn)', urnText: true, run: (l) => M.cloneNode({}, { sourceRef: srcNode.id, targetUrn: nodeUrn(l) }, ctx()) },
  { door: 'importNode (loc)', run: (l) => M.importNode({}, { input: { memoryRef: mem.urn, loc: l, name: 'x', content: 'c', contentType: 'text/markdown' } }, ctx()) },
  { door: 'importNode (nodeUrn)', urnText: true, run: (l) => M.importNode({}, { input: { nodeUrn: nodeUrn(l), name: 'x', content: 'c', contentType: 'text/markdown' } }, ctx()) },
  { door: 'createAssetReferenceNode (nodeUrn)', urnText: true, run: (l) => M.createAssetReferenceNode({}, { input: { assetRef: asset.id, nodeUrn: nodeUrn(l) } }, ctx()) },
  { door: 'reserveSpecCitation', run: (l) => M.reserveSpecCitation({}, { memoryRef: specMem.urn, loc: l, name: 'x' }, ctx()) },
  { door: 'renumberSpec (toLoc)', run: (l) => M.renumberSpec({}, { memoryRef: mem.urn, fromLoc: 'srcb', toLoc: l, dryRun: false }, ctx()) },
  { door: 'createObject (type)', run: (l) => M.createObject({}, { memoryRef: mem.urn, type: l, fields: { a: 1 } }, ctx()) },
  { door: 'createObject (key)', run: (l) => M.createObject({}, { memoryRef: mem.urn, type: 'widgets', key: l, fields: { a: 1 } }, ctx()) },
  { door: 'createChannel', run: (l) => M.createChannel({}, { input: { memoryRef: mem.id, loc: l, name: 'x' } }, ctx()) },
  { door: 'createEdge (edge loc)', run: (l) => M.createEdge({}, { sourceRef: srcNode.id, targetRef: otherNode.id, loc: l }, ctx()) },
];

const mcpDoors: Door[] = [
  { door: 'amalit_create_node', run: (l) => mcp.callTool('amalit_create_node', { urn: nodeUrn(l), name: 'x' }) },
  { door: 'amalit_create_parent_node', run: (l) => mcp.callTool('amalit_create_parent_node', { urn: nodeUrn(l), name: 'x' }) },
  { door: 'amalit_create_task', run: (l) => mcp.callTool('amalit_create_task', { urn: nodeUrn(l), name: 'x' }) },
  { door: 'amalit_create_review', run: (l) => mcp.callTool('amalit_create_review', { urn: nodeUrn(l), name: 'x' }) },
  { door: 'amalit_update_task (a loc no node holds)', run: (l) => mcp.callTool('amalit_update_task', { urn: nodeUrn(l), name: 'x' }) },
  { door: 'amalit_update_review (a loc no node holds)', run: (l) => mcp.callTool('amalit_update_review', { urn: nodeUrn(l), name: 'x' }) },
  { door: 'amalit_move_node (targetUrn)', run: (l) => mcp.callTool('amalit_move_node', { urn: nodeUrn('src'), targetUrn: nodeUrn(l) }) },
];

describe('#8898 part 1: a new loc with inner white space is refused at every write door', () => {
  for (const [kind, ws] of VARIANTS) {
    const loc = `${MARK}${ws}b`;
    describe(`white space: ${kind}`, () => {
      for (const d of graphqlDoors) {
        it(`GraphQL ${d.door}`, async () => {
          const before = await whiteSpaceLocs();
          const err: any = await d.run(loc).then(
            () => null,
            (e) => e,
          );
          expect(err, 'the door must refuse').not.toBeNull();
          if (!(d.urnText && /[\n\u2028]/.test(ws))) {
            expect(String(err.message)).toMatch(REFUSAL);
            expect(err.extensions?.code).toBe('BAD_USER_INPUT');
            expect(String(err.message), 'the value must not come back').not.toContain(MARK);
          }
          expect(await whiteSpaceLocs(), 'no row may be written').toEqual(before);
        });
      }
      for (const d of mcpDoors) {
        it(`MCP ${d.door}`, async () => {
          const before = await whiteSpaceLocs();
          const res: any = await d.run(loc);
          expect(res.isError, 'the tool must refuse').toBe(true);
          const text = String(res.content?.[0]?.text ?? '');
          expect(text).toMatch(REFUSAL);
          expect(text, 'the value must not come back').not.toContain(MARK);
          expect(await whiteSpaceLocs(), 'no row may be written').toEqual(before);
        });
      }
    });
  }

  it('controls: a loc without white space is written through the same doors', async () => {
    await expect(M.createNode({}, { input: { memoryRef: mem.urn, loc: 'ctrl-a', name: 'x' } }, ctx())).resolves.toBeTruthy();
    const res: any = await mcp.callTool('amalit_create_node', { urn: nodeUrn('ctrl-b'), name: 'x' });
    expect(res.isError).not.toBe(true);
    await expect(M.createEdge({}, { sourceRef: srcNode.id, targetRef: otherNode.id, loc: 'ctrl-edge' }, ctx())).resolves.toBeTruthy();
  });
});

describe('#8898 part 2: a stored loc with inner white space stays readable and writable until its rename', () => {
  let stored: { id: string };
  beforeEach(async () => {
    await db.node.deleteMany({ where: { memoryId: mem.id, loc: 'q z' } });
    stored = await mk('q z');
  });

  it('is read by id, by URN, and through MCP get_node and get_nodes', async () => {
    expect((await Q.node({}, { ref: stored.id }, ctx())).loc).toBe('q z');
    expect((await Q.node({}, { ref: nodeUrn('q z') }, ctx())).id).toBe(stored.id);
    const one: any = await mcp.callTool('amalit_get_node', { urn: nodeUrn('q z') });
    expect(one.isError).not.toBe(true);
    expect(String(one.content?.[0]?.text)).toContain('content of q z');
    const many: any = await mcp.callTool('amalit_get_nodes', { memoryUrn: mem.urn, locPrefix: 'q z' });
    expect(many.isError).not.toBe(true);
    expect(String(many.content?.[0]?.text)).toContain('content of q z');
  });

  it('is updated by id', async () => {
    const out = await M.updateNode({}, { input: { ref: stored.id, name: 'by id' } }, ctx());
    expect(out.name).toBe('by id');
    expect((await db.node.findUniqueOrThrow({ where: { id: stored.id } })).loc).toBe('q z');
  });

  it('is updated by memoryRef + loc', async () => {
    const out = await M.updateNode({}, { input: { memoryRef: mem.urn, loc: 'q z', name: 'by loc' } }, ctx());
    expect(out.name).toBe('by loc');
  });

  it('is updated by URN', async () => {
    const out = await M.updateNode({}, { input: { ref: nodeUrn('q z'), name: 'by urn' } }, ctx());
    expect(out.name).toBe('by urn');
  });

  it('is updated through MCP update_node', async () => {
    const res: any = await mcp.callTool('amalit_update_node', { urn: nodeUrn('q z'), name: 'by mcp' });
    expect(res.isError).not.toBe(true);
    expect((await db.node.findUniqueOrThrow({ where: { id: stored.id } })).name).toBe('by mcp');
  });

  it('an update never gives a node a spaced loc: the loc stays what it was', async () => {
    await M.updateNode({}, { input: { ref: stored.id, name: 'again' } }, ctx());
    expect((await db.node.findUniqueOrThrow({ where: { id: stored.id } })).loc).toBe('q z');
  });
});

describe('#8898 part 3: a stored loc that is carried is not authored, so a move or a copy keeps it (ruling A on the gate)', () => {
  // Refusing the carry would block moving or cloning any subtree that holds a stored spaced node, #8901's own rename of a
  // parent included. A NEW loc that a caller authors still refuses (part 1); #8901's preflight re-counts spaced locs at run
  // time, because a copy can add rows after the census.
  it('moveNode of a subtree carries a stored spaced child under the new parent', async () => {
    const parent = await mk('carry-p');
    await mk('carry-p:x y');
    await M.moveNode({}, { sourceRef: parent.id, targetUrn: nodeUrn('carry-moved') }, ctx());
    const child = await db.node.findFirst({ where: { memoryId: mem.id, loc: 'carry-moved:x y', deletedAt: null } });
    expect(child, 'the child keeps its stored suffix').not.toBeNull();
  });

  it('cloneMemory copies a stored spaced loc into the new memory', async () => {
    const from = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:cl-src`, name: 'c', class: 'knowledge', visibility: 'ORGANIZATION' } });
    await mk('cl a', from.id);
    const out = await M.cloneMemory({}, { ref: from.id, targetUrn: `hrn:mem:${org.urn}:cl-dst` }, ctx());
    const copied = await db.node.findMany({ where: { memoryId: out.id, deletedAt: null }, select: { loc: true } });
    expect(copied.map((n) => n.loc)).toContain('cl a');
  });

  it('extractParentNodeToMemory copies a stored spaced child into the new memory', async () => {
    const from = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:ex-src`, name: 'e', class: 'knowledge', visibility: 'ORGANIZATION' } });
    const parent = await mk('ex-p', from.id);
    await mk('ex-p:a b', from.id);
    const out = await M.extractParentNodeToMemory({}, { parentRef: parent.id, targetUrn: `hrn:mem:${org.urn}:ex-dst`, move: false }, ctx());
    const copied = await db.node.findMany({ where: { memoryId: out.id, deletedAt: null }, select: { loc: true } });
    expect(copied.some((n) => /a b$/.test(n.loc)), 'the copied child keeps its stored suffix').toBe(true);
  });

  it('createEdge between two stored spaced nodes derives an edge loc that holds the same white space', async () => {
    const a = await mk('edge a');
    const b = await mk('edge b');
    const edge = await M.createEdge({}, { sourceRef: a.id, targetRef: b.id, name: 'rel' }, ctx());
    expect(edge.loc).toBe('edge a:rel:edge b');
  });

  it('an authored loc still refuses where a carried one does not: the same move with a spaced destination is refused', async () => {
    const parent = await mk('carry-q');
    await expect(M.moveNode({}, { sourceRef: parent.id, targetUrn: nodeUrn('carry q') }, ctx())).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });
});

describe('#8898 part 4: the tolerant URN split keeps decomposing a stored loc with white space', () => {
  it('a loc with a space inside', () => {
    expect(splitNodeUrnTolerant('hrn:node:acme.example:mem:foo bar')).toEqual({ memoryUrn: 'acme.example:mem', loc: 'foo bar' });
  });
  it('a stored loc with a space inside and a registered #data fragment', () => {
    expect(splitNodeUrnTolerant('hrn:node:acme.example:mem:foo bar#data')).toMatchObject({ loc: 'foo bar', fragment: 'data', literalLoc: 'foo bar#data' });
  });
  it('the retry on the text before a "#" recovers `foo #bar` as one loc (and a tab before the "#" likewise)', () => {
    expect(splitNodeUrnTolerant('hrn:node:acme.example:mem:foo #bar')).toEqual({ memoryUrn: 'acme.example:mem', loc: 'foo #bar', corruptFragment: true });
    expect(splitNodeUrnTolerant('hrn:node:acme.example:mem:foo\t#x')).toEqual({ memoryUrn: 'acme.example:mem', loc: 'foo\t#x', corruptFragment: true });
  });
});
