// Tests for server/prompts/context-gating.js — focused on the backlog cluster
// trigger regex (the "AI didn't see fauna_feature_request_create when I said
// 'add to taskboard'" class of bug).

import { describe, it, expect } from 'vitest';
import { profileRequest } from '../server/lib/request-profiler.js';

const { computeToolFlags, computeContextFlags, filterToolSchemas } = await import('../server/prompts/context-gating.js');

function withUserText(text) {
  return computeToolFlags({
    messages: [{ role: 'user', content: text }],
    systemPrompt: '',
    isDelegation: false,
    isCLI: false,
    noTools: false,
  });
}

it('keeps editing tools for the exact compacted dropdown implementation request', () => {
  expect(withUserText('Finish the model dropdown implementation').code).toBe(true);
});

it.each([
  ['Restart the local dev service', 'fauna_shell_exec'],
  ['Start the local app', 'fauna_dev_servers'],
  ['Check the application logs', 'fauna_shell_exec'],
  ['Open localhost:8000', 'fauna_browser'],
  ['Visit example.com', 'fauna_browser'],
  ['Draw an org chart', 'fauna_render_diagram'],
  ['Proofread this report', 'fauna_document_issues'],
])('exposes the relevant tool on the first call for "%s"', (content, name) => {
  const messages = [{ role: 'user', content }];
  const tools = [{ function: { name } }];
  for (const requestProfile of [null, profileRequest({ messages })]) {
    expect(filterToolSchemas(tools, computeToolFlags({ messages, requestProfile }))).toEqual(tools);
    expect(filterToolSchemas(tools, computeToolFlags({ messages, requestProfile, noTools: true }))).toEqual([]);
  }
});

it('keeps requirement/checklist tools for review fixes without enabling unrelated project creation', () => {
  const tools = ['fauna_plan', 'fauna_substep', 'fauna_create_project', 'fauna_shell_exec']
    .map(name => ({ type: 'function', function: { name } }));
  const names = filterToolSchemas(tools, withUserText('Fix all active library.mjs review feedback and verify it.'))
    .map(tool => tool.function.name);
  expect(names).toEqual(['fauna_plan', 'fauna_substep', 'fauna_shell_exec']);
  expect(filterToolSchemas(tools, withUserText('What is the weather?'))).toEqual([]);
});

describe('frontend quality routing', () => {
  it.each([
    'Design a web app for booking music lessons.',
    'Build an inventory dashboard.',
    'Create a webpage for a local bakery.',
  ])('includes frontend guidance for %s', text => {
    expect(computeContextFlags({ messages: [{ role: 'user', content: text }] }).frontend).toBe(true);
  });

  it('does not add frontend guidance to backend work', () => {
    expect(computeContextFlags({
      messages: [{ role: 'user', content: 'Fix the database connection pool.' }],
    }).frontend).toBe(false);
  });
});

describe('visualizer request routing', () => {
  it.each([
    'Can you show a visual for the target vulnerability radar?',
    'heatmap', 'heat map', 'Sankey', 'SpiderChart', 'spider graph',
    'RadarChart', 'scatter plot', 'BubbleChart',
  ])('loads the catalog and widget tools for %s', text => {
    const options = { messages: [{ role: 'user', content: text }], systemPrompt: '' };
    expect(computeContextFlags(options).genui).toBe(true);
    expect(computeToolFlags(options).widget).toBe(true);
  });

  it('preserves delegation, no-tools and CLI restrictions', () => {
    const options = { messages: [{ role: 'user', content: 'heatmap' }] };
    expect(computeContextFlags({ ...options, isDelegation: true }).genui).toBe(false);
    expect(computeToolFlags({ ...options, noTools: true })).toEqual({});
    expect(computeToolFlags({ ...options, isCLI: true }).widget).toBe(false);
  });

  it('does not load visualizers for unrelated requests', () => {
    const options = { messages: [{ role: 'user', content: 'explain this function' }] };
    expect(computeContextFlags(options).genui).toBe(false);
    expect(computeToolFlags(options).widget).toBeUndefined();
  });
});

describe('computeToolFlags — backlog cluster', () => {
  it('triggers on "taskboard" (compound word)', () => {
    expect(withUserText('add this to the taskboard').backlog).toBe(true);
  });

  it('triggers on "task board" (two words)', () => {
    expect(withUserText('please add to task board').backlog).toBe(true);
  });

  it('triggers on "task-board" (hyphenated)', () => {
    expect(withUserText('drop this on the task-board').backlog).toBe(true);
  });

  it('triggers on "kanban"', () => {
    expect(withUserText('show me the kanban').backlog).toBe(true);
  });

  it('triggers on "backlog"', () => {
    expect(withUserText('add to backlog').backlog).toBe(true);
  });

  it('triggers on "what should i do next"', () => {
    expect(withUserText('what should I do next?').backlog).toBe(true);
  });

  it('does NOT trigger on unrelated chat', () => {
    expect(withUserText('what is the weather in tokyo').backlog).toBeUndefined();
  });

  it('triggers on "add to the board"', () => {
    expect(withUserText('add this to the board').backlog).toBe(true);
  });
});

