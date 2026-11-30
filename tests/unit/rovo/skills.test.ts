import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../..');
const manifest = parse(readFileSync(resolve(root, 'manifest.yml'), 'utf8')) as {
  app: { id: string };
  modules: {
    action: { key: string; actionVerb: string }[];
    'rovo:agent': { skills?: string[] }[];
    'rovo:skill': { key: string; source: { dir: string }; dependencies?: { tools: string[] } }[];
    'rovo:mcp': { key: string; name: string; tools: string[] }[];
  };
};
const actions = new Set(manifest.modules.action.map((a) => a.key));
const skills = manifest.modules['rovo:skill'];

/** Splits a SKILL.md into its YAML frontmatter and Markdown body. */
function readSkill(dir: string) {
  const text = readFileSync(resolve(root, dir, 'SKILL.md'), 'utf8');
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${dir}/SKILL.md has no frontmatter`);
  return { front: parse(m[1]!) as Record<string, string>, body: m[2]! };
}

// Rules from the Forge rovo:skill reference (Agent Skills specification).
function expectValidFrontmatter(dir: string, front: Record<string, string>) {
  expect(front.name).toBe(basename(dir));
  expect(front.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  expect(front.name!.length).toBeLessThanOrEqual(55);
  expect(front.description?.length).toBeGreaterThanOrEqual(50);
  expect(front.description!.length).toBeLessThanOrEqual(1024);
}

describe.each(skills)('rovo:skill $key', (skill) => {
  const { front, body } = readSkill(skill.source.dir);
  const deps = skill.dependencies?.tools ?? [];
  const allowed = (front['allowed-tools'] ?? '').split(/\s+/).filter(Boolean);

  it('has valid frontmatter whose name matches its directory', () => expectValidFrontmatter(skill.source.dir, front));

  it('allows every dependency, and depends only on actions of this app', () => {
    expect(deps.filter((t) => !allowed.includes(t))).toEqual([]);
    expect(deps.filter((t) => !actions.has(t))).toEqual([]);
    expect(new Set(deps).size).toBe(deps.length);
  });

  it('explains every dependency in a body of at most 500 lines', () => {
    expect(body.split('\n').length).toBeLessThanOrEqual(500);
    expect(deps.filter((t) => !body.includes(`\`${t}\``))).toEqual([]);
  });
});

describe('Rovo wiring', () => {
  it('gives the agent only skills that exist', () => {
    const keys = new Set(skills.map((s) => s.key));
    const used = manifest.modules['rovo:agent'].flatMap((a) => a.skills ?? []);
    expect(used.filter((k) => !keys.has(k))).toEqual([]);
  });

  it('exposes only GET actions as MCP tools', () => {
    const get = new Set(manifest.modules.action.filter((a) => a.actionVerb === 'GET').map((a) => a.key));
    for (const mcp of manifest.modules['rovo:mcp']) expect(mcp.tools.filter((t) => !get.has(t))).toEqual([]);
  });
});

describe('open-source MCP skill', () => {
  const dir = 'open-source/precedent-decisions';
  const { front, body } = readSkill(dir);
  const readme = readFileSync(resolve(root, dir, 'README.md'), 'utf8');
  const appUuid = manifest.app.id.split('/').pop()!;

  it('follows the Agent Skills frontmatter rules and is MIT licensed', () => {
    expectValidFrontmatter(dir, front);
    expect(front.license).toBe('MIT');
    expect(existsSync(resolve(root, dir, 'LICENSE'))).toBe(true);
    expect(readFileSync(resolve(root, dir, 'LICENSE'), 'utf8')).toMatch(/^MIT License/);
  });

  it('names only tools the MCP server exposes', () => {
    const tools = new Set(manifest.modules['rovo:mcp'].flatMap((m) => m.tools));
    const named = [...body.matchAll(/`([a-z]+(?:-[a-z]+)+)`/g)].map((m) => m[1]!);
    expect(named.filter((t) => actions.has(t) && !tools.has(t))).toEqual([]);
    expect([...tools].filter((t) => !body.includes(`\`${t}\``))).toEqual([]);
  });

  it('documents the endpoint with a placeholder, never the real app id', () => {
    for (const text of [body, readme]) {
      expect(text).toContain('https://mcp.atlassian.com/forge/<appId>');
      expect(text).not.toContain(appUuid);
    }
  });
});
