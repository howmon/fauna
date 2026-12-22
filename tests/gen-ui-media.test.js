import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = fs.readFileSync(new URL('../public/js/gen-ui.js', import.meta.url), 'utf8');

class Element {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
  }
  appendChild(child) { this.children.push(child); return child; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  dispatch(name) { this.listeners[name]?.(); }
}

function runtime() {
  const context = {
    document: { createElement: tag => new Element(tag) },
    window: {},
  };
  vm.runInNewContext(source, context);
  context._genUiDispatch = vi.fn();
  return context;
}

it('does not style assistant verification claims as host check results', () => {
  const ctx = runtime();
  const badge = ctx._genUiComponents.Badge(null, { label: 'Verified', variant: 'success' });
  expect(badge.className).not.toContain('gui-badge-success');
  expect(badge.textContent).toBe('Model claim: Verified');
});

describe('GenUI audio playback', () => {
  it('rejects a Suno HTML song page and offers retrieval instead of inventing an audio URL', () => {
    const ctx = runtime();
    const pageUrl = 'https://suno.com/song/track-id';
    const player = ctx._guiBuildMediaEl(pageUrl, 'audio', { alt: 'Selected track' });
    const [audio, error] = player.children;
    expect(audio.src).toBeUndefined();
    expect(audio.hidden).toBe(true);
    expect(error.hidden).toBe(false);
    expect(error.attributes.role).toBe('status');
    expect(error.children[0].textContent).toContain('not an audio stream');
    error.children[1].dispatch('click');
    expect(ctx._genUiDispatch).toHaveBeenCalledWith('send_prompt', {
      text: expect.stringContaining('Selected track'),
    });
    expect(ctx._genUiDispatch.mock.calls[0][1].text).toContain(pageUrl);
    expect(ctx._genUiDispatch.mock.calls[0][1].text).toContain('read-only');
    expect(ctx._genUiDispatch.mock.calls[0][1].text).toContain('without asking');
  });

  it('uses the exact signed audio URL and exposes failed or expired sources', () => {
    const ctx = runtime();
    const url = 'https://media.example.test/playback?id=track&signature=temporary';
    const [audio, error] = ctx._guiBuildMediaEl(url, 'audio').children;
    expect(audio.src).toBe(url);
    expect(error.hidden).toBe(true);
    audio.dispatch('error');
    expect(error.hidden).toBe(false);
    expect(error.children[0].textContent).toContain('expired');
    audio.dispatch('loadedmetadata');
    expect(error.hidden).toBe(true);
  });

  it('keeps local audio proxying and playlist ended events working', () => {
    const ctx = runtime();
    const onEnded = vi.fn();
    const [audio] = ctx._guiBuildMediaEl('file:///Users/music/track one.wav', 'audio', { onEnded }).children;
    expect(audio.src).toBe('/api/serve-media?path=%2FUsers%2Fmusic%2Ftrack%20one.wav');
    audio.dispatch('ended');
    expect(onEnded).toHaveBeenCalledOnce();
  });

  it('reports a missing source instead of presenting an empty audio control', () => {
    const ctx = runtime();
    const [audio, error] = ctx._guiBuildMediaEl('', 'audio').children;
    expect(audio.hidden).toBe(true);
    expect(error.hidden).toBe(false);
    expect(error.children[0].textContent).toContain('No playable audio URL');
  });
});
