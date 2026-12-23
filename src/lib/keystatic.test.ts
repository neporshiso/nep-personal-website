// Keystatic writes straight to `main`, so anything it accepts must also build.
//
// Two ways that broke: covers stored where Keystatic does not look (every delete
// and save of a book or podcast was rejected by GitHub), and form fields looser
// than the Zod schemas (the save succeeds, then the deploy fails).
//
// These run Keystatic's own field code against the real config and the real site
// schemas. Nothing here restates a rule that lives in either file.
import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createReader } from '@keystatic/core/reader';
import { z } from 'astro/zod';
import keystaticConfig from '../../keystatic.config';

vi.mock('astro:content', () => ({ defineCollection: (c: unknown) => c }));
const { collections: siteCollections } = await import('../content.config');

type Any = any; // Keystatic's field types do not expose parse/serialize generically.

const entryTypes: Record<string, Any> = {
  ...keystaticConfig.collections,
  ...keystaticConfig.singletons,
};

describe('cover images', () => {
  const reader = createReader(process.cwd(), keystaticConfig);

  it.each(['books', 'podcasts'] as const)('%s: every cover is where Keystatic looks for it', async (name) => {
    const field = keystaticConfig.collections[name].schema.coverImage as Any;
    const covers = (await reader.collections[name].all()).filter((e) => e.entry.coverImage);
    expect(covers.length).toBeGreaterThan(0);

    const missing = covers
      .map(({ slug, entry }) => `${field.directory}/${slug}/${field.filename(entry.coverImage, { slug })}`)
      .filter((path) => !existsSync(path));
    expect(missing).toEqual([]);
  });
});

/** What Keystatic would write to disk, or a throw if the form refuses to save. */
function save(field: Any, raw: Any, slugField?: string): Any {
  if (field.kind === 'object') {
    return Object.fromEntries(
      Object.entries(field.fields as Record<string, Any>).map(([k, f]) => {
        if (k !== slugField) return [k, save(f, raw?.[k])];
        const value = f.parse(raw[k], { slug: 'slug' });
        f.validate(value);
        return [k, f.serializeWithSlug(value).value];
      }),
    );
  }
  if (field.kind === 'array') return (raw ?? []).map((item: Any) => save(field.element, item));
  const value = field.parse(raw, undefined);
  field.validate(value);
  return field.serialize(value, {}).value;
}

const link = { label: 'Label', url: 'https://example.com' };
const samples: Record<string, Record<string, Any>> = {
  projects: { title: 'T', description: 'D', techStack: ['A'], media: '/a.mp4', links: [link], year: 2026 },
  posts: { title: 'T', tags: ['a'], draft: false, excerpt: 'E', publishedDate: '2026-01-01' },
  podcasts: { name: 'N', link: link.url, category: 'C' },
  books: { title: 'T', author: 'A', status: 'read', note: 'N' },
  bio: {},
  social: { email: 'a@example.com', github: link.url, linkedin: link.url, links: [link] },
};

/** Every copy of `value` with one thing blanked, or one URL typed without its scheme. */
function* variants(value: Any, path = ''): Generator<[string, Any]> {
  if (Array.isArray(value)) {
    for (const [label, item] of variants(value[0], `${path}[0]`)) yield [label, [item]];
  } else if (typeof value === 'object') {
    for (const key of Object.keys(value)) {
      for (const [label, v] of variants(value[key], path ? `${path}.${key}` : key)) {
        yield [label, { ...value, [key]: v }];
      }
    }
  } else {
    yield [`${path} blank`, undefined];
    if (value === link.url) yield [`${path} without https://`, 'example.com'];
  }
}

describe.each(Object.keys(entryTypes))('%s: Keystatic refuses what the build would reject', (name) => {
  // Body and image fields need file contents; the cover test above covers images.
  const fields = Object.fromEntries(
    Object.entries(entryTypes[name].schema as Record<string, Any>).filter(
      ([, f]) => f.formKind !== 'content' && f.formKind !== 'asset',
    ),
  );
  const form = { kind: 'object', fields };
  const { schema } = (siteCollections as Record<string, Any>)[name];
  const site = typeof schema === 'function' ? schema({ image: () => z.string() }) : schema;
  // Same normalisation as a trip through YAML: undefined keys vanish, dates become text.
  const builds = (raw: Any) => site.safeParse(JSON.parse(JSON.stringify(save(form, raw, entryTypes[name].slugField)))).success;

  it('has a sample value for every field', () => {
    expect(Object.keys(samples[name]).sort()).toEqual(Object.keys(fields).sort());
  });

  it('builds when complete', () => {
    expect(builds(samples[name])).toBe(true);
  });

  it('never saves an entry that fails the build', () => {
    const slipThrough = [...variants(samples[name])]
      .filter(([, raw]) => {
        try {
          return !builds(raw);
        } catch {
          return false; // Refused on screen, which is what we want.
        }
      })
      .map(([label]) => label);
    expect(slipThrough).toEqual([]);
  });
});