// Regression: the "fetch some images into genui from pexel" miss — see
// transcript 2026-06-18T22-00 where the model called fauna_doctor, saw
// Pexels was configured, then said "fauna_stock_image_search is not
// registered in my available tool list" because the keyword regex required
// a literal "pexels" with the trailing s and a verb from a short whitelist
// (find/download/generate/create/make). The user typed "fetch" + "pexel".
describe('computeToolFlags — images cluster', () => {
  it('triggers on the exact phrasing that previously failed', () => {
    expect(withUserText('fetch some images into genui from pexel').images).toBe(true);
  });

  it('triggers when the user types "pexel" without the trailing s', () => {
    expect(withUserText('grab a pexel photo').images).toBe(true);
  });

  it('triggers on bare provider names', () => {
    expect(withUserText('use pexels').images).toBe(true);
    expect(withUserText('use unsplash').images).toBe(true);
    expect(withUserText('use pixabay').images).toBe(true);
  });

  it('triggers on common verbs the old regex missed (fetch/get/grab/pull/need/show/embed)', () => {
    expect(withUserText('fetch an image of a cat').images).toBe(true);
    expect(withUserText('get me a photo of the ocean').images).toBe(true);
    expect(withUserText('grab a picture of mountains').images).toBe(true);
    expect(withUserText('pull a pic of a sunset').images).toBe(true);
    expect(withUserText('I need an image for the hero').images).toBe(true);
    expect(withUserText('show me a stock photo').images).toBe(true);
    expect(withUserText('embed an image here').images).toBe(true);
  });

  it('triggers on "images from/for/of/into" prepositional anchors', () => {
    expect(withUserText('images from the web').images).toBe(true);
    expect(withUserText('images for the landing page').images).toBe(true);
    expect(withUserText('images of dogs').images).toBe(true);
    expect(withUserText('images into the deck').images).toBe(true);
  });

  it('still triggers on the original-style phrasings', () => {
    expect(withUserText('find an image of a cat').images).toBe(true);
    expect(withUserText('download a photo of a dog').images).toBe(true);
    expect(withUserText('generate a logo').images).toBe(true);
    expect(withUserText('create an icon').images).toBe(true);
  });

  it('does NOT trigger on unrelated chat', () => {
    expect(withUserText('what is the weather in tokyo').images).toBeUndefined();
    expect(withUserText('fix the build').images).toBeUndefined();
    expect(withUserText('refactor this function').images).toBeUndefined();
  });
});

// Defensive: fauna_write_offloaded must be in the core (always-on) cluster.
// The offload marker (server/routes/chat.js) instructs the model to call it,
// but the model can only do that if the schema is in its tool list. Keeping
// it pinned to `core` ensures a future cluster reshuffle can't silently
// gate it out and resurrect the Track B/C CSV thrash.
describe('computeToolFlags — offload tools always available', () => {
  it('fauna_write_offloaded survives even a totally unrelated prompt', async () => {
    // Reach into the module to assert membership directly.
    const mod = await import('../server/prompts/context-gating.js');
    const sample = [
      { type: 'function', function: { name: 'fauna_write_offloaded', parameters: {} } },
      { type: 'function', function: { name: 'fauna_retrieve_output', parameters: {} } },
      { type: 'function', function: { name: 'fauna_search_outputs', parameters: {} } },
      { type: 'function', function: { name: 'fauna_video_create', parameters: {} } },
    ];
    const flags = withUserText('what is 2+2');
    const filtered = mod.filterToolSchemas(sample, flags);
    const names = filtered.map(t => t.function.name);
    expect(names).toContain('fauna_write_offloaded');
    expect(names).toContain('fauna_retrieve_output');
    expect(names).toContain('fauna_search_outputs');
    expect(names).not.toContain('fauna_video_create');
  });

  it('drops unclassified Fauna schemas but preserves foreign MCP tools', async () => {
    const mod = await import('../server/prompts/context-gating.js');
    const sample = [
      { type: 'function', function: { name: 'fauna_unknown_heavy_tool', parameters: {} } },
      { type: 'function', function: { name: 'figma_status', parameters: {} } },
    ];
    const names = mod.filterToolSchemas(sample, withUserText('what is 2+2')).map(tool => tool.function.name);
    expect(names).not.toContain('fauna_unknown_heavy_tool');
    expect(names).toContain('figma_status');
  });

  it('keeps progressive skill discovery available on every turn', async () => {
    const mod = await import('../server/prompts/context-gating.js');
    const sample = ['fauna_list_skills', 'fauna_get_skill', 'fauna_route_skill'].map(name => ({
      type: 'function', function: { name, parameters: {} },
    }));
    expect(mod.filterToolSchemas(sample, withUserText('what is 2+2'))).toHaveLength(3);
  });
});
