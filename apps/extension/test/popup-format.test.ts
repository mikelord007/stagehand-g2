// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { describeOutbox, describeWorkshop, serverHost } from '../src/popup/format.js';

describe('popup: answers-posted line', () => {
  it('stays hidden until something was posted or failed', () => {
    expect(describeOutbox(undefined)).toBe('');
    expect(describeOutbox({ posted: 0, failed: 0, lastError: null })).toBe('');
  });

  it('shows counts and the last error code only when there were failures', () => {
    expect(describeOutbox({ posted: 3, failed: 0, lastError: null })).toBe('Answers posted: 3 · failed: 0');
    expect(describeOutbox({ posted: 3, failed: 1, lastError: 'no_chat_input' })).toBe('Answers posted: 3 · failed: 1 (last error: no_chat_input)');
  });
});

describe('popup: pairing and current workshop', () => {
  it('shows the server host, not a workshop, as what the extension is paired to', () => {
    expect(serverHost('https://stagehand.example.com')).toBe('stagehand.example.com');
    expect(serverHost('http://localhost:8787')).toBe('localhost:8787');
    expect(serverHost('not a url')).toBe('not a url');
  });

  it('describes where chat goes right now; quiet until the server has said', () => {
    expect(describeWorkshop(undefined)).toBe('');
    expect(describeWorkshop({ id: null, title: null, updatedAt: null })).toBe('');
    expect(describeWorkshop({ id: 'w1', title: 'Intro to Docker', updatedAt: 1 })).toBe('Sending chat to: Intro to Docker');
    expect(describeWorkshop({ id: null, title: null, updatedAt: 1 })).toBe('No workshop yet — create one in the dashboard');
  });
});
